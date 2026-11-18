/**
 * Process-wide execution-role credentials decorated with the agent's workload identity.
 *
 * On AgentCore Runtime, every agent-bound request carries an encrypted workload identity
 * context, available on the request context (`getContext()`). The first time credentials are
 * needed after such a request, the context is exchanged for execution-role credentials
 * decorated with the workload identity, signed with the base execution-role credentials from
 * the instance metadata service. The credentials are then refreshed before they expire and
 * re-issued for each new session. Base credentials are also read again for each new session,
 * so that they always belong to the environment the session runs in.
 */

import { fromInstanceMetadata, fromNodeProviderChain } from '@aws-sdk/credential-providers'
import {
  IamCredentialsClient,
  WorkloadIdentityCredentialsError,
  describeCredentialsError,
} from './iam-credentials-client.js'
import {
  getRequestWorkloadIdentityContext,
  getSessionGeneration,
  getWorkloadIdentityContext,
  isAgentCoreRuntime,
} from './workload-identity-context.js'
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from '@aws-sdk/types'
import type { IamCredentialsMode, IamWorkloadIdentityCredentials } from './iam-credentials-client.js'
import type { WorkloadIdentityContext, WorkloadIdentityLogger } from './workload-identity-context.js'

/**
 * AWS SDK clients treat credentials as expired this long before their expiration.
 */
const SDK_EXPIRY_WINDOW_MS = 5 * 60 * 1000

/**
 * Base credentials are served with at most this lifetime, inside the AWS SDK expiry window,
 * so clients ask again on their next call and switch to decorated credentials promptly.
 */
const BASE_CREDENTIALS_MAX_LIFETIME_MS = 4 * 60 * 1000

/**
 * Decorated credentials are refreshed this long before they expire (or at half their
 * lifetime, whichever comes first).
 */
const REFRESH_WINDOW_MS = 10 * 60 * 1000

/**
 * A refresh token is not used when it expires within this margin.
 */
const REFRESH_TOKEN_MARGIN_MS = 60 * 1000

/**
 * After a failed refresh, still-valid credentials are served for this long before retrying.
 */
const REFRESH_RETRY_DELAY_MS = 30 * 1000

/**
 * When the service does not support the operation, decoration is retried after this delay,
 * doubled after each further unsupported response up to {@link UNSUPPORTED_MAX_BACKOFF_MS}.
 */
const UNSUPPORTED_INITIAL_BACKOFF_MS = 30 * 1000
const UNSUPPORTED_MAX_BACKOFF_MS = 5 * 60 * 1000

const DEFAULT_MAX_ATTEMPTS = 3
const DEFAULT_BASE_RETRY_DELAY_MS = 100
const MAX_RETRY_DELAY_MS = 2000

/**
 * Options for {@link WorkloadIdentityCredentials}.
 */
export interface WorkloadIdentityCredentialsOptions {
  /**
   * AWS region of the data plane endpoint. Defaults to `AWS_REGION`, then `AWS_DEFAULT_REGION`.
   */
  region?: string
  /**
   * Base execution-role credentials used to sign requests. Defaults to the instance metadata service.
   */
  baseCredentialsProvider?: AwsCredentialIdentityProvider
  /**
   * Provider used outside AgentCore Runtime. Defaults to the AWS SDK default provider chain.
   */
  fallbackCredentialsProvider?: AwsCredentialIdentityProvider
  /**
   * Client used to call the data plane. Defaults to a client signing with the base credentials.
   */
  client?: Pick<IamCredentialsClient, 'getIamWorkloadIdentityCredentials'>
  /**
   * Maximum number of attempts for throttled or failed calls.
   */
  maxAttempts?: number
  /**
   * Initial delay between attempts, doubled after each attempt.
   */
  baseRetryDelayMs?: number
  /**
   * Clock, in milliseconds since the epoch.
   */
  now?: () => number
  /**
   * Logger for warnings and debug messages. Defaults to `console.warn` for warnings, debug dropped.
   */
  logger?: WorkloadIdentityLogger
}

interface DecoratedState {
  credentials: IamWorkloadIdentityCredentials['credentials']
  refreshToken: string
  refreshTokenExpiration: number
  refreshAt: number
  sessionId: string
}

/**
 * Shared, single-flight source of workload identity credentials.
 *
 * - Before any request carried a workload identity context, base credentials of the current
 *   session are returned with a short expiry (outside AgentCore Runtime, the AWS SDK default chain is used).
 * - Once a context was received, only decorated credentials are returned; if they cannot be
 *   obtained, an error is thrown instead of falling back to base credentials.
 * - If the service does not support the operation, base credentials with a short expiry are
 *   returned and decoration is retried after a backoff, growing up to a few minutes. A warning
 *   is logged on the first fallback and on recovery; retries in between are logged at debug.
 */
