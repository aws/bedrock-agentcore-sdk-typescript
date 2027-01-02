import { describe, it, expect, vi, beforeEach } from 'vitest'
import { Readable } from 'stream'
import { z } from 'zod'
import type { InvocationHandler, WebSocketHandler } from '../types.js'
import { BedrockAgentCoreApp } from '../app.js'
import { getContext } from '../context.js'
import { getEncryptedWorkloadIdentityContext } from '../workload-identity-store.js'
import {
  captureWorkloadIdentityContext,
  startWorkloadIdentityCredentialsEndpoint,
} from '../../identity/workload-identity-activation.js'

// Mock fastify module
vi.mock('fastify', () => {
  const mockFastify = vi.fn(() => {
    return {
      get: vi.fn(),
      post: vi.fn(),
      route: vi.fn(),
      addHook: vi.fn(),
      close: vi.fn(async () => {}),
      register: vi.fn(async () => {}),
      ready: vi.fn(async () => {}),
      listen: vi.fn(async () => {}),
      addContentTypeParser: vi.fn(), // Add content type parser method
      log: {
        error: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
      },
    }
  })
  return { default: mockFastify }
})

// Mock @fastify/sse
vi.mock('@fastify/sse', () => {
  return vi.fn()
})

// Mock @fastify/websocket
vi.mock('@fastify/websocket', () => {
  return vi.fn()
})

// Mock workload identity activation
vi.mock('../../identity/workload-identity-activation.js', () => ({
  captureWorkloadIdentityContext: vi.fn(async () => {}),
  startWorkloadIdentityCredentialsEndpoint: vi.fn(async () => {}),
}))

function expectHidden(context: object, value: string): void {
  // Customers must not see the encrypted workload identity context on the context they receive
  expect(Reflect.ownKeys(context)).not.toContain('encryptedWorkloadIdentityContext')
  expect(JSON.stringify(context)).not.toContain(value)
  expect(Object.values(context).flatMap((v) => (v && typeof v === 'object' ? Object.values(v) : [v]))).not.toContain(
    value
  )
}

