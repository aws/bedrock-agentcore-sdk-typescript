/**
 * Local credentials endpoint serving workload identity credentials in the container
 * credentials format, so that AWS SDKs using their default provider chain pick them up
 * through `AWS_CONTAINER_CREDENTIALS_FULL_URI` without code changes.
 */

import { Buffer } from 'buffer'
import { createServer } from 'http'
import { closeSync, chmodSync, mkdtempSync, openSync, readSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { timingSafeEqual } from 'crypto'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import type { AwsCredentialIdentity } from '@aws-sdk/types'
import { describeCredentialsError } from './iam-credentials-client.js'
import type { WorkloadIdentityLogger } from './workload-identity-context.js'

/**
 * Environment variables used by AWS SDKs to locate container credentials.
 */
export const CONTAINER_CREDENTIALS_ENV_VARS = [
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
] as const

/**
 * Request path served by the endpoint.
 */
export const CREDENTIALS_ENDPOINT_PATH = '/credentials'

const LOOPBACK_HOST = '127.0.0.1'
const TOKEN_BYTES = 32
const FALLBACK_EXPIRATION_MS = 4 * 60 * 1000

/**
 * Address and authorization token file of a running endpoint.
 */
export interface CredentialsEndpointInfo {
  /**
   * Full URL of the credentials endpoint.
   */
  url: string
  /**
   * Path of the file holding the authorization token.
   */
  tokenFile: string
}

/**
 * HTTP server bound to the loopback interface on a random port, requiring an authorization
 * token for every request.
 */
export class CredentialsEndpoint {
  private readonly _getCredentials: () => Promise<AwsCredentialIdentity>
  private readonly _logger: WorkloadIdentityLogger | undefined
  private _server: Server | undefined
  private _token: Buffer | undefined
  private _tokenDir: string | undefined

  /**
   * Creates a new CredentialsEndpoint.
   *
   * @param getCredentials - Source of the credentials to serve
   * @param logger - Optional logger for failures to obtain credentials
   */
  constructor(getCredentials: () => Promise<AwsCredentialIdentity>, logger?: WorkloadIdentityLogger) {
    this._getCredentials = getCredentials
    this._logger = logger
  }

  /**
   * Starts the endpoint and writes its authorization token to a private file.
   *
   * @returns The endpoint URL and token file path
   */
  async start(): Promise<CredentialsEndpointInfo> {
    if (this._server) {
      throw new Error('Credentials endpoint is already started')
    }
    this._token = Buffer.from(readOsEntropy(TOKEN_BYTES).toString('hex'))
    this._tokenDir = mkdtempSync(join(tmpdir(), 'agentcore-credentials-'))
    chmodSync(this._tokenDir, 0o700)
    const tokenFile = join(this._tokenDir, 'token')
    writeFileSync(tokenFile, this._token, { mode: 0o600 })
    chmodSync(tokenFile, 0o600)

    const server = createServer((request, response) => {
      void this._handle(request, response)
    })
    server.keepAliveTimeout = 1000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, LOOPBACK_HOST, () => {
        server.off('error', reject)
        // Later server errors must never crash the process
        server.on('error', () => {})
        resolve()
      })
    })
    // The endpoint must never keep the process alive on its own
    server.unref()
    this._server = server

    const { port } = server.address() as AddressInfo
    return { url: `http://${LOOPBACK_HOST}:${port}${CREDENTIALS_ENDPOINT_PATH}`, tokenFile }
  }

  /**
   * Stops the endpoint and removes its token file.
   */
  async stop(): Promise<void> {
    const server = this._server
    this._server = undefined
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    if (this._tokenDir) {
      rmSync(this._tokenDir, { recursive: true, force: true })
      this._tokenDir = undefined
    }
  }

  private async _handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      send(response, 403, { Code: 'Forbidden', Message: 'only loopback clients are allowed' })
      return
    }
    if (request.method !== 'GET' || request.url?.split('?')[0] !== CREDENTIALS_ENDPOINT_PATH) {
      send(response, 404, { Code: 'NotFound', Message: 'not found' })
      return
    }
    if (!this._isAuthorized(request.headers.authorization)) {
      send(response, 401, { Code: 'Unauthorized', Message: 'missing or invalid authorization token' })
      return
    }
    try {
      const credentials = await this._getCredentials()
      send(response, 200, {
        AccessKeyId: credentials.accessKeyId,
        SecretAccessKey: credentials.secretAccessKey,
        Token: credentials.sessionToken ?? '',
        Expiration: (credentials.expiration ?? new Date(Date.now() + FALLBACK_EXPIRATION_MS)).toISOString(),
      })
    } catch (error) {
      // Callers only see a generic 500: the reason is logged, without the context or credentials
      this._logger?.warn(`${describeCredentialsError(error)} | failed to serve workload identity credentials`)
      send(response, 500, { Code: 'CredentialsUnavailable', Message: 'workload identity credentials are unavailable' })
    }
  }

  private _isAuthorized(header: string | undefined): boolean {
    const token = this._token
    if (!token || !header) {
      return false
    }
    const provided = Buffer.from(header)
    return provided.length === token.length && timingSafeEqual(provided, token)
  }
}

/**
 * Reads random bytes directly from the operating system.
 *
 * `/dev/urandom` is used instead of `crypto.randomBytes` so that values come from the kernel
 * generator rather than from userspace generator state.
 *
 * @param size - Number of bytes
 * @returns The random bytes
 */
export function readOsEntropy(size: number): Buffer {
  const buffer = Buffer.alloc(size)
  const fd = openSync('/dev/urandom', 'r')
  try {
    let offset = 0
    while (offset < size) {
      const read = readSync(fd, buffer, offset, size - offset, null)
      if (read <= 0) {
        throw new Error('Short read from /dev/urandom')
      }
      offset += read
    }
  } finally {
    closeSync(fd)
  }
  return buffer
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (!address) {
    return false
  }
  return address === '::1' || address.startsWith('127.') || address.startsWith('::ffff:127.')
}

function send(response: ServerResponse, statusCode: number, body: Record<string, string>): void {
  const data = JSON.stringify(body)
  response.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(data),
    'Cache-Control': 'no-store',
  })
  response.end(data)
}
