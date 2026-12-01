<div align="center">
  <a href="https://aws.amazon.com/bedrock/agentcore/">
    <img width="150" height="150" alt="Bedrock AgentCore" src="https://github.com/user-attachments/assets/b8b9456d-c9e2-45e1-ac5b-760f21f1ac18" />
  </a>

  <h1>Bedrock AgentCore SDK for TypeScript</h1>

  <p>Deploy AI agents to AWS with VM-level isolation and zero infrastructure</p>

  <p>
    <a href="https://www.npmjs.com/package/bedrock-agentcore"><img alt="npm version" src="https://img.shields.io/npm/v/bedrock-agentcore"/></a>
    <a href="https://www.typescriptlang.org/"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.5+-blue"/></a>
    <a href="https://nodejs.org/"><img alt="Node.js" src="https://img.shields.io/badge/Node.js-20+-green"/></a>
    <a href="https://github.com/aws/bedrock-agentcore-sdk-typescript/blob/main/LICENSE"><img alt="License" src="https://img.shields.io/badge/License-Apache%202.0-blue"/></a>
  </p>

  <p>
    <a href="https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html">Documentation</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://github.com/awslabs/bedrock-agentcore-samples-typescript">Samples</a>
    &nbsp;&nbsp;|&nbsp;&nbsp;
    <a href="https://github.com/aws/bedrock-agentcore-sdk-python">Python SDK</a>
  </p>
</div>

---

## Why AgentCore?

- **Zero infrastructure** — No servers to provision, no containers to manage, no scaling to configure.
- **Session isolation** — Each agent session runs in its own VM. No shared state, no noisy neighbors.
- **Long-lived sessions** — Sessions persist across requests. Your agent maintains context without external storage.
- **Managed tools** — Secure code execution and browser automation, ready to use.
- **Credential management** — Centralized API keys and OAuth tokens, injected at runtime.

### Framework Compatibility

The SDK is designed to work with any agent framework. Here's how:

