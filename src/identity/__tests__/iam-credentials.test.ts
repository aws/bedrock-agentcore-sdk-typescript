import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { AwsCredentialIdentityProvider } from '@aws-sdk/types'
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore'
import {
  WorkloadIdentityCredentials,
  fromWorkloadIdentity,
  getSharedWorkloadIdentityCredentials,
  setSharedWorkloadIdentityCredentials,
} from '../iam-credentials.js'
import { WorkloadIdentityCredentialsError } from '../iam-credentials-client.js'
import type { IamCredentialsMode, IamWorkloadIdentityCredentials } from '../iam-credentials-client.js'
import {
  AGENTCORE_RUNTIME_EXECUTION_ENV,
  observeSession,
  recordWorkloadIdentityContext,
  resetWorkloadIdentityContext,
} from '../workload-identity-context.js'
import { runWithContext } from '../../runtime/context.js'
import type { RequestContext } from '../../runtime/types.js'
import { attachEncryptedWorkloadIdentityContext } from '../../runtime/workload-identity-store.js'

const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000
const START = Date.UTC(2025, 0, 1)

type ClientCall = (mode: IamCredentialsMode) => Promise<IamWorkloadIdentityCredentials>

function decorated(id: string, now: number, lifetimeMs = HOUR, refreshLifetimeMs = 12 * HOUR) {
  return {
    credentials: {
      accessKeyId: `AKID-${id}`,
      secretAccessKey: `secret-${id}`,
      sessionToken: `session-${id}`,
      expiration: new Date(now + lifetimeMs),
    },
    assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
    refreshToken: `refresh-${id}`,
    refreshTokenExpiration: new Date(now + refreshLifetimeMs),
  } satisfies IamWorkloadIdentityCredentials
}

function inRequest<T>(encryptedWorkloadIdentityContext: string | undefined, sessionId: string, fn: () => T): T {
  const context: RequestContext = { sessionId, headers: {}, log: {} as RequestContext['log'] }
  attachEncryptedWorkloadIdentityContext(context, encryptedWorkloadIdentityContext)
  return runWithContext(context, fn)
}

function error(kind: WorkloadIdentityCredentialsError['kind'], statusCode?: number) {
  return new WorkloadIdentityCredentialsError(`test ${kind}`, kind, { statusCode })
}

