import { Buffer } from 'buffer'
import { createRequire } from 'module'
import { randomUUID } from 'crypto'
import { Readable } from 'stream'
import Fastify from 'fastify'
import { z } from 'zod'
import type {
  FastifyInstance,
  FastifyLoggerOptions,
  FastifyRequest,
  FastifyReply,
  FastifyBodyParser,
  FastifyContentTypeParser,
} from 'fastify'
// Import SSE types to ensure module augmentation is applied
import type { SSESource } from '@fastify/sse'
import type { WebSocket } from '@fastify/websocket'
import type {
  BedrockAgentCoreAppParams,
  BedrockAgentCoreAppConfig,
  InvocationHandler,
  WebSocketHandler,
  RequestContext,
  HealthCheckResponse,
  AsyncTaskInfo,
  AsyncTaskStatus,
  HealthStatus,
} from './types.js'
import { runWithContext } from './context.js'
import { IDENTITY_WAT_HEADER } from './constants.js'
import {
  attachEncryptedWorkloadIdentityContext,
  readEncryptedWorkloadIdentityContext,
} from './workload-identity-store.js'
import {
  captureWorkloadIdentityContext,
  startWorkloadIdentityCredentialsEndpoint,
} from '../identity/workload-identity-activation.js'
import { assertNoRouteConflict, validateHookConfig } from './hooks.js'
import type { HookRoute, RouteId } from './hooks.js'
import { warmupHookRoute } from './warmup.js'

const require = createRequire(import.meta.url)
const fastifySse = require('@fastify/sse')
const fastifyWebsocket = require('@fastify/websocket')

/**
 * A built-in route of the app, with the call that registers it on the main server.
 */
interface MainRoute extends RouteId {
  register: () => void
}

/**
 * Fastify-based HTTP server for hosting agents on AWS Bedrock AgentCore Runtime.
 *
 * This class provides an HTTP server that implements the AgentCore Runtime protocol
 * with health check and invocation endpoints. The server runs on port 8080 and
 * handles both JSON responses and Server-Sent Events (SSE) streaming.
 *
 * On AgentCore Runtime, the app starts a local credentials endpoint when it starts, so that AWS
 * SDK clients using the default provider chain, including clients created at startup, get
 * execution-role credentials decorated with the workload identity once the first request
 * carrying a workload identity context arrives. Until then they get base credentials with a
 * short expiry. A client may make one more call with base credentials right after the switch,
 * while the AWS SDK refreshes its cached credentials in the background.
 *
 * @example
 * ```typescript
 * const app = new BedrockAgentCoreApp({
 *   invocationHandler: {
 *     requestSchema: z.object({ message: z.string() }),
 *     process: async (request, context) => {
 *       console.log(`Processing request with session ${context.sessionId}`)
 *       return `Hello ${request.message}!`
 *     }
 *   }
 * })
 *
 * app.run()
 * ```
 */
export class BedrockAgentCoreApp<TSchema extends z.ZodSchema = z.ZodSchema<unknown>> {
  private readonly _app: FastifyInstance
  private readonly _config: BedrockAgentCoreAppConfig
  private readonly _handler: { process: InvocationHandler<z.infer<TSchema>>; requestSchema?: TSchema }
  private _websocketHandler: WebSocketHandler | undefined
  private readonly _activeTasksMap: Map<number, AsyncTaskInfo> = new Map()
  private _taskCounter: number = 0
  private _pingHandler: (() => HealthStatus | Promise<HealthStatus>) | undefined
  private _forcedPingStatus?: HealthStatus
  private _lastStatusUpdateTime: number = Date.now()
  private _lastKnownStatus?: HealthStatus
  private readonly _mainHooks: HookRoute[] = []
  private readonly _hookPortRoutes: Map<number, HookRoute[]> = new Map()
  private readonly _hookServers: FastifyInstance[] = []
  private _prepared?: Promise<FastifyInstance>
  private _preparedPort?: number

