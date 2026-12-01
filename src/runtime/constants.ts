export const IDENTITY_WAT_HEADER = 'x-amz-bedrock-agentcore-identity-wat'

/**
 * Header carrying the encrypted workload identity context (lowercase, as delivered by Node.js).
 */
export const ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER =
  'x-amzn-bedrock-agentcore-runtime-encrypted-workload-identity-context'

/**
 * Header in which AgentCore Runtime sends the build warmup call type (`memory` or `disk`).
 */
export const WARMUP_TYPE_HEADER = 'x-amzn-bedrock-agentcore-runtime-warmup-type'