export class WorkloadIdentityCredentials {
  private readonly _options: WorkloadIdentityCredentialsOptions
  private readonly _now: () => number
  private _client: Pick<IamCredentialsClient, 'getIamWorkloadIdentityCredentials'> | undefined
  private _baseProvider: { provider: AwsCredentialIdentityProvider; generation: number } | undefined
  private _fallbackProvider: AwsCredentialIdentityProvider | undefined
  private _baseCredentials: { credentials: AwsCredentialIdentity; generation: number } | undefined
  private _baseInflight: { promise: Promise<AwsCredentialIdentity>; generation: number } | undefined
  private _state: DecoratedState | undefined
  private _inflight: { sessionId: string; promise: Promise<AwsCredentialIdentity> } | undefined
  private _logger: WorkloadIdentityLogger | undefined
  private _unsupportedCount = 0
  private _unsupportedUntil = 0

  /**
   * Creates a new WorkloadIdentityCredentials instance. No network calls are made until
   * credentials are requested.
   *
   * @param options - Optional overrides
   */
  constructor(options: WorkloadIdentityCredentialsOptions = {}) {
    this._options = options
    this._now = options.now ?? Date.now
    this._client = options.client
    this._logger = options.logger
  }

  /**
   * Sets the logger for warnings, unless one was given in the options.
   *
   * @param logger - Logger to use
   */
  setLogger(logger: WorkloadIdentityLogger): void {
    this._logger = this._options.logger ?? logger
  }

  /**
   * Returns the credentials to use right now.
   *
   * Inside a request scope, the workload identity context of the current request, read with
   * `getContext()`, is used. Elsewhere, the latest context received by the process is used.
   *
   * @returns A copy of the current credentials
   * @throws WorkloadIdentityCredentialsError when a workload identity context was received but
   *         decorated credentials cannot be obtained
   */
  async getCredentials(): Promise<AwsCredentialIdentity> {
    return this._getCredentials(() => getRequestWorkloadIdentityContext() ?? getWorkloadIdentityContext())
  }

  /**
   * Returns the credentials for the latest workload identity context received by the process,
   * ignoring the current request scope. Used where no request scope applies, such as the local
   * credentials endpoint.
   *
   * @returns A copy of the current credentials
   * @throws WorkloadIdentityCredentialsError when a workload identity context was received but
   *         decorated credentials cannot be obtained
   */
  async getProcessCredentials(): Promise<AwsCredentialIdentity> {
    return this._getCredentials(getWorkloadIdentityContext)
  }

  private async _getCredentials(
    resolveContext: () => WorkloadIdentityContext | undefined
  ): Promise<AwsCredentialIdentity> {
    const context = resolveContext()
    if (!context) {
      return isAgentCoreRuntime() ? this._getShortLivedBaseCredentials() : this._getFallbackProvider()()
    }
    if (this._now() < this._unsupportedUntil) {
      return this._getShortLivedBaseCredentials()
    }

    const state = this._state
    if (state && state.sessionId === context.sessionId && this._now() < state.refreshAt) {
      return { ...state.credentials }
    }

    let inflight = this._inflight
    if (inflight && inflight.sessionId !== context.sessionId) {
      // Credentials being obtained for another session are never returned for this one
      await inflight.promise.catch(() => undefined)
      return this._getCredentials(resolveContext)
    }
    if (!inflight) {
      inflight = { sessionId: context.sessionId, promise: this._runDecoration(context) }
      this._inflight = inflight
    }
    return { ...(await inflight.promise) }
  }

  private async _runDecoration(context: WorkloadIdentityContext): Promise<AwsCredentialIdentity> {
    try {
      return await this._decorate(context)
    } finally {
      this._inflight = undefined
    }
  }

  private async _decorate(context: WorkloadIdentityContext): Promise<AwsCredentialIdentity> {
    try {
      const state = this._state
      if (
        state &&
        state.sessionId === context.sessionId &&
        this._now() < state.refreshTokenExpiration - REFRESH_TOKEN_MARGIN_MS
      ) {
        const refreshed = await this._refresh(state)
        if (refreshed) {
          return this._supported(refreshed)
        }
      }
      return this._supported(await this._issue(context))
    } catch (error) {
      if (error instanceof WorkloadIdentityCredentialsError && error.kind === 'unsupportedOperation') {
        return this._unsupported(error)
      }
      throw error
    }
  }

