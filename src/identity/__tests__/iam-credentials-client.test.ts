import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  IamCredentialsClient,
  WorkloadIdentityCredentialsError,
  classifyError,
  GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH,
} from '../iam-credentials-client.js'

const BASE_CREDENTIALS = {
  accessKeyId: 'AKIDBASE',
  secretAccessKey: 'base-secret',
  sessionToken: 'base-session-token',
}

const VALID_RESPONSE = {
  credentials: {
    accessKeyId: 'AKIDDECORATED',
    secretAccessKey: 'decorated-secret',
    sessionToken: 'decorated-session-token',
    expiration: 1735693200,
  },
  assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
  refreshToken: 'refresh-token-1',
  refreshTokenExpiration: '2025-01-01T12:00:00Z',
}

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new globalThis.Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

describe('IamCredentialsClient', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let originalOverride: string | undefined

  function createClient(): IamCredentialsClient {
    return new IamCredentialsClient({ region: 'us-west-2', credentialsProvider: async () => BASE_CREDENTIALS })
  }

  beforeEach(() => {
    originalOverride = process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT
    delete process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT
    fetchMock = vi.fn(async () => jsonResponse(200, VALID_RESPONSE))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    if (originalOverride === undefined) {
      delete process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT
    } else {
      process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT = originalOverride
    }
  })

  describe('request', () => {
    it('posts the issue mode as JSON to the data plane endpoint', async () => {
      await createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })

      expect(fetchMock).toHaveBeenCalledTimes(1)
      const [url, init] = fetchMock.mock.calls[0]!
      expect(String(url)).toBe(
        `https://bedrock-agentcore.us-west-2.amazonaws.com${GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH}`
      )
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual({ mode: { issue: { encryptedContext: 'encrypted-context' } } })
      expect(init.headers['content-type']).toBe('application/json')
    })

    it('posts the refresh mode', async () => {
      await createClient().getIamWorkloadIdentityCredentials({ refresh: { refreshToken: 'refresh-token-0' } })

      const [, init] = fetchMock.mock.calls[0]!
      expect(JSON.parse(init.body)).toEqual({ mode: { refresh: { refreshToken: 'refresh-token-0' } } })
    })

    it('signs the request with SigV4 for the bedrock-agentcore service using the base credentials', async () => {
      await createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })

      const [, init] = fetchMock.mock.calls[0]!
      expect(init.headers.authorization).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIDBASE\/\d{8}\/us-west-2\/bedrock-agentcore\/aws4_request, SignedHeaders=[^,]*host[^,]*, Signature=[0-9a-f]{64}$/
      )
      expect(init.headers['x-amz-security-token']).toBe('base-session-token')
      expect(init.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/)
      expect(Object.keys(init.headers).map((h) => h.toLowerCase())).not.toContain('host')
    })

    it('honors the data plane endpoint override', async () => {
      process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT = 'https://example.bedrock-agentcore.us-west-2.amazonaws.com'

      await createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })

      const [url] = fetchMock.mock.calls[0]!
      expect(String(url)).toBe(
        `https://example.bedrock-agentcore.us-west-2.amazonaws.com${GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH}`
      )
    })

    it.each([
      ['a non-HTTPS', 'http://bedrock-agentcore.us-west-2.amazonaws.com'],
      ['a non-AWS', 'https://example.com'],
    ])('rejects %s endpoint override before signing', async (_label, override) => {
      process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT = override
      const credentialsProvider = vi.fn(async () => BASE_CREDENTIALS)
      const client = new IamCredentialsClient({ region: 'us-west-2', credentialsProvider })

      const error = await client
        .getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(WorkloadIdentityCredentialsError)
      expect(error).toMatchObject({ kind: 'failed', statusCode: undefined })
      expect(credentialsProvider).not.toHaveBeenCalled()
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('uses the partition DNS suffix of the region', async () => {
      const client = new IamCredentialsClient({
        region: 'cn-north-1',
        credentialsProvider: async () => BASE_CREDENTIALS,
      })

      await client.getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })

      const [url, init] = fetchMock.mock.calls[0]!
      expect(String(url)).toBe(
        `https://bedrock-agentcore.cn-north-1.amazonaws.com.cn${GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH}`
      )
      expect(init.headers.authorization).toMatch(/Credential=AKIDBASE\/\d{8}\/cn-north-1\/bedrock-agentcore\//)
    })

    it('rejects a malformed region', async () => {
      const client = new IamCredentialsClient({
        region: 'us-west-2.evil',
        credentialsProvider: async () => BASE_CREDENTIALS,
      })

      await expect(
        client.getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
      ).rejects.toMatchObject({ kind: 'failed' })
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })

  describe('response', () => {
    it('parses credentials, refresh token and timestamps', async () => {
      const result = await createClient().getIamWorkloadIdentityCredentials({
        issue: { encryptedContext: 'encrypted-context' },
      })

      expect(result).toEqual({
        credentials: {
          accessKeyId: 'AKIDDECORATED',
          secretAccessKey: 'decorated-secret',
          sessionToken: 'decorated-session-token',
          expiration: new Date(1735693200 * 1000),
        },
        assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
        refreshToken: 'refresh-token-1',
        refreshTokenExpiration: new Date('2025-01-01T12:00:00Z'),
      })
    })

    it('accepts numeric timestamp strings', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...VALID_RESPONSE, refreshTokenExpiration: '1735732800.5' }))

      const result = await createClient().getIamWorkloadIdentityCredentials({ refresh: { refreshToken: 'r' } })

      expect(result.refreshTokenExpiration).toEqual(new Date(1735732800500))
    })

    it('rejects malformed responses', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { credentials: { accessKeyId: 'AKID' } }))

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ refresh: { refreshToken: 'r' } })
      ).rejects.toMatchObject({ kind: 'failed', message: 'workload identity credentials response is malformed' })
    })

    it('rejects invalid timestamps', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, { ...VALID_RESPONSE, refreshTokenExpiration: 'not-a-date' }))

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ refresh: { refreshToken: 'r' } })
      ).rejects.toMatchObject({ kind: 'failed' })
    })

    it('rejects non-JSON responses', async () => {
      fetchMock.mockResolvedValueOnce(new globalThis.Response('<html/>', { status: 200 }))

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ refresh: { refreshToken: 'r' } })
      ).rejects.toMatchObject({ kind: 'failed', message: 'workload identity credentials response is not JSON' })
    })
  })

  describe('errors', () => {
    it.each([
      [400, { __type: 'ValidationException', message: 'bad' }, {}, 'invalidContext', 'ValidationException'],
      [
        403,
        { message: 'denied' },
        { 'x-amzn-errortype': 'AccessDeniedException:http://example.com/' },
        'accessDenied',
        'AccessDeniedException',
      ],
      [429, { __type: 'com.example#ThrottlingException' }, {}, 'retryable', 'ThrottlingException'],
      [500, 'Internal Server Error', {}, 'retryable', undefined],
      [503, { code: 'ServiceUnavailableException' }, {}, 'retryable', 'ServiceUnavailableException'],
      [400, { __type: 'ThrottlingException' }, {}, 'retryable', 'ThrottlingException'],
      [404, { __type: 'UnknownOperationException' }, {}, 'unsupportedOperation', 'UnknownOperationException'],
      [
        400,
        {},
        { 'x-amzn-errortype': 'UnknownOperationException' },
        'unsupportedOperation',
        'UnknownOperationException',
      ],
      [
        404,
        { __type: 'com.example#UnknownOperationException' },
        {},
        'unsupportedOperation',
        'UnknownOperationException',
      ],
      [
        400,
        {},
        { 'x-amzn-errortype': 'UnknownOperationException:http://example.com/' },
        'unsupportedOperation',
        'UnknownOperationException',
      ],
      [400, { __type: 'NotAnUnknownOperationException' }, {}, 'invalidContext', 'NotAnUnknownOperationException'],
      [400, { __type: 'unknownoperationexception' }, {}, 'invalidContext', 'unknownoperationexception'],
      [404, { Code: 'NotFound' }, {}, 'failed', 'NotFound'],
    ])('maps status %i to its error kind', async (status, body, headers, kind, errorType) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(status, body, headers))

      const error = await createClient()
        .getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
        .catch((e: unknown) => e)

      expect(error).toBeInstanceOf(WorkloadIdentityCredentialsError)
      expect(error).toMatchObject({ kind, statusCode: status, errorType })
    })

    it('does not include the service message or request in the error', async () => {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(400, { __type: 'ValidationException', message: 'encrypted-context' })
      )

      const error = (await createClient()
        .getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
        .catch((e: unknown) => e)) as Error

      expect(error.message).not.toContain('encrypted-context')
    })

    it('maps network failures to retryable errors', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'))

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
      ).rejects.toMatchObject({ kind: 'retryable', statusCode: undefined })
    })

    it('refuses to follow redirects', async () => {
      await createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })

      const [, init] = fetchMock.mock.calls[0]!
      expect(init).toMatchObject({ redirect: 'error' })
    })

    it('maps a refused redirect to a non-retryable error', async () => {
      fetchMock.mockRejectedValueOnce(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }))

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
      ).rejects.toMatchObject({ kind: 'failed', statusCode: undefined })
    })

    it('maps base credentials failures to retryable errors', async () => {
      const client = new IamCredentialsClient({
        region: 'us-west-2',
        credentialsProvider: async () => {
          throw new Error('metadata service unavailable')
        },
      })

      await expect(
        client.getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
      ).rejects.toMatchObject({ kind: 'retryable', statusCode: undefined })
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it('maps response read failures to retryable errors', async () => {
      const response = jsonResponse(200, VALID_RESPONSE)
      vi.spyOn(response, 'text').mockRejectedValueOnce(new Error('aborted'))
      fetchMock.mockResolvedValueOnce(response)

      await expect(
        createClient().getIamWorkloadIdentityCredentials({ issue: { encryptedContext: 'encrypted-context' } })
      ).rejects.toMatchObject({ kind: 'retryable', statusCode: undefined })
    })
  })

  describe('classifyError', () => {
    it('classifies by status when no error type is present', () => {
      expect(classifyError(400, undefined)).toBe('invalidContext')
      expect(classifyError(403, undefined)).toBe('accessDenied')
      expect(classifyError(429, undefined)).toBe('retryable')
      expect(classifyError(502, undefined)).toBe('retryable')
      expect(classifyError(401, undefined)).toBe('failed')
    })
  })
})
