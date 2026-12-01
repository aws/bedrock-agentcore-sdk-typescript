/**
 * Client for the GetIAMWorkloadIdentityCredentials operation of the AgentCore data plane.
 *
 * Requests are signed with SigV4 and sent directly. The endpoint follows {@link getDataPlaneEndpoint},
 * including its `BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT` override, which must be an HTTPS AWS URL.
 */

import { HttpRequest } from '@smithy/protocol-http'
import { SignatureV4 } from '@smithy/signature-v4'
import { Sha256 } from '@aws-crypto/sha256-js'
import { z } from 'zod'
import { getDataPlaneEndpoint } from '../_utils/endpoints.js'
import type { AwsCredentialIdentityProvider } from '@aws-sdk/types'

/**
 * Request path of the GetIAMWorkloadIdentityCredentials operation.
 */
export const GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH = '/identities/GetIAMWorkloadIdentityCredentials'

const SIGNING_SERVICE = 'bedrock-agentcore'
const UNKNOWN_OPERATION_ERROR_TYPE = 'UnknownOperationException'
const REQUEST_TIMEOUT_MS = 5000

/**
 * Exchange mode: issue new credentials from an encrypted context, or refresh them with a refresh token.
 */
export type IamCredentialsMode = { issue: { encryptedContext: string } } | { refresh: { refreshToken: string } }

/**
 * Result of a GetIAMWorkloadIdentityCredentials call.
 */
export interface IamWorkloadIdentityCredentials {
  /**
   * Execution-role credentials decorated with the workload identity.
   */
  credentials: {
    accessKeyId: string
    secretAccessKey: string
    sessionToken: string
    expiration: Date
  }
  /**
   * ARN of the assumed role session.
   */
  assumedRoleArn: string
  /**
   * Token for the next refresh call.
   */
  refreshToken: string
  /**
   * Time after which the refresh token is no longer accepted.
   */
  refreshTokenExpiration: Date
}

/**
 * Category of a workload identity credentials failure.
 *
 * - `invalidContext`: the request was rejected as invalid (HTTP 400); re-issue with a newer context
 * - `accessDenied`: the caller is not authorized (HTTP 403)
 * - `retryable`: throttling, server-side or network failure
 * - `unsupportedOperation`: the endpoint does not support the operation (`UnknownOperationException`)
 * - `failed`: any other failure, including a redirect response, which is never followed
 */
export type WorkloadIdentityCredentialsErrorKind =
  | 'invalidContext'
  | 'accessDenied'
  | 'retryable'
  | 'unsupportedOperation'
  | 'failed'

/**
 * Error raised when workload identity credentials cannot be obtained.
 */
export class WorkloadIdentityCredentialsError extends Error {
  /**
   * Category of the failure.
   */
  readonly kind: WorkloadIdentityCredentialsErrorKind

  /**
   * HTTP status code, when the service responded.
   */
  readonly statusCode: number | undefined

  /**
   * Service error type, when the service reported one.
   */
  readonly errorType: string | undefined

  /**
   * Creates a new WorkloadIdentityCredentialsError.
   *
   * @param message - Human readable message
   * @param kind - Category of the failure
   * @param details - Optional status code, error type and cause
   */
  constructor(
    message: string,
    kind: WorkloadIdentityCredentialsErrorKind,
    details: { statusCode?: number | undefined; errorType?: string | undefined; cause?: unknown } = {}
  ) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = 'WorkloadIdentityCredentialsError'
    this.kind = kind
    this.statusCode = details.statusCode
    this.errorType = details.errorType
  }
}

/**
 * Describes a credentials failure for logs with its kind, status code and error type only. The
 * message and cause are left out, so that no context, credential or token can reach the logs.
 *
 * @param error - Any error
 * @returns Log fields in the `key=<value>` format
 */
export function describeCredentialsError(error: unknown): string {
  if (error instanceof WorkloadIdentityCredentialsError) {
    return `kind=<${error.kind}>, status_code=<${error.statusCode ?? ''}>, error_type=<${error.errorType ?? ''}>`
  }
  return `kind=<unknown>, error=<${error instanceof Error ? error.name : typeof error}>`
}

/**
 * Configuration for {@link IamCredentialsClient}.
 */
export interface IamCredentialsClientConfig {
  /**
   * AWS region of the data plane endpoint.
   */
  region: string
  /**
   * Provider of the credentials used to sign requests.
   */
  credentialsProvider: AwsCredentialIdentityProvider
}

const TimestampSchema = z.union([z.number(), z.string()]).transform((value, ctx) => {
  const date = parseTimestamp(value)
  if (!date) {
    ctx.addIssue({ code: 'custom', message: 'invalid timestamp' })
    return z.NEVER
  }
  return date
})

const ResponseSchema = z.object({
  credentials: z.object({
    accessKeyId: z.string().min(1),
    secretAccessKey: z.string().min(1),
    sessionToken: z.string().min(1),
    expiration: TimestampSchema,
  }),
  assumedRoleArn: z.string(),
  refreshToken: z.string().min(1),
  refreshTokenExpiration: TimestampSchema,
})

/**
 * Signs and sends GetIAMWorkloadIdentityCredentials requests.
 */
export class IamCredentialsClient {
  private readonly _region: string
  private readonly _credentialsProvider: AwsCredentialIdentityProvider

  /**
   * Creates a new IamCredentialsClient.
   *
   * @param config - Region and signing credentials
   */
  constructor(config: IamCredentialsClientConfig) {
    this._region = config.region
    this._credentialsProvider = config.credentialsProvider
  }

