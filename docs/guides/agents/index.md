# Agents

The `agents` subsystem defines the executable agent hierarchy, orchestration shells, external framework adapters, and per-invocation execution contexts in `@google/adk`. Every agent extends `BaseAgent`, which manages parent-child agent trees, lifecycle callbacks, and invocation cost tracking across single-agent and multi-agent runs:

- `BaseAgent`, `isBaseAgent`, `validateAgentName`, `BaseAgentState`, and `createBaseAgentState` - Abstract base class for all agents, providing hierarchy management, `beforeAgentCallback` and `afterAgentCallback` hooks, checkpoint state helpers, `clone`, standalone name validation, and `runAsync` and `runLive` entry points.
- `LlmAgent`, `Agent`, `isLlmAgent`, `validateGenerateContentConfig`, `InstructionProviderObject`, `isInstructionProviderObject`, `McpInstructionProvider`, `isMcpInstructionProvider`, `McpInstructionProviderOptions`, `McpPromptArgumentsProvider`, `OnModelErrorCallback`, `SingleOnModelErrorCallback`, `OnToolErrorCallback`, and `SingleOnToolErrorCallback` - Language-model agent supporting dynamic and static instructions (`staticInstruction`), MCP prompt instructions (`McpInstructionProvider`), tools, model error recovery (`onModelErrorCallback`), tool error recovery (`onToolErrorCallback`), structured schemas, context compactors, planners, code executors, generation config validation, resumable pause handling, and agent transfer.
- `SequentialAgent`, `SequentialAgentState`, `createSequentialAgentState`, `ParallelAgent`, `LoopAgent`, `LoopAgentState`, and `createLoopAgentState` - Deterministic orchestration agents that run `subAgents` in sequence, concurrently on isolated branches, or repeatedly until escalation or pause.
- `LangGraphAgent`, `isLangGraphAgent`, `getLastHumanMessages`, `LangGraphHumanMessage`, `LangGraphAIMessage`, and `LangGraphSystemMessage` - Adapter agent that wraps a compiled LangGraph state graph (`CompiledGraphLike`) for single-turn and multi-turn execution.
- `InvocationContext`, `ReadonlyContext`, `Context`, `CallbackContext`, `ContextCacheConfig`, `injectSessionState`, `LlmCallsLimitExceededError`, and `isLlmCallsLimitExceededError` - Per-invocation state and resumability containers, callback and tool context wrappers, context caching configuration, instruction template interpolation, and shared LLM call budget enforcement.
- `RunConfig`, `createRunConfig`, `StreamingMode`, `LiveRequestQueue`, `ActiveStreamingTool`, `TranscriptionEntry`, and `RealtimeCacheEntry` - Runtime configuration (including `customMetadata` and `a2aMetadata`), bidirectional request queueing, live streaming tool tracking, and audio transcription and realtime audio buffering.

## Introduction

An ADK application models each autonomous unit or orchestration stage as a `BaseAgent` instance. At run time, `Runner.runAsync` or `Runner.runLive` constructs a root `InvocationContext` carrying the active `Session`, `RunConfig`, service handles, and a shared cost manager, then delegates execution to `rootAgent.runAsync` or `rootAgent.runLive`.

When an agent delegates to child agents in `subAgents`, each child receives a cloned `InvocationContext` bound to that child agent while sharing the root invocation's LLM call counter. Read-only instruction providers inspect the run through `ReadonlyContext`, while lifecycle and model callbacks mutate `session.state` and save session artifacts through `Context`, which is also exported as `CallbackContext`.

## Get started

Build a two-stage `SequentialAgent` pipeline where a research `LlmAgent` calls a `FunctionTool` and writes its result to `session.state` via `outputKey`, and a writer `LlmAgent` reads that state placeholder to produce the final response:

```ts
import {
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
  SequentialAgent,
  isFinalResponse,
  stringifyContent,
} from '@google/adk';
import {z} from 'zod';

const lookupCityFact = new FunctionTool({
  name: 'lookup_city_fact',
  description: 'Returns a short fact about a city.',
  parameters: z.object({
    city: z.string().describe('City name.'),
  }),
  execute: async ({city}) => ({
    city,
    fact: `${city} is known for its historic architecture.`,
  }),
});

const researcher = new LlmAgent({
  name: 'researcher',
  model: 'gemini-flash-latest',
  instruction: 'Look up a city fact and store a summary.',
  tools: [lookupCityFact],
  outputKey: 'research_notes',
});

const writer = new LlmAgent({
  name: 'writer',
  model: 'gemini-flash-latest',
  instruction: 'Write a one-sentence travel headline using: {research_notes}',
});

export const pipeline = new SequentialAgent({
  name: 'travel_headline_pipeline',
  subAgents: [researcher, writer],
});

export async function runPipeline(): Promise<string[]> {
  const runner = new InMemoryRunner({
    agent: pipeline,
    appName: 'agents_guide_demo',
  });

  const session = await runner.sessionService.createSession({
    appName: 'agents_guide_demo',
    userId: 'user_1',
  });

  const outputs: string[] = [];
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {
      role: 'user',
      parts: [{text: 'Tell me about Kyoto.'}],
    },
  })) {
    if (isFinalResponse(event)) {
      outputs.push(`${event.author}: ${stringifyContent(event)}`);
    }
  }
  return outputs;
}
```

