import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Mock } from 'vitest'
import { readFileSync } from 'fs'
import { request as httpRequest } from 'http'
import {
  captureWorkloadIdentityContext,
  resetWorkloadIdentityActivation,
  startWorkloadIdentityCredentialsEndpoint,
} from '../workload-identity-activation.js'
import { CONTAINER_CREDENTIALS_ENV_VARS, CredentialsEndpoint } from '../credentials-endpoint.js'
import { runWithContext } from '../../runtime/context.js'
import type { RequestContext } from '../../runtime/types.js'
import { attachEncryptedWorkloadIdentityContext } from '../../runtime/workload-identity-store.js'
import { WorkloadIdentityCredentials, setSharedWorkloadIdentityCredentials } from '../iam-credentials.js'
import { WorkloadIdentityCredentialsError } from '../iam-credentials-client.js'
import {
  AGENTCORE_RUNTIME_EXECUTION_ENV,
  getSessionGeneration,
  getWorkloadIdentityContext,
  resetWorkloadIdentityContext,
} from '../workload-identity-context.js'

const MANAGED_ENV_VARS = ['AWS_EXECUTION_ENV', ...CONTAINER_CREDENTIALS_ENV_VARS]

function decorated(id: string) {
  return {
    credentials: {
      accessKeyId: `AKID-${id}`,
      secretAccessKey: `secret-${id}`,
      sessionToken: `session-${id}`,
      expiration: new Date(Date.now() + 60 * 60 * 1000),
    },
    assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
    refreshToken: `refresh-${id}`,
    refreshTokenExpiration: new Date(Date.now() + 12 * 60 * 60 * 1000),
  }
}

function requestContext(encryptedWorkloadIdentityContext: string, sessionId: string) {
  const context = { sessionId, headers: {}, log: {} as RequestContext['log'] }
  attachEncryptedWorkloadIdentityContext(context, encryptedWorkloadIdentityContext)
  return context
}

async function fetchCredentials(): Promise<{ status: number; body: Record<string, string> }> {
  const token = readFileSync(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE!, 'utf8')
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI!,
      { headers: { Authorization: token } },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: JSON.parse(Buffer.concat(chunks).toString()) })
        )
      }
    )
    req.on('error', reject)
    req.end()
  })
}