  /**
   * Creates a new BedrockAgentCoreApp instance.
   *
   * @param params - Configuration including handler and optional settings
   */
  constructor(params: BedrockAgentCoreAppParams<TSchema>) {
    if (
      !params ||
      typeof params !== 'object' ||
      !params.invocationHandler ||
      typeof params.invocationHandler.process !== 'function'
    ) {
      throw new Error(
        'BedrockAgentCoreApp constructor requires an object with a handler property. ' +
          'Usage: new BedrockAgentCoreApp({ invocationHandler: { process: handler } })'
      )
    }
    this._handler = params.invocationHandler
    this._websocketHandler = params.websocketHandler ?? undefined
    this._config = params.config ?? {}
    this._pingHandler = params.pingHandler ?? undefined

    // Configure Fastify logger based on BedrockAgentCoreAppConfig
    const loggerConfig = this._getLoggerConfig()

    this._app = Fastify({
      logger: loggerConfig,
      disableRequestLogging: this._config.logging?.disableRequestLogging ?? ((req): boolean => req.url === '/ping'),
    })

    if (params.warmupHook !== undefined) {
      validateHookConfig(params.warmupHook, 'warmupHook')
      this._addHookRoute(warmupHookRoute(params.warmupHook))
    }
  }

  /**
   * Starts the Fastify server.
   *
   * Hooks configured on another port get their own listener in this process, started before the serving port.
   *
   * @param options - Optional server options. Supports `port` (defaults to 8080) and `host` (defaults to '0.0.0.0').
   */
  run(options?: { port?: number; host?: string }): void {
    const PORT = options?.port ?? 8080
    const HOST = options?.host ?? '0.0.0.0'

    this._prepare(PORT)
      // On AgentCore Runtime, point the default credential chain at the local credentials endpoint
      // before serving, so clients created at startup also switch to decorated credentials
      .then(async (app) => {
        await startWorkloadIdentityCredentialsEndpoint(app.log)
        await this._startHookServers(HOST, PORT)
        return app.listen({ port: PORT, host: HOST })
      })
      .then(() => {
        this._app.log.info(`Server listening on port ${PORT}`)
      })
      .catch((error: Error) => {
        this._app.log.error(error)
        process.exit(1)
      })
  }

  /**
   * Register an async task for health tracking.
   *
   * @param name - Human-readable task name
   * @param metadata - Optional task metadata
   * @returns Task ID for completion tracking
   */
  public addAsyncTask(name: string, metadata?: Record<string, unknown>): number {
    const taskId = ++this._taskCounter
    const taskInfo: AsyncTaskInfo = {
      name,
      startTime: Date.now(),
    }
    if (metadata) {
      taskInfo.metadata = metadata
    }
    this._activeTasksMap.set(taskId, taskInfo)
    return taskId
  }

  /**
   * Mark an async task as complete.
   *
   * @param taskId - Task ID from addAsyncTask
   * @returns True if task was found and removed
   */
  public completeAsyncTask(taskId: number): boolean {
    return this._activeTasksMap.delete(taskId)
  }

  /**
   * Get current ping status based on priority system.
   * Priority: Forced \> Custom Handler \> Automatic
   *
   * @returns Current health status
   */
  public getCurrentPingStatus(): HealthStatus {
    // Priority 1: Forced status
    if (this._forcedPingStatus) {
      return this._forcedPingStatus
    }

    // Priority 2: Custom handler
    if (this._pingHandler) {
      try {
        const result = this._pingHandler()
        // Handle both sync and async handlers
        return result instanceof Promise ? 'Healthy' : result
      } catch {
        this._app.log.warn('Custom ping handler failed, falling back to automatic')
      }
    }

    // Priority 3: Automatic based on active tasks
    const status: HealthStatus = this._activeTasksMap.size > 0 ? 'HealthyBusy' : 'Healthy'

    // Track status changes
    if (!this._lastKnownStatus || this._lastKnownStatus !== status) {
      this._lastKnownStatus = status
      this._lastStatusUpdateTime = Date.now()
    }

    return status
  }

  /**
   * Decorator to automatically track async tasks.
   * Status becomes HealthyBusy during execution.
   *
   * @param fn - Async function to wrap
   * @returns Wrapped function with automatic task tracking
   * @throws Error if fn is not an async function
   */
  public asyncTask<T extends (...args: unknown[]) => Promise<unknown>>(fn: T): T {
    // Validate that fn is actually an async function
    if (fn.constructor.name !== 'AsyncFunction') {
      throw new Error('asyncTask can only be applied to async functions')
    }

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    const wrapped = async function (this: unknown, ...args: unknown[]): Promise<unknown> {
      const taskId = self.addAsyncTask(fn.name || 'anonymous')
      try {
        return await fn.apply(this, args)
      } finally {
        self.completeAsyncTask(taskId)
      }
    }
    Object.defineProperty(wrapped, 'name', { value: fn.name })
    return wrapped as T
  }