describe('WorkloadIdentityCredentials', () => {
  let now: number
  let client: { getIamWorkloadIdentityCredentials: Mock<ClientCall> }
  let baseProvider: Mock<AwsCredentialIdentityProvider>
  let fallbackProvider: Mock<AwsCredentialIdentityProvider>
  let originalEnv: string | undefined

  function create(): WorkloadIdentityCredentials {
    return new WorkloadIdentityCredentials({
      client,
      baseCredentialsProvider: baseProvider,
      fallbackCredentialsProvider: fallbackProvider,
      baseRetryDelayMs: 1,
      now: () => now,
    })
  }

  function modes(): IamCredentialsMode[] {
    return client.getIamWorkloadIdentityCredentials.mock.calls.map((call) => call[0] as IamCredentialsMode)
  }

  beforeEach(() => {
    now = START
    originalEnv = process.env.AWS_EXECUTION_ENV
    process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    resetWorkloadIdentityContext()
    client = { getIamWorkloadIdentityCredentials: vi.fn<ClientCall>() }
    baseProvider = vi.fn<AwsCredentialIdentityProvider>(async () => ({
      accessKeyId: 'AKID-base',
      secretAccessKey: 'secret-base',
      sessionToken: 'session-base',
      expiration: new Date(now + 6 * HOUR),
    }))
    fallbackProvider = vi.fn<AwsCredentialIdentityProvider>(async () => ({
      accessKeyId: 'AKID-chain',
      secretAccessKey: 'secret-chain',
    }))
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AWS_EXECUTION_ENV
    } else {
      process.env.AWS_EXECUTION_ENV = originalEnv
    }
    resetWorkloadIdentityContext()
  })

  describe('before any workload identity context', () => {
    it('returns base credentials with a short expiry on AgentCore Runtime', async () => {
      const credentials = await create().getCredentials()

      expect(credentials).toEqual({
        accessKeyId: 'AKID-base',
        secretAccessKey: 'secret-base',
        sessionToken: 'session-base',
        expiration: new Date(START + 4 * MINUTE),
      })
      expect(client.getIamWorkloadIdentityCredentials).not.toHaveBeenCalled()
    })

    it('keeps the base expiry when it is earlier than the short expiry', async () => {
      baseProvider.mockResolvedValueOnce({
        accessKeyId: 'AKID-base',
        secretAccessKey: 'secret-base',
        expiration: new Date(START + MINUTE),
      })

      const credentials = await create().getCredentials()

      expect(credentials.expiration).toEqual(new Date(START + MINUTE))
    })

    it('caches base credentials until they near expiry', async () => {
      const credentials = create()

      await credentials.getCredentials()
      now += 5 * HOUR
      await credentials.getCredentials()
      expect(baseProvider).toHaveBeenCalledTimes(1)

      now += 56 * MINUTE
      await credentials.getCredentials()
      expect(baseProvider).toHaveBeenCalledTimes(2)
    })

    it('uses the default provider chain outside AgentCore Runtime', async () => {
      delete process.env.AWS_EXECUTION_ENV

      const credentials = await create().getCredentials()

      expect(credentials).toEqual({ accessKeyId: 'AKID-chain', secretAccessKey: 'secret-chain' })
      expect(baseProvider).not.toHaveBeenCalled()
    })

    it('makes no calls when constructed', () => {
      create()

      expect(baseProvider).not.toHaveBeenCalled()
      expect(fallbackProvider).not.toHaveBeenCalled()
      expect(client.getIamWorkloadIdentityCredentials).not.toHaveBeenCalled()
    })
  })

  describe('issue', () => {
    it('issues decorated credentials from the latest context', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))

      const credentials = await create().getCredentials()

      expect(credentials).toEqual(decorated('1', START).credentials)
      expect(modes()).toEqual([{ issue: { encryptedContext: 'context-1' } }])
    })

    it('returns cached credentials until the refresh time', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))
      const credentials = create()

      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-a')
      now += 49 * MINUTE
      const cached = await credentials.getCredentials()

      expect(cached.accessKeyId).toBe('AKID-1')
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('returns copies of the shared credentials', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))
      const credentials = create()

      const first = await credentials.getCredentials()
      ;(first as unknown as Record<string, unknown>).accessKeyId = 'mutated'
      const second = await credentials.getCredentials()

      expect(second.accessKeyId).toBe('AKID-1')
    })

    it('runs a single issue call for concurrent requests', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      let resolve!: (value: IamWorkloadIdentityCredentials) => void
      client.getIamWorkloadIdentityCredentials.mockReturnValueOnce(
        new Promise<IamWorkloadIdentityCredentials>((r) => {
          resolve = r
        })
      )
      const credentials = create()

      const pending = Promise.all([
        credentials.getCredentials(),
        credentials.getCredentials(),
        credentials.getCredentials(),
      ])
      resolve(decorated('1', now))
      const results = await pending

      expect(results.map((c) => c.accessKeyId)).toEqual(['AKID-1', 'AKID-1', 'AKID-1'])
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('re-issues with the latest context when the context is rejected', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockImplementationOnce(async () => {
        recordWorkloadIdentityContext('context-2', 'session-a')
        throw error('invalidContext', 400)
      })
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('2', now))

      const credentials = await create().getCredentials()

      expect(credentials.accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-1' } },
        { issue: { encryptedContext: 'context-2' } },
      ])
    })

    it('throws when the latest context is rejected', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('invalidContext', 400))

      await expect(create().getCredentials()).rejects.toMatchObject({ kind: 'invalidContext' })
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('throws on access denied without retrying', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('accessDenied', 403))

      await expect(create().getCredentials()).rejects.toMatchObject({ kind: 'accessDenied', statusCode: 403 })
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('retries throttled and server errors with backoff', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockRejectedValueOnce(error('retryable', 429))
        .mockRejectedValueOnce(error('retryable', 503))
        .mockResolvedValueOnce(decorated('1', now))

      const credentials = await create().getCredentials()

      expect(credentials.accessKeyId).toBe('AKID-1')
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(3)
    })

    it('fails closed after exhausting retries', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('retryable', 500))

      await expect(create().getCredentials()).rejects.toMatchObject({ kind: 'retryable' })
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(3)
      expect(baseProvider).not.toHaveBeenCalled()
    })

    it('fails closed on unexpected errors', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(new Error('boom'))

      await expect(create().getCredentials()).rejects.toThrow('boom')
      expect(baseProvider).not.toHaveBeenCalled()
    })

    it('fails closed when no region is configured', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      const region = process.env.AWS_REGION
      const defaultRegion = process.env.AWS_DEFAULT_REGION
      delete process.env.AWS_REGION
      delete process.env.AWS_DEFAULT_REGION
      try {
        const credentials = new WorkloadIdentityCredentials({ baseCredentialsProvider: baseProvider })
        await expect(credentials.getCredentials()).rejects.toThrow('AWS region must be specified')
      } finally {
        if (region !== undefined) process.env.AWS_REGION = region
        if (defaultRegion !== undefined) process.env.AWS_DEFAULT_REGION = defaultRegion
      }
    })

    it('retries the issue call on the next request after a failure', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockRejectedValueOnce(error('accessDenied', 403))
        .mockResolvedValueOnce(decorated('1', now))
      const credentials = create()

      await expect(credentials.getCredentials()).rejects.toThrow()
      const recovered = await credentials.getCredentials()

      expect(recovered.accessKeyId).toBe('AKID-1')
    })
  })

  describe('unsupported operation', () => {
    let warn: Mock<(message: string) => void>
    let debug: Mock<(message: string) => void>

    function createLogged(): WorkloadIdentityCredentials {
      warn = vi.fn<(message: string) => void>()
      debug = vi.fn<(message: string) => void>()
      return new WorkloadIdentityCredentials({
        client,
        baseCredentialsProvider: baseProvider,
        fallbackCredentialsProvider: fallbackProvider,
        baseRetryDelayMs: 1,
        now: () => now,
        logger: { warn, debug },
      })
    }

    function retryDelay(message: string): number {
      return Number(/retry_in_ms=<(\d+)>/.exec(message)![1])
    }

    it('serves short-lived base credentials and logs a warning', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = createLogged()

      const first = await credentials.getCredentials()

      expect(first).toEqual({
        accessKeyId: 'AKID-base',
        secretAccessKey: 'secret-base',
        sessionToken: 'session-base',
        expiration: new Date(START + 4 * MINUTE),
      })
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn.mock.calls[0]![0]).toContain('kind=<unsupportedOperation>, status_code=<404>')
      expect(warn.mock.calls[0]![0]).toContain('retry_in_ms=<30000>')
      expect(warn.mock.calls[0]![0]).not.toContain('context-1')
    })

    it('does not call the service again until the backoff elapses', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = createLogged()

      await credentials.getCredentials()
      now += 29 * 1000
      recordWorkloadIdentityContext('context-2', 'session-b')
      const second = await credentials.getCredentials()

      expect(second.accessKeyId).toBe('AKID-base')
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('retries after an exponential backoff capped at five minutes', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = createLogged()
      const delays: number[] = []

      for (let attempt = 0; attempt < 6; attempt++) {
        await credentials.getCredentials()
        // The first fallback is a warning, later retries are debug messages
        const delay = retryDelay((attempt === 0 ? warn : debug).mock.lastCall![0])
        delays.push(delay)
        now += delay
      }

      expect(delays).toEqual([30000, 60000, 120000, 240000, 300000, 300000])
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(6)
    })

    it('warns on the first fallback only and logs later retries at debug', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = createLogged()

      await credentials.getCredentials()
      now += 30 * 1000
      await credentials.getCredentials()
      now += 60 * 1000
      await credentials.getCredentials()

      expect(warn).toHaveBeenCalledTimes(1)
      expect(debug).toHaveBeenCalledTimes(2)
      expect(debug.mock.calls[0]![0]).toContain('retry_in_ms=<60000>')
      expect(debug.mock.calls[1]![0]).toContain('retry_in_ms=<120000>')
    })

    it('serves decorated credentials and logs once the operation is supported again', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockRejectedValueOnce(error('unsupportedOperation', 404))
        .mockResolvedValueOnce(decorated('1', now + 30 * 1000))
      const credentials = createLogged()

      await credentials.getCredentials()
      now += 30 * 1000
      const second = await credentials.getCredentials()

      expect(second.accessKeyId).toBe('AKID-1')
      expect(warn).toHaveBeenCalledTimes(2)
      expect(warn.mock.calls[1]![0]).toContain('supported again')
      expect(debug).not.toHaveBeenCalled()
    })

    it('restarts the backoff from its initial delay after recovering', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockRejectedValueOnce(error('unsupportedOperation', 404))
        .mockRejectedValueOnce(error('unsupportedOperation', 404))
        .mockResolvedValueOnce(decorated('1', START))
        .mockRejectedValueOnce(error('unsupportedOperation', 404))
      const credentials = createLogged()

      await credentials.getCredentials()
      now += 30 * 1000
      await credentials.getCredentials()
      now += 60 * 1000
      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-b')
      await credentials.getCredentials()

      // A new fallback after recovery warns again, with the initial delay
      expect(warn).toHaveBeenCalledTimes(3)
      expect(warn.mock.lastCall![0]).toContain('retry_in_ms=<30000>')
    })

    it('drops debug messages for a logger without debug', async () => {
      const onlyWarn = vi.fn<(message: string) => void>()
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = create()
      credentials.setLogger({ warn: onlyWarn })

      await credentials.getCredentials()
      now += 30 * 1000
      await expect(credentials.getCredentials()).resolves.toMatchObject({ accessKeyId: 'AKID-base' })

      expect(onlyWarn).toHaveBeenCalledTimes(1)
    })

    it('logs to console.warn without a logger', async () => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))

      await create().getCredentials()

      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('not supported'))
      consoleWarn.mockRestore()
    })

    it('prefers the logger given in the options over a later one', async () => {
      const later = vi.fn<(message: string) => void>()
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = createLogged()
      credentials.setLogger({ warn: later })

      await credentials.getCredentials()

      expect(warn).toHaveBeenCalled()
      expect(later).not.toHaveBeenCalled()
    })

    it('uses a logger set later when none was given in the options', async () => {
      const later = vi.fn<(message: string) => void>()
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockRejectedValue(error('unsupportedOperation', 404))
      const credentials = create()
      credentials.setLogger({ warn: later })

      await credentials.getCredentials()

      expect(later).toHaveBeenCalledWith(expect.stringContaining('not supported'))
    })
  })

  describe('refresh', () => {
    it('refreshes with the refresh token before expiry', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockImplementationOnce(async () => decorated('2', now))
      const credentials = create()

      await credentials.getCredentials()
      now += 51 * MINUTE
      const refreshed = await credentials.getCredentials()

      expect(refreshed.accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-1' } },
        { refresh: { refreshToken: 'refresh-1' } },
      ])
    })

    it('uses the latest refresh token', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockImplementationOnce(async () => decorated('2', now))
        .mockImplementationOnce(async () => decorated('3', now))
      const credentials = create()

      await credentials.getCredentials()
      now += 51 * MINUTE
      await credentials.getCredentials()
      now += 51 * MINUTE
      await credentials.getCredentials()

      expect(modes()[2]).toEqual({ refresh: { refreshToken: 'refresh-2' } })
    })

    it('refreshes short-lived credentials at half their lifetime', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now, 15 * MINUTE))
        .mockImplementationOnce(async () => decorated('2', now, 15 * MINUTE))
      const credentials = create()

      await credentials.getCredentials()
      now += 7 * MINUTE
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-1')
      now += MINUTE
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-2')
    })

    it('re-issues with the latest context when the refresh is rejected', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValueOnce(error('invalidContext', 400))
        .mockImplementationOnce(async () => decorated('2', now))
      const credentials = create()

      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-a')
      now += 51 * MINUTE
      const reissued = await credentials.getCredentials()

      expect(reissued.accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-1' } },
        { refresh: { refreshToken: 'refresh-1' } },
        { issue: { encryptedContext: 'context-2' } },
      ])
    })

    it('re-issues once the refresh token has expired', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now, HOUR, 55 * MINUTE))
        .mockImplementationOnce(async () => decorated('2', now))
      const credentials = create()

      await credentials.getCredentials()
      now += 54.5 * MINUTE
      await credentials.getCredentials()

      expect(modes()[1]).toEqual({ issue: { encryptedContext: 'context-1' } })
    })

    it('keeps serving valid credentials after a transient refresh failure', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValueOnce(error('retryable', 500))
        .mockRejectedValueOnce(error('retryable', 500))
        .mockRejectedValueOnce(error('retryable', 500))
        .mockImplementationOnce(async () => decorated('2', now))
      const credentials = create()

      await credentials.getCredentials()
      now += 51 * MINUTE
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-1')
      // No new attempt until the retry delay elapsed
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-1')
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(4)

      now += MINUTE
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-2')
    })

    it('fails closed when a transient refresh failure leaves too little validity', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValue(error('retryable', 503))
      const credentials = create()

      await credentials.getCredentials()
      now += 56 * MINUTE

      await expect(credentials.getCredentials()).rejects.toMatchObject({ kind: 'retryable' })
      expect(baseProvider).not.toHaveBeenCalled()
    })

    it('throws when the refresh is denied', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValueOnce(error('accessDenied', 403))
      const credentials = create()

      await credentials.getCredentials()
      now += 51 * MINUTE

      await expect(credentials.getCredentials()).rejects.toMatchObject({ kind: 'accessDenied' })
    })

    it('throws unexpected refresh errors', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValueOnce(new Error('boom'))
      const credentials = create()

      await credentials.getCredentials()
      now += 51 * MINUTE

      await expect(credentials.getCredentials()).rejects.toThrow('boom')
    })
  })

  describe('new sessions', () => {
    it('re-issues for a new session ID', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockResolvedValueOnce(decorated('2', now))
      const credentials = create()

      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-b')
      const second = await credentials.getCredentials()

      expect(second.accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-1' } },
        { issue: { encryptedContext: 'context-2' } },
      ])
    })

    it('does not re-issue for new requests of the same session', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))
      const credentials = create()

      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-a')
      recordWorkloadIdentityContext('context-3', 'session-a')
      await credentials.getCredentials()

      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('does not return credentials being issued for a previous session', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      let resolve!: (value: IamWorkloadIdentityCredentials) => void
      client.getIamWorkloadIdentityCredentials
        .mockReturnValueOnce(
          new Promise<IamWorkloadIdentityCredentials>((r) => {
            resolve = r
          })
        )
        .mockResolvedValueOnce(decorated('2', now))
      const credentials = create()

      const first = credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-b')
      const second = credentials.getCredentials()
      resolve(decorated('1', now))

      expect((await first).accessKeyId).toBe('AKID-1')
      expect((await second).accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-1' } },
        { issue: { encryptedContext: 'context-2' } },
      ])
    })

    it('fails closed when the new session cannot be decorated', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('1', now))
        .mockRejectedValueOnce(error('accessDenied', 403))
      const credentials = create()

      await credentials.getCredentials()
      recordWorkloadIdentityContext('context-2', 'session-b')

      await expect(credentials.getCredentials()).rejects.toMatchObject({ kind: 'accessDenied' })
    })
  })

  describe('restore from a snapshot', () => {
    function baseSequence(...ids: string[]): void {
      for (const id of ids) {
        baseProvider.mockResolvedValueOnce({
          accessKeyId: `AKID-${id}`,
          secretAccessKey: `secret-${id}`,
          sessionToken: `session-${id}`,
          expiration: new Date(now + 6 * HOUR),
        })
      }
    }

    it('serves the base credentials of the current session after a restore', async () => {
      baseSequence('snapshot', 'restored')
      const credentials = create()

      const atStartup = await credentials.getCredentials()
      observeSession('session-restored')
      const afterRestore = await credentials.getCredentials()

      expect(atStartup.accessKeyId).toBe('AKID-snapshot')
      expect(afterRestore.accessKeyId).toBe('AKID-restored')
      expect(afterRestore.expiration).toEqual(new Date(START + 4 * MINUTE))
      expect(baseProvider).toHaveBeenCalledTimes(2)
    })

    it('reads base credentials once per session', async () => {
      const credentials = create()
      observeSession('session-a')

      await credentials.getCredentials()
      await credentials.getCredentials()
      observeSession('session-a')
      await credentials.getCredentials()

      expect(baseProvider).toHaveBeenCalledTimes(1)
    })

    it('never returns a base read started for an earlier session', async () => {
      let resolveSnapshot!: (value: { accessKeyId: string; secretAccessKey: string }) => void
      baseProvider.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveSnapshot = resolve
        })
      )
      baseSequence('restored')
      const credentials = create()

      const atStartup = credentials.getCredentials()
      observeSession('session-restored')
      const afterRestore = credentials.getCredentials()
      resolveSnapshot({ accessKeyId: 'AKID-snapshot', secretAccessKey: 'secret-snapshot' })

      expect((await atStartup).accessKeyId).toBe('AKID-snapshot')
      expect((await afterRestore).accessKeyId).toBe('AKID-restored')
      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-restored')
    })

    it('does not reuse decorated credentials of the session that built the snapshot', async () => {
      recordWorkloadIdentityContext('context-build', 'session-build')
      client.getIamWorkloadIdentityCredentials
        .mockResolvedValueOnce(decorated('build', now))
        .mockResolvedValueOnce(decorated('restored', now))
      const credentials = create()

      expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-build')
      recordWorkloadIdentityContext('context-restored', 'session-restored')
      const restored = await credentials.getCredentials()

      expect(restored.accessKeyId).toBe('AKID-restored')
      expect(modes()).toEqual([
        { issue: { encryptedContext: 'context-build' } },
        { issue: { encryptedContext: 'context-restored' } },
      ])
    })

    it('signs the exchange with the base credentials of the current session', async () => {
      baseSequence('snapshot', 'restored')
      const savedRegion = process.env.AWS_REGION
      process.env.AWS_REGION = 'us-west-2'
      const authorizations: string[] = []
      vi.stubGlobal(
        'fetch',
        vi.fn(async (_url: unknown, init: { headers: Record<string, string> }) => {
          authorizations.push(init.headers.authorization ?? init.headers.Authorization ?? '')
          return new globalThis.Response(
            JSON.stringify({
              credentials: {
                accessKeyId: 'AKID-decorated',
                secretAccessKey: 'secret-decorated',
                sessionToken: 'session-decorated',
                expiration: (now + HOUR) / 1000,
              },
              assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
              refreshToken: 'refresh-decorated',
              refreshTokenExpiration: (now + 12 * HOUR) / 1000,
            }),
            { status: 200 }
          )
        })
      )
      try {
        const credentials = new WorkloadIdentityCredentials({
          baseCredentialsProvider: baseProvider,
          fallbackCredentialsProvider: fallbackProvider,
          now: () => now,
        })

        expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-snapshot')
        recordWorkloadIdentityContext('context-restored', 'session-restored')
        expect((await credentials.getCredentials()).accessKeyId).toBe('AKID-decorated')

        expect(authorizations).toHaveLength(1)
        expect(authorizations[0]).toContain('Credential=AKID-restored/')
      } finally {
        vi.unstubAllGlobals()
        if (savedRegion === undefined) {
          delete process.env.AWS_REGION
        } else {
          process.env.AWS_REGION = savedRegion
        }
      }
    })

    it('creates a new instance metadata provider for each session', () => {
      const credentials = new WorkloadIdentityCredentials()
      const getBaseProvider = (generation: number): unknown => credentials['_getBaseProvider'](generation)

      const first = getBaseProvider(0)
      expect(getBaseProvider(0)).toBe(first)
      expect(getBaseProvider(1)).not.toBe(first)
    })
  })

  describe('request context', () => {
    it('uses the workload identity context of the current request', async () => {
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))

      const credentials = await inRequest('context-1', 'session-a', () => create().getCredentials())

      expect(credentials.accessKeyId).toBe('AKID-1')
      expect(modes()).toEqual([{ issue: { encryptedContext: 'context-1' } }])
    })

    it('prefers the current request over the latest context of the process', async () => {
      recordWorkloadIdentityContext('context-2', 'session-b')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))

      const credentials = await inRequest('context-1', 'session-a', () => create().getCredentials())

      expect(credentials.accessKeyId).toBe('AKID-1')
      expect(modes()).toEqual([{ issue: { encryptedContext: 'context-1' } }])
    })

    it('issues once per session across requests', async () => {
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))
      const credentials = create()

      await inRequest('context-1', 'session-a', () => credentials.getCredentials())
      const second = await inRequest('context-2', 'session-a', () => credentials.getCredentials())

      expect(second.accessKeyId).toBe('AKID-1')
      expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
    })

    it('uses the latest context of the process when the request carries none', async () => {
      recordWorkloadIdentityContext('context-1', 'session-a')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('1', now))

      const credentials = await inRequest(undefined, 'session-a', () => create().getCredentials())

      expect(credentials.accessKeyId).toBe('AKID-1')
      expect(modes()).toEqual([{ issue: { encryptedContext: 'context-1' } }])
    })

    it('fails closed when the current request cannot be decorated', async () => {
      client.getIamWorkloadIdentityCredentials.mockRejectedValueOnce(error('accessDenied', 403))

      await expect(inRequest('context-1', 'session-a', () => create().getCredentials())).rejects.toMatchObject({
        kind: 'accessDenied',
      })
      expect(baseProvider).not.toHaveBeenCalled()
    })

    it('ignores the request context outside AgentCore Runtime', async () => {
      delete process.env.AWS_EXECUTION_ENV

      const credentials = await inRequest('context-1', 'session-a', () => create().getCredentials())

      expect(credentials.accessKeyId).toBe('AKID-chain')
      expect(client.getIamWorkloadIdentityCredentials).not.toHaveBeenCalled()
    })

    it('ignores the request context for process credentials', async () => {
      recordWorkloadIdentityContext('context-2', 'session-b')
      client.getIamWorkloadIdentityCredentials.mockResolvedValueOnce(decorated('2', now))

      const credentials = await inRequest('context-1', 'session-a', () => create().getProcessCredentials())

      expect(credentials.accessKeyId).toBe('AKID-2')
      expect(modes()).toEqual([{ issue: { encryptedContext: 'context-2' } }])
    })

    it('returns short-lived base credentials for process credentials before any context', async () => {
      const credentials = await create().getProcessCredentials()

      expect(credentials.accessKeyId).toBe('AKID-base')
      expect(credentials.expiration).toEqual(new Date(START + 4 * MINUTE))
    })
  })
})

