/**
 * Activation of workload identity credentials for agents on AgentCore Runtime.
 *
 * The runtime apps start the local credentials endpoint when they start, so that AWS SDK clients
 * using their default provider chain, including clients created at startup, resolve their
 * credentials through it. Until a request carries an encrypted workload identity context, the
 * endpoint serves base credentials with a short expiry, so those clients come back and switch to
 * decorated credentials once the first such request arrives. Each new session then triggers new
 * decorated credentials.
 *
 * If the endpoint cannot start at startup, the app keeps starting and the first request carrying
 * a workload identity context retries; that request fails if the endpoint still cannot start.
 */

import { CONTAINER_CREDENTIALS_ENV_VARS, CredentialsEndpoint } from './credentials-endpoint.js'
import { getSharedWorkloadIdentityCredentials } from './iam-credentials.js'
import { WorkloadIdentityCredentialsError } from './iam-credentials-client.js'
import { isAgentCoreRuntime, observeSession, recordWorkloadIdentityContext } from './workload-identity-context.js'
import { getEncryptedWorkloadIdentityContext } from '../runtime/workload-identity-store.js'
import type { RequestContext } from '../runtime/types.js'

/**
 * Minimal logger used during activation.
 */
export interface ActivationLogger {
  debug(message: string): void
  warn(message: string): void
}

let endpoint: CredentialsEndpoint | undefined
let endpointStart: Promise<void> | undefined
let startupAttempt: Promise<void> | undefined

/**
 * Records the workload identity context of an agent-bound request and activates workload
 * identity credentials for the process.
 *
 * No-op outside AgentCore Runtime. A request without a workload identity context only records
 * its session, so that base credentials are read again for each new session.
 * Fails closed: when the credentials endpoint cannot be started, the error is logged and thrown,
 * so that the request fails instead of AWS SDK clients silently falling back to undecorated
 * credentials. The next request retries.
 *
 * @param context - Request context, as built by the runtime app
 * @param logger - Optional logger, also used for later workload identity credentials warnings
 * @throws WorkloadIdentityCredentialsError when the credentials endpoint cannot be started
 */
export async function captureWorkloadIdentityContext(
  context: Pick<RequestContext, 'sessionId'>,
  logger?: ActivationLogger
): Promise<void> {
  if (!isAgentCoreRuntime()) {
    return
  }
  const sessionId = context.sessionId
  // Every request's session is observed, so that base credentials are read again for each new session
  observeSession(sessionId)
  const encryptedContext = getEncryptedWorkloadIdentityContext(context)
  if (!encryptedContext) {
    return
  }

  const isNewSession = recordWorkloadIdentityContext(encryptedContext, sessionId)

  endpointStart ??= startEndpoint(logger)
  await endpointStart

  if (isNewSession) {
    // Obtain credentials ahead of the first AWS call; failures surface when credentials are requested
    void prefetchCredentials()
  }
}

/**
 * Starts the local credentials endpoint when an app starts, before any request.
 *
 * No-op outside AgentCore Runtime, when container credentials are already configured, or when
 * the endpoint is already started. Attempted once per process: entry points may call it more
 * than once. Never throws: no workload identity context exists yet, so a failure is logged and
 * the first request carrying a context retries the start.
 *
 * @param logger - Optional logger, also used for later workload identity credentials warnings
 */
export async function startWorkloadIdentityCredentialsEndpoint(logger?: ActivationLogger): Promise<void> {
  if (!isAgentCoreRuntime()) {
    return
  }
  startupAttempt ??= (async (): Promise<void> => {
    endpointStart ??= startEndpoint(logger)
    try {
      await endpointStart
    } catch {
      // Logged by startEndpoint; retried by the first request carrying a workload identity context
    }
  })()
  await startupAttempt
}

/**
 * Stops the credentials endpoint, if running, and restores the container credentials
 * environment variables it set.
 *
 * @internal
 */
export async function resetWorkloadIdentityActivation(): Promise<void> {
  const running = endpoint
  endpoint = undefined
  endpointStart = undefined
  startupAttempt = undefined
  if (running) {
    await running.stop()
    delete process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI
    delete process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE
  }
}

async function startEndpoint(logger: ActivationLogger | undefined): Promise<void> {
  const credentials = getSharedWorkloadIdentityCredentials()
  if (logger) {
    credentials.setLogger(logger)
  }
  const preset = CONTAINER_CREDENTIALS_ENV_VARS.filter((name) => process.env[name])
  if (preset.length > 0) {
    // Container credentials configured by the application keep precedence
    logger?.debug(`env=<${preset.join(',')}> | container credentials already configured, skipping credentials endpoint`)
    return
  }
  // The endpoint is called over HTTP, outside any request scope: it serves the process-wide credentials
  const candidate = new CredentialsEndpoint(() => credentials.getProcessCredentials(), logger)
  try {
    const info = await candidate.start()
    endpoint = candidate
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = info.url
    process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE = info.tokenFile
    logger?.debug(`url=<${info.url}> | workload identity credentials endpoint started`)
  } catch (error) {
    // Allow the next request to retry
    endpointStart = undefined
    await candidate.stop().catch(() => {})
    const reason = error instanceof Error ? error.message : String(error)
    logger?.warn(`reason=<${reason}> | failed to start workload identity credentials endpoint`)
    throw new WorkloadIdentityCredentialsError(
      'workload identity credentials endpoint could not be started',
      'failed',
      {
        cause: error,
      }
    )
  }
}

async function prefetchCredentials(): Promise<void> {
  try {
    await getSharedWorkloadIdentityCredentials().getProcessCredentials()
  } catch {
    // Reported to the caller of the next credentials request
  }
}
