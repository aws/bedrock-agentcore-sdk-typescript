/**
 * Local end-to-end tests for workload identity credentials.
 *
 * Runs BedrockAgentCoreApp in-process against a fake instance metadata service and a fake
 * AgentCore data plane, and resolves credentials through the AWS SDK default provider chain.
 * The data plane endpoint must be an HTTPS AWS URL, so requests to it are routed to the fake
 * data plane by a fetch wrapper.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest'
import { createServer } from 'http'
import { join } from 'path'
import { tmpdir } from 'os'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
import type { IncomingMessage, Server, ServerResponse } from 'http'
import type { AddressInfo } from 'net'
import type { AwsCredentialIdentity } from '@aws-sdk/types'
import { BedrockAgentCoreApp } from '../../runtime/app.js'
import { fromWorkloadIdentity } from '../index.js'
import {
  resetWorkloadIdentityActivation,
  startWorkloadIdentityCredentialsEndpoint,
} from '../workload-identity-activation.js'
import { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore'
import { setSharedWorkloadIdentityCredentials } from '../iam-credentials.js'
import { resetWorkloadIdentityContext } from '../workload-identity-context.js'
import { ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER } from '../../runtime/constants.js'
import { GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH } from '../iam-credentials-client.js'

const SESSION_HEADER = 'x-amzn-bedrock-agentcore-runtime-session-id'
const DATA_PLANE_ENDPOINT = 'https://bedrock-agentcore.us-west-2.amazonaws.com'

const ISOLATED_ENV = {
  AWS_EXECUTION_ENV: 'AWS_BedrockAgentCore_Runtime',
  AWS_REGION: 'us-west-2',
  AWS_SHARED_CREDENTIALS_FILE: join(tmpdir(), 'nonexistent-aws-credentials'),
  AWS_CONFIG_FILE: join(tmpdir(), 'nonexistent-aws-config'),
}
const CLEARED_ENV = [
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'AWS_PROFILE',
  'AWS_WEB_IDENTITY_TOKEN_FILE',
  'AWS_ROLE_ARN',
  'AWS_EC2_METADATA_DISABLED',
  'AWS_CONTAINER_CREDENTIALS_FULL_URI',
  'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN',
  'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE',
]

interface DataPlaneCall {
  host: string | undefined
  authorization: string | undefined
  mode: Record<string, Record<string, string>>
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of request) {
    chunks.push(chunk as Buffer)
  }
  return Buffer.concat(chunks).toString()
}

function sendJson(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(JSON.stringify(body))
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

describe('workload identity credentials (local)', () => {
  let savedEnv: Record<string, string | undefined>
  let imds: Server
  let dataPlane: Server
  let dataPlaneCalls: DataPlaneCall[]
  let dataPlaneBehavior: (call: DataPlaneCall, response: ServerResponse) => void
  let redirectTarget: () => void = (): void => {}
  let dataPlaneUrl: string
  let imdsAccessKeyId: string
  let app: BedrockAgentCoreApp
  let fastify: any

  beforeAll(async () => {
    imds = createServer((request, response) => {
      if (request.method === 'PUT' && request.url === '/latest/api/token') {
        response.end('imds-token')
        return
      }
      if (request.headers['x-aws-ec2-metadata-token'] !== 'imds-token') {
        response.writeHead(401).end()
        return
      }
      if (request.url === '/latest/meta-data/iam/security-credentials/') {
        response.end('ExecutionRole')
        return
      }
      if (request.url === '/latest/meta-data/iam/security-credentials/ExecutionRole') {
        sendJson(response, 200, {
          Code: 'Success',
          AccessKeyId: imdsAccessKeyId,
          SecretAccessKey: 'base-secret',
          Token: 'base-session-token',
          Expiration: new Date(Date.now() + 6 * 60 * 60 * 1000).toISOString(),
        })
        return
      }
      response.writeHead(404).end()
    })

    dataPlane = createServer((request, response) => {
      void (async (): Promise<void> => {
        if (request.url === '/redirect-target') {
          redirectTarget()
          sendJson(response, 500, {})
          return
        }
        if (request.method !== 'POST' || request.url !== GET_IAM_WORKLOAD_IDENTITY_CREDENTIALS_PATH) {
          sendJson(response, 404, { __type: 'UnknownOperationException' })
          return
        }
        const call = {
          host: request.headers['x-forwarded-host'] as string | undefined,
          authorization: request.headers.authorization,
          mode: JSON.parse(await readBody(request)).mode,
        }
        dataPlaneCalls.push(call)
        dataPlaneBehavior(call, response)
      })()
    })

    const imdsUrl = await listen(imds)
    dataPlaneUrl = await listen(dataPlane)
    savedEnv = Object.fromEntries(
      [
        ...Object.keys(ISOLATED_ENV),
        ...CLEARED_ENV,
        'AWS_EC2_METADATA_SERVICE_ENDPOINT',
        'BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT',
      ].map((name) => [name, process.env[name]])
    )
    Object.assign(process.env, ISOLATED_ENV, { AWS_EC2_METADATA_SERVICE_ENDPOINT: imdsUrl })
    delete process.env.BEDROCK_AGENTCORE_DATA_PLANE_ENDPOINT

    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', (input: string | URL, init?: Parameters<typeof globalThis.fetch>[1]) => {
      const url = new URL(String(input))
      if (url.origin !== DATA_PLANE_ENDPOINT) {
        return realFetch(input, init)
      }
      const headers = { ...(init?.headers as Record<string, string>), 'x-forwarded-host': url.host }
      return realFetch(new URL(`${url.pathname}${url.search}`, dataPlaneUrl), { ...init, headers })
    })

    app = new BedrockAgentCoreApp({
      invocationHandler: {
        process: async () => {
          // A client created inside the handler resolves credentials through the default chain
          const credentials = await fromNodeProviderChain()()
          return { accessKeyId: credentials.accessKeyId }
        },
      },
      config: { logging: { enabled: false } },
    })
    fastify = app['_app']
    await app['_registerPlugins']()
    app['_setupMainRoutes'](8080)
    await fastify.ready()
  })

  afterAll(async () => {
    vi.unstubAllGlobals()
    await fastify.close()
    await new Promise((resolve) => imds.close(resolve))
    await new Promise((resolve) => dataPlane.close(resolve))
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name]
      } else {
        process.env[name] = value
      }
    }
  })

  beforeEach(() => {
    for (const name of CLEARED_ENV) {
      delete process.env[name]
    }
    dataPlaneCalls = []
    imdsAccessKeyId = 'AKIDBASE'
    let counter = 0
    dataPlaneBehavior = (_call, response): void => {
      counter++
      sendJson(response, 200, {
        credentials: {
          accessKeyId: `AKIDDECORATED${counter}`,
          secretAccessKey: `decorated-secret-${counter}`,
          sessionToken: `decorated-session-token-${counter}`,
          expiration: Math.floor(Date.now() / 1000) + 3600,
        },
        assumedRoleArn: 'arn:aws:sts::123456789012:assumed-role/ExecutionRole/session',
        refreshToken: `refresh-token-${counter}`,
        refreshTokenExpiration: Math.floor(Date.now() / 1000) + 12 * 3600,
      })
    }
  })

  afterEach(async () => {
    await resetWorkloadIdentityActivation()
    setSharedWorkloadIdentityCredentials(undefined)
    resetWorkloadIdentityContext()
  })

  async function invoke(sessionId: string, encryptedContext?: string): Promise<{ status: number; body: any }> {
    const headers: Record<string, string> = { [SESSION_HEADER]: sessionId, 'content-type': 'application/json' }
    if (encryptedContext) {
      headers[ENCRYPTED_WORKLOAD_IDENTITY_CONTEXT_HEADER] = encryptedContext
    }
    const response = await fastify.inject({ method: 'POST', url: '/invocations', headers, payload: {} })
    return { status: response.statusCode, body: response.json() }
  }

  it('keeps base credentials when requests carry no workload identity context', async () => {
    const response = await invoke('session-a')

    expect(response.body).toEqual({ accessKeyId: 'AKIDBASE' })
    expect(process.env.AWS_CONTAINER_CREDENTIALS_FULL_URI).toBeUndefined()
    expect(dataPlaneCalls).toHaveLength(0)
  })

  it('serves decorated credentials to the default provider chain once a context arrives', async () => {
    const response = await invoke('session-a', 'encrypted-context-1')

    expect(response.body).toEqual({ accessKeyId: 'AKIDDECORATED1' })
    expect(dataPlaneCalls).toHaveLength(1)
    expect(dataPlaneCalls[0]!.host).toBe(new URL(DATA_PLANE_ENDPOINT).host)
    expect(dataPlaneCalls[0]!.mode).toEqual({ issue: { encryptedContext: 'encrypted-context-1' } })
    expect(dataPlaneCalls[0]!.authorization).toMatch(/Credential=AKIDBASE\/\d{8}\/us-west-2\/bedrock-agentcore\//)
  })

  it('shares one set of credentials between the endpoint and the exported provider', async () => {
    await invoke('session-a', 'encrypted-context-1')
    const fromProvider: AwsCredentialIdentity = await fromWorkloadIdentity()()
    const fromChain = await fromNodeProviderChain()()

    expect(fromProvider.accessKeyId).toBe('AKIDDECORATED1')
    expect(fromChain.accessKeyId).toBe('AKIDDECORATED1')
    expect(dataPlaneCalls).toHaveLength(1)
  })

  it('switches a startup default chain client within one call when the endpoint starts with the app', async () => {
    await startWorkloadIdentityCredentialsEndpoint()
    const client = new BedrockAgentCoreClient({ region: 'us-west-2' })

    const atStartup = await client.config.credentials()
    expect(atStartup.accessKeyId).toBe('AKIDBASE')
    expect(atStartup.expiration!.getTime() - Date.now()).toBeLessThanOrEqual(4 * 60 * 1000)

    await invoke('session-a', 'encrypted-context-1')

    // The first call may still use the cached base credentials while the SDK refreshes them
    const first = await client.config.credentials()
    expect(['AKIDBASE', 'AKIDDECORATED1']).toContain(first.accessKeyId)
    await new Promise((resolve) => globalThis.setTimeout(resolve, 50))
    const second = await client.config.credentials()
    expect(second.accessKeyId).toBe('AKIDDECORATED1')
  })

  it('switches a startup client using fromWorkloadIdentity on a custom server, unlike a default chain client', async () => {
    const startupChain = fromNodeProviderChain()
    const startupProvider = fromWorkloadIdentity()
    expect((await startupChain()).accessKeyId).toBe('AKIDBASE')
    expect((await startupProvider()).accessKeyId).toBe('AKIDBASE')

    await invoke('session-a', 'encrypted-context-1')

    // The default chain keeps the credentials it resolved at startup until they near expiry
    expect((await startupChain()).accessKeyId).toBe('AKIDBASE')
    expect((await startupProvider()).accessKeyId).toBe('AKIDDECORATED1')
  })

  it('uses the base credentials of the restored environment after a restore from a snapshot', async () => {
    // The endpoint starts while the snapshot is built and serves that environment's base credentials
    await startWorkloadIdentityCredentialsEndpoint()
    expect((await fromNodeProviderChain()()).accessKeyId).toBe('AKIDBASE')

    // After the restore, the instance metadata service returns the new environment's credentials
    imdsAccessKeyId = 'AKIDRESTORED'
    const control = await invoke('session-control')
    expect(control.body).toEqual({ accessKeyId: 'AKIDRESTORED' })

    const decorated = await invoke('session-restored', 'encrypted-context-1')
    expect(decorated.body).toEqual({ accessKeyId: 'AKIDDECORATED1' })
    expect(dataPlaneCalls).toHaveLength(1)
    expect(dataPlaneCalls[0]!.authorization).toMatch(/Credential=AKIDRESTORED\//)
  })

  it('re-decorates for a new session but not for new requests of the same session', async () => {
    await invoke('session-a', 'encrypted-context-1')
    await invoke('session-a', 'encrypted-context-2')
    const response = await invoke('session-b', 'encrypted-context-3')

    expect(response.body).toEqual({ accessKeyId: 'AKIDDECORATED2' })
    expect(dataPlaneCalls.map((call) => call.mode)).toEqual([
      { issue: { encryptedContext: 'encrypted-context-1' } },
      { issue: { encryptedContext: 'encrypted-context-3' } },
    ])
  })

  it('fails closed instead of serving base credentials when decoration is denied', { timeout: 20000 }, async () => {
    dataPlaneBehavior = (_call, response): void => sendJson(response, 403, { __type: 'AccessDeniedException' })

    const response = await invoke('session-a', 'encrypted-context-1')

    expect(response.status).toBe(500)
    await expect(fromWorkloadIdentity()()).rejects.toMatchObject({ kind: 'accessDenied' })
  })

  it('fails closed without following a redirect from the data plane', { timeout: 20000 }, async () => {
    let redirectTargetHit = false
    redirectTarget = (): void => {
      redirectTargetHit = true
    }
    dataPlaneBehavior = (_call, response): void => {
      response.writeHead(307, { location: `${dataPlaneUrl}/redirect-target` })
      response.end()
    }

    const response = await invoke('session-a', 'encrypted-context-1')

    expect(response.status).toBe(500)
    expect(dataPlaneCalls.length).toBeGreaterThan(0)
    expect(redirectTargetHit).toBe(false)
    await expect(fromWorkloadIdentity()()).rejects.toMatchObject({ kind: 'failed' })
  })

  it('falls back to base credentials when the operation is not supported', async () => {
    dataPlaneBehavior = (_call, response): void =>
      sendJson(response, 400, {}, { 'x-amzn-errortype': 'UnknownOperationException' })

    const response = await invoke('session-a', 'encrypted-context-1')

    expect(response.body).toEqual({ accessKeyId: 'AKIDBASE' })
  })
})