  /**
   * Get information about currently running async tasks.
   *
   * @returns Task status with count and details
   */
  public getAsyncTaskInfo(): AsyncTaskStatus {
    const now = Date.now()
    const runningJobs = Array.from(this._activeTasksMap.values()).map((task) => ({
      name: task.name,
      duration: (now - task.startTime) / 1000, // Convert to seconds
    }))

    return {
      activeCount: this._activeTasksMap.size,
      runningJobs,
    }
  }

  /**
   * Registers plugins, parsers, and main routes once and resolves with the Fastify instance.
   * It doesn't listen or start hook servers; `run()` does both after it, and closing the app closes them.
   *
   * @param servingPort - Port the main server listens on, used to pick which hooks it serves
   * @returns The Fastify instance with all routes registered
   * @throws Error if called again with another port while a hook is configured on either port
   */
  private _prepare(servingPort: number = 8080): Promise<FastifyInstance> {
    if (
      this._preparedPort !== undefined &&
      this._preparedPort !== servingPort &&
      [this._preparedPort, servingPort].some((port) => this._hookPortRoutes.has(port))
    ) {
      return Promise.reject(
        new Error(`Routes were set up for port ${this._preparedPort}, so hooks can't be moved to port ${servingPort}`)
      )
    }
    this._preparedPort ??= servingPort
    this._prepared ??= (async (): Promise<FastifyInstance> => {
      await this._registerPlugins()
      this._setupContentTypeParsers()
      this._setupMainRoutes(servingPort)
      this._app.addHook('onClose', async () => {
        await Promise.all(this._hookServers.map((server) => server.close()))
      })
      return this._app
    })()
    return this._prepared
  }

  /**
   * Registers routes on the main server: the built-in routes, then the hooks served on the serving port.
   * It doesn't listen; hooks on other ports are served by `_startHookServers`.
   *
   * @param servingPort - Port the main server listens on
   * @throws Error if a hook configured with the serving port conflicts with a route on the main server
   */
  private _setupMainRoutes(servingPort: number): void {
    const mainRoutes = this._mainRoutes()
    const servingPortHooks = this._hookPortRoutes.get(servingPort) ?? []
    for (const hook of servingPortHooks) {
      assertNoRouteConflict([...mainRoutes, ...this._mainHooks], hook, hook.name)
    }

    mainRoutes.forEach((route) => route.register())
    for (const hook of [...this._mainHooks, ...servingPortHooks]) {
      this._app.route({ method: hook.method, url: hook.path, handler: hook.handler })
    }
  }

  /**
   * Lists the built-in routes of the main server, used both to register them and to check hooks for conflicts.
   *
   * @returns The built-in routes
   */
  private _mainRoutes(): MainRoute[] {
    const routes: MainRoute[] = [
      // Health check endpoint
      {
        method: 'GET',
        path: '/ping',
        register: (): void => {
          this._app.get('/ping', this._handlePing.bind(this))
        },
      },
      // Invocation endpoint
      {
        method: 'POST',
        path: '/invocations',
        register: (): void => {
          this._app.post('/invocations', { sse: true }, this._handleInvocation.bind(this))
        },
      },
    ]

    // WebSocket endpoint (only if handler exists)
    if (this._websocketHandler) {
      routes.push({
        method: 'GET',
        path: '/ws',
        register: (): void => {
          this._app.get('/ws', { websocket: true }, this._handleWebSocket.bind(this))
        },
      })
    }
    return routes
  }

  /**
   * Stores a hook by port, after checking it against the routes already served on that port.
   * A hook without a port is served on the main server.
   *
   * @param hook - Hook to add
   * @throws Error if the hook's method and path are already served on its port
   */
  private _addHookRoute(hook: HookRoute): void {
    if (hook.port === undefined) {
      assertNoRouteConflict([...this._mainRoutes(), ...this._mainHooks], hook, hook.name)
      this._mainHooks.push(hook)
      return
    }
    const samePort = this._hookPortRoutes.get(hook.port) ?? []
    assertNoRouteConflict(samePort, hook, hook.name)
    this._hookPortRoutes.set(hook.port, [...samePort, hook])
  }