describe('captureWorkloadIdentityContext', () => {
  let savedEnv: Record<string, string | undefined>
  let client: { getIamWorkloadIdentityCredentials: Mock<() => Promise<ReturnType<typeof decorated>>> }
  let logger: { debug: Mock<(message: string) => void>; warn: Mock<(message: string) => void> }

  beforeEach(() => {
    savedEnv = Object.fromEntries(MANAGED_ENV_VARS.map((name) => [name, process.env[name]]))
    for (const name of CONTAINER_CREDENTIALS_ENV_VARS) {
      delete process.env[name]
    }
    process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    resetWorkloadIdentityContext()
    client = { getIamWorkloadIdentityCredentials: vi.fn(async () => decorated('1')) }
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ client }))
    logger = { debug: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() }
  })

  afterEach(async () => {
    await resetWorkloadIdentityActivation()
    setSharedWorkloadIdentityCredentials(undefined)
    resetWorkloadIdentityContext()
    vi.restoreAllMocks()
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  it('does nothing when the request has no workload identity context', async () => {
    await captureWorkloadIdentityContext({ sessionId: 'session-a' })

    expect(getWorkloadIdentityContext()).toBeUndefined()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(client.getIamWorkloadIdentityCredentials).not.toHaveBeenCalled()
  })

  it('records the session of a request without a context', async () => {
    await captureWorkloadIdentityContext({ sessionId: 'session-a' })
    await captureWorkloadIdentityContext({ sessionId: 'session-b' })

    expect(getSessionGeneration()).toBe(2)
    expect(getWorkloadIdentityContext()).toBeUndefined()
  })

  it('does nothing outside AgentCore Runtime', async () => {
    delete process.env.AWS_EXECUTION_ENV

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))
    expect(getSessionGeneration()).toBe(0)

    expect(getWorkloadIdentityContext()).toBeUndefined()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
  })

  it('records the context and session ID', async () => {
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))

    expect(getWorkloadIdentityContext()).toEqual({ encryptedContext: 'context-1', sessionId: 'session-a' })
  })

  it('starts the credentials endpoint and points the container credentials variables at it', async () => {
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/credentials$/)
    expect(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE).toBeDefined()
    const response = await fetchCredentials()
    expect(response.status).toBe(200)
    expect(response.body.AccessKeyId).toBe('AKID-1')
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('credentials endpoint started'))
  })

  it('starts the endpoint only once', async () => {
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))
    const url = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI
    await captureWorkloadIdentityContext(requestContext('context-2', 'session-b'))

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe(url)
  })

  it('prefetches credentials for each new session only', async () => {
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))
    await vi.waitFor(() => expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(1))
    await captureWorkloadIdentityContext(requestContext('context-2', 'session-a'))
    await captureWorkloadIdentityContext(requestContext('context-3', 'session-b'))

    await vi.waitFor(() => expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalledTimes(2))
    expect(client.getIamWorkloadIdentityCredentials).toHaveBeenLastCalledWith({
      issue: { encryptedContext: 'context-3' },
    })
  })

  it('swallows prefetch failures', async () => {
    client.getIamWorkloadIdentityCredentials.mockRejectedValue(new Error('unavailable'))

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))

    await vi.waitFor(() => expect(client.getIamWorkloadIdentityCredentials).toHaveBeenCalled())
  })

  it('skips the endpoint when container credentials are already configured', async () => {
    process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = '/v2/credentials/customer'

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE).toBeUndefined()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).toBe('/v2/credentials/customer')
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('skipping credentials endpoint'))
    expect(getWorkloadIdentityContext()).toEqual({ encryptedContext: 'context-1', sessionId: 'session-a' })
  })

  it('logs and fails closed when the endpoint cannot start', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))

    await expect(
      captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)
    ).rejects.toMatchObject({ name: 'WorkloadIdentityCredentialsError', kind: 'failed' })

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(
      'reason=<address in use> | failed to start workload identity credentials endpoint'
    )
  })

  it('fails every request waiting on a failed start', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))

    const results = await Promise.allSettled([
      captureWorkloadIdentityContext(requestContext('context-1', 'session-a')),
      captureWorkloadIdentityContext(requestContext('context-2', 'session-a')),
    ])

    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
  })

  it('still fails closed when cleaning up after a failed start fails', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))
    vi.spyOn(CredentialsEndpoint.prototype, 'stop').mockRejectedValueOnce(new Error('cleanup failed'))

    await expect(
      captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)
    ).rejects.toMatchObject({ kind: 'failed' })
    expect(logger.warn).toHaveBeenCalledWith(
      'reason=<address in use> | failed to start workload identity credentials endpoint'
    )
  })

  it('retries starting the endpoint on the next request after a failure', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))

    await expect(captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))).rejects.toThrow()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    await captureWorkloadIdentityContext(requestContext('context-2', 'session-a'))

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/credentials$/)
  })

  it('logs endpoint failures to the activation logger', async () => {
    client.getIamWorkloadIdentityCredentials.mockRejectedValue(
      new WorkloadIdentityCredentialsError('denied', 'accessDenied', {
        statusCode: 403,
        errorType: 'AccessDeniedException',
      })
    )
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    const response = await fetchCredentials()

    expect(response.status).toBe(500)
    expect(logger.warn).toHaveBeenCalledWith(
      'kind=<accessDenied>, status_code=<403>, error_type=<AccessDeniedException> | failed to serve workload identity credentials'
    )
  })

  it('gives the activation logger to the shared credentials', async () => {
    const setLogger = vi.spyOn(WorkloadIdentityCredentials.prototype, 'setLogger')

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    expect(setLogger).toHaveBeenCalledWith(logger)
  })

  it('serves the latest session from the endpoint even when started inside a request scope', async () => {
    client.getIamWorkloadIdentityCredentials.mockImplementation(async (mode?: unknown) =>
      decorated((mode as { issue: { encryptedContext: string } }).issue.encryptedContext === 'context-2' ? '2' : '1')
    )
    const first = requestContext('context-1', 'session-a')
    await runWithContext(first, () => captureWorkloadIdentityContext(first))
    await captureWorkloadIdentityContext(requestContext('context-2', 'session-b'))

    await vi.waitFor(async () => expect((await fetchCredentials()).body.AccessKeyId).toBe('AKID-2'))
  })

  it('never logs the encrypted context', async () => {
    await captureWorkloadIdentityContext(requestContext('context-secret-value', 'session-a'), logger)

    const logged = [...logger.debug.mock.calls, ...logger.warn.mock.calls].flat().join(' ')
    expect(logged).not.toContain('context-secret-value')
  })
})

