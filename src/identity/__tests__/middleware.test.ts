import { describe, it, expect, vi } from 'vitest'
import {
  BedrockAgentCoreClient,
  CreateEventCommand,
  InvokeAgentRuntimeCommand,
} from '@aws-sdk/client-bedrock-agentcore'
import { HttpRequest } from '@aws-sdk/protocol-http'
import type { FinalizeRequestMiddleware, HandlerExecutionContext, MetadataBearer, MiddlewareStack } from '@smithy/types'
import { withWatPropagation } from '../middleware.js'
import { runWithContext } from '../../runtime/context.js'
import type { RequestContext } from '../../runtime/types.js'

const WAT_HEADER = 'x-amz-bedrock-agentcore-identity-wat'

function makeRequestContext(workloadAccessToken?: string): RequestContext {
  return {
    sessionId: 'session-1',
    headers: {},
    workloadAccessToken,
    log: {} as RequestContext['log'],
  }
}

function makeClient() {
  const client = new BedrockAgentCoreClient({
    region: 'us-west-2',
    endpoint: 'https://example.com',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  })
  withWatPropagation(client)

  let capturedHeaders: Record<string, string> | undefined
  client.middlewareStack.add(
    ((_next: any) => async (args: any) => {
      capturedHeaders = args.request.headers
      return { output: { $metadata: {} }, response: {} }
    }) as any,
    { step: 'finalizeRequest', priority: 'low', name: 'captureHeaders' }
  )

  return { client, getHeaders: () => capturedHeaders }
}

function captureMiddleware() {
  let middleware: FinalizeRequestMiddleware<any, MetadataBearer> | undefined
  let options: Record<string, unknown> | undefined
  const middlewareStack = {
    add: vi.fn((mw: FinalizeRequestMiddleware<any, MetadataBearer>, opts?: Record<string, unknown>) => {
      middleware = mw
      options = opts
    }),
  } as unknown as MiddlewareStack<any, MetadataBearer>

  withWatPropagation({ middlewareStack })
  return { middleware: middleware!, options }
}

describe('withWatPropagation', () => {
  it('attaches WAT header on Invoke* commands when context has a token', async () => {
    const { client, getHeaders } = makeClient()
    const command = new InvokeAgentRuntimeCommand({
      agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/test',
      payload: Buffer.from('{}'),
    })

    await runWithContext(makeRequestContext('wat-token'), async () => {
      await client.send(command)
    })

    const headers = getHeaders()
    expect(headers).toBeDefined()
    expect(headers?.[WAT_HEADER]).toBe('wat-token')
  })

  it('skips WAT header on non-Invoke commands', async () => {
    const { client, getHeaders } = makeClient()
    const command = new CreateEventCommand({
      memoryId: 'mem-1',
      actorId: 'actor-1',
      eventTimestamp: new Date('2026-01-01T00:00:00Z'),
      payload: [],
    })

    await runWithContext(makeRequestContext('wat-token'), async () => {
      await client.send(command)
    })

    const headers = getHeaders()
    expect(headers).toBeDefined()
    expect(headers?.[WAT_HEADER]).toBeUndefined()
  })

  it('skips WAT header outside request context or when token is absent', async () => {
    const command = new InvokeAgentRuntimeCommand({
      agentRuntimeArn: 'arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/test',
      payload: Buffer.from('{}'),
    })

    const noContext = makeClient()
    await noContext.client.send(command)
    expect(noContext.getHeaders()).toBeDefined()
    expect(noContext.getHeaders()?.[WAT_HEADER]).toBeUndefined()

    const noToken = makeClient()
    await runWithContext(makeRequestContext(undefined), async () => {
      await noToken.client.send(command)
    })
    expect(noToken.getHeaders()).toBeDefined()
    expect(noToken.getHeaders()?.[WAT_HEADER]).toBeUndefined()

    const emptyToken = makeClient()
    await runWithContext(makeRequestContext(''), async () => {
      await emptyToken.client.send(command)
    })
    expect(emptyToken.getHeaders()).toBeDefined()
    expect(emptyToken.getHeaders()?.[WAT_HEADER]).toBeUndefined()
  })

  it('registers on finalizeRequest with high priority', () => {
    const { options } = captureMiddleware()

    expect(options).toEqual(
      expect.objectContaining({
        step: 'finalizeRequest',
        priority: 'high',
      })
    )
  })

  it('passes through when commandName is missing or request is not an HttpRequest', async () => {
    const { middleware } = captureMiddleware()
    const expected = { output: { ok: true }, response: {} }
    const next = vi.fn().mockResolvedValue(expected)
    const handler = middleware(next, {} as HandlerExecutionContext)

    const missingCommandArgs = { input: {}, request: new HttpRequest({ hostname: 'example.com' }) }
    const res1 = await runWithContext(makeRequestContext('wat-token'), () => handler(missingCommandArgs))
    expect(res1).toBe(expected)
    expect(missingCommandArgs.request.headers[WAT_HEADER]).toBeUndefined()

    const plainRequest = { headers: {} as Record<string, string> }
    const invokeHandler = middleware(next, { commandName: 'InvokeSomething' } as HandlerExecutionContext)
    const res2 = await runWithContext(makeRequestContext('wat-token'), () =>
      invokeHandler({ input: {}, request: plainRequest })
    )
    expect(res2).toBe(expected)
    expect(plainRequest.headers[WAT_HEADER]).toBeUndefined()
    expect(next).toHaveBeenCalledTimes(2)
  })
})
