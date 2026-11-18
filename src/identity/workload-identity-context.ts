/**
 * Workload identity context that AgentCore Runtime attaches to every agent-bound request.
 *
 * The runtime apps attach it to the request context in an internal store, read back with
 * `getContext()`; it is not exposed to handlers. The latest one is also kept for the process, for credential requests
 * made outside a request scope, such as those served by the local credentials endpoint.
 *
 * The value is opaque to the SDK: it is only ever forwarded to AgentCore Identity to obtain
 * workload identity credentials. It must never be logged.
 */

import { getContext } from '../runtime/context.js'
import { getEncryptedWorkloadIdentityContext } from '../runtime/workload-identity-store.js'

/**
 * Logger for workload identity credentials warnings. Never given a context, credential or token.
 */
export interface WorkloadIdentityLogger {
  warn(message: string): void
  debug?(message: string): void
}

/**
 * Value of `AWS_EXECUTION_ENV` on AgentCore Runtime.
 */
export const AGENTCORE_RUNTIME_EXECUTION_ENV = 'AWS_BedrockAgentCore_Runtime'

/**
 * Workload identity context of a request.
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
 * Returns the workload identity context of the current request, read with `getContext()`.
 *
 * @returns The context of the current request, or undefined outside AgentCore Runtime, outside a
 *          request scope, or when the request carries no workload identity context
 */
export function getRequestWorkloadIdentityContext(): WorkloadIdentityContext | undefined {
  if (!isAgentCoreRuntime()) {
    return undefined
  }
  const context = getContext()
  const encryptedContext = getEncryptedWorkloadIdentityContext(context)
  return context && encryptedContext ? { encryptedContext, sessionId: context.sessionId } : undefined
}

/**
 * Clears the recorded context.
 *
 * @internal
 */
export function resetWorkloadIdentityContext(): void {
  latestContext = undefined
}