## How it works

Every call to `agent.runAsync(parentContext)` or `agent.runLive(parentContext)` follows a uniform lifecycle managed by `BaseAgent`:

```mermaid
flowchart LR
  Caller["Runner or Parent Agent"] --> RunAsync["BaseAgent.runAsync"]
  RunAsync --> ChildCtx["Create child InvocationContext"]
  ChildCtx --> BeforeCb["beforeAgentCallback"]
  BeforeCb -->|returns Content| ShortCircuit["Yield event and stop"]
  BeforeCb -->|returns undefined| Impl["Subclass runAsyncImpl"]
  Impl --> Llm["LlmAgent"]
  Impl --> Workflow["SequentialAgent / ParallelAgent / LoopAgent"]
  Impl --> External["LangGraphAgent"]
  Llm --> AfterCb["afterAgentCallback"]
  Workflow --> AfterCb
  External --> AfterCb
```

1. **Tree construction and cloning**: `new BaseAgent(config)` calls `validateAgentName(config.name)` to enforce that `name` is an identifier (letters, digits, `_`, `$`, and `-`, starting with a letter, `_`, or `$`) other than `'user'`, checks for duplicate agent names across `subAgents` branches and between its own `name` and descendants (logging a warning that `findAgent()` returns the first match in a depth-first walk, without throwing), and links each child in `subAgents` by setting `child.parentAgent = this`. You can also call `validateAgentName` directly before constructing an agent. An agent instance can belong to only one parent; calling `agent.clone(overrides)` constructs a detached copy with recursively cloned `subAgents`.
2. **Context propagation and cost tracking**: `BaseAgent` creates a child `InvocationContext` for each agent call. The child context copies the parent's `invocationId`, `session`, `runConfig`, and internal cost manager so `ctx.incrementLlmCallCount()` enforces `runConfig.maxLlmCalls` across the entire invocation tree and throws `LlmCallsLimitExceededError` when exceeded.
3. **Lifecycle callbacks and context layers**:
   - `ReadonlyContext` exposes read-only `invocationId`, `agentName`, `userId`, `sessionId`, `session`, `userContent`, `state`, `a2aMetadata`, and `runConfig` (`Readonly<RunConfig> | undefined`) to `InstructionProvider` functions and `InstructionProviderObject` implementations. Because `InstructionProvider` outputs bypass automatic `{state}` and `{artifact.*}` interpolation, call `await injectSessionState(template, readonlyContext)` inside custom `InstructionProvider` functions when you still want template placeholders populated. Object providers (such as `McpInstructionProvider`) passed to `LlmAgentConfig.instruction`, `LlmAgentConfig.globalInstruction`, or `GlobalInstructionPlugin` are wrapped in a closure on construction, so callers must retain their own reference to call `close()`.
   - `Context`, aliased as `CallbackContext`, extends `ReadonlyContext` with a delta-recording `state` (`State`), `actions` (`EventActions`), `loadArtifact`, `saveArtifact`, `getArtifactVersion`, `listArtifacts`, `searchMemory`, `saveCredential`, `loadCredential`, `requestCredential`, `getAuthResponse`, and `requestConfirmation`. `getArtifactVersion(filename, version?)` delegates to `invocationContext.artifactService.getArtifactVersion({filename, version})` and rejects with `'Artifact service is not initialized.'` when no artifact service is configured. Both `saveCredential` and `loadCredential` delegate to `invocationContext.credentialService` (configured on `Runner` or `InvocationContext`) and reject when no credential service is initialized.
   - `beforeAgentCallback` runs before `runAsyncImpl`. If any callback in the list returns a `Content` object, `BaseAgent` yields an event carrying that content and skips both `runAsyncImpl` and `afterAgentCallback`. When callbacks return `undefined` but mutate `state` or any non-default field of `actions` (such as `artifactDelta`), `BaseAgent` still emits an event carrying `callbackContext.eventActions`.
   - `afterAgentCallback` runs after `runAsyncImpl` finishes. Returning a `Content` object appends an additional event with that content to event history as an additional agent response, while returning `undefined` leaves the agent's produced response unchanged (still emitting a delta event if `state` or `actions` changed).
