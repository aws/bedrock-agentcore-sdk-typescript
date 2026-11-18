import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  AGENTCORE_RUNTIME_EXECUTION_ENV,
  getRequestWorkloadIdentityContext,
  getWorkloadIdentityContext,
  isAgentCoreRuntime,
  recordWorkloadIdentityContext,
  resetWorkloadIdentityContext,
} from '../workload-identity-context.js'
import { runWithContext } from '../../runtime/context.js'
import type { RequestContext } from '../../runtime/types.js'
import { attachEncryptedWorkloadIdentityContext } from '../../runtime/workload-identity-store.js'

function requestContext(encryptedWorkloadIdentityContext: string | undefined): RequestContext {
  const context: RequestContext = { sessionId: 'session-a', headers: {}, log: {} as RequestContext['log'] }
  attachEncryptedWorkloadIdentityContext(context, encryptedWorkloadIdentityContext)
  return context
}

describe('workload identity context', () => {
  let originalEnv: string | undefined

  beforeEach(() => {
    originalEnv = process.env.AWS_EXECUTION_ENV
    resetWorkloadIdentityContext()
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AWS_EXECUTION_ENV
    } else {
      process.env.AWS_EXECUTION_ENV = originalEnv
    }
    resetWorkloadIdentityContext()
  })

  it('is empty until a context is recorded', () => {
    expect(getWorkloadIdentityContext()).toBeUndefined()
  })

  it('keeps the latest context and session ID', () => {
    recordWorkloadIdentityContext('context-1', 'session-a')
    recordWorkloadIdentityContext('context-2', 'session-a')

    expect(getWorkloadIdentityContext()).toEqual({ encryptedContext: 'context-2', sessionId: 'session-a' })
  })

  it('reports new session IDs', () => {
    expect(recordWorkloadIdentityContext('context-1', 'session-a')).toBe(true)
    expect(recordWorkloadIdentityContext('context-2', 'session-a')).toBe(false)
    expect(recordWorkloadIdentityContext('context-3', 'session-b')).toBe(true)
  })

  it('detects AgentCore Runtime from AWS_EXECUTION_ENV', () => {
    delete process.env.AWS_EXECUTION_ENV
    expect(isAgentCoreRuntime()).toBe(false)

    process.env.AWS_EXECUTION_ENV = 'AWS_Lambda_nodejs20.x'
    expect(isAgentCoreRuntime()).toBe(false)

    process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    expect(isAgentCoreRuntime()).toBe(true)
  })

  describe('request context', () => {
    beforeEach(() => {
      process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    })

    it('reads the context and session ID of the current request', () => {
      const context = runWithContext(requestContext('context-1'), getRequestWorkloadIdentityContext)

      expect(context).toEqual({ encryptedContext: 'context-1', sessionId: 'session-a' })
    })

    it('is undefined outside a request scope', () => {
      expect(getRequestWorkloadIdentityContext()).toBeUndefined()
    })

    it('is undefined when the request carries no context', () => {
      expect(runWithContext(requestContext(undefined), getRequestWorkloadIdentityContext)).toBeUndefined()
      expect(runWithContext(requestContext(''), getRequestWorkloadIdentityContext)).toBeUndefined()
    })

    it('is undefined outside AgentCore Runtime', () => {
      delete process.env.AWS_EXECUTION_ENV

      expect(runWithContext(requestContext('context-1'), getRequestWorkloadIdentityContext)).toBeUndefined()
    })

    it('does not record the context for the process', () => {
      runWithContext(requestContext('context-1'), getRequestWorkloadIdentityContext)

      expect(getWorkloadIdentityContext()).toBeUndefined()
    })
  })
})