  /**
   * Calls GetIAMWorkloadIdentityCredentials once, without retries.
   *
   * @param mode - Issue or refresh mode
   * @returns The decorated credentials and the refresh token
   * @throws WorkloadIdentityCredentialsError when the call fails or the response is invalid
   */
  async getIamWorkloadIdentityCredentials(mode: IamCredentialsMode): Promise<IamWorkloadIdentityCredentials> {
    let url: URL
    try {
      url = new URL(GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH, getDataPlaneEndpoint(this._region))
    } catch (error) {
      throw new WorkloadIdentityCredentialsError('workload identity credentials endpoint is invalid', 'failed', {
        cause: error,
      })
    }
    const body = JSON.stringify({ mode })
    let signed: HttpRequest
    try {
      signed = await this._sign(url, body)
    } catch (error) {
      throw new WorkloadIdentityCredentialsError('workload identity credentials request signing failed', 'retryable', {
        cause: error,
      })
    }

    let response: Awaited<ReturnType<typeof globalThis.fetch>>
    try {
      response = await globalThis.fetch(url, {
        method: 'POST',
        headers: Object.fromEntries(Object.entries(signed.headers).filter(([name]) => name.toLowerCase() !== 'host')),
        body,
        // Never resend the signed request, including its session token, to a redirect target
        redirect: 'error',
        signal: globalThis.AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      if (isRedirectError(error)) {
        throw new WorkloadIdentityCredentialsError('workload identity credentials request was redirected', 'failed', {
          cause: error,
        })
      }
      throw new WorkloadIdentityCredentialsError('workload identity credentials request failed', 'retryable', {
        cause: error,
      })
    }

    let text: string
    try {
      text = await response.text()
    } catch (error) {
      throw new WorkloadIdentityCredentialsError('workload identity credentials response read failed', 'retryable', {
        cause: error,
      })
    }
    if (!response.ok) {
      const errorType = parseErrorType(response.headers.get('x-amzn-errortype'), text)
      throw new WorkloadIdentityCredentialsError(
        `status=<${response.status}>, error_type=<${errorType ?? ''}> | workload identity credentials request rejected`,
        classifyError(response.status, errorType),
        { statusCode: response.status, errorType }
      )
    }

    return parseResponse(text)
  }

  private async _sign(url: URL, body: string): Promise<HttpRequest> {
    const credentials = await this._credentialsProvider()
    const signer = new SignatureV4({
      service: SIGNING_SERVICE,
      region: this._region,
      credentials,
      sha256: Sha256,
    })
    const request = new HttpRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: url.pathname,
      method: 'POST',
      headers: {
        host: url.host,
        'content-type': 'application/json',
      },
      body,
    })
    return (await signer.sign(request)) as HttpRequest
  }
}

/**
 * Maps an HTTP status and service error type to an error category.
 *
 * @param statusCode - HTTP status code
 * @param errorType - Service error type, if any
 * @returns The error category
 */
export function classifyError(statusCode: number, errorType: string | undefined): WorkloadIdentityCredentialsErrorKind {
  // Error types are unqualified by parseErrorType: match the exact type only
  if (errorType === UNKNOWN_OPERATION_ERROR_TYPE) {
    return 'unsupportedOperation'
  }
  if (statusCode === 429 || statusCode >= 500 || (errorType && /Throttl|TooManyRequests/i.test(errorType))) {
    return 'retryable'
  }
  if (statusCode === 400) {
    return 'invalidContext'
  }
  if (statusCode === 403) {
    return 'accessDenied'
  }
  return 'failed'
}

/**
 * Returns whether a fetch rejection was caused by a redirect response, which `redirect: 'error'` refuses.
 *
 * Node.js fetch reports a refused redirect only through the message of the rejection cause
 * (`unexpected redirect` today), with no error code, so the message is matched. If the wording
 * changes, the redirect is still never followed: the failure is only classified as retryable,
 * retried a bounded number of times, and then thrown.
 */
function isRedirectError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined
  return cause instanceof Error && /redirect/i.test(cause.message)
}

function parseErrorType(header: string | null, body: string): string | undefined {
  const raw = header || parseBodyErrorType(body)
  if (!raw) {
    return undefined
  }
  // Error types may be qualified, e.g. `ValidationException:http://...` or `namespace#ValidationException`
  const unqualified = raw.split(':')[0]!.split('#')
  return unqualified[unqualified.length - 1] || undefined
}

function parseBodyErrorType(body: string): string | undefined {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    const type = parsed.__type ?? parsed.code ?? parsed.Code
    return typeof type === 'string' ? type : undefined
  } catch {
    return undefined
  }
}

function parseResponse(text: string): IamWorkloadIdentityCredentials {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new WorkloadIdentityCredentialsError('workload identity credentials response is not JSON', 'failed')
  }
  const result = ResponseSchema.safeParse(json)
  if (!result.success) {
    throw new WorkloadIdentityCredentialsError('workload identity credentials response is malformed', 'failed')
  }
  return result.data
}

function parseTimestamp(value: number | string): Date | undefined {
  // AWS JSON protocols encode timestamps as epoch seconds; ISO 8601 strings are accepted too
  const date =
    typeof value === 'number' || /^\d+(\.\d+)?$/.test(value)
      ? new Date(Number(value) * 1000)
      : new Date(Date.parse(value))
  return Number.isNaN(date.getTime()) ? undefined : date
}