4. **Live streaming and transcription helpers**:
   - `LiveRequestQueue` is an async FIFO queue of `LiveRequest` items (`content`, `blob`, `activityStart`, `activityEnd`, `close`) that feeds bidirectional `runLive` sessions and Compositional Function Calling (`runConfig.supportCfc`).
   - `ActiveStreamingTool` pairs a background `Task<void>` and an optional input `LiveRequestQueue` for live streaming tools stored in `invocationContext.activeStreamingTools`.
   - `TranscriptionEntry` records `{role, data}` entries (`Blob` or `Content`) in `invocationContext.transcriptionCache` for speech transcription, while `RealtimeCacheEntry` stores `{role, data, timestamp}` audio chunks (`Blob`, with `timestamp` in Unix epoch milliseconds matching `Event.timestamp`) on `invocationContext.inputRealtimeCache` and `invocationContext.outputRealtimeCache`. Both realtime cache fields are propagated across `clone()` and child agent contexts. With `runConfig.saveLiveBlob: true`, the live flow of `LlmAgent` fills both caches and saves them as artifacts at the end of a turn or on an interruption (see [Flows](../flows/index.md)).
5. **Cancellation and deterministic stream cleanup**:
   - `BaseAgent`, `LlmAgent`, `SequentialAgent`, `ParallelAgent`, and `LoopAgent` finalize inner sub-agent and flow async-generator loops deterministically so early consumer `break` or `next()` rejections await `return(undefined)` and close active telemetry spans cleanly. `LlmAgent.runAsync` also checks `context.abortSignal?.aborted` at the top of its turn loop before starting a new step.
   - `ParallelAgent` chains a branch-scoped `AbortController` to `context.abortSignal` (detaching the listener when the run completes normally), aborts sibling branch signals before closing all child generators concurrently with `Promise.allSettled` on early exit, direct sub-agent `actions.escalate = true` short-circuiting, or sibling failure, suppresses `onAgentErrorCallback` on cancelled branches via `isInvocationCancellation`, and avoids `unhandledRejection` when pending branch steps reject while the merger yields or closes finished branches.
   - `LoopAgent`, `SequentialAgent`, and `ParallelAgent` return immediately when `subAgents` is empty, and both `LoopAgent` and `SequentialAgent` check `context.abortSignal?.aborted` at the top of their outer and per-sub-agent loops (and before `runLive` mutates sub-agent `tools` or `instruction` in `SequentialAgent`) so aborted invocations exit immediately without spinning or invoking subsequent sub-agents.
6. **Resumable pause detection and checkpoint state primitives**:
   - When `InvocationContext.resumabilityConfig?.isResumable` is `true`, `InvocationContext.shouldPauseInvocation(event)` returns `true` for non-partial events carrying an unresolved long-running function call (excluding synchronously completed `NodeTool` calls and calls already answered on a descendant user sub-branch). `LlmAgent` finishes the active step so long-running tools execute, pauses before starting another LLM call (preserving parent delegation state in `finally` if a resumed sub-agent pauses), and otherwise yields `endOfAgent: true` when finishing unpaused. `SequentialAgent` and `LoopAgent` emit per-step checkpoints (`SequentialAgentState` and `LoopAgentState`), resume from saved `currentSubAgent` (warning and restarting from `0` if missing), preserve paused child states, reset descendants after unpaused iterations, and omit `endOfAgent: true` on pause. `ParallelAgent` emits an initial `BaseAgentState` checkpoint, resets child states on fresh runs, skips finished sub-agents when resuming, short-circuits remaining siblings when a direct sub-agent sets `actions.escalate = true`, and emits `endOfAgent: true` only when unpaused and either escalated or all sub-agents finished.
   - `BaseAgentState` (`createBaseAgentState`), `SequentialAgentState` (`createSequentialAgentState`), `LoopAgentState` (`createLoopAgentState`), `InvocationContext` state helpers (`agentStates`, `endOfAgents`, `isResumable`, `setAgentState`, `resetSubAgentStates`, `populateInvocationAgentStates`), and protected `BaseAgent` helpers (`loadAgentState`, `createAgentStateEvent`) manage checkpoint state keyed by `agent.name`, while `Runner.determineAgentForResumption` skips checkpoint events (`agentState` and `endOfAgent`) when routing follow-up turns.