  /**
   * The operation is not available: serve base credentials, as without decoration, and retry
   * after a backoff that grows with each further unsupported response.
   */
  private async _unsupported(error: WorkloadIdentityCredentialsError): Promise<AwsCredentialIdentity> {
    const backoff = Math.min(
      UNSUPPORTED_MAX_BACKOFF_MS,
      UNSUPPORTED_INITIAL_BACKOFF_MS * 2 ** Math.min(this._unsupportedCount, 30)
    )
    const message =
      `${describeCredentialsError(error)}, retry_in_ms=<${backoff}> | workload identity credentials operation ` +
      'not supported, serving base credentials'
    // Warn on the first fallback only; later retries that are still unsupported are logged at debug
    if (this._unsupportedCount === 0) {
      this._warn(message)
    } else {
      this._debug(message)
    }
    this._unsupportedCount++
    this._unsupportedUntil = this._now() + backoff
    this._state = undefined
    return this._getShortLivedBaseCredentials()
  }

  private _supported(credentials: AwsCredentialIdentity): AwsCredentialIdentity {
    if (this._unsupportedCount > 0) {
      this._unsupportedCount = 0
      this._unsupportedUntil = 0
      this._warn('workload identity credentials operation supported again, serving decorated credentials')
    }
    return credentials
  }

  private _debug(message: string): void {
    // Without a logger, debug messages are dropped, as console.debug would be noise by default
    this._logger?.debug?.(message)
  }

  private _warn(message: string): void {
    if (this._logger) {
      this._logger.warn(message)
    } else {
      console.warn(message)
    }
  }

  /**
   * Refreshes the current credentials.
   *
   * @returns The refreshed credentials, the current ones if they stay valid after a transient
   *          failure, or undefined when the credentials must be re-issued
   */
  private async _refresh(state: DecoratedState): Promise<AwsCredentialIdentity | undefined> {
    try {
      return this._store(await this._call({ refresh: { refreshToken: state.refreshToken } }), state.sessionId)
    } catch (error) {
      if (!(error instanceof WorkloadIdentityCredentialsError)) {
        throw error
      }
      if (error.kind === 'invalidContext') {
        return undefined
      }
      if (error.kind === 'retryable' && state.credentials.expiration.getTime() - this._now() > SDK_EXPIRY_WINDOW_MS) {
        state.refreshAt = this._now() + REFRESH_RETRY_DELAY_MS
        return state.credentials
      }
      throw error
    }
  }

  private async _issue(context: WorkloadIdentityContext): Promise<AwsCredentialIdentity> {
    try {
      return this._store(await this._call({ issue: { encryptedContext: context.encryptedContext } }), context.sessionId)
    } catch (error) {
      // A rejected context may have been superseded by a newer request: retry once with the latest one
      const latest = getWorkloadIdentityContext()
      if (
        error instanceof WorkloadIdentityCredentialsError &&
        error.kind === 'invalidContext' &&
        latest &&
        latest.encryptedContext !== context.encryptedContext
      ) {
        return this._store(await this._call({ issue: { encryptedContext: latest.encryptedContext } }), latest.sessionId)
      }
      throw error
    }
  }

  private async _call(mode: IamCredentialsMode): Promise<IamWorkloadIdentityCredentials> {
    const client = this._getClient()
    const maxAttempts = this._options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS
    const baseDelay = this._options.baseRetryDelayMs ?? DEFAULT_BASE_RETRY_DELAY_MS
    for (let attempt = 1; ; attempt++) {
      try {
        return await client.getIamWorkloadIdentityCredentials(mode)
      } catch (error) {
        const retryable = error instanceof WorkloadIdentityCredentialsError && error.kind === 'retryable'
        if (!retryable || attempt >= maxAttempts) {
          throw error
        }
        const delay = Math.min(MAX_RETRY_DELAY_MS, baseDelay * 2 ** (attempt - 1))
        await sleep(delay / 2 + Math.random() * (delay / 2))
      }
    }
  }

  private _store(result: IamWorkloadIdentityCredentials, sessionId: string): AwsCredentialIdentity {
    const now = this._now()
    const expiration = result.credentials.expiration.getTime()
    const refreshBefore = Math.min(REFRESH_WINDOW_MS, Math.max(0, expiration - now) / 2)
    this._state = {
      credentials: result.credentials,
      refreshToken: result.refreshToken,
      refreshTokenExpiration: result.refreshTokenExpiration.getTime(),
      refreshAt: expiration - refreshBefore,
      sessionId,
    }
    return result.credentials
  }

  private async _getShortLivedBaseCredentials(): Promise<AwsCredentialIdentity> {
    const base = await this._getBaseCredentials()
    const cap = this._now() + BASE_CREDENTIALS_MAX_LIFETIME_MS
    const expiration = base.expiration && base.expiration.getTime() < cap ? base.expiration : new Date(cap)
    return { ...base, expiration }
  }

