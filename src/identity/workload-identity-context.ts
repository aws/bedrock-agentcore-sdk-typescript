/**
 * Process-level holder for the encrypted workload identity context that AgentCore Runtime
 * attaches to every agent-bound request.
 *
 * The value is opaque to the SDK: it is only ever forwarded to AgentCore Identity to obtain
 * workload identity credentials. It must never be logged.
 */

/**
 * Header carrying the encrypted workload identity context (lowercase, as delivered by Node.js).
 */
export const ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER =
  'x-amzn-bedrock-agentcore-runtime-encrypted-workload-identity-context'

/**
 * Value of `AWS_EXECUTION_ENV` on AgentCore Runtime.
 */
export const AGENTCORE_RUNTIME_EXECUTION_ENV = 'AWS_BedrockAgentCore_Runtime'

/**
 * Latest workload identity context received by this process.
 */
export interface WorkloadIdentityContext {
  /**
   * Encrypted workload identity context, exactly as received.
   */
  encryptedContext: string

  /**
   * Session ID of the request that carried the context.
   */
  sessionId: string
}

let latestContext: WorkloadIdentityContext | undefined

/**
 * Returns whether the process runs on AgentCore Runtime.
 *
 * @returns True when `AWS_EXECUTION_ENV` identifies AgentCore Runtime
 */
export function isAgentCoreRuntime(): boolean {
  return process.env.AWS_EXECUTION_ENV === AGENTCORE_RUNTIME_EXECUTION_ENV
}

/**
 * Stores the latest workload identity context for the process.
 *
 * @param encryptedContext - Encrypted workload identity context header value
 * @param sessionId - Session ID of the request that carried it
 * @returns True when the session ID differs from the previously recorded one
 */
export function recordWorkloadIdentityContext(encryptedContext: string, sessionId: string): boolean {
  const isNewSession = latestContext?.sessionId !== sessionId
  latestContext = { encryptedContext, sessionId }
  return isNewSession
}

/**
 * Returns the latest workload identity context received by the process.
 *
 * @returns The latest context, or undefined when no request carried one yet
 */
export function getWorkloadIdentityContext(): WorkloadIdentityContext | undefined {
  return latestContext
}

/**
 * Clears the recorded context.
 *
 * @internal
 */
export function resetWorkloadIdentityContext(): void {
  latestContext = undefined
}