7. **Structured output, toolset prefixes, and multi-tool search bypass**:
   - `outputSchema` can be combined with `tools` (and `BaseToolset.toolNamePrefix`) and agent transfers (`subAgents`, parent, and peers) on `LlmAgent` without overriding `disallowTransferToParent` or `disallowTransferToPeers`: Vertex AI Gemini 2.0+ models use native `responseSchema` alongside tools and transfer targets, while other models receive an internal `set_model_response` tool during turn-by-turn runs when tools or transfer targets are present (and native `responseSchema` otherwise), and `LlmAgent` resolves `BaseToolset` entries via `getToolsWithPrefix(context)` so `toolNamePrefix` applies cleanly across turns.
   - Because `disallowTransferToParent` and `disallowTransferToPeers` default to `false` even when `outputSchema` is set, `Runner` (`isRoutableLlmAgent`) routes subsequent user turns back to that sub-agent, and sub-agents under an `LlmAgent` parent receive `transfer_to_agent` (paired with `set_model_response` on models without native schema-plus-tools support). Set `disallowTransferToParent: true` and `disallowTransferToPeers: true` explicitly to isolate a structured-output sub-agent, omit `transfer_to_agent`, and route follow-up turns back to the root agent.
   - When multiple tools, `finish_task`, `set_model_response`, or reachable transfer targets are configured, `LlmAgent` wraps `GoogleSearchTool({bypassMultiToolsLimit: true})` in `GoogleSearchAgentTool` and substitutes `VertexAiSearchTool({bypassMultiToolsLimit: true})` with the registered Node-only `DiscoveryEngineSearchTool`.
8. **Model error recovery, tool error recovery, and transfer diagnostics**:
   - `LlmAgentConfig.onModelErrorCallback` (`OnModelErrorCallback`) runs after plugin `onModelErrorCallback` hooks whenever a model call throws an `Error` (excluding `abortSignal` cancellations and `LlmCallsLimitExceededError`), returning the first non-undefined `LlmResponse` through `afterModelCallback` and postprocessing. Unrecovered model errors yield `{errorCode, errorMessage}` events without running `afterModelCallback` or `responseProcessors`; errors thrown by `onModelErrorCallback` itself propagate to callers and `onAgentErrorCallback` / `onRunErrorCallback` hooks (including across agent transfers). Non-model errors thrown during `beforeModelCallback`, `LlmCallsLimitExceededError`, `afterModelCallback`, or postprocessing emit `errorCode: 'UNKNOWN_ERROR'` events without invoking `onModelErrorCallback`.
   - `LlmAgentConfig.onToolErrorCallback` (`OnToolErrorCallback`) runs callbacks in sequence whenever a tool fails to resolve or throws an error, using the first non-undefined returned record as the tool response.
   - In `runAsync` runs, while the built-in `transfer_to_agent` tool constrains `agent_name` to reachable targets, transfers queued with an unknown agent name via a custom tool/callback, request processor, or resumption path raise an `Error` naming the missing agent, listing all agents in the tree in pre-order (`Available agents:`), and listing possible causes and suggested fixes. During a normal model turn's postprocessing step, `LlmAgent` catches that `Error` and surfaces the diagnostic in the yielded `UNKNOWN_ERROR` event's `errorMessage` (without running `onModelErrorCallback`); during request preprocessing or resumption, the `Error` propagates directly. In `runLive` runs, transfers to an unknown agent name close the active live connection and return silently without throwing.

## Configuration options

Agents and invocations are configured through `BaseAgentConfig`, `LlmAgentConfig`, `LoopAgentConfig`, `LangGraphAgentConfig`, and `RunConfig`.

### `BaseAgentConfig`

Every agent class accepts the properties defined on `BaseAgentConfig`:

| Option                | Type                  | Default  | Description                                                                                                                              |
| :-------------------- | :-------------------- | :------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                | `string`              | Required | Identifier (letters, digits, `_`, `$`, `-`; starts with letter, `_`, or `$`). Cannot be `'user'`.                                        |
| `description`         | `string`              | `''`     | Capability summary used by parent LLM agents when deciding whether to transfer control.                                                  |
| `subAgents`           | `BaseAgent[]`         | `[]`     | Child agents in the hierarchy. Each child's `parentAgent` is assigned to this agent on construction.                                     |
| `beforeAgentCallback` | `BeforeAgentCallback` | `[]`     | Callback or array of callbacks invoked before `runAsyncImpl`. Returning `Content` skips `runAsyncImpl`.                                  |
| `afterAgentCallback`  | `AfterAgentCallback`  | `[]`     | Callback or array of callbacks invoked after `runAsyncImpl` completes. Returning `Content` appends an additional event to event history. |

`BaseAgentConfig` also extends `BaseNodeConfig`, so every agent accepts workflow node options such as `retryConfig`, `timeout`, `inputSchema`, `outputSchema`, and `stateSchema` when run inside a `Workflow`.

### `LlmAgentConfig`

The `LlmAgentConfig` interface extends `BaseAgentConfig` with model, instruction, tool, schema, and callback settings:

