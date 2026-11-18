/**
 * Activation of workload identity credentials from agent-bound requests.
 *
 * Activation is driven by the request context: nothing happens until a request carrying an
 * encrypted workload identity context reaches the agent on AgentCore Runtime. The first such
 * request starts the local credentials endpoint; each new session triggers new decorated
 * credentials.
 *
 * The endpoint is not started earlier on purpose: before the first such request there is no
 * context to obtain decorated credentials with, so it could only fail, which would break AWS
 * calls made at startup and by agents that never receive a context, or serve base credentials,
 * which would leave clients undecorated without notice. AWS SDK clients created at startup
 * should use `fromWorkloadIdentity()`, which resolves on every call.
 */

import { CONTAINER_CREDENTIALS_ENV_VARS, CredentialsEndpoint } from './credentials-endpoint.js'
import { getSharedWorkloadIdentityCredentials } from './iam-credentials.js'
import { WorkloadIdentityCredentialsError } from './iam-credentials-client.js'
import { isAgentCoreRuntime, recordWorkloadIdentityContext } from './workload-identity-context.js'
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

/**
 * Records the workload identity context of an agent-bound request and activates workload
 * identity credentials for the process.
 *
 * No-op outside AgentCore Runtime or when the request carries no workload identity context.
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
  const encryptedContext = getEncryptedWorkloadIdentityContext(context)
  const sessionId = context.sessionId
  if (!isAgentCoreRuntime() || !encryptedContext) {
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
 * Stops the credentials endpoint, if running, and restores the container credentials
 * environment variables it set.
 *
 * @internal
 */
export async function resetWorkloadIdentityActivation(): Promise<void> {
  const running = endpoint
  endpoint = undefined
  endpointStart = undefined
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