describe('startWorkloadIdentityCredentialsEndpoint', () => {
  let savedEnv: Record<string, string | undefined>
  let client: { getIamWorkloadIdentityCredentials: Mock<() => Promise<ReturnType<typeof decorated>>> }
  let baseCredentialsProvider: Mock<() => Promise<{ accessKeyId: string; secretAccessKey: string; expiration: Date }>>
  let logger: { debug: Mock<(message: string) => void>; warn: Mock<(message: string) => void> }

  beforeEach(() => {
    savedEnv = Object.fromEntries(MANAGED_ENV_VARS.map((name) => [name, process.env[name]]))
    for (const name of CONTAINER_CREDENTIALS_ENV_VARS) {
      delete process.env[name]
    }
    process.env.AWS_EXECUTION_ENV = AGENTCORE_RUNTIME_EXECUTION_ENV
    resetWorkloadIdentityContext()
    client = { getIamWorkloadIdentityCredentials: vi.fn(async () => decorated('1')) }
    baseCredentialsProvider = vi.fn(async () => ({
      accessKeyId: 'AKID-base',
      secretAccessKey: 'secret-base',
      expiration: new Date(Date.now() + 6 * 60 * 60 * 1000),
    }))
    setSharedWorkloadIdentityCredentials(new WorkloadIdentityCredentials({ client, baseCredentialsProvider }))
    logger = { debug: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() }
  })

  afterEach(async () => {
    await resetWorkloadIdentityActivation()
    setSharedWorkloadIdentityCredentials(undefined)
    resetWorkloadIdentityContext()
    vi.restoreAllMocks()
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  it('starts the endpoint before any request and serves short-lived base credentials', async () => {
    await startWorkloadIdentityCredentialsEndpoint(logger)

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/credentials$/)
    const response = await fetchCredentials()
    expect(response.status).toBe(200)
    expect(response.body.AccessKeyId).toBe('AKID-base')
    expect(new Date(response.body.Expiration!).getTime() - Date.now()).toBeLessThanOrEqual(4 * 60 * 1000)
    expect(client.getIamWorkloadIdentityCredentials).not.toHaveBeenCalled()
  })

  it('switches the endpoint to decorated credentials once a context arrives', async () => {
    await startWorkloadIdentityCredentialsEndpoint(logger)
    const url = process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe(url)
    expect((await fetchCredentials()).body.AccessKeyId).toBe('AKID-1')
  })

  it('does nothing outside AgentCore Runtime', async () => {
    delete process.env.AWS_EXECUTION_ENV
    const start = vi.spyOn(CredentialsEndpoint.prototype, 'start')

    await startWorkloadIdentityCredentialsEndpoint(logger)

    expect(start).not.toHaveBeenCalled()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE).toBeUndefined()
  })

  it('keeps container credentials already configured by the application', async () => {
    process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI = 'http://127.0.0.1:9999/customer'
    const start = vi.spyOn(CredentialsEndpoint.prototype, 'start')

    await startWorkloadIdentityCredentialsEndpoint(logger)

    expect(start).not.toHaveBeenCalled()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBe('http://127.0.0.1:9999/customer')
    expect(process.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE).toBeUndefined()
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('skipping credentials endpoint'))
  })

  it('logs and continues when the endpoint cannot start, then retries on the first request', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))

    await expect(startWorkloadIdentityCredentialsEndpoint(logger)).resolves.toBeUndefined()
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(
      'reason=<address in use> | failed to start workload identity credentials endpoint'
    )

    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)

    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/credentials$/)
  })

  it('fails the first request closed when the retried start fails too', async () => {
    vi.spyOn(CredentialsEndpoint.prototype, 'start')
      .mockRejectedValueOnce(new Error('address in use'))
      .mockRejectedValueOnce(new Error('address in use'))

    await startWorkloadIdentityCredentialsEndpoint(logger)

    await expect(
      captureWorkloadIdentityContext(requestContext('context-1', 'session-a'), logger)
    ).rejects.toMatchObject({ kind: 'failed' })
  })

  it('attempts the start once per process', async () => {
    const start = vi.spyOn(CredentialsEndpoint.prototype, 'start').mockRejectedValueOnce(new Error('address in use'))

    await startWorkloadIdentityCredentialsEndpoint(logger)
    await startWorkloadIdentityCredentialsEndpoint(logger)

    expect(start).toHaveBeenCalledTimes(1)
  })

  it('does not restart a running endpoint', async () => {
    const start = vi.spyOn(CredentialsEndpoint.prototype, 'start')

    await Promise.all([startWorkloadIdentityCredentialsEndpoint(logger), startWorkloadIdentityCredentialsEndpoint()])
    await captureWorkloadIdentityContext(requestContext('context-1', 'session-a'))

    expect(start).toHaveBeenCalledTimes(1)
  })
})