| Option                     | Type                                                         | Default       | Description                                                                                                                                                                                                                                                                                                                                                                                     |
| :------------------------- | :----------------------------------------------------------- | :------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `model`                    | `string \| BaseLlm`                                          | Inherited     | Model name or `BaseLlm` instance. Resolves from the nearest ancestor `LlmAgent` when omitted.                                                                                                                                                                                                                                                                                                   |
| `instruction`              | `string \| InstructionProvider \| InstructionProviderObject` | `''`          | Dynamic agent instruction string supporting `{state_key}` interpolation, a function receiving `ReadonlyContext`, or an `InstructionProviderObject` (wrapped in a closure on construction; retain a reference to call `close()`). Routed to user content when `staticInstruction` is set.                                                                                                        |
| `staticInstruction`        | `ContentUnion`                                               | `undefined`   | Static instruction content sent literally as system instruction (with non-text parts pinned as a leading cacheable prefix) without placeholder substitution.                                                                                                                                                                                                                                    |
| `globalInstruction`        | `string \| InstructionProvider \| InstructionProviderObject` | `''`          | **Deprecated:** Use `GlobalInstructionPlugin` instead. Root-agent instruction prepended to every agent in the tree (object providers are wrapped in a closure on construction); logs a once-per-agent deprecation warning when non-empty.                                                                                                                                                       |
| `tools`                    | `ToolUnion[]`                                                | `[]`          | `BaseTool`, `BaseToolset`, or `BaseNode` instances exposed to the model; wraps search tools configured with `bypassMultiToolsLimit: true` when paired with other tools or transfer targets.                                                                                                                                                                                                     |
| `generateContentConfig`    | `GenerateContentConfig`                                      | `undefined`   | Model generation parameters such as `temperature` and `maxOutputTokens`.                                                                                                                                                                                                                                                                                                                        |
| `disallowTransferToParent` | `boolean`                                                    | `false`       | Prevents the model from transferring control back to `parentAgent`. Setting `true` also prevents this agent from continuing to reply to the end-user and transfers control back to the parent agent in the next turn.                                                                                                                                                                           |
| `disallowTransferToPeers`  | `boolean`                                                    | `false`       | Prevents the model from transferring control to sibling agents.                                                                                                                                                                                                                                                                                                                                 |
| `includeContents`          | `'default' \| 'none'`                                        | `'default'`   | Controls whether prior conversation history is included in model requests.                                                                                                                                                                                                                                                                                                                      |
| `inputSchema`              | `LlmAgentSchema`                                             | `undefined`   | Zod object or `@google/genai` `Schema` validating input when this agent is invoked as a tool.                                                                                                                                                                                                                                                                                                   |
| `outputSchema`             | `LlmAgentSchema`                                             | `undefined`   | Zod object or `@google/genai` `Schema` enforcing structured JSON output from the model. Can be used with `tools` and agent transfers without overriding parent or peer transfers (uses native `responseSchema` on Vertex AI Gemini 2.0+ or when no tools or transfer targets are present, or an internal `set_model_response` tool when tools or transfer targets are present on other models). |
| `outputKey`                | `string`                                                     | `undefined`   | Session state key where the agent's final non-thought text response is persisted via `actions.stateDelta` (parts with `thought: true` are filtered out).                                                                                                                                                                                                                                        |
| `codeExecutor`             | `BaseCodeExecutor`                                           | `undefined`   | Code executor used to run fenced code blocks emitted by the model.                                                                                                                                                                                                                                                                                                                              |
| `planner`                  | `BasePlanner`                                                | `undefined`   | Planner such as `BuiltInPlanner` or `PlanReActPlanner` applied before and after model calls.                                                                                                                                                                                                                                                                                                    |
| `contextCompactors`        | `BaseContextCompactor[]`                                     | `[]`          | Context compactors evaluated in priority order before `CONTENT_REQUEST_PROCESSOR`.                                                                                                                                                                                                                                                                                                              |
| `requestProcessors`        | `BaseLlmRequestProcessor[]`                                  | Default chain | Ordered request processor pipeline.                                                                                                                                                                                                                                                                                                                                                             |
| `responseProcessors`       | `BaseLlmResponseProcessor[]`                                 | Default chain | Ordered response processor pipeline.                                                                                                                                                                                                                                                                                                                                                            |
| `beforeModelCallback`      | `BeforeModelCallback`                                        | `[]`          | Callback or array of callbacks run before the model call; returning `LlmResponse` skips the model call.                                                                                                                                                                                                                                                                                         |
| `afterModelCallback`       | `AfterModelCallback`                                         | `[]`          | Callback or array of callbacks run after the model call; returning `LlmResponse` replaces the model response.                                                                                                                                                                                                                                                                                   |
| `onModelErrorCallback`     | `OnModelErrorCallback`                                       | `[]`          | Callback or array of callbacks invoked when a model call throws an `Error`; runs after plugin `onModelErrorCallback` hooks, and returning `LlmResponse` recovers the call through `afterModelCallback` and postprocessing.                                                                                                                                                                     |
| `beforeToolCallback`       | `BeforeToolCallback`                                         | `[]`          | Callback or array of callbacks run before tool execution; returning a record skips the tool call.                                                                                                                                                                                                                                                                                               |
| `afterToolCallback`        | `AfterToolCallback`                                          | `[]`          | Callback or array of callbacks run after tool execution; returning a record replaces the tool result.                                                                                                                                                                                                                                                                                           |
| `onToolErrorCallback`      | `OnToolErrorCallback`                                        | `[]`          | Callback or array of callbacks invoked when a tool fails to resolve or throws an error; returning a record replaces the tool error response.                                                                                                                                                                                                                                                    |