describe('BedrockAgentCoreApp', () => {
  let Fastify: any

  beforeEach(async () => {
    vi.resetModules()
    vi.clearAllMocks()
    Fastify = (await import('fastify')).default
  })

  describe('constructor', () => {
    it('creates instance with handler', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      expect(app).toBeDefined()
    })

    it('creates instance with synchronous handler', () => {
      const handler: InvocationHandler = (_request, _context) => 'sync response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      expect(app).toBeDefined()
    })

    it('creates instance with websocket handler', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const websocketHandler: WebSocketHandler = async (_socket, _context) => {}
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler }, websocketHandler })
      expect(app).toBeDefined()
    })

    it('creates instance with handler and logging config', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        config: {
          logging: { enabled: true, options: { level: 'debug' } },
        },
      })
      expect(app).toBeDefined()
    })

    it('initializes Fastify app', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      expect(Fastify).toHaveBeenCalled()
    })

    it('configures logger with default settings when no config provided', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      expect(Fastify).toHaveBeenCalledWith({
        logger: true,
        disableRequestLogging: expect.any(Function),
      })
    })

    it('configures logger with custom level', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        config: {
          logging: { enabled: true, options: { level: 'debug' } },
        },
      })
      expect(Fastify).toHaveBeenCalledWith({
        logger: { level: 'debug' },
        disableRequestLogging: expect.any(Function),
      })
    })

    it('disables logger when logging is disabled', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        config: {
          logging: { enabled: false },
        },
      })
      expect(Fastify).toHaveBeenCalledWith({
        logger: false,
        disableRequestLogging: expect.any(Function),
      })
    })

    it('uses info level as default when level not specified', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        config: {
          logging: { enabled: true },
        },
      })
      expect(Fastify).toHaveBeenCalledWith({
        logger: { level: 'info' },
        disableRequestLogging: expect.any(Function),
      })
    })

    it('throws error when handler passed as bare function', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'

      expect(() => {
        new BedrockAgentCoreApp(handler as any)
      }).toThrow('BedrockAgentCoreApp constructor requires an object with a handler property')
    })

    it('throws error when params is null', () => {
      expect(() => {
        new BedrockAgentCoreApp(null as any)
      }).toThrow('BedrockAgentCoreApp constructor requires an object with a handler property')
    })

    it('throws error when handler property is missing', () => {
      expect(() => {
        new BedrockAgentCoreApp({} as any)
      }).toThrow('BedrockAgentCoreApp constructor requires an object with a handler property')
    })
  })

  describe('run', () => {
    it('defaults to port 8080 and host 0.0.0.0', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app.run()

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 8080, host: '0.0.0.0' })
      })
    })

    it('accepts port option', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app.run({ port: 9090 })

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 9090, host: '0.0.0.0' })
      })
    })

    it('accepts host option', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app.run({ host: '127.0.0.1' })

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 8080, host: '127.0.0.1' })
      })
    })

    it('starts the workload identity credentials endpoint before listening', async () => {
      const calls: string[] = []
      vi.mocked(startWorkloadIdentityCredentialsEndpoint).mockImplementationOnce(async () => {
        calls.push('endpoint')
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: vi.fn() } })
      const mockApp = app['_app'] as any
      mockApp.listen.mockImplementationOnce(async () => {
        calls.push('listen')
      })

      app.run()

      await vi.waitFor(() => expect(calls).toEqual(['endpoint', 'listen']))
      expect(startWorkloadIdentityCredentialsEndpoint).toHaveBeenCalledWith(mockApp.log)
    })

    it('accepts both port and host options', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app.run({ port: 4000, host: '127.0.0.1' })

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 4000, host: '127.0.0.1' })
      })
    })
  })

  describe('routes setup', () => {
    it('registers GET /ping route', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      expect(mockApp.get).toHaveBeenCalledWith('/ping', expect.any(Function))
    })

    it('registers POST /invocations route', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      expect(mockApp.post).toHaveBeenCalledWith('/invocations', { sse: true }, expect.any(Function))
    })

    it('registers GET /ws route when websocket handler provided', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const websocketHandler: WebSocketHandler = async (_socket, _context) => {}
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler }, websocketHandler })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      expect(mockApp.get).toHaveBeenCalledWith('/ws', { websocket: true }, expect.any(Function))
    })

    it('does not register GET /ws route when no websocket handler', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const wsCall = mockApp.get.mock.calls.find((call: any[]) => call[0] === '/ws')
      expect(wsCall).toBeUndefined()
    })
  })

  describe('warmup hook', () => {
    const handler: InvocationHandler = async (_request, _context) => 'test response'
    const memory = async (): Promise<void> => {}

    const routeCall = (server: any, url: string): any[] | undefined =>
      server.route.mock.calls.find((call: any[]) => call[0].url === url)

    it('registers no hook route without warmupHook', () => {
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      expect(mockApp.route).not.toHaveBeenCalled()
    })

    it('registers a hook without a port on the main server', () => {
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        warmupHook: { path: '/warmup', handlers: { memory } },
      })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      expect(mockApp.route).toHaveBeenCalledWith({ method: 'POST', url: '/warmup', handler: expect.any(Function) })
      expect(mockApp.get).toHaveBeenCalledWith('/ping', expect.any(Function))
    })

    it('allows POST /ping and POST /ws', () => {
      const websocketHandler: WebSocketHandler = async (_socket, _context) => {}
      for (const path of ['/ping', '/ws']) {
        expect(
          () =>
            new BedrockAgentCoreApp({
              invocationHandler: { process: handler },
              websocketHandler,
              warmupHook: { path, handlers: {} },
            })
        ).not.toThrow()
      }
    })

    it('throws in the constructor for a POST /invocations hook', () => {
      expect(
        () =>
          new BedrockAgentCoreApp({
            invocationHandler: { process: handler },
            warmupHook: { path: '/invocations', handlers: {} },
          })
      ).toThrow('warmupHook POST /invocations conflicts with a route already served on its port; pick another path')
    })

    it('throws in the constructor for a misspelled handler key', () => {
      expect(
        () =>
          new BedrockAgentCoreApp({
            invocationHandler: { process: handler },
            warmupHook: { path: '/warmup', handlers: { memroy: memory } as any },
          })
      ).toThrow('warmupHook.handlers has an unknown key "memroy"; expected memory or disk')
    })

    it('throws in the constructor for an invalid path', () => {
      expect(
        () =>
          new BedrockAgentCoreApp({
            invocationHandler: { process: handler },
            warmupHook: { path: 'warmup', handlers: {} },
          })
      ).toThrow("warmupHook.path must start with '/'")
    })

    it('starts a separate server for a hook port, before the main server listens', async () => {
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        warmupHook: { path: '/warmup', port: 9000, handlers: { memory } },
      })
      const mockApp = app['_app'] as any

      app.run({ port: 8080, host: '0.0.0.0' })

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 8080, host: '0.0.0.0' })
      })
      expect(Fastify).toHaveBeenCalledTimes(2)
      expect(Fastify).toHaveBeenLastCalledWith({ loggerInstance: mockApp.log, disableRequestLogging: false })
      const hookServer = Fastify.mock.results[1].value
      expect(routeCall(hookServer, '/warmup')).toBeDefined()
      expect(routeCall(mockApp, '/warmup')).toBeUndefined()
      expect(hookServer.listen).toHaveBeenCalledWith({ port: 9000, host: '0.0.0.0' }) // the serving host, so a container's published port reaches it
      expect(hookServer.listen.mock.invocationCallOrder[0]).toBeLessThan(mockApp.listen.mock.invocationCallOrder[0])

      // The hook server closes with the main server
      expect(mockApp.addHook).toHaveBeenCalledWith('onClose', expect.any(Function))
      await mockApp.addHook.mock.calls[0][1]()
      expect(hookServer.close).toHaveBeenCalledOnce()
    })

    it('registers a hook on the main server when its port is the serving port', async () => {
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        warmupHook: { path: '/warmup', port: 8080, handlers: { memory } },
      })
      const mockApp = app['_app'] as any

      app.run()

      await vi.waitFor(() => {
        expect(mockApp.listen).toHaveBeenCalledWith({ port: 8080, host: '0.0.0.0' })
      })
      expect(routeCall(mockApp, '/warmup')).toBeDefined()
      expect(Fastify).toHaveBeenCalledOnce()
    })

    it('fails in run() for a hook on the serving port that conflicts with a main route', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
      try {
        const app = new BedrockAgentCoreApp({
          invocationHandler: { process: handler },
          warmupHook: { path: '/invocations', port: 9090, handlers: {} },
        })
        const mockApp = app['_app'] as any

        app.run({ port: 9090 })

        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(1)
        })
        expect(mockApp.log.error).toHaveBeenCalledWith(
          expect.objectContaining({
            message:
              'warmupHook POST /invocations conflicts with a route already served on its port; pick another path',
          })
        )
        expect(mockApp.listen).not.toHaveBeenCalled()
      } finally {
        exitSpy.mockRestore()
      }
    })

    it('exits without listening on the main port when the hook port is in use', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
      try {
        const app = new BedrockAgentCoreApp({
          invocationHandler: { process: handler },
          warmupHook: { path: '/warmup', port: 9000, handlers: { memory } },
        })
        const mockApp = app['_app'] as any
        const inUse = Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0:9000'), {
          code: 'EADDRINUSE',
        })
        const createServer = Fastify.getMockImplementation()
        Fastify.mockImplementationOnce(() => ({ ...createServer(), listen: vi.fn(async () => Promise.reject(inUse)) }))

        app.run()

        await vi.waitFor(() => {
          expect(exitSpy).toHaveBeenCalledWith(1)
        })
        expect(mockApp.log.error).toHaveBeenCalledWith(inUse)
        expect(mockApp.listen).not.toHaveBeenCalled()
      } finally {
        exitSpy.mockRestore()
      }
    })
  })

  describe('health check handler', () => {
    it('defaults returns correct response format', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const getCall = mockApp.get.mock.calls.find((call: any[]) => call[0] === '/ping')
      const pingHandler = getCall[1]
      const mockReq = {}
      const mockReply = { send: vi.fn() }
      await pingHandler(mockReq, mockReply)
      expect(mockReply.send).toHaveBeenCalledWith({
        status: expect.stringMatching(/^(Healthy|HealthyBusy)$/),
        time_of_last_update: expect.any(Number),
      })
    })

    async function ping(app: BedrockAgentCoreApp): Promise<unknown> {
      app['_setupMainRoutes'](8080)
      const getCall = (app['_app'] as any).get.mock.calls.find((call: any[]) => call[0] === '/ping')
      const mockReply = { send: vi.fn() }
      await getCall[1]({}, mockReply)
      return mockReply.send.mock.calls[0]![0].status
    }

    it('reports the status an async custom handler resolves to', async () => {
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: async () => 'test response' },
        pingHandler: async () => 'HealthyBusy' as const,
      })

      expect(await ping(app)).toBe('HealthyBusy')
    })

    it.each([
      ['rejects', async (): Promise<never> => Promise.reject(new Error('database unreachable'))],
      [
        'throws',
        (): never => {
          throw new Error('database unreachable')
        },
      ],
    ])('falls back to automatic status when the custom handler %s', async (_name, pingHandler) => {
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: async () => 'test response' }, pingHandler })
      app.addAsyncTask('test-task')

      expect(await ping(app)).toBe('HealthyBusy')
      expect(app['_app'].log.warn).toHaveBeenCalledWith('Custom ping handler failed, falling back to automatic')
    })
  })

  describe('invocations handler', () => {
    it('invokes handler with request and context', async () => {
      const mockHandler = vi.fn(async (_request, _context) => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: { test: 'data' },
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          'content-type': 'application/json',
        },
        log: {
          info: vi.fn(),
          error: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler(mockReq, mockReply)
      expect(mockHandler).toHaveBeenCalledWith(
        { test: 'data' },
        {
          sessionId: 'session-123',
          headers: {},
          workloadAccessToken: undefined,
          requestId: expect.any(String),
          oauth2CallbackUrl: undefined,
          log: expect.any(Object),
        }
      )
    })

    it('returns JSON response from handler', async () => {
      const mockHandler = vi.fn(async () => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler(mockReq, mockReply)
      expect(mockReply.send).toHaveBeenCalledWith({ result: 'success' })
    })

    it('extracts workloadAccessToken from header when present', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ token: context.workloadAccessToken }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          workloadaccesstoken: 'workload-token-abc123',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler(mockReq, mockReply)
      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          workloadAccessToken: 'workload-token-abc123',
        })
      )
    })

    it('sets workloadAccessToken to undefined when header not present', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ hasToken: !!context.workloadAccessToken }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler(mockReq, mockReply)
      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          workloadAccessToken: undefined,
        })
      )
    })

    it('request missing Accept header, return 406', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { chunk: 1 }
        yield { chunk: 2 }
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      // No SSE support (reply.sse is undefined)
      const mockReply = {
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.status).toHaveBeenCalledWith(406)
      expect(mockReply.send).toHaveBeenCalledWith({
        error:
          'Streaming response requires Accept: text/event-stream header. Please include this header in your request to receive streaming data.',
      })
    })

    it('handles streaming response', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { data: 'chunk1' }
        yield { data: 'chunk2' }
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockSSE = {
        keepAlive: vi.fn(),
        onClose: vi.fn(),
        isConnected: true,
        send: vi.fn(),
        close: vi.fn(),
      }
      const mockReply = {
        sse: mockSSE,
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }
      await invocationHandler(mockReq, mockReply)
      expect(mockSSE.keepAlive).toHaveBeenCalled()
      expect(mockSSE.send).toHaveBeenCalledTimes(2)
      expect(mockSSE.send).toHaveBeenCalledWith({ data: 'chunk1' })
      expect(mockSSE.send).toHaveBeenCalledWith({ data: 'chunk2' })
    })

    it('sends correct SSE events for streaming response with data field', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { data: 'hello' }
        yield { data: { nested: true }, event: 'custom' }
        yield 'plain string'
      })

      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]

      const mockReq = {
        body: { message: 'test' },
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'stream-session' },
      }

      const sentEvents: any[] = []
      const mockSSE = {
        keepAlive: vi.fn(),
        onClose: vi.fn(),
        isConnected: true,
        send: vi.fn((event) => {
          sentEvents.push(event)
          return Promise.resolve()
        }),
        close: vi.fn(),
      }

      const mockReply = {
        sse: mockSSE,
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockSSE.keepAlive).toHaveBeenCalled()
      expect(mockSSE.send).toHaveBeenCalledTimes(3)

      // Objects with 'data' field pass through, strings pass through
      expect(sentEvents).toEqual([{ data: 'hello' }, { data: { nested: true }, event: 'custom' }, 'plain string'])

      expect(mockSSE.close).toHaveBeenCalled()
    })

    it('normalizes objects without data field by wrapping them', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { event: 'start', sessionId: 'abc' }
        yield { chunk: 1 }
        yield { event: 'end' }
      })

      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]

      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'stream-session' },
      }

      const sentEvents: any[] = []
      const mockSSE = {
        keepAlive: vi.fn(),
        onClose: vi.fn(),
        isConnected: true,
        send: vi.fn((event) => {
          sentEvents.push(event)
          return Promise.resolve()
        }),
        close: vi.fn(),
      }

      const mockReply = {
        sse: mockSSE,
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      // Objects without 'data' field are wrapped as { data: chunk }
      expect(sentEvents).toEqual([
        { data: { event: 'start', sessionId: 'abc' } },
        { data: { chunk: 1 } },
        { data: { event: 'end' } },
      ])

      expect(mockSSE.close).toHaveBeenCalled()
    })

    it('sends error via SSE when streaming handler throws and connection is active', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { data: 'first' }
        throw new Error('Handler exploded')
      })

      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]

      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }

      const sentEvents: any[] = []
      const mockSSE = {
        keepAlive: vi.fn(),
        isConnected: true,
        send: vi.fn((event) => {
          sentEvents.push(event)
          return Promise.resolve()
        }),
        close: vi.fn(),
      }

      const mockReply = {
        sse: mockSSE,
        raw: { headersSent: true },
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      // Error should be sent as SSE event, not as HTTP 500
      expect(sentEvents).toContainEqual({
        event: 'error',
        data: { error: 'Handler exploded' },
      })
      expect(mockSSE.close).toHaveBeenCalled()
      // Should NOT try to send HTTP error response
      expect(mockReply.status).not.toHaveBeenCalledWith(500)
    })

    it('sends HTTP 500 when handler throws before streaming starts', async () => {
      const mockHandler = vi.fn(async () => {
        throw new Error('Immediate failure')
      })

      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]

      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }

      const mockReply = {
        raw: { headersSent: false },
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.status).toHaveBeenCalledWith(500)
      expect(mockReply.send).toHaveBeenCalledWith({ error: 'Immediate failure' })
    })

    it('returns JSON for non-streaming response when SSE mode active with Accept: application/json', async () => {
      const mockHandler = vi.fn(async () => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          accept: 'text/event-stream, application/json',
        },
      }
      const mockSSE = { keepAlive: vi.fn(), isConnected: true, send: vi.fn(), close: vi.fn() }
      const mockReply = {
        sse: mockSSE,
        type: vi.fn().mockReturnThis(),
        send: vi.fn(),
        status: vi.fn().mockReturnThis(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.type).toHaveBeenCalledWith('application/json')
      expect(mockReply.send).toHaveBeenCalledWith({ result: 'success' })
    })

    it('returns text/plain for non-streaming response when SSE mode active with Accept: text/plain', async () => {
      const mockHandler = vi.fn(async () => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          accept: 'text/plain',
        },
      }
      const mockSSE = { keepAlive: vi.fn(), isConnected: true, send: vi.fn(), close: vi.fn() }
      const mockReply = {
        sse: mockSSE,
        type: vi.fn().mockReturnThis(),
        send: vi.fn(),
        status: vi.fn().mockReturnThis(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.type).toHaveBeenCalledWith('text/plain')
      expect(mockReply.send).toHaveBeenCalledWith('{"result":"success"}')
    })

    it('returns application/octet-stream for non-streaming response when SSE mode active', async () => {
      const mockHandler = vi.fn(async () => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          accept: 'application/octet-stream',
        },
      }
      const mockSSE = { keepAlive: vi.fn(), isConnected: true, send: vi.fn(), close: vi.fn() }
      const mockReply = {
        sse: mockSSE,
        type: vi.fn().mockReturnThis(),
        send: vi.fn(),
        status: vi.fn().mockReturnThis(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.type).toHaveBeenCalledWith('application/octet-stream')
      expect(mockReply.send).toHaveBeenCalledWith(Buffer.from('{"result":"success"}'))
    })

    it('defaults to JSON for non-streaming response when SSE mode active with unknown Accept header', async () => {
      const mockHandler = vi.fn(async () => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          accept: 'application/xml',
        },
      }
      const mockSSE = { keepAlive: vi.fn(), isConnected: true, send: vi.fn(), close: vi.fn() }
      const mockReply = {
        sse: mockSSE,
        type: vi.fn().mockReturnThis(),
        send: vi.fn(),
        status: vi.fn().mockReturnThis(),
      }

      await invocationHandler(mockReq, mockReply)

      expect(mockReply.type).toHaveBeenCalledWith('application/json')
      expect(mockReply.send).toHaveBeenCalledWith({ result: 'success' })
    })

    it('validates request with zod schema', async () => {
      const requestSchema = z.object({ message: z.string() })
      const mockHandler = vi.fn(async (_request, _context) => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler, requestSchema } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: { message: 'hello' },
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith({ message: 'hello' }, expect.any(Object))
      expect(mockReply.send).toHaveBeenCalledWith({ result: 'success' })
    })

    it('validates request with async zod schema', async () => {
      const requestSchema = z.object({
        email: z.string().refine(async (email) => {
          // Simulate async validation
          await new Promise((resolve) => setTimeout(resolve, 1))
          return email.includes('@')
        }, 'Invalid email'),
      })
      const mockHandler = vi.fn(async (_request, _context) => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler, requestSchema } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: { email: 'test@example.com' },
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith({ email: 'test@example.com' }, expect.any(Object))
      expect(mockReply.send).toHaveBeenCalledWith({ result: 'success' })
    })

    it('validates invalid request with zod schema', async () => {
      const requestSchema = z.object({ message: z.string() })
      const mockHandler = vi.fn(async (_request, _context) => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler, requestSchema } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: { tmessage: 'hello' },
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).not.toHaveBeenCalled()
      expect(mockReply.status).toHaveBeenCalledWith(400)
      expect(mockReply.send).toHaveBeenCalledWith({
        error: 'Invalid request body format',
        details: expect.any(Array),
      })
    })

    it('rejects non-string prompts when the prompt schema requires a string', async () => {
      const requestSchema = z.object({ prompt: z.string() })
      const mockHandler = vi.fn(async (_request, _context) => ({ result: 'success' }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler, requestSchema } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {
          prompt: [{ type: 'text', text: 'not a string prompt' }],
        },
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).not.toHaveBeenCalled()
      expect(mockReply.status).toHaveBeenCalledWith(400)
      expect(mockReply.send).toHaveBeenCalledWith({
        error: 'Invalid request body format',
        details: expect.any(Array),
      })
    })
  })

  describe('websocket handler', () => {
    it('handles websocket connection with valid handler', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const websocketHandler = vi.fn(async (_socket, _context) => {})
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler }, websocketHandler })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const wsCall = mockApp.get.mock.calls.find((call: any[]) => call[0] === '/ws')
      const wsHandler = wsCall[2]

      const mockSocket = { socket: { close: vi.fn() } }
      const mockReq = {
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'ws-session-123' },
        log: {
          info: vi.fn(),
          error: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
        },
      }

      await wsHandler(mockSocket, mockReq)

      expect(websocketHandler).toHaveBeenCalledWith(mockSocket, {
        sessionId: 'ws-session-123',
        headers: {},
        workloadAccessToken: undefined,
        requestId: expect.any(String),
        oauth2CallbackUrl: undefined,
        log: expect.any(Object),
      })
    })

    it('handles websocket errors and closes connection', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test response'
      const websocketHandler = vi.fn(async () => {
        throw new Error('WebSocket handler error')
      })
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        websocketHandler: websocketHandler,
      })

      const mockSocket = { close: vi.fn() }
      const mockReq = {
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'ws-session-123' },
        log: {
          info: vi.fn(),
          error: vi.fn(),
          warn: vi.fn(),
          debug: vi.fn(),
        },
      }

      await app['_handleWebSocket'](mockSocket as any, mockReq as any)

      expect(mockSocket.close).toHaveBeenCalledWith(1011, 'Internal server error')
    })
  })

  describe('task tracking', () => {
    it('adds and completes tasks', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      const taskId = app.addAsyncTask('test-task')
      expect(app.getAsyncTaskInfo().activeCount).toBe(1)

      app.completeAsyncTask(taskId)
      expect(app.getAsyncTaskInfo().activeCount).toBe(0)
    })

    it('returns HealthyBusy with active tasks', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      expect(app.getCurrentPingStatus()).toBe('Healthy')

      app.addAsyncTask('test-task')
      expect(app.getCurrentPingStatus()).toBe('HealthyBusy')
    })

    it('tracks multiple tasks', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      const id1 = app.addAsyncTask('task1')
      const _id2 = app.addAsyncTask('task2')

      const info = app.getAsyncTaskInfo()
      expect(info.activeCount).toBe(2)
      expect(info.runningJobs).toHaveLength(2)

      app.completeAsyncTask(id1)
      expect(app.getAsyncTaskInfo().activeCount).toBe(1)
    })
  })

  describe('status priority', () => {
    it('custom handler used when provided', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        pingHandler: () => 'HealthyBusy',
      })

      expect(app.getCurrentPingStatus()).toBe('HealthyBusy')
    })

    it('automatic status when no handler', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      expect(app.getCurrentPingStatus()).toBe('Healthy')

      app.addAsyncTask('test')
      expect(app.getCurrentPingStatus()).toBe('HealthyBusy')
    })

    it('custom handler overrides automatic status', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: handler },
        pingHandler: () => 'Healthy',
      })

      app.addAsyncTask('test-task')

      expect(app.getCurrentPingStatus()).toBe('Healthy')
    })

    it('handles the rejection of an async custom handler', async () => {
      const app = new BedrockAgentCoreApp({
        invocationHandler: { process: async () => 'test' },
        pingHandler: async () => Promise.reject(new Error('database unreachable')),
      })

      expect(app.getCurrentPingStatus()).toBe('Healthy')
      await vi.waitFor(() => expect(app['_app'].log.warn).toHaveBeenCalledWith('Custom ping handler failed'))
    })
  })

  describe('asyncTask decorator', () => {
    it('tracks task during execution', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      let statusDuringExecution: string | undefined

      const fn = app.asyncTask(async () => {
        statusDuringExecution = app.getCurrentPingStatus()
        return 'done'
      })

      await fn()

      expect(statusDuringExecution).toBe('HealthyBusy')
      expect(app.getCurrentPingStatus()).toBe('Healthy')
    })

    it('removes task even on error', async () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      const fn = app.asyncTask(async () => {
        throw new Error('test error')
      })

      await expect(fn()).rejects.toThrow('test error')
      expect(app.getCurrentPingStatus()).toBe('Healthy')
    })

    it('preserves function name', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      async function myFunction() {
        return 'result'
      }

      const wrapped = app.asyncTask(myFunction)
      expect(wrapped.name).toBe('myFunction')
    })

    it('throws error for non-async functions', () => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })

      const syncFunction = () => {
        return 'result'
      }

      expect(() => app.asyncTask(syncFunction as any)).toThrow('asyncTask can only be applied to async functions')
    })
  })

  describe('request context extraction', () => {
    it('provides auto-generated requestId when header missing', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ requestId: context.requestId }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          requestId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        })
      )
    })

    it('extracts requestId from header when present', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ requestId: context.requestId }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          'x-amzn-bedrock-agentcore-runtime-request-id': 'test-request-123',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith({}, expect.objectContaining({ requestId: 'test-request-123' }))
    })

    it('extracts oauth2CallbackUrl when present', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ url: context.oauth2CallbackUrl }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          oauth2callbackurl: 'https://example.com/callback',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({ oauth2CallbackUrl: 'https://example.com/callback' })
      )
    })

    it('returns undefined oauth2CallbackUrl when header is missing', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ url: context.oauth2CallbackUrl }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith({}, expect.objectContaining({ oauth2CallbackUrl: undefined }))
    })

    it('includes Authorization header in filtered headers', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ headers: context.headers }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          authorization: 'Bearer token123',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          headers: expect.objectContaining({ authorization: 'Bearer token123' }),
        })
      )
    })

    it('includes custom headers in filtered headers', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ headers: context.headers }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          'x-amzn-bedrock-agentcore-runtime-custom-foo': 'bar',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          headers: expect.objectContaining({ 'x-amzn-bedrock-agentcore-runtime-custom-foo': 'bar' }),
        })
      )
    })

    it('excludes non-custom headers from filtered headers', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ headers: context.headers }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          'user-agent': 'test-agent',
          'content-type': 'application/json',
          host: 'example.com',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      const receivedContext = mockHandler.mock.calls[0]![1]
      expect(receivedContext.headers['user-agent']).toBeUndefined()
      expect(receivedContext.headers['content-type']).toBeUndefined()
      expect(receivedContext.headers['host']).toBeUndefined()
    })

    it('includes multiple custom headers', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ headers: context.headers }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          'x-amzn-bedrock-agentcore-runtime-custom-foo': 'bar',
          'x-amzn-bedrock-agentcore-runtime-custom-baz': 'qux',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          headers: expect.objectContaining({
            'x-amzn-bedrock-agentcore-runtime-custom-foo': 'bar',
            'x-amzn-bedrock-agentcore-runtime-custom-baz': 'qux',
          }),
        })
      )
    })

    it('logs error when handler throws after headers sent and SSE connection is closed', async () => {
      const mockHandler = vi.fn(async function* () {
        yield { data: 'first' }
        throw new Error('Late failure')
      })

      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]

      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' },
      }

      let sendCount = 0
      const mockSSE = {
        keepAlive: vi.fn(),
        // Connection drops after first send
        get isConnected() {
          return sendCount < 2
        },
        send: vi.fn(() => {
          sendCount++
          return Promise.resolve()
        }),
        close: vi.fn(),
      }

      const mockReply = {
        sse: mockSSE,
        raw: { headersSent: true },
        status: vi.fn().mockReturnThis(),
        send: vi.fn(),
      }

      await invocationHandler(mockReq, mockReply)

      // 'first' chunk sent, then error thrown, isConnected still true for error send
      // so error event also sent (sendCount becomes 2), then isConnected returns false
      expect(mockSSE.send).toHaveBeenCalledTimes(2)
      expect(mockSSE.send).toHaveBeenCalledWith({ data: 'first' })
      expect(mockSSE.send).toHaveBeenCalledWith({
        event: 'error',
        data: { error: 'Late failure' },
      })
      // Should NOT try to send HTTP error response
      expect(mockReply.status).not.toHaveBeenCalledWith(500)
      expect(mockSSE.close).toHaveBeenCalled()
    })

    it('handles Authorization header case-insensitively', async () => {
      const mockHandler = vi.fn(async (_request, context) => ({ headers: context.headers }))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session',
          AUTHORIZATION: 'Bearer token123',
        },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          headers: expect.objectContaining({ AUTHORIZATION: 'Bearer token123' }),
        })
      )
    })

    it('maintains backward compatibility with existing handlers', async () => {
      const mockHandler = vi.fn(async (_request, context) => {
        expect(context.sessionId).toBeDefined()
        return 'test'
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any

      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'test-session' },
      }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }

      await invocationHandler(mockReq, mockReply)

      expect(mockHandler).toHaveBeenCalledWith(
        {},
        expect.objectContaining({
          sessionId: 'test-session',
          requestId: expect.any(String),
          headers: expect.any(Object),
        })
      )
    })
  })

  describe('_normalizeSSEChunk', () => {
    let normalize: (chunk: unknown) => unknown

    beforeEach(() => {
      const handler: InvocationHandler = async (_request, _context) => 'test'
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: handler } })
      normalize = (app as any)._normalizeSSEChunk.bind(app)
    })

    it('passes through strings as-is', () => {
      expect(normalize('hello')).toBe('hello')
      expect(normalize('')).toBe('')
    })

    it('passes through Buffers as-is', () => {
      const buf = Buffer.from('test')
      expect(normalize(buf)).toBe(buf)
    })

    it('passes through objects with data field as-is', () => {
      const msg = { data: 'hello' }
      expect(normalize(msg)).toBe(msg)

      const msgWithEvent = { event: 'custom', data: { nested: true } }
      expect(normalize(msgWithEvent)).toBe(msgWithEvent)

      const msgWithId = { id: '1', event: 'update', data: 'x', retry: 1000 }
      expect(normalize(msgWithId)).toBe(msgWithId)
    })

    it('wraps objects without data field as { data: chunk }', () => {
      expect(normalize({ event: 'start' })).toEqual({ data: { event: 'start' } })
      expect(normalize({ chunk: 1 })).toEqual({ data: { chunk: 1 } })
      expect(normalize({ foo: 'bar', baz: 42 })).toEqual({ data: { foo: 'bar', baz: 42 } })
    })

    it('wraps null as { data: null }', () => {
      expect(normalize(null)).toEqual({ data: null })
    })

    it('wraps undefined as { data: undefined }', () => {
      expect(normalize(undefined)).toEqual({ data: undefined })
    })

    it('wraps numbers as { data: number }', () => {
      expect(normalize(42)).toEqual({ data: 42 })
      expect(normalize(0)).toEqual({ data: 0 })
    })

    it('wraps booleans as { data: boolean }', () => {
      expect(normalize(true)).toEqual({ data: true })
      expect(normalize(false)).toEqual({ data: false })
    })

    it('passes through Readable streams as-is', () => {
      const stream = new Readable({
        read() {
          this.push(null)
        },
      })
      expect(normalize(stream)).toBe(stream)
    })

    it('passes through AsyncIterables as-is', () => {
      const asyncIterable = {
        [Symbol.asyncIterator]() {
          return {
            next: async () => ({ done: true, value: undefined }),
          }
        },
      }
      expect(normalize(asyncIterable)).toBe(asyncIterable)
    })

    it('passes through async generators as-is', () => {
      async function* gen() {
        yield 'test'
      }
      const generator = gen()
      expect(normalize(generator)).toBe(generator)
    })

    it('wraps arrays as { data: array } (arrays have no data property)', () => {
      const arr = [1, 2, 3]
      expect(normalize(arr)).toEqual({ data: [1, 2, 3] })
    })

    it('handles object with data: null (valid SSEMessage)', () => {
      const msg = { data: null }
      expect(normalize(msg)).toBe(msg) // passes through since 'data' in msg is true
    })

    it('handles object with data: undefined (valid SSEMessage)', () => {
      const msg = { data: undefined }
      expect(normalize(msg)).toBe(msg) // 'data' in msg is true even if value is undefined
    })
  })

  describe('workload identity context capture', () => {
    const encryptedContextHeader = 'x-amzn-bedrock-agentcore-runtime-encrypted-workload-identity-context'

    it('captures request headers before invoking the handler', async () => {
      const calls: string[] = []
      vi.mocked(captureWorkloadIdentityContext).mockImplementationOnce(async () => {
        calls.push('capture')
      })
      const mockHandler = vi.fn(async () => {
        calls.push('handler')
        return {}
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const headers = {
        'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
        [encryptedContextHeader]: 'encrypted-context',
      }
      const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler({ body: {}, headers, log }, mockReply)

      expect(captureWorkloadIdentityContext).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'session-123' }),
        log
      )
      const captured = vi.mocked(captureWorkloadIdentityContext).mock.calls[0]![0]
      expect(getEncryptedWorkloadIdentityContext(captured)).toBe('encrypted-context')
      expect(calls).toEqual(['capture', 'handler'])
    })

    it('does not expose the encrypted context in the handler context headers', async () => {
      const mockHandler = vi.fn(async () => ({}))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          [encryptedContextHeader]: 'encrypted-context',
        },
      }
      await invocationHandler(mockReq, { send: vi.fn(), status: vi.fn().mockReturnThis() })

      expect(mockHandler).toHaveBeenCalledWith({}, expect.objectContaining({ headers: {} }))
    })

    it('attaches the encrypted context to the request context internally, readable with getContext()', async () => {
      let observed: string | undefined
      let ambient: unknown
      const mockHandler = vi.fn(async (_request: unknown, _context: unknown) => {
        ambient = getContext()
        observed = getEncryptedWorkloadIdentityContext(getContext())
        return {}
      })
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = {
        body: {},
        headers: {
          'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
          [encryptedContextHeader]: 'encrypted-context',
        },
      }
      await invocationHandler(mockReq, { send: vi.fn(), status: vi.fn().mockReturnThis() })

      expect(observed).toBe('encrypted-context')
      const handlerContext = mockHandler.mock.calls[0]![1] as object
      expect(ambient).toBe(handlerContext)
      expectHidden(handlerContext, 'encrypted-context')
    })

    it('leaves the encrypted context undefined when the header is absent', async () => {
      const mockHandler = vi.fn(async () => ({}))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReq = { body: {}, headers: { 'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123' } }
      await invocationHandler(mockReq, { send: vi.fn(), status: vi.fn().mockReturnThis() })

      const handlerContext = (mockHandler.mock.calls[0] as unknown[])[1] as { sessionId: string }
      expect(getEncryptedWorkloadIdentityContext(handlerContext)).toBeUndefined()
    })

    it('fails the request without invoking the handler when activation fails', async () => {
      vi.mocked(captureWorkloadIdentityContext).mockRejectedValueOnce(
        new Error('workload identity credentials endpoint could not be started')
      )
      const mockHandler = vi.fn(async () => ({}))
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: mockHandler } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis(), raw: { headersSent: false } }
      const headers = {
        'x-amzn-bedrock-agentcore-runtime-session-id': 'session-123',
        [encryptedContextHeader]: 'encrypted-context',
      }
      await invocationHandler({ body: {}, headers }, mockReply)

      expect(mockReply.status).toHaveBeenCalledWith(500)
      expect(mockHandler).not.toHaveBeenCalled()
    })

    it('does not capture requests rejected for a missing session ID', async () => {
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: vi.fn() } })
      const mockApp = app['_app'] as any
      app['_setupMainRoutes'](8080)

      const postCall = mockApp.post.mock.calls.find((call: any[]) => call[0] === '/invocations')
      const invocationHandler = postCall[2]
      const mockReply = { send: vi.fn(), status: vi.fn().mockReturnThis() }
      await invocationHandler({ body: {}, headers: { [encryptedContextHeader]: 'encrypted-context' } }, mockReply)

      expect(mockReply.status).toHaveBeenCalledWith(400)
      expect(captureWorkloadIdentityContext).not.toHaveBeenCalled()
    })

    it('captures websocket request headers before invoking the websocket handler', async () => {
      const websocketHandler = vi.fn(async () => {})
      const app = new BedrockAgentCoreApp({ invocationHandler: { process: vi.fn() }, websocketHandler })
      const headers = {
        'x-amzn-bedrock-agentcore-runtime-session-id': 'ws-session-123',
        [encryptedContextHeader]: 'encrypted-context',
      }
      const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }

      await app['_handleWebSocket']({ close: vi.fn() } as any, { headers, log } as any)

      expect(captureWorkloadIdentityContext).toHaveBeenCalledWith(
        expect.objectContaining({ sessionId: 'ws-session-123' }),
        log
      )
      const captured = vi.mocked(captureWorkloadIdentityContext).mock.calls[0]![0]
      expect(getEncryptedWorkloadIdentityContext(captured)).toBe('encrypted-context')
      expect(websocketHandler).toHaveBeenCalled()
      const handlerContext = (websocketHandler.mock.calls[0] as unknown[])[1] as object
      expect(handlerContext).toBe(captured)
      expectHidden(handlerContext, 'encrypted-context')
    })
  })
})