- **Runtime** — Deploy agents built with any framework. The `BedrockAgentCoreApp` accepts any request handler — plug in [Strands Agents](https://strandsagents.com), [Vercel AI SDK](https://ai-sdk.dev), [LangChain](https://js.langchain.com), or your own custom logic.
- **Tools** — Code Interpreter and Browser tools include built-in integrations for [Strands Agents](https://strandsagents.com) and [Vercel AI SDK](https://ai-sdk.dev), so tools can be passed directly to those frameworks' agents. For other frameworks, use the core clients (`CodeInterpreter`, `PlaywrightBrowser`) directly and wire them into your own tool definitions.
- **Identity** — Credential wrappers (`withAccessToken`, `withApiKey`) work with any async function, regardless of framework.

---

## Quick Start

```bash
npm install bedrock-agentcore @strands-agents/sdk
```

```typescript
import { BedrockAgentCoreApp } from 'bedrock-agentcore/runtime'
import { Agent, BedrockModel } from '@strands-agents/sdk'
import { z } from 'zod'

const agent = new Agent({
  model: new BedrockModel({ modelId: 'global.amazon.nova-2-lite-v1:0' }),
})

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    requestSchema: z.object({ prompt: z.string() }),
    process: async function* (request) {
      for await (const event of agent.stream(request.prompt)) {
        if (event.type === 'modelContentBlockDeltaEvent' && event.delta?.type === 'textDelta') {
          yield { event: 'message', data: { text: event.delta.text } }
        }
      }
    },
  },
})

app.run()
```

Use `requestSchema` to validate agent entrypoint input. Keep user prompts typed as strings and pass only prompt text
to the agent framework.

`BedrockAgentCoreApp` creates an AgentCore Runtime-compliant server—handling request parsing, streaming responses, and session management for seamless deployment.

Building multi-agent systems? Host agents on AgentCore's [A2A protocol](https://a2a-protocol.org/) path with `serveA2A` — see the [runtime guide](src/runtime/README.md#a2a-protocol-support).

---

## Build Warmup Hook

On platform version V2, AgentCore Runtime can call a [build warmup hook](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-hooks.html) while it prepares your agent, before the runtime is `READY`. It sends two `POST` requests, first `memory` (load what every session needs, such as imports, models and caches) and then `disk` (read the files that sessions read at start). Set `warmupHook` with a handler for either, both or none:

```typescript
import { readFile } from 'fs/promises'
import { BedrockAgentCoreApp } from 'bedrock-agentcore/runtime'

let model: Model | undefined

const app = new BedrockAgentCoreApp({
  invocationHandler: {
    process: async (request) => model!.predict(request),
  },
  warmupHook: {
    path: '/warmup', // serves the hook at POST /warmup
    handlers: {
      memory: async () => {
        model = await loadModel() // runs before the runtime is READY; sessions start with what's loaded here
      },
      disk: async () => {
        for (const file of ['/app/config/agent.json']) {
          await readFile(file)
        }
      },
    },
  },
})

app.run()
```

The hook responds 200 after the handler resolves; a type without a handler, or a type the SDK doesn't know, also gets 200 (`skipped`). Only a missing or empty warmup type header gets 400. A rejected handler returns 500, which fails the create or update. The two calls share a 120-second limit. Configure the hook on the runtime:

```typescript
await client.send(
  new CreateAgentRuntimeCommand({
    // other runtime settings
    platformVersion: 'V2',
    hooksConfiguration: { build: { warmup: { action: { httpPost: { path: '/warmup' } } } } },
  })
)
```

- `warmupHook.path` must equal `httpPost.path`, and `warmupHook.port` must equal `httpPost.port`. Omit both ports to serve the hook on the app's serving port (`app.run({ port })`, default 8080).
- A hook on another port (for example `httpPost.port: 9000` and `warmupHook.port: 9000`) gets its own listener in the same process, on the same host as the serving port. `app.run()` starts it before the serving port.
- Handlers must be async and must not block the event loop: the server answers `/ping` only while a handler awaits. Run CPU-heavy work in a worker thread or child process. Generator functions are rejected when the app is constructed, because their body would never run.
- `handlers` may only have the keys `memory` and `disk`, each a function. Any other key (such as a typo like `memroy`) or a non-function value throws when the app is constructed. An empty `handlers` object is fine: every call is answered `skipped`.
- The path (1–32 characters from `A-Z a-z 0-9 . _ ~ / -`, starting with `/`, in canonical form) and the port (8000–12000) are validated when the app is constructed. A hook route that's already served on its port, such as `POST /invocations`, throws.
- Serve the hook from one process. The memory call reaches one process, so with several worker processes (for example Node's `cluster` module) only one of them is warmed.

---

## Tools

Give your agent secure code execution with three lines:

```typescript
import { CodeInterpreterTools } from 'bedrock-agentcore/experimental/code-interpreter/strands'
import { Agent, BedrockModel } from '@strands-agents/sdk'

const codeInterpreter = new CodeInterpreterTools({ region: 'us-east-1' })

const agent = new Agent({
  model: new BedrockModel({ modelId: 'global.amazon.nova-2-lite-v1:0' }),
  tools: codeInterpreter.tools,
})

// Agent can now execute code in a secure sandboxed environment
```

---

## Features

- **Runtime** — Secure, session-isolated compute → [Examples](https://github.com/awslabs/bedrock-agentcore-samples-typescript/tree/main/primitives/runtime)
- **A2A** — Agent-to-agent communication on the A2A protocol path → [Guide](src/runtime/README.md#a2a-protocol-support)
- **Code Interpreter** — Execute Python/JS/TS in a sandbox → [Examples](https://github.com/awslabs/bedrock-agentcore-samples-typescript/tree/main/primitives/tools/code-interpreter)
- **Browser** — Cloud-based web automation → [Examples](https://github.com/awslabs/bedrock-agentcore-samples-typescript/tree/main/primitives/tools/browser)
- **Web Search** — Search the web through a Gateway connector target → [Guide](docs/WEB_SEARCH.md)
- **Identity** — Manage API keys and OAuth tokens → [Examples](https://github.com/awslabs/bedrock-agentcore-samples-typescript/tree/main/primitives/identity)
- **Memory** — Persistent knowledge across sessions → [Guide](docs/MEMORY.md)
- **Harness** — Invoke a deployed Harness as a Strands agent (experimental) → [Guide](src/harness/integrations/strands/README.md)
- **Gateway** — Transform APIs into MCP tools (coming soon)
- **Observability** — OpenTelemetry tracing (coming soon)

---

## Installation

```bash
npm install bedrock-agentcore
```

**Prerequisites:** Node.js 20+, [AWS credentials](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), [AgentCore access](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html)

---

## Deployment

- [Sample Applications](https://github.com/awslabs/bedrock-agentcore-samples-typescript) — Working examples with deployment templates
- [CloudFormation](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/AWS_BedrockAgentCore.html) — Infrastructure as code
- [AWS CDK](https://docs.aws.amazon.com/cdk/api/v2/docs/aws-cdk-lib.aws_bedrockagentcore-readme.html) — Infrastructure as code
- [Deployment Guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/getting-started-custom.html) — Step-by-step walkthrough

---

## Resources

- [AgentCore Documentation](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/what-is-bedrock-agentcore.html)
- [Python SDK](https://github.com/aws/bedrock-agentcore-sdk-python)

---

## License

Apache 2.0 — see [LICENSE](LICENSE)

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)