`new LlmAgent(config)` calls `validateGenerateContentConfig(config.generateContentConfig)`, which is also exported for standalone validation. Setting `tools`, `systemInstruction`, or `responseSchema` inside `generateContentConfig` throws an error; configure tools, instructions, and output schemas directly on `LlmAgentConfig`.

### Workflow and LangGraph agent configurations

`SequentialAgent` and `ParallelAgent` take `BaseAgentConfig` directly, while `LoopAgent` and `LangGraphAgent` introduce dedicated configuration interfaces:

| Interface              | Option          | Type                | Default                   | Description                                                                                               |
| :--------------------- | :-------------- | :------------------ | :------------------------ | :-------------------------------------------------------------------------------------------------------- |
| `LoopAgentConfig`      | `maxIterations` | `number`            | `Number.MAX_SAFE_INTEGER` | Maximum loop passes over `subAgents` before stopping if no event sets `actions.escalate = true`.          |
| `LangGraphAgentConfig` | `graph`         | `CompiledGraphLike` | Required                  | Compiled LangGraph object providing `invoke` and optional `getState`, `getGraph`, and `checkpointer`.     |
| `LangGraphAgentConfig` | `instruction`   | `string`            | `''`                      | System instruction prepended as a `LangGraphSystemMessage` when the graph state has no existing messages. |

`SequentialAgent` runs `subAgents` one after another in order, and in `runLive` mode appends a `task_completed` function tool to each `LlmAgent` child so the model can signal turn completion. `ParallelAgent` runs `subAgents` concurrently in `runAsync` mode, assigning each child an isolated `branch` suffix (`"{parent}.{child}"`) while sharing `session.state`.

### `RunConfig`

`createRunConfig(params)` returns a `RunConfig` object with defaults filled in and validates `streamingMode` and `maxLlmCalls`:

| Option                        | Type                             | Default              | Description                                                                                                                                                                                           |
| :---------------------------- | :------------------------------- | :------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streamingMode`               | `StreamingMode`                  | `StreamingMode.NONE` | Response delivery mode: `StreamingMode.NONE` or `StreamingMode.SSE`. Passing `StreamingMode.BIDI` throws.                                                                                             |
| `maxLlmCalls`                 | `number`                         | `500`                | Invocation-wide cap on LLM calls. Values `<= 0` disable enforcement; exceeding a positive limit throws `LlmCallsLimitExceededError`.                                                                  |
| `supportCfc`                  | `boolean`                        | `false`              | Enables Compositional Function Calling by routing `LlmAgent.callLlmAsync` through `LiveRequestQueue` and `runLiveFlow`.                                                                               |
| `saveInputBlobsAsArtifacts`   | `boolean`                        | `false`              | **Deprecated:** Use `SaveFilesAsArtifactsPlugin` instead. Saves incoming user blobs to `artifactService` and replaces inline data with an artifact reference text part.                               |
| `enableAffectiveDialog`       | `boolean`                        | `false`              | Enables emotion-aware response adaptation on live sessions.                                                                                                                                           |
| `pauseOnToolCalls`            | `boolean`                        | `false`              | Suspends the agent loop after yielding a model event that contains function calls.                                                                                                                    |
| `speechConfig`                | `SpeechConfig`                   | `undefined`          | Voice and speech settings forwarded to `liveConnectConfig`.                                                                                                                                           |
| `responseModalities`          | `Modality[]`                     | `undefined`          | Output modalities for live connections, overridden to `[Modality.TEXT]` when `supportCfc` is `true`.                                                                                                  |
| `outputAudioTranscription`    | `AudioTranscriptionConfig`       | `{}` (audio output)  | Output audio transcription configuration for live sessions. Omitted by default when `supportCfc` is `true` or `responseModalities` excludes `Modality.AUDIO`; pass `undefined` explicitly to disable. |
| `inputAudioTranscription`     | `AudioTranscriptionConfig`       | `{}` (per instance)  | Input audio transcription configuration for live sessions. Pass `undefined` explicitly to disable.                                                                                                    |
| `proactivity`                 | `ProactivityConfig`              | `undefined`          | Proactivity configuration for live sessions.                                                                                                                                                          |
| `realtimeInputConfig`         | `RealtimeInputConfig`            | `undefined`          | Realtime audio/video input configuration for live sessions.                                                                                                                                           |
| `contextWindowCompression`    | `ContextWindowCompressionConfig` | `undefined`          | Sliding-window context compression settings for live sessions.                                                                                                                                        |
| `sessionResumption`           | `SessionResumptionConfig`        | `undefined`          | Session resumption settings shallow-cloned onto `liveConnectConfig.sessionResumption` for live sessions.                                                                                              |
| `saveLiveBlob`                | `boolean`                        | `false`              | Saves the audio of each live turn to `artifactService` and yields an event that references each saved file.                                                                                           |
| `plainTextToolConfirmation`   | `boolean`                        | `undefined`          | Allows plain-text user replies to resolve pending `requireConfirmation` tool gates.                                                                                                                   |
| `allowRemoteToolConfirmation` | `boolean`                        | `undefined`          | Allows A2A remote messages to resolve `requireConfirmation` tool gates when set to `true`.                                                                                                            |
| `a2aMetadata`                 | `Record<string, unknown>`        | `undefined`          | Request-level metadata forwarded from an incoming A2A request or caller.                                                                                                                              |
| `customMetadata`              | `Record<string, unknown>`        | `undefined`          | Custom metadata for the current invocation.                                                                                                                                                           |

Calling `createRunConfig` with `maxLlmCalls > Number.MAX_SAFE_INTEGER` throws an error, and calling it with `maxLlmCalls <= 0` logs a warning that LLM call enforcement is disabled.

## Advanced applications

The examples below show how to combine workflow agents with custom `BaseAgent` subclasses, wrap a compiled LangGraph graph in `LangGraphAgent`, and catch `LlmCallsLimitExceededError`.

### Custom `BaseAgent` with `ParallelAgent`, `LoopAgent`, and `SequentialAgent`

Subclass `BaseAgent` by implementing both `runAsyncImpl` and `runLiveImpl`, record artifact revisions in `actions.artifactDelta` when `ctx.artifactService` is present, and set `actions.escalate = true` to exit an enclosing `LoopAgent`:

```ts
import {
  BaseAgent,
  Event,
  InvocationContext,
  LoopAgent,
  ParallelAgent,
  SequentialAgent,
  createEvent,
} from '@google/adk';

