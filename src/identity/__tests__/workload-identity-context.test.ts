import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  AGENTCORE_RUNTIME_EXECUTION_ENV,
  getWorkloadIdentityContext,
  isAgentCoreRuntime,
  recordWorkloadIdentityContext,
  resetWorkloadIdentityContext,
} from '../workload-identity-context.js'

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
})