  /**
   * Returns the base execution-role credentials, read again for each new session: a new session
   * may run in a different environment, for example after a restore from a snapshot, so base
   * credentials read for an earlier session are never reused. Used both to serve base
   * credentials and to sign data plane calls.
   */
  private async _getBaseCredentials(): Promise<AwsCredentialIdentity> {
    const generation = getSessionGeneration()
    const cached = this._baseCredentials
    if (
      cached &&
      cached.generation === generation &&
      (!cached.credentials.expiration || cached.credentials.expiration.getTime() - this._now() > SDK_EXPIRY_WINDOW_MS)
    ) {
      return cached.credentials
    }
    // A read started for an earlier session is never returned for this one
    if (this._baseInflight?.generation !== generation) {
      this._baseInflight = { promise: this._fetchBaseCredentials(generation), generation }
    }
    return this._baseInflight.promise
  }

  private async _fetchBaseCredentials(generation: number): Promise<AwsCredentialIdentity> {
    try {
      const credentials = await this._getBaseProvider(generation)()
      if (generation === getSessionGeneration()) {
        this._baseCredentials = { credentials, generation }
      }
      return credentials
    } finally {
      if (this._baseInflight?.generation === generation) {
        this._baseInflight = undefined
      }
    }
  }

  private _getBaseProvider(generation: number): AwsCredentialIdentityProvider {
    if (this._options.baseCredentialsProvider) {
      return this._options.baseCredentialsProvider
    }
    // The instance metadata provider keeps its last credentials to fall back on when a read
    // fails: create a new one for each session so that credentials of an earlier session are
    // never served again
    if (this._baseProvider?.generation !== generation) {
      this._baseProvider = { provider: fromInstanceMetadata(), generation }
    }
    return this._baseProvider.provider
  }

  private _getFallbackProvider(): AwsCredentialIdentityProvider {
    this._fallbackProvider ??= this._options.fallbackCredentialsProvider ?? fromNodeProviderChain()
    return this._fallbackProvider
  }

  private _getClient(): Pick<IamCredentialsClient, 'getIamWorkloadIdentityCredentials'> {
    if (!this._client) {
      const region = this._options.region ?? process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION
      if (!region) {
        throw new WorkloadIdentityCredentialsError(
          'AWS region must be specified via AWS_REGION or AWS_DEFAULT_REGION environment variable',
          'failed'
        )
      }
      // Always sign with the base credentials, never with the default chain, which may resolve to these credentials
      this._client = new IamCredentialsClient({
        region,
        credentialsProvider: (): Promise<AwsCredentialIdentity> => this._getBaseCredentials(),
      })
    }
    return this._client
  }
}

let sharedCredentials: WorkloadIdentityCredentials | undefined

/**
 * Returns the process-wide {@link WorkloadIdentityCredentials} instance.
 *
 * @returns The shared instance
 */
export function getSharedWorkloadIdentityCredentials(): WorkloadIdentityCredentials {
  sharedCredentials ??= new WorkloadIdentityCredentials()
  return sharedCredentials
}

/**
 * Replaces the process-wide instance.
 *
 * @param credentials - Instance to use, or undefined to create a new default instance on next use
 * @internal
 */
export function setSharedWorkloadIdentityCredentials(credentials: WorkloadIdentityCredentials | undefined): void {
  sharedCredentials = credentials
}

/**
 * Creates a credential provider that returns the execution-role credentials decorated with
 * the agent's workload identity, shared by the whole process.
 *
 * Pass it as `credentials` to any AWS SDK client. Inside a request handler, it uses the workload
 * identity context of the current request. Before the first request carrying a workload
 * identity context, it returns base credentials with a short expiry so that clients ask again
 * promptly. Outside AgentCore Runtime, it returns the AWS SDK default provider chain credentials.
 *
 * With `BedrockAgentCoreApp`, `serveA2A` or `buildA2AApp`, clients using the default provider
 * chain already switch to decorated credentials, including clients created at startup, within
 * one call of the switch. Use this provider with a custom server that does not use these entry
 * points, or to switch on the very next call: it resolves on every call. Without one of these
 * entry points, a default chain client that resolved before the first request keeps undecorated
 * credentials until they near expiry.
 *
 * @returns An AWS SDK credential provider
 *
 * @example
 * ```typescript
 * import { S3Client } from '@aws-sdk/client-s3'
 * import { fromWorkloadIdentity } from 'bedrock-agentcore/identity'
 *
 * // Resolves decorated credentials on every call, with or without the runtime apps
 * const s3 = new S3Client({ credentials: fromWorkloadIdentity() })
 * ```
 */
export function fromWorkloadIdentity(): AwsCredentialIdentityProvider {
  const provider = async (): Promise<AwsCredentialIdentity> => getSharedWorkloadIdentityCredentials().getCredentials()
  // The shared instance already caches per session. Marking the provider memoized stops AWS SDK
  // clients from caching on top of it, so clients created early switch as soon as a session starts.
  return Object.assign(provider, { memoized: true })
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve): void => {
    globalThis.setTimeout(resolve, ms)
  })
}