class QualityGateAgent extends BaseAgent {
  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const priorAttempts = ctx.session.state['attempts'];
    const attempts =
      (typeof priorAttempts === 'number' ? priorAttempts : 0) + 1;
    const passed = attempts >= 2;

    const artifactDelta: Record<string, number> = {};
    if (passed && ctx.artifactService) {
      const filename = 'quality_gate.txt';
      const version = await ctx.artifactService.saveArtifact({
        filename,
        artifact: {text: `Approved in ${ctx.appName} on attempt ${attempts}.`},
      });
      artifactDelta[filename] = version;
    }

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      actions: {
        stateDelta: {attempts},
        ...(Object.keys(artifactDelta).length > 0 ? {artifactDelta} : {}),
        escalate: passed,
      },
      content: {
        role: 'model',
        parts: [
          {text: passed ? 'Quality check passed.' : 'Needs another pass.'},
        ],
      },
    });
  }

  protected override async *runLiveImpl(
    _ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* [];
    throw new Error('Live mode is not supported for QualityGateAgent.');
  }
}

export const reviewWorkflow = new SequentialAgent({
  name: 'workflow_root',
  subAgents: [
    new ParallelAgent({
      name: 'parallel_gather',
      subAgents: [new QualityGateAgent({name: 'initial_check'})],
    }),
    new LoopAgent({
      name: 'refinement_loop',
      maxIterations: 3,
      subAgents: [new QualityGateAgent({name: 'quality_gate'})],
    }),
  ],
});
```

### Wrapping a compiled LangGraph graph with `LangGraphAgent`

Pass any object satisfying `CompiledGraphLike` to `new LangGraphAgent(config)`. When `graph.checkpointer` is truthy, `LangGraphAgent` requires `graph.getState(config)` and forwards only the trailing contiguous user messages returned by `getLastHumanMessages(ctx.session.events)` because prior turns are persisted by the checkpointer under `configurable.thread_id = ctx.session.id`; when `graph.checkpointer` is absent, it skips `getState` and replays all prior user and self-authored turns from `ctx.session.events`. If `graph.invoke(...)` returns no messages, `LangGraphAgent` throws an error:

```ts
import {
  CompiledGraphLike,
  LangGraphAIMessage,
  LangGraphAgent,
} from '@google/adk';

const compiledGraph: CompiledGraphLike = {
  getGraph: () => ({}),
  checkpointer: undefined,
  getState: () => ({values: {}}),
  invoke: async ({messages}) => {
    const last = messages[messages.length - 1];
    const lastText = typeof last?.content === 'string' ? last.content : '';
    const reply: LangGraphAIMessage = {
      type: 'ai',
      content: `Graph processed: ${lastText}`,
    };
    return {
      messages: [...messages, reply],
    };
  },
};

