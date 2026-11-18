/**
 * Internal per-request store for the encrypted workload identity context.
 *
 * The context is extracted from the request headers alongside the workload access token, but
 * it is opaque and only used by the SDK to obtain workload identity credentials. It is
 * therefore kept off the {@link RequestContext} object that handlers receive and attached to
 * it here instead, read back with `getContext()`.
 *
 * Not part of the public API: this module is not exported from any entry point.
 *
 * @internal
 */

import { ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER } from './constants.js'
import type { IncomingHeaders } from './headers.js'
import type { RequestContext } from './types.js'

const encryptedContexts = new WeakMap<Pick<RequestContext, 'sessionId'>, string>()

/**
 * Reads the encrypted workload identity context from raw request headers.
 *
 * @param headers - Raw request headers
 * @returns The first header value, or undefined when absent or empty
 */
export function readEncryptedWorkloadIdentityContext(headers: IncomingHeaders): string | undefined {
  const raw = headers[ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER]
  return (Array.isArray(raw) ? raw[0] : raw) || undefined
}

/**
 * Attaches the encrypted workload identity context of a request to its request context.
 *
 * @param context - Request context built for the request
 * @param encryptedContext - Encrypted workload identity context, if the request carried one
 */
export function attachEncryptedWorkloadIdentityContext(
  context: Pick<RequestContext, 'sessionId'>,
  encryptedContext: string | undefined
): void {
  if (encryptedContext) {
    encryptedContexts.set(context, encryptedContext)
  } else {
    encryptedContexts.delete(context)
  }
}

/**
 * Returns the encrypted workload identity context attached to a request context.
 *
 * @param context - Request context, e.g. from `getContext()`
 * @returns The encrypted workload identity context, or undefined when none is attached
 */
export function getEncryptedWorkloadIdentityContext(
  context: Pick<RequestContext, 'sessionId'> | undefined
): string | undefined {
  return context ? encryptedContexts.get(context) : undefined
}