  /**
   * Starts one server per hook port other than the serving port, and closes each one when the main server closes.
   *
   * @param host - Host to listen on, the serving host
   * @param servingPort - Port the main server listens on; its hooks are registered by `_setupMainRoutes`
   */
  private async _startHookServers(host: string, servingPort: number): Promise<void> {
    for (const [port, hooks] of this._hookPortRoutes) {
      if (port === servingPort) {
        continue
      }
      const server = Fastify({
        loggerInstance: this._app.log,
        disableRequestLogging: this._config.logging?.disableRequestLogging ?? false,
      })
      for (const hook of hooks) {
        server.route({ method: hook.method, url: hook.path, handler: hook.handler })
      }
      await server.listen({ port, host })
      this._hookServers.push(server)
      this._app.log.info(`Hook server listening on port ${port}: ${hooks.map((hook) => hook.name).join(', ')}`)
    }
  }

  /**
   * Register custom content type parsers using Fastify's native addContentTypeParser.
   */
  private _setupContentTypeParsers(): void {
    this._config.contentTypeParsers?.forEach((parserConfig) => {
      const { contentType, parser, parseAs, bodyLimit } = parserConfig

      if (parseAs === 'stream') {
        // Use FastifyContentTypeParser for stream mode (raw request payload)
        const opts = bodyLimit ? { bodyLimit } : {}
        this._app.addContentTypeParser(contentType, opts, parser as FastifyContentTypeParser)
      } else {
        // Use FastifyBodyParser for string/buffer modes (default to 'string' when parseAs is undefined)
        const opts = {
          parseAs: parseAs || 'string',
          ...(bodyLimit && { bodyLimit }),
        }
        this._app.addContentTypeParser(contentType, opts, parser as FastifyBodyParser<string | Buffer>)
      }
    })
  }

  /**
   * Registers Fastify plugins.
   */
  private async _registerPlugins(): Promise<void> {
    await this._app.register(fastifySse)
    if (this._websocketHandler) {
      await this._app.register(fastifyWebsocket)
    }
  }

  /**
   * Gets the logger configuration based on BedrockAgentCoreAppConfig.
   *
   * @returns Fastify logger configuration
   */
  private _getLoggerConfig(): boolean | FastifyLoggerOptions {
    const loggingConfig = this._config.logging

    // If no logging config provided, use default (enabled with info level)
    if (!loggingConfig) {
      return true
    }

    // If logging is explicitly disabled, return false
    if (loggingConfig.enabled === false) {
      return false
    }

    // If no options provided, use default level
    if (!loggingConfig.options) {
      return { level: 'info' }
    }

    // Return FastifyLoggerOptions directly
    return loggingConfig.options
  }

  /**
   * Handles health check requests.
   *
   * @param request - Fastify request object
   * @param reply - Fastify reply object
   */
  private async _handlePing(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const status = this.getCurrentPingStatus()
    const response: HealthCheckResponse = {
      status,
      time_of_last_update: Math.floor(this._lastStatusUpdateTime / 1000),
    }
    await reply.send(response)
  }