export const graphAgent = new LangGraphAgent({
  name: 'graph_specialist',
  description: 'Runs a compiled LangGraph state machine.',
  instruction: 'Answer concisely.',
  graph: compiledGraph,
});
```

### Delegating execution with `RemoteA2AAgent`

For remote agent delegation, use `RemoteA2AAgent` from `@google/adk/a2a` (or `@google/adk`). `RemoteA2AAgent` delegates execution to a remote agent using the Agent-to-Agent (A2A) protocol:

```ts
import {RemoteA2AAgent} from '@google/adk/a2a';

export const remoteSpecialist = new RemoteA2AAgent({
  name: 'remote_billing_agent',
  description: 'Delegates billing questions to a remote A2A service.',
  agentCard: 'https://billing-agent.example.invalid/.well-known/agent.json',
});
```

### Fetching instructions from MCP prompts with `McpInstructionProvider`

In Node.js environments, `@google/adk` exports `McpInstructionProvider`, `isMcpInstructionProvider`, `McpInstructionProviderOptions`, and `McpPromptArgumentsProvider` (browser entry points export `InstructionProviderObject` and `isInstructionProviderObject` without pulling in `@modelcontextprotocol/sdk`).

`McpInstructionProvider` never calls `listPrompts()` and never forwards `context.state` implicitly: it sends only explicit static `arguments` or the record returned by your `arguments` callback. Because each `getInstruction(context)` call opens and closes an MCP session and instructions are resolved on every LLM step, prefer HTTP transports or caller-side caching when using multi-step agents instead of spawning a child process per step via `StdioConnectionParams`. Keep your own reference to the provider to call `close()` during shutdown:

```ts
import {
  GlobalInstructionPlugin,
  LlmAgent,
  McpInstructionProvider,
} from '@google/adk';

export const mcpInstructionProvider = new McpInstructionProvider({
  connectionParams: {
    type: 'StreamableHTTPConnectionParams',
    url: 'http://localhost:8788/mcp',
  },
  promptName: 'supportAssistantPrompt',
  arguments: (ctx) => {
    const locale = ctx.state.get('locale');
    return typeof locale === 'string' ? {locale} : undefined;
  },
});

export const mcpAgent = new LlmAgent({
  name: 'mcpSupportAgent',
  model: 'gemini-flash-latest',
  instruction: mcpInstructionProvider,
});

export const globalInstructionPlugin = new GlobalInstructionPlugin(
  mcpInstructionProvider,
);
```

### Enforcing LLM call budgets with `LlmCallsLimitExceededError`

Set `runConfig.maxLlmCalls` to bound the total number of model calls across the root agent and all sub-agents in an invocation, and match the resulting error with `isLlmCallsLimitExceededError`:

```ts
import {InvocationContext, isLlmCallsLimitExceededError} from '@google/adk';

export function recordModelCallSafely(ctx: InvocationContext): boolean {
  try {
    ctx.incrementLlmCallCount();
    return true;
  } catch (err: unknown) {
    if (isLlmCallsLimitExceededError(err)) {
      return false;
    }
    throw err;
  }
}
```

## Limitations

- **Single parent per agent instance**: An agent instance can be registered in `subAgents` of only one parent agent. Call `agent.clone()` when reusing an agent configuration across multiple trees.
- **No `runLive` support on `ParallelAgent` or `LangGraphAgent`**: Calling `runLive` on `ParallelAgent` or `LangGraphAgent` throws `This is not supported yet for <AgentClass>.`. Use those agents inside `runAsync` workflows.
- **Deprecation of shell orchestrators in favor of `Workflow`**: `SequentialAgent`, `ParallelAgent`, and `LoopAgent` log a deprecation notice recommending `Workflow` for graph-based orchestration, though they remain supported as `LlmAgent` sub-agents.

## Related samples

- [samples/agents/](../../../samples/agents/README.md) - Runnable offline sample demonstrating `LlmAgent` (including `outputSchema` with prefixed `BaseToolset`), `SequentialAgent`, `ParallelAgent`, `LoopAgent`, `LangGraphAgent`, lifecycle callbacks, artifact saving, credential callbacks, and `LlmCallsLimitExceededError`.

## Related guides

- [Flows](../flows/index.md) - Request and response processors, `handleFunctionCallsLive`, `supportCfc`, and `AudioTranscriber`.
- [Tools](../tools/index.md) - `BaseTool`, `FunctionTool`, `LongRunningFunctionTool`, `AgentTool`, and `ToolContext`.
- [Sessions](../sessions/index.md) - `Session`, `State`, and session persistence services.
- [Events](../events/event/index.md) - `Event`, `EventActions`, and `isFinalResponse`.
