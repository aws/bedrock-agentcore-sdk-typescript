/**
 * Activation of workload identity credentials from agent-bound request headers.
 *
 * Activation is driven by the request headers: nothing happens until a request carrying an
 * encrypted workload identity context reaches the agent on AgentCore Runtime. The first such
 * request starts the local credentials endpoint; each new session triggers new decorated
 * credentials.
 */

import { CONTAINER_CREDENTIALS_ENV_VARS, CredentialsEndpoint } from './credentials-endpoint.js'
import { getSharedWorkloadIdentityCredentials } from './iam-credentials.js'
import {
  ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER,
  isAgentCoreRuntime,
  recordWorkloadIdentityContext,
} from './workload-identity-context.js'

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
 * Never throws: failures to start the credentials endpoint are logged and the exported
 * credential provider keeps working.
 *
 * @param headers - Raw request headers
 * @param sessionId - Session ID of the request
 * @param logger - Optional logger
 */
export async function captureWorkloadIdentityContext(
  headers: Record<string, string | string[] | undefined>,
  sessionId: string,
  logger?: ActivationLogger
): Promise<void> {
  if (!isAgentCoreRuntime()) {
    return
  }
  const raw = headers[ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER]
  const encryptedContext = Array.isArray(raw) ? raw[0] : raw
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
  const preset = CONTAINER_CREDENTIALS_ENV_VARS.filter((name) => process.env[name])
  if (preset.length > 0) {
    // Container credentials configured by the application keep precedence
    logger?.debug(`env=<${preset.join(',')}> | container credentials already configured, skipping credentials endpoint`)
    return
  }
  const credentials = getSharedWorkloadIdentityCredentials()
  const candidate = new CredentialsEndpoint(() => credentials.getCredentials())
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
  }
}

async function prefetchCredentials(): Promise<void> {
  try {
    await getSharedWorkloadIdentityCredentials().getCredentials()
  } catch {
    // Reported to the caller of the next credentials request
  }
}