describe('fromWorkloadIdentity', () => {
  let originalEnv: string | undefined

  beforeEach(() => {
    originalEnv = process.env.AWS_EXECUTION_ENV
    process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    resetWorkloadIdentityContext()
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.AWS_EXECUTION_ENV
    } else {
      process.env.AWS_EXECUTION_ENV = originalEnv
    }
    resetWorkloadIdentityContext()
    setSharedWorkloadIdentityCredentials(undefined)
  })

  it('returns the shared process-wide credentials', async () => {
    const client = { getIamWorkloadIdentityCredentials: vi.fn<ClientCall>(async () => decorated('1', Date.now())) }
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ client }))
    recordWorkloadIdentityContext('context-1', 'session-a')

    const first = await fromWorkloadIdentity()()
    const second = await fromWorkloadIdentity()()

    expect(first.accessKeyId).toBe('AKID-1')
    expect(second.accessKeyId).toBe('AKID-1')
    expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1)
  })

  it('returns short-lived base credentials before any context', async () => {
    const baseCredentialsProvider = vi.fn<AwsCredentialIdentityProvider>(async () => ({
      accessKeyId: 'AKID-base',
      secretAccessKey: 'secret-base',
      expiration: new Date(Date.now() + HOUR),
    }))
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ baseCredentialsProvider }))

    const credentials = await fromWorkloadIdentity()()

    expect(credentials.accessKeyId).toBe('AKID-base')
    expect(credentials.expiration!.getTime() - Date.now()).toBeLessThanOrEqual(4 * MINUTE)
  })

  it('reads the workload identity context of the current request', async () => {
    const client = { getIamWorkloadIdentityCredentials: vi.fn<ClientCall>(async () => decorated('1', Date.now())) }
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ client }))
    const provider = fromWorkloadIdentity()

    const credentials = await inRequest('context-1', 'session-a', () => provider())

    expect(credentials.accessKeyId).toBe('AKID-1')
    expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledWith({ issue: { encryptedContext: 'context-1' } })
  })

  it('is marked memoized so AWS SDK clients do not cache on top of it', () => {
    expect((fromWorkloadIdentity() as { memoized?: boolean }).memoized).toBe(true)
  })

  it('switches a client that resolved before the first request to decorated credentials', async () => {
    const baseCredentialsProvider = vi.fn<AwsCredentialIdentityProvider>(async () => ({
      accessKeyId: 'AKID-base',
      secretAccessKey: 'secret-base',
      expiration: new Date(Date.now() + HOUR),
    }))
    const client = { getIamWorkloadIdentityCredentials: vi.fn<ClientCall>(async () => decorated('1', Date.now())) }
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ client, baseCredentialsProvider }))
    const sdkClient = new BedrockAgentCoreClient({ region: 'us-east-1', credentials: fromWorkloadIdentity() })

    const before = await sdkClient.config.credentials()
    recordWorkloadIdentityContext('context-1', 'session-a')
    const after = await sdkClient.config.credentials()

    expect(before.accessKeyId).toBe('AKID-base')
    expect(after.accessKeyId).toBe('AKID-1')
  })

  it('creates a default shared instance on first use', () => {
    const shared = getSharedWorkloadIdentityCredentials()

    expect(shared).toBeInstanceOf(WorkloadIdentityCredentials)
    expect(getSharedWorkloadIdentityCredentials()).toBe(shared)
  })
})