  /**
   * Handles agent invocation requests.
   *
   * @param request - Fastify request object
   * @param reply - Fastify reply object
   */
  private async _handleInvocation(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    try {
      // Extract context
      const context = this._extractContext(request)

      // Validate sessionId
      if (!context.sessionId) {
        await reply.status(400).type('application/json').send({
          error: 'Missing sessionId. Provide via x-amzn-bedrock-agentcore-runtime-session-id header or request body.',
        })
        return
      }

      await captureWorkloadIdentityContext(context, request.log)

      // Validate request body with schema if provided
      let handlerRequest: z.infer<TSchema>
      if (this._handler.requestSchema) {
        try {
          handlerRequest = await this._handler.requestSchema.parseAsync(request.body)
        } catch (error) {
          if (error instanceof z.ZodError) {
            await reply.status(400).type('application/json').send({
              error: 'Invalid request body format',
              details: error.issues,
            })
            return
          }
          throw error
        }
      } else {
        handlerRequest = request.body as z.infer<TSchema>
      }

      // Invoke handler with context
      const result = await runWithContext(context, async () => {
        return await this._handler.process(handlerRequest, context)
      })

      // Check if result is an async generator (streaming response)
      if (this._isAsyncGenerator(result)) {
        if (reply.sse) {
          // Wrap streaming in context so getContext() works during iteration
          await runWithContext(context, async () => {
            await this._handleStreamingResponse(reply, result)
          })
        } else {
          await reply.status(406).send({
            error:
              'Streaming response requires Accept: text/event-stream header. Please include this header in your request to receive streaming data.',
          })
        }
      } else {
        // Return non-streaming response
        if (reply.sse) {
          // SSE mode active but not streaming - respond based on client's Accept header
          const acceptHeader = request.headers.accept || 'application/json'

          if (acceptHeader.includes('application/json') || acceptHeader.includes('*/*')) {
            await reply.type('application/json').send(result)
          } else if (acceptHeader.includes('text/plain')) {
            const text = typeof result === 'string' ? result : JSON.stringify(result)
            await reply.type('text/plain').send(text)
          } else if (acceptHeader.includes('application/octet-stream')) {
            const buffer = Buffer.isBuffer(result) ? result : Buffer.from(JSON.stringify(result))
            await reply.type('application/octet-stream').send(buffer)
          } else {
            // Default to JSON
            await reply.type('application/json').send(result)
          }
        } else {
          await reply.send(result)
        }
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      if (reply.raw.headersSent) {
        // Headers already sent (streaming started) — cannot send HTTP error response
        if (reply.sse?.isConnected) {
          try {
            await reply.sse.send({ event: 'error', data: { error: errorMessage } })
          } catch {
            this._app.log.error(error, 'Error after headers sent (failed to send SSE error event)')
          }
          reply.sse.close()
        } else {
          this._app.log.error(error, 'Error after response headers sent')
        }
      } else {
        await reply.status(500).type('application/json').send({
          error: errorMessage,
        })
      }
    }
  }

  /**
   * Checks if a value is an async generator.
   *
   * @param value - Value to check
   * @returns True if the value is an async generator
   */
  private _isAsyncGenerator(value: unknown): value is AsyncGenerator<SSESource> {
    return (
      value !== null &&
      value !== undefined &&
      typeof value === 'object' &&
      'next' in value &&
      typeof value.next === 'function' &&
      'return' in value &&
      typeof value.return === 'function' &&
      'throw' in value &&
      typeof value.throw === 'function' &&
      Symbol.asyncIterator in value &&
      typeof value[Symbol.asyncIterator] === 'function'
    )
  }

  /**
   * Handles streaming response using Server-Sent Events (SSE) via Fastify SSE plugin.
   *
   * @param reply - Fastify reply object
   * @param generator - Async generator that yields data chunks
   */
  private async _handleStreamingResponse(reply: FastifyReply, generator: AsyncGenerator<SSESource>): Promise<void> {
    try {
      await reply.sse.keepAlive()
      // Stream data chunks
      for await (const chunk of generator) {
        // Stop if client disconnected
        if (!reply.sse.isConnected) {
          break
        }

        // Normalize chunk to a valid SSESource before sending
        await reply.sse.send(this._normalizeSSEChunk(chunk))
      }
    } catch (error) {
      // Send error event if still connected; guard against send() itself failing
      if (reply.sse && reply.sse.isConnected) {
        try {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error'
          await reply.sse.send({
            event: 'error',
            data: { error: errorMessage },
          })
        } catch {
          this._app.log.error(error, 'Error during streaming SSE events (failed to send error event)')
        }
      } else {
        this._app.log.error(error, 'Error during streaming SSE events')
      }
    } finally {
      // Close the SSE connection
      if (reply.sse) {
        reply.sse.close()
      }
    }
  }

  /**
   * Normalizes a chunk yielded by the user's async generator into a valid SSESource.
   *
   * \@fastify/sse's send() accepts: string, Buffer, SSEMessage (object with `data` field),
   * Readable, or AsyncIterable. Arbitrary objects without a `data` field are rejected.
   * This method wraps such objects as `{ data: chunk }` so they are sent as SSE data.
   *
   * @param chunk - Raw value yielded by the generator
   * @returns A valid SSESource
   */
  private _normalizeSSEChunk(chunk: unknown): SSESource {
    // Strings and Buffers are valid SSESource as-is
    if (typeof chunk === 'string' || Buffer.isBuffer(chunk)) {
      return chunk
    }
    // Readable streams are valid SSESource — @fastify/sse pipes them via pipeline()
    if (chunk instanceof Readable) {
      return chunk
    }
    // Non-null objects need further inspection
    if (typeof chunk === 'object' && chunk !== null) {
      // Objects with a 'data' property are valid SSEMessage
      if ('data' in chunk) {
        return chunk as SSESource
      }
      // AsyncIterables are valid SSESource — @fastify/sse iterates them
      if (Symbol.asyncIterator in chunk) {
        return chunk as SSESource
      }
      // Plain objects without 'data' — wrap as SSEMessage data payload
      return { data: chunk }
    }
    // Primitives (number, boolean, null) — wrap as SSEMessage data payload
    return { data: chunk }
  }

  /**
   * Handles WebSocket connections at /ws endpoint.
   *
   * @param connection - Fastify WebSocket connection
   * @param request - Fastify request object
   */
  private async _handleWebSocket(connection: WebSocket, request: FastifyRequest): Promise<void> {
    try {
      // Extract context from WebSocket request
      const context = this._extractContext(request)

      request.log.info({ sessionId: context.sessionId }, 'WebSocket connection established')

      await captureWorkloadIdentityContext(context, request.log)

      // Call the user's WebSocket handler with context (guaranteed to exist since route is conditionally registered)
      await runWithContext(context, async () => {
        return await this._websocketHandler!(connection, context)
      })
    } catch (error) {
      request.log.error({ error: error instanceof Error ? error.message : String(error) }, 'WebSocket handler error')
      try {
        connection.close(1011, 'Internal server error')
      } catch (closeError) {
        request.log.error(
          { closeError: closeError instanceof Error ? closeError.message : String(closeError) },
          'Error closing WebSocket'
        )
      }
    }
  }

  /**
   * Extracts request context from the incoming request.
   *
   * @param request - Fastify request object
   * @returns Request context with sessionId, headers, and request-scoped logger
   */
  private _extractContext(request: FastifyRequest): RequestContext {
    // Extract sessionId from AWS header or body
    const sessionId =
      (request.headers['x-amzn-bedrock-agentcore-runtime-session-id'] as string) ||
      ((request.body as Record<string, unknown>)?.sessionId as string) ||
      ''

    // Extract request ID or generate if missing
    const requestId = (request.headers['x-amzn-bedrock-agentcore-runtime-request-id'] as string) || randomUUID()

    // Extract OAuth2 callback URL
    const oauth2CallbackUrl = request.headers['oauth2callbackurl'] as string | undefined

    // Filter headers to include only Authorization and Custom-* headers
    const filteredHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(request.headers)) {
      const lowerCaseHeaderName = key.toLowerCase()
      const headerValue = typeof value === 'string' ? value : Array.isArray(value) ? value.join(', ') : undefined

      if (headerValue) {
        // Include Authorization header
        if (lowerCaseHeaderName === 'authorization') {
          filteredHeaders[key] = headerValue
        }
        // Include Custom-* headers
        else if (lowerCaseHeaderName.startsWith('x-amzn-bedrock-agentcore-runtime-custom-')) {
          filteredHeaders[key] = headerValue
        } else if (lowerCaseHeaderName === IDENTITY_WAT_HEADER) {
          filteredHeaders[key] = headerValue
        }
      }
    }

    // Extract workload token from header (if present)
    const workloadAccessToken = (request.headers[IDENTITY_WAT_HEADER] || request.headers['workloadaccesstoken']) as
      | string
      | undefined

    const context: RequestContext = {
      sessionId,
      headers: filteredHeaders,
      workloadAccessToken,
      requestId,
      oauth2CallbackUrl,
      log: request.log,
    }
    // The encrypted workload identity context is opaque and only used by the SDK: it is kept
    // off the context object handlers receive, in an internal store keyed by that object
    attachEncryptedWorkloadIdentityContext(context, readEncryptedWorkloadIdentityContext(request.headers))
    return context
  }
}
