import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Mock } from 'vitest'
import type { AwsCredentialIdentity } from '@aws-sdk/types'
import { readFileSync, statSync, existsSync } from 'fs'
import { request as httpRequest } from 'http'
import type { Server } from 'http'
import { networkInterfaces } from 'os'
import { dirname } from 'path'
import { CredentialsEndpoint, CREDENTIALS_ENDPOINT_PATH, readOsEntropy } from '../credentials-endpoint.js'
import type { CredentialsEndpointInfo } from '../credentials-endpoint.js'
import { WorkloadIdentityCredentialsError } from '../iam-credentials-client.js'

interface HttpResult {
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}

async function get(url: string, headers: Record<string, string> = {}, method = 'GET'): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString() })
      )
    })
    req.on('error', reject)
    req.end()
  })
}

describe('CredentialsEndpoint', () => {
  let getCredentials: Mock<() => Promise<AwsCredentialIdentity>>
  let endpoint: CredentialsEndpoint
  let info: CredentialsEndpointInfo
  let token: string

  beforeEach(async () => {
    getCredentials = vi.fn<() => Promise<AwsCredentialIdentity>>(async () => ({
      accessKeyId: 'AKIDDECORATED',
      secretAccessKey: 'decorated-secret',
      sessionToken: 'decorated-session-token',
      expiration: new Date('2025-01-01T01:00:00Z'),
    }))
    endpoint = new CredentialsEndpoint(getCredentials)
    info = await endpoint.start()
    token = readFileSync(info.tokenFile, 'utf8')
  })

  afterEach(async () => {
    await endpoint.stop()
  })

  it('listens on the loopback interface on a random port', () => {
    const url = new URL(info.url)

    expect(url.protocol).toBe('http:')
    expect(url.hostname).toBe('127.0.0.1')
    expect(Number(url.port)).toBeGreaterThan(0)
    expect(url.pathname).toBe(CREDENTIALS_ENDPOINT_PATH)
  })

  it('is not reachable through non-loopback interfaces', async () => {
    const external = Object.values(networkInterfaces())
      .flat()
      .find((address) => address && address.family === 'IPv4' && !address.internal)
    if (!external) {
      return
    }
    const url = new URL(info.url)
    url.hostname = external.address

    await expect(get(url.toString(), { Authorization: token })).rejects.toThrow()
  })

  it('writes a random token to a private file', () => {
    expect(token).toMatch(/^[0-9a-f]{64}$/)
    expect(statSync(info.tokenFile).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(info.tokenFile)).mode & 0o777).toBe(0o700)
  })

  it('serves credentials in the container credentials format', async () => {
    const response = await get(info.url, { Authorization: token })

    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('application/json')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(response.body)).toEqual({
      AccessKeyId: 'AKIDDECORATED',
      SecretAccessKey: 'decorated-secret',
      Token: 'decorated-session-token',
      Expiration: '2025-01-01T01:00:00.000Z',
    })
  })

  it('serves the current credentials on every request', async () => {
    getCredentials.mockResolvedValueOnce({
      accessKeyId: 'AKIDNEXT',
      secretAccessKey: 'next-secret',
      sessionToken: 'next-session-token',
      expiration: new Date('2025-01-01T02:00:00Z'),
    })

    const first = JSON.parse((await get(info.url, { Authorization: token })).body)
    const second = JSON.parse((await get(info.url, { Authorization: token })).body)

    expect(first.AccessKeyId).toBe('AKIDNEXT')
    expect(second.AccessKeyId).toBe('AKIDDECORATED')
    expect(getCredentials).toHaveBeenCalledTimes(2)
  })

  it('fills in a short expiration when the credentials have none', async () => {
    getCredentials.mockResolvedValueOnce({ accessKeyId: 'AKID', secretAccessKey: 'secret' })

    const body = JSON.parse((await get(info.url, { Authorization: token })).body)

    expect(body.Token).toBe('')
    expect(Date.parse(body.Expiration) - Date.now()).toBeLessThanOrEqual(4 * 60 * 1000)
  })

  it('requires the authorization token', async () => {
    const missing = await get(info.url)
    const wrong = await get(info.url, { Authorization: 'f'.repeat(64) })
    const truncated = await get(info.url, { Authorization: token.slice(1) })

    expect([missing.status, wrong.status, truncated.status]).toEqual([401, 401, 401])
    expect(missing.body).not.toContain('AKID')
    expect(getCredentials).not.toHaveBeenCalled()
  })

  it('returns 404 for other paths and methods', async () => {
    const otherPath = await get(info.url.replace(CREDENTIALS_ENDPOINT_PATH, '/other'), { Authorization: token })
    const otherMethod = await get(info.url, { Authorization: token }, 'POST')

    expect([otherPath.status, otherMethod.status]).toEqual([404, 404])
  })

  it('returns 500 without details when credentials are unavailable', async () => {
    getCredentials.mockRejectedValueOnce(new Error('secret details'))

    const response = await get(info.url, { Authorization: token })

    expect(response.status).toBe(500)
    expect(JSON.parse(response.body)).toEqual({
      Code: 'CredentialsUnavailable',
      Message: 'workload identity credentials are unavailable',
    })
  })

  it('logs the kind, status code and error type of a failure, never its message or cause', async () => {
    const warn = vi.fn<(message: string) => void>()
    const logged = new CredentialsEndpoint(getCredentials, { warn })
    const loggedInfo = await logged.start()
    try {
      getCredentials.mockRejectedValueOnce(
        new WorkloadIdentityCredentialsError('encrypted-context-value', 'accessDenied', {
          statusCode: 403,
          errorType: 'AccessDeniedException',
          cause: new Error('session-token-value'),
        })
      )

      const response = await get(loggedInfo.url, { Authorization: readFileSync(loggedInfo.tokenFile, 'utf8') })

      expect(response.status).toBe(500)
      expect(warn).toHaveBeenCalledWith(
        'kind=<accessDenied>, status_code=<403>, error_type=<AccessDeniedException> | failed to serve workload identity credentials'
      )
      const messages = warn.mock.calls.flat().join(' ')
      expect(messages).not.toContain('encrypted-context-value')
      expect(messages).not.toContain('session-token-value')
    } finally {
      await logged.stop()
    }
  })

  it('logs only the error name of other failures', async () => {
    const warn = vi.fn<(message: string) => void>()
    const logged = new CredentialsEndpoint(getCredentials, { warn })
    const loggedInfo = await logged.start()
    try {
      getCredentials.mockRejectedValueOnce(new TypeError('secret details'))

      await get(loggedInfo.url, { Authorization: readFileSync(loggedInfo.tokenFile, 'utf8') })

      expect(warn).toHaveBeenCalledWith(
        'kind=<unknown>, error=<TypeError> | failed to serve workload identity credentials'
      )
    } finally {
      await logged.stop()
    }
  })

  it('does not crash the process on later server errors', async () => {
    const server = (endpoint as unknown as { _server: Server })._server

    expect(() => server.emit('error', new Error('socket failure'))).not.toThrow()
    expect((await get(info.url, { Authorization: token })).status).toBe(200)
  })

  it('removes the token file when stopped', async () => {
    await endpoint.stop()

    expect(existsSync(info.tokenFile)).toBe(false)
    await expect(get(info.url, { Authorization: token })).rejects.toThrow()
  })

  it('cannot be started twice', async () => {
    await expect(endpoint.start()).rejects.toThrow('already started')
  })
})

describe('readOsEntropy', () => {
  it('returns the requested number of random bytes', () => {
    const first = readOsEntropy(32)
    const second = readOsEntropy(32)

    expect(first).toHaveLength(32)
    expect(first.equals(second)).toBe(false)
  })
})
