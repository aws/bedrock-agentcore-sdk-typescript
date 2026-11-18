import { describe, it, expect } from 'vitest'
import {
  attachEncryptedWorkloadIdentityContext,
  getEncryptedWorkloadIdentityContext,
  readEncryptedWorkloadIdentityContext,
} from '../workload-identity-store.js'

const HEADER = 'x-amzn-bedrock-agentcore-runtime-encrypted-workload-identity-context'

describe('workload identity store', () => {
  it('reads the first header value', () => {
    expect(readEncryptedWorkloadIdentityContext({ [HEADER]: 'context-1' })).toBe('context-1')
    expect(readEncryptedWorkloadIdentityContext({ [HEADER]: ['context-1', 'context-2'] })).toBe('context-1')
  })

  it('reads nothing when the header is absent or empty', () => {
    expect(readEncryptedWorkloadIdentityContext({})).toBeUndefined()
    expect(readEncryptedWorkloadIdentityContext({ [HEADER]: '' })).toBeUndefined()
  })

  it('attaches the value to the context object without adding a property', () => {
    const context = { sessionId: 'session-a' }

    attachEncryptedWorkloadIdentityContext(context, 'context-1')

    expect(getEncryptedWorkloadIdentityContext(context)).toBe('context-1')
    expect(Reflect.ownKeys(context)).toEqual(['sessionId'])
    expect(JSON.stringify(context)).not.toContain('context-1')
  })

  it('is keyed by object identity, so copies do not carry the value', () => {
    const context = { sessionId: 'session-a' }
    attachEncryptedWorkloadIdentityContext(context, 'context-1')

    expect(getEncryptedWorkloadIdentityContext({ ...context })).toBeUndefined()
  })

  it('clears the value when attaching none', () => {
    const context = { sessionId: 'session-a' }
    attachEncryptedWorkloadIdentityContext(context, 'context-1')

    attachEncryptedWorkloadIdentityContext(context, undefined)

    expect(getEncryptedWorkloadIdentityContext(context)).toBeUndefined()
    expect(getEncryptedWorkloadIdentityContext(undefined)).toBeUndefined()
  })
})
