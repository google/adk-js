# Flows

The LLM flow pipeline in the Agent Development Kit builds each `LlmRequest`, invokes the model, processes each `LlmResponse`, executes tool calls concurrently across turn-by-turn and live streaming sessions, reconnects dropped live sessions via resumption handles, and routes agent transfers. In `@google/adk`, the flow engine is integrated directly into `LlmAgent`, while processors and function-call helpers are exposed as composable units:

- `BaseLlmRequestProcessor` and `BaseLlmResponseProcessor` - Abstract base classes for processors that inspect or mutate `LlmRequest` before the model call and `LlmResponse` after the model call, optionally yielding `Event` objects.
- `CONTENT_REQUEST_PROCESSOR`, `CONTEXT_CACHE_REQUEST_PROCESSOR`, `ContextCacheRequestProcessor`, `isContextCacheRequestProcessor`, `INTERACTIONS_REQUEST_PROCESSOR`, `AgentTransferLlmRequestProcessor`, `ContextCompactorRequestProcessor`, `CodeExecutionResponseProcessor`, and `injectSessionState` - Built-in request and response processors, cross-package type guards, and instruction state-interpolation utility exported from `@google/adk`.
- `handleFunctionCallsLive`, `findEventByFunctionCallId`, `findMatchingFunctionCall`, and `isToolNotFound` - Function-calling helpers for live sessions, event correlation, and unresolvable tool detection.
- `createRunConfig`, `StreamingMode`, `FeatureName`, and `overrideFeatureEnabled` - Runtime configuration and feature-flag helpers for `supportCfc`, `sessionResumption`, `saveLiveBlob`, SSE streaming (including `FeatureName.PROGRESSIVE_SSE_STREAMING`), and LLM call limits.

## Introduction

Every turn of an `LlmAgent` runs through a three-stage flow that transforms session history and user input into model calls, tool executions, and output events:

1. **Preprocess**: Each `BaseLlmRequestProcessor` in `agent.requestProcessors` runs in order, populating `llmRequest.config`, `llmRequest.contents`, `llmRequest.toolsDict`, and `llmRequest.liveConnectConfig`. In turn-by-turn mode (`Runner.runAsync`), if a processor yields an event authored by the current agent on the active branch with `actions.transferToAgent`, `LlmAgent` dispatches to the target agent and returns; if it emits a final function-response event (such as `skipSummarization`), the step returns without calling the model. In both turn-by-turn and live modes, setting `invocationContext.endInvocation` stops preprocessing before the model call. Otherwise, each configured toolset and tool runs its `processLlmRequest` hook to register declarations or mutate `llmRequest`.
2. **Call the model**: In turn-by-turn mode through `Runner.runAsync`, `callLlmAsync` runs `beforeModelCallback`, increments the invocation LLM call counter, calls `llm.generateContentAsync` or bridges to `runLiveFlow` when `runConfig.supportCfc` is enabled, runs `onModelErrorCallback` (plugins first, then `canonicalOnModelErrorCallbacks`) if the model call throws an `Error`, and runs `afterModelCallback`. In bidirectional streaming mode through `Runner.runLive`, `runLiveFlow` opens a `BaseLlmConnection`, drains `invocationContext.liveRequestQueue` in `runSendLoop`, processes server responses in `runReceiveLoop`, and transparently reconnects when a session resumption handle is available.
3. **Postprocess**: Each `BaseLlmResponseProcessor` in `agent.responseProcessors` runs in order and the merged model event is yielded. Streamed `partial: true` events carrying `functionCall` parts are yielded immediately without executing tools until the final non-partial aggregated event arrives, so only non-partial `functionCall` parts execute concurrently via `Promise.allSettled` (`handleFunctionCallsAsync` in turn-by-turn mode or `handleFunctionCallsLive` in live mode) and merge in original call order, and any `transferToAgent` action delegates to the target agent.

## Get started

Add a custom `BaseLlmRequestProcessor` and `BaseLlmResponseProcessor` to an `LlmAgent`:

```ts
import {
  BaseLlmRequestProcessor,
  BaseLlmResponseProcessor,
  CONTENT_REQUEST_PROCESSOR,
  Event,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  appendInstructions,
} from '@google/adk';

class LocaleRequestProcessor extends BaseLlmRequestProcessor {
  async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const rawLocale = invocationContext.session.state['locale'];
    const locale = typeof rawLocale === 'string' ? rawLocale : 'en-US';
    appendInstructions(llmRequest, [`Respond using locale ${locale}.`]);
    yield* [];
  }
}

class TagResponseProcessor extends BaseLlmResponseProcessor {
  async *runAsync(
    _invocationContext: InvocationContext,
    llmResponse: LlmResponse,
  ): AsyncGenerator<Event, void, void> {
    const content = llmResponse.content;
    const parts = content?.parts;
    const firstPart = parts?.[0];
    if (content && parts && firstPart?.text) {
      content.parts = [
        {...firstPart, text: `[verified] ${firstPart.text}`},
        ...parts.slice(1),
      ];
    }
    yield* [];
  }
}

export const agent = new LlmAgent({
  name: 'assistantAgent',
  model: 'gemini-flash-latest',
  instruction: 'Answer user questions concisely.',
  requestProcessors: [new LocaleRequestProcessor(), CONTENT_REQUEST_PROCESSOR],
  responseProcessors: [new TagResponseProcessor()],
});
```

## How it works

1. **Default request processor chain**: When `config.requestProcessors` is omitted, `LlmAgent` initializes `this.requestProcessors` in this order:
   - `BASIC_LLM_REQUEST_PROCESSOR`: Copies `agent.generateContentConfig`, sets `llmRequest.model`, and applies `agent.outputSchema` when `agent.mode !== 'task'`, `!invocationContext.liveRequestQueue && !invocationContext.runConfig?.supportCfc`, and neither `hasFunctionTools(agent)` nor `llmRequest.toolsDict` already contains tools (unless `canUseOutputSchemaWithTools(agent.canonicalModel)` is true on Vertex AI Gemini 2.0+). It detects whether an agent with `subAgents` or parent/peer transfer targets exposes `transfer_to_agent`. When `invocationContext.runConfig` is set, it also copies `responseModalities`, `speechConfig`, `inputAudioTranscription`, `outputAudioTranscription`, `realtimeInputConfig`, `enableAffectiveDialog`, `proactivity`, `sessionResumption`, and `contextWindowCompression` onto `llmRequest.liveConnectConfig`.
   - `AUTH_PREPROCESSOR`: Resumes pending credential requests for `adk_request_credential` from user responses.
   - `REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR`: Resumes tool calls gated by `adk_request_confirmation` before instruction interpolation so confirmed `stateDelta` writes are visible to `{state_key}` placeholders. It registers `transfer_to_agent` before canonical tools when the agent has reachable transfer targets so user-defined tools keep precedence, and `LlmAgent` dispatches confirmed `actions.transferToAgent` events directly during turn-by-turn preprocess.
   - `REQUEST_INPUT_LLM_REQUEST_PROCESSOR`: Resumes workflow and tool input interrupts for `adk_request_input` before instruction interpolation.
   - `IDENTITY_LLM_REQUEST_PROCESSOR`: Appends the agent `name` and `description` to the system instruction as a single sentence line with a trailing period.
   - `INSTRUCTIONS_LLM_REQUEST_PROCESSOR`: Resolves `agent.globalInstruction`, literal `agent.staticInstruction` (`ContentUnion`, sent unchanged without session-state interpolation, with non-text `inlineData` and `fileData` parts emitted as sequential references in `systemInstruction` and user contents in `llmRequest.contents`), and `agent.instruction` as a string or `InstructionProvider` (interpolating `{state}` and `{artifact.*}` placeholders on string instructions via `injectSessionState(template, readonlyContext)`). When `staticInstruction` is set (non-empty `string`, non-empty `PartUnion[]`, `Part`, or `Content`), dynamic `agent.instruction` is fenced inside `<<<BEGIN_SYSTEM_INSTRUCTION>>>` / `<<<END_SYSTEM_INSTRUCTION>>>` markers (eliding embedded markers with `<<<ELIDED_MARKER>>>`) and appended as `role: 'user'` content so `systemInstruction` stays stable for context caching. When the `set_model_response` workaround applies (including when `llmRequest.toolsDict` already holds tools), it appends the `set_model_response` prompt instruction only if not already present across `string`, `Part[]`, `Content`, or `Part` values.
   - `ContextCompactorRequestProcessor`: Inserted immediately before `CONTENT_REQUEST_PROCESSOR` when `config.contextCompactors` is non-empty, compacting older session events.
   - `CONTENT_REQUEST_PROCESSOR`: Preserves instruction contents populated by earlier processors across both `includeContents: 'default'` and `'none'`, filters out rewind markers and rewound invocations (`actions.rewindBeforeInvocationId`) before applying compaction ranges, and builds `llmRequest.contents` from `session.events`, filtering incomplete or internal branches, skipping events with missing, empty, or exclusively invisible parts (empty parts with no payload, or `thought: true` parts without a function call/response, thought signature, or server tool call/response, including events mixing those with live audio artifact references), and re-attributing events authored by other agents as user-role context (`For context:`). When `includeContents` is `'none'`, it applies the same branch and visibility filtering while locating the current turn start, skipping sibling-branch events (such as `ParallelAgent` branches). If a trailing `functionResponse` has no matching `functionCall` event in history, it logs the missing response IDs, event count, and event IDs at `logger.debug` (without raw event payloads) before throwing. When converting another agent's event, `CONTENT_REQUEST_PROCESSOR` excludes `thought: true` text parts and `thoughtSignature` metadata, drops foreign events that contain only thoughts or signatures, and summarizes foreign `functionCall` and `functionResponse` parts as plain text without leaking thought metadata. For the events of a live session, it turns each stored `inputTranscription` into `user` text and each stored `outputTranscription` into `model` text, joins consecutive transcription events of the same kind into one content, and leaves out the references to audio that `saveLiveBlob` saved. After building session contents, it pins non-text `staticInstruction` contents at index `0` ahead of history for prefix stability and places dynamic or subsequent instruction contents before the trailing continuous batch of ordinary user contents (after any non-user or `functionResponse` content and never ahead of a placed static prefix).
   - `CONTEXT_CACHE_REQUEST_PROCESSOR`: When `invocationContext.contextCacheConfig` is set, populates `llmRequest.cacheConfig` and scans active visible session events in reverse—filtering by agent author, branch prefix, and isolation scope while skipping rewound (`actions.rewindBeforeInvocationId`) and compacted events—to clone the latest `cacheMetadata` (incrementing `invocationsUsed` for active caches across different invocations) and record `llmRequest.cacheableContentsTokenCount` from `initialPromptTokenCount ?? promptTokenCount`. Use `isContextCacheRequestProcessor` for safe cross-package detection. During streaming, `LlmAgent.postprocess` passes through content-less `{partial: false, cacheMetadata}` responses so session history records active caches for reuse on follow-up steps and turns.
   - `NL_PLANNING_REQUEST_PROCESSOR`: Applies `thinkingConfig` and leaves request contents and `thought` flags untouched for `BuiltInPlanner`; for `PlanReActPlanner` and other `BasePlanner` subclasses, appends `buildPlanningInstruction` and strips `thought` flags from historical request parts.
   - `INTERACTIONS_REQUEST_PROCESSOR`: Populates interaction metadata when configured.
   - `CODE_EXECUTION_REQUEST_PROCESSOR`: Extracts inline data files, logs executed preprocessing code at `logger.debug`, converts historical code blocks when using a client-side `BaseCodeExecutor`, or attaches `BuiltInCodeExecutor` to `llmRequest`.
   - `TOOL_FILTER_REQUEST_PROCESSOR`: Populates `llmRequest.allowedTools` when tool filtering is active.
   - `AGENT_TRANSFER_LLM_REQUEST_PROCESSOR`: Appended unless `disallowTransferToParent && disallowTransferToPeers && !subAgents.length`, adding transfer instructions (including the sorted backtick-quoted agent list in `**NOTE**` and parent-agent fallback) and registering `TransferToAgentTool` with an enum-constrained `agent_name` parameter.
2. **Default response processor chain**: When `config.responseProcessors` is omitted, `LlmAgent` runs:
   - `NL_PLANNING_RESPONSE_PROCESSOR`: Applies `agent.planner.processPlanningResponse` to split or mark thought parts, skipping `BuiltInPlanner` instances that do not override `processPlanningResponse`.
   - `CODE_EXECUTION_RESPONSE_PROCESSOR`: Extracts fenced code blocks from model responses, executes them via `agent.codeExecutor`, logs executed code blocks at `logger.debug`, saves generated files as artifacts, and yields execution result events; for `BuiltInCodeExecutor`, saves generated `image/*` inline data parts as session artifacts and emits an `artifactDelta` event only when images are saved.
3. **Concurrent parallel function-call execution and `stateDelta` merging**:
   - When a model response contains multiple `functionCall` parts, both `LlmAgent` turn-by-turn execution and `handleFunctionCallsLive` dispatch all filtered calls concurrently via `Promise.allSettled` (awaiting all started calls before rethrowing any callback error) rather than awaiting each call sequentially. On JavaScript's single-threaded event loop, yielding `async` tools interleave across `await` points while synchronous or non-yielding `async` work runs to completion before yielding.
   - Each call receives its own deep-cloned `functionCall.args` and `Context` (`toolContext`), runs plugin and canonical `beforeToolCallbacks`, invokes the tool (converting unhandled errors or unresolvable tool names into `{error}` payloads after running plugin `onToolErrorCallback` hooks and canonical `onToolErrorCallbacks`), and runs plugin and canonical `afterToolCallbacks`.
   - Regardless of completion order, `functionResponse` parts in the merged `Event` preserve the model's original `functionCall` order. The merged `Event` keeps the `invocationId`, `author` and `branch` of the first response event.
   - `EventActions` from parallel calls are merged in call order, and when multiple parallel calls read and write the same key through `toolContext.state` and finish out of call order, the latest value recorded on `session.state` (along with its write-order stamp) is re-applied so out-of-order scalar, array, or nested-array updates are never overwritten by an earlier stale snapshot. Direct writes to `toolContext.actions.stateDelta` that bypass `toolContext.state` keep call-order precedence.
   - Custom TypeScript tools, parameters, and agent names use `camelCase` or `kebab-case`, whereas ADK framework built-in control tools (`transfer_to_agent` with `{agent_name}`, `stop_streaming` with `{function_name}`, `adk_request_credential`, `adk_request_confirmation`, and `adk_request_input`) use `snake_case` wire schemas shared across ADK runtimes.
4. **Live session resumption and multi-agent transfers (`runLiveFlow`)**:
   - `LlmAgent` seeds `invocationContext.liveSessionResumptionHandle` from `runConfig.sessionResumption?.handle` (or `Runner.runLive({liveSessionResumptionHandle})`) and updates it whenever the server emits `liveSessionResumptionUpdate.newHandle`.
   - When a resumption handle is active, `runLiveFlow` attaches `{handle, transparent: sessionResumption?.transparent ?? true}` to `llmRequest.liveConnectConfig.sessionResumption` and skips `connection.sendHistory(...)` because the server already holds the conversation state.
   - If the server sends `goAway` or the connection drops with a recoverable WebSocket/network error while a resumption handle is present, `runLiveFlow` tears down the current connection and reconnects up to 5 times; unrecoverable connection errors (such as close code `1007`) reject immediately without retrying.
   - When a live model turn invokes `transfer_to_agent`, `runLiveFlow` aborts the parent send loop, closes the parent connection, clears the parent's `liveSessionResumptionHandle` and `runConfig.sessionResumption.handle` so the target sub-agent opens a fresh live session (replaying history as needed), yields the sub-agent's live events, and restores the parent's context in `finally`.
   - When `invocationContext.abortSignal` fires (`Runner.runLive({abortSignal})`), `runLiveFlow` stops the send loop and closes the live connection at once, so a `receive()` that waits on an idle connection ends. It does the same when the signal is already aborted after `llm.connect` returns, and removes its `abort` listener when the connection attempt ends.
5. **Compositional Function Calling with `runConfig.supportCfc`**:
   - In `Runner.runAsync`, enabling `runConfig.supportCfc` verifies that the root `LlmAgent` model is Gemini 2.0 or newer and installs `BuiltInCodeExecutor` if not already set.
   - In `applyLiveRunConfig`, `supportCfc: true` forces `llmRequest.liveConnectConfig.responseModalities = [Modality.TEXT]`.
   - In `LlmAgent.callLlmAsync`, `supportCfc: true` increments the invocation LLM call counter, initializes `invocationContext.liveRequestQueue ??= new LiveRequestQueue()`, iterates `this.runLiveFlow(invocationContext)` inside a `try / finally` that guarantees `liveRequestQueue.close()`, runs `handleAfterModelCallback` on each event, yields partial events only when `runConfig.streamingMode === StreamingMode.SSE` while always yielding non-partial events, and closes `liveRequestQueue` when `turnComplete` is `true`. In `runOneStepAsync`, pre-processed `Event` items yielded under `supportCfc: true` are yielded directly without re-running `postprocess`.
6. **Live tool execution with `handleFunctionCallsLive`**:
   - `LlmAgent.postprocessLive` calls `handleFunctionCallsLive` whenever a live model response contains `functionCall` parts, running multiple calls in the same turn concurrently.
   - Regular synchronous and asynchronous tools execute via `tool.runAsync`, with `beforeToolCallbacks`, `onToolErrorCallbacks`, `afterToolCallbacks`, and plugin callbacks applied in the same order as turn-by-turn mode.
   - Async-generator `FunctionTool` instances where `execute` is an `async function*` are launched in a background `Task` via `tool._callLive({args, toolContext, invocationContext})` and registered in `invocationContext.activeStreamingTools[tool.name]`. Each yielded value is pushed to `invocationContext.liveRequestQueue` as a user `Content` message formatted as `"Function <name> returned: <value>"`, while the initial function call immediately returns `{status: 'The function is running asynchronously and the results are pending.'}`.
   - During `runSendLoop`, every incoming `LiveRequest` on `invocationContext.liveRequestQueue` is also forwarded to `activeStreamingTool.stream.send(liveRequest)` for any active tool with an input `stream` queue.
   - A function call with `name: 'stop_streaming'` and `args: {function_name: '<toolName>'}` cancels the active `Task` for `toolName`, waits up to 1 second for it to finish, and clears the stored task reference only if a concurrent call has not already replaced it with a newer `Task`.
7. **`outputSchema` with tools, error termination, and deterministic generator cleanup**:
   - In `LlmAgent.runOneStepAsync` (outside `'task'` mode, live sessions, `supportCfc`, and Vertex AI Gemini 2.0+), whenever `agent.tools`, `hasFunctionTools(agent)`, or `llmRequest.toolsDict` has tools—including tools added by a custom `BaseLlmRequestProcessor` after `BASIC_LLM_REQUEST_PROCESSOR`—`LlmAgent` deletes any earlier `responseSchema`, restores `generateContentConfig.responseMimeType` (or deletes `responseMimeType`), appends the `set_model_response` prompt instruction if missing across `string`, `Part[]`, `Content`, or `Part` `systemInstruction` shapes (even when custom `requestProcessors` omit `INSTRUCTIONS_LLM_REQUEST_PROCESSOR`), and attaches an internal `set_model_response` tool unless one is already registered. This internal tool stays active even when `llmRequest.allowedTools` filters other tools.
   - In `LlmAgent.runLiveFlow`, when `outputSchema` is configured outside `'task'` mode, `LlmAgent` logs a `logger.warn` notice that `outputSchema` is not supported in live mode and will be ignored (`'task'` mode uses `finish_task` instead).
   - Events and responses carrying `errorMessage` (even without `errorCode`) are not skipped as empty metadata events, so `LlmAgent.runAsync` yields them and terminates instead of issuing another model call.
   - `LlmAgent`, `CodeExecutionRequestProcessor`, `CodeExecutionResponseProcessor`, and live streaming tool dispatch finalize `AsyncGenerator` loops deterministically so `return(undefined)` runs on early exit, downstream errors, and `next()` rejections. In `handleFunctionCallsLive`, aborted streaming tools run non-blocking `generator.close()` (logging close failures with `[function]` so `stop_streaming` settles within 1 second and detaching `.catch(() => {})` on raced `generator.next()` promises to prevent `unhandledRejection`), while primary `next()` or `sendContent()` failures await `generator.close()` and log secondary close errors with `[function]` without masking the primary error.
8. **Resumable trailing function-call replay, silent pause propagation, and grounding metadata propagation**:
   - In `LlmAgent.runOneStepAsync`, when `invocationContext.isResumable` is `true`:
     - **Turn-window pause detection**: Scans backwards in the current invocation and branch across non-partial `functionCall` events, stopping at an earlier non-partial turn response with neither calls nor responses. A call stays paused if any unresolved long-running call ID lacks a later `user` `functionResponse`. For `adk_request_confirmation` gates, the scan checks the pinned original call ID, accepting `user` or call-author responses on the gate and call-author `functionResponse` events on a denied original call. For `NodeTool` calls, an agent `functionResponse` resolves the call when sub-branch events exist or the author configures that `NodeTool`.
     - **Short-circuit and resume-processor re-check**: Returns before `requestProcessors` when a paused call has no following `user` event. When a `user` event follows, it runs through `AUTH_PREPROCESSOR`, `REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR`, and `REQUEST_INPUT_LLM_REQUEST_PROCESSOR` so same-invocation `plainTextToolConfirmation` and `NodeTool` `adk_request_input` replies execute. It then re-checks before compaction, `CONTENT_REQUEST_PROCESSOR`, `CONTEXT_CACHE_REQUEST_PROCESSOR`, and toolset resolution, pausing if any call remains unanswered (including approved deferred confirmation tools, mixed confirmation-plus-LRO turns, and partially answered `[fastTool, lro1, lro2]` batches).
     - **Trailing and unexecuted call replay**: When no call stays paused and this agent has not emitted a later content event on the branch, replays unexecuted non-long-running calls after preprocessing populates `toolsDict`. This covers the turn's latest non-partial `functionCall` event authored by the current `LlmAgent`, including fast calls on a crashed mixed `[fast, lro]` turn once the LRO finishes. It never replays the same source event twice in one `runAsync` run, and ignores `'user'`-authored calls, foreign-agent calls, partial events, prior invocations, and sibling branches.
   - When a resumable `SequentialAgent`, `LoopAgent`, or delegated `LlmAgent` resumes a sub-agent (including a `ParallelAgent` on a descendant branch) that yields zero events without setting `endOfAgents[subAgent.name]`, the parent checks the current and descendant branches. If an unresolved long-running call remains (excluding `NodeTool` sub-branches completed via `markCompletedNodeToolCall` or an ancestor `functionResponse`), the parent preserves `agentState`, skips later steps or loop iterations, and omits `endOfAgent: true` until a matching user `functionResponse` arrives.
   - In `LlmAgent.callLlmAsync`, when temporary session state holds a non-empty plain-object `temp:_adk_grounding_metadata` and a tool sets `propagateGroundingMetadata: true` (such as `GoogleSearchAgentTool`, wrapped `GoogleSearchTool({bypassMultiToolsLimit: true})`, or `AgentTool({agent, propagateGroundingMetadata: true})`), `LlmAgent` attaches `groundingMetadata` to a shallow copy of the `LlmResponse`. This applies across plugin overrides, agent `afterModelCallback` overrides, and default responses, checking `llmRequest.toolsDict` first and caching resolved canonical tools on `invocationContext.canonicalToolsCache` (populated per step in `runOneStepAsync` and lazily on fallback in `callLlmAsync`) across streaming chunks without mutating inputs or persisting `temp:` state.
9. **Progressive SSE streaming (`FeatureName.PROGRESSIVE_SSE_STREAMING`)**:
   - Progressive SSE streaming is an experimental feature (`defaultOn: false`) enabled via `ADK_ENABLE_PROGRESSIVE_SSE_STREAMING=1` or `overrideFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING, true)` when running with `createRunConfig({streamingMode: StreamingMode.SSE})`.
   - When enabled, Gemini streaming responses emit `partial: true` text, thought, and `functionCall` chunks as they arrive and assemble the final `partial: false` event while preserving part order across contiguous merged thought/text runs and interleaved function calls.
   - `LlmAgent.postprocess` yields partial `functionCall` events immediately without executing them and defers tool execution until the final aggregated `partial: false` event arrives, ensuring each tool call executes once.

## Configuration options

The flow pipeline is configured through `LlmAgentConfig`, `RunConfig`, and `handleFunctionCallsLive` parameters.

### `LlmAgentConfig` flow options

The `LlmAgentConfig` interface configures the request and response processor chains, agent transfer rules, and model or tool callbacks on `new LlmAgent(config)`.

| Option                     | Type                         | Default       | Description                                                                                                                                                                                        |
| :------------------------- | :--------------------------- | :------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestProcessors`        | `BaseLlmRequestProcessor[]`  | Default chain | Ordered list of processors that build or mutate `LlmRequest` before each model call.                                                                                                               |
| `responseProcessors`       | `BaseLlmResponseProcessor[]` | Default chain | Ordered list of processors that inspect or mutate `LlmResponse` after each model call.                                                                                                             |
| `disallowTransferToParent` | `boolean`                    | `false`       | Prevents `AGENT_TRANSFER_LLM_REQUEST_PROCESSOR` from offering the parent agent as a transfer target.                                                                                               |
| `disallowTransferToPeers`  | `boolean`                    | `false`       | Prevents `AGENT_TRANSFER_LLM_REQUEST_PROCESSOR` from offering sibling agents as transfer targets.                                                                                                  |
| `includeContents`          | `'default' \| 'none'`        | `'default'`   | Controls whether `CONTENT_REQUEST_PROCESSOR` includes prior conversation history or only the current turn.                                                                                         |
| `staticInstruction`        | `ContentUnion`               | `undefined`   | Literal static instructions sent unchanged for cache-prefix stability; when set, dynamic `instruction` is fenced into user content.                                                                |
| `beforeModelCallback`      | `BeforeModelCallback`        | `undefined`   | Callback or array of callbacks invoked before calling the model; returning an `LlmResponse` skips the model call.                                                                                  |
| `afterModelCallback`       | `AfterModelCallback`         | `undefined`   | Callback or array of callbacks invoked after receiving an `LlmResponse`; returning an `LlmResponse` replaces it.                                                                                   |
| `onModelErrorCallback`     | `OnModelErrorCallback`       | `undefined`   | Callback or array of callbacks (`SingleOnModelErrorCallback`) invoked after plugin `onModelErrorCallback` hooks when a model call throws an `Error`; returning an `LlmResponse` recovers the turn. |
| `beforeToolCallback`       | `BeforeToolCallback`         | `undefined`   | Callback or array of callbacks invoked before executing a tool; returning a response object skips the tool execution.                                                                              |
| `afterToolCallback`        | `AfterToolCallback`          | `undefined`   | Callback or array of callbacks invoked after executing a tool; returning a response object replaces the tool response.                                                                             |
| `onToolErrorCallback`      | `OnToolErrorCallback`        | `undefined`   | Callback or array of callbacks invoked after plugin `onToolErrorCallback` when a tool fails to resolve or throws an error.                                                                         |

When `requestProcessors` or `responseProcessors` is omitted, `LlmAgent` constructs the default chain described in the previous section. Setting `disallowTransferToParent` and `disallowTransferToPeers` to `true` on an agent with no `subAgents` omits `AGENT_TRANSFER_LLM_REQUEST_PROCESSOR`, keeping the agent in single-agent flow mode so the runner returns control to the parent on the next turn.

### `RunConfig` flow options

The `RunConfig` interface controls streaming mode, Compositional Function Calling, live session resumption, live audio storage, output modalities, and LLM call limits for a single invocation.

| Option                     | Type                             | Default              | Description                                                                                                                                         |
| :------------------------- | :------------------------------- | :------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------- |
| `streamingMode`            | `StreamingMode`                  | `StreamingMode.NONE` | Set `StreamingMode.SSE` to yield partial streaming events during `runAsync`; `StreamingMode.NONE` yields complete turns.                            |
| `supportCfc`               | `boolean`                        | `false`              | Routes `callLlmAsync` through `runLiveFlow` with `Modality.TEXT` and `BuiltInCodeExecutor`.                                                         |
| `responseModalities`       | `Modality[]`                     | `undefined`          | Output modalities copied onto `llmRequest.liveConnectConfig`, overridden to `[Modality.TEXT]` when `supportCfc` is enabled.                         |
| `sessionResumption`        | `SessionResumptionConfig`        | `undefined`          | Live session resumption settings shallow-cloned onto `llmRequest.liveConnectConfig.sessionResumption` (`transparent` defaults to `true` on resume). |
| `contextWindowCompression` | `ContextWindowCompressionConfig` | `undefined`          | Sliding-window context compression settings copied onto `llmRequest.liveConnectConfig.contextWindowCompression`.                                    |
| `saveLiveBlob`             | `boolean`                        | `false`              | Saves the audio of each live turn to the artifact service and yields an event with a `fileData` reference to each saved file.                       |
| `maxLlmCalls`              | `number`                         | `500`                | Maximum number of LLM calls permitted in a single invocation; values `<= 0` disable enforcement.                                                    |
| `pauseOnToolCalls`         | `boolean`                        | `false`              | Suspends the agent loop immediately after yielding a model event that contains function calls.                                                      |

Passing `supportCfc: true` in `runConfig` switches turn-by-turn `callLlmAsync` execution onto the bidirectional live connection while still enforcing `maxLlmCalls`, applying `afterModelCallback`, and filtering partial events according to `StreamingMode`.

### `handleFunctionCallsLive` parameters

The `handleFunctionCallsLive` function accepts an options object describing the live function-call event and active tool registry.

| Option                 | Type                                   | Default     | Description                                                                                 |
| :--------------------- | :------------------------------------- | :---------- | :------------------------------------------------------------------------------------------ |
| `invocationContext`    | `InvocationContext`                    | Required    | Current invocation context holding `liveRequestQueue`, `activeStreamingTools`, and plugins. |
| `functionCallEvent`    | `Event`                                | Required    | Model event containing the `functionCall` parts to execute concurrently.                    |
| `toolsDict`            | `Record<string, BaseTool>`             | Required    | Map of callable tool names to `BaseTool` instances.                                         |
| `beforeToolCallbacks`  | `SingleBeforeToolCallback[]`           | Required    | Canonical before-tool callbacks to run after plugin callbacks.                              |
| `afterToolCallbacks`   | `SingleAfterToolCallback[]`            | Required    | Canonical after-tool callbacks to run after plugin callbacks.                               |
| `onToolErrorCallbacks` | `readonly SingleOnToolErrorCallback[]` | `[]`        | Optional canonical error callbacks invoked after plugin `onToolErrorCallback` hooks.        |
| `filters`              | `Set<string>`                          | `undefined` | Optional allowlist of `functionCall.id` values to execute.                                  |
| `toolConfirmationDict` | `Record<string, ToolConfirmation>`     | `undefined` | Per-call confirmation decisions keyed by `functionCall.id`.                                 |
| `resumeInputsDict`     | `Record<string, ResumeInputs>`         | `undefined` | Per-call resume payloads keyed by `functionCall.id`.                                        |

When `handleFunctionCallsLive` executes an async-generator `FunctionTool`, it registers the background `Task` under `invocationContext.activeStreamingTools[tool.name]` and preserves any `stream` queue already attached to that entry.

## Advanced applications

The examples below show how to execute parallel tool calls that share `toolContext.state`, how to run streaming tools with `stop_streaming` in live mode, how to configure live session resumption, how to save the audio of a live session, how to run Compositional Function Calling (`supportCfc: true`) on `LlmAgent`, how to combine context caching (`CONTEXT_CACHE_REQUEST_PROCESSOR`) with `staticInstruction`, and how to handle tool errors with `onToolErrorCallback`.

### Concurrent parallel tool calls and `toolContext.state`

When the model emits multiple `functionCall` parts in a single turn, `LlmAgent` executes them concurrently via `Promise.allSettled`, merges `functionResponse` parts in original call order, and preserves out-of-order `toolContext.state` scalar, array, and nested-object updates:

```ts
import {FunctionTool, InMemoryRunner, LlmAgent} from '@google/adk';
import {z} from 'zod';

const checkRegionHealth = new FunctionTool({
  name: 'checkRegionHealth',
  description: 'Checks region health and appends the region to checkedRegions.',
  parameters: z.object({region: z.string()}),
  execute: async ({region}, toolContext) => {
    const checked = toolContext?.state.get<string[]>('checkedRegions') ?? [];
    toolContext?.state.set('checkedRegions', [...checked, region]);
    return {region, healthy: true};
  },
});

const opsAgent = new LlmAgent({
  name: 'opsAgent',
  model: 'gemini-flash-latest',
  instruction: 'Check requested regions in parallel with checkRegionHealth.',
  tools: [checkRegionHealth],
});

export async function runParallelHealthCheck(): Promise<string[]> {
  const runner = new InMemoryRunner({agent: opsAgent, appName: 'ops-app'});
  const session = await runner.sessionService.createSession({
    appName: 'ops-app',
    userId: 'u-1',
  });

  let checkedRegions: string[] = [];
  for await (const event of runner.runAsync({
    userId: 'u-1',
    sessionId: session.id,
    newMessage: {
      role: 'user',
      parts: [{text: 'Check us-central1 and europe-west1.'}],
    },
  })) {
    const updated = event.actions.stateDelta['checkedRegions'];
    if (Array.isArray(updated)) {
      checkedRegions = updated.filter(
        (item): item is string => typeof item === 'string',
      );
    }
  }
  return checkedRegions;
}
```

### Streaming tools and `stop_streaming` in live mode

Pass an async generator function as `execute` in `FunctionTool` so `handleFunctionCallsLive` starts a background `Task` in `invocationContext.activeStreamingTools`, pushes each yielded value to `invocationContext.liveRequestQueue`, and stops the task when the model calls `stop_streaming`:

```ts
import {
  FunctionTool,
  InvocationContext,
  LiveRequestQueue,
  LlmAgent,
  PluginManager,
  createEvent,
  createSession,
  handleFunctionCallsLive,
} from '@google/adk';
import {z} from 'zod';

const monitorStockPrice = new FunctionTool({
  name: 'monitorStockPrice',
  description: 'Streams stock price updates.',
  parameters: z.object({stockSymbol: z.string()}),
  execute: async function* ({stockSymbol}) {
    yield `${stockSymbol}: $180.50`;
    yield `${stockSymbol}: $181.25`;
  },
});

const stopStreaming = new FunctionTool({
  name: 'stop_streaming',
  description: 'Stops an active streaming function by name.',
  parameters: z.object({function_name: z.string()}),
  execute: async () => ({}),
});

const liveRequestQueue = new LiveRequestQueue();
const agent = new LlmAgent({
  name: 'stockAgent',
  model: 'gemini-flash-latest',
  tools: [monitorStockPrice, stopStreaming],
});
const ctx = new InvocationContext({
  invocationId: 'inv-1',
  agent,
  session: createSession({id: 's-1', appName: 'stock-app', userId: 'u-1'}),
  liveRequestQueue,
  pluginManager: new PluginManager(),
});

await handleFunctionCallsLive({
  invocationContext: ctx,
  functionCallEvent: createEvent({
    invocationId: ctx.invocationId,
    author: agent.name,
    content: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-1',
            name: 'monitorStockPrice',
            args: {stockSymbol: 'GOOG'},
          },
        },
      ],
    },
  }),
  toolsDict: {
    monitorStockPrice,
    stop_streaming: stopStreaming,
  },
  beforeToolCallbacks: [],
  afterToolCallbacks: [],
});

await ctx.activeStreamingTools?.['monitorStockPrice']?.task?.promise;
export const firstUpdate = await liveRequestQueue.get();
// firstUpdate.content?.parts?.[0]?.text === "Function monitorStockPrice returned: GOOG: $180.50"
```

### Live session resumption (`runConfig.sessionResumption`)

Configure `sessionResumption` in `createRunConfig` so `Runner.runLive` records `liveSessionResumptionUpdate.newHandle` events and transparently reconnects on `goAway` or transient connection drops without replaying history:

```ts
import {
  InMemorySessionService,
  LiveRequestQueue,
  LlmAgent,
  Runner,
  createRunConfig,
} from '@google/adk';

export async function runResumableLiveSession(
  agent: LlmAgent,
  resumeHandle?: string,
): Promise<string | undefined> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'live-app',
    userId: 'u-1',
  });
  const runner = new Runner({
    appName: 'live-app',
    agent,
    sessionService,
  });
  const liveRequestQueue = new LiveRequestQueue();
  let latestHandle = resumeHandle;

  for await (const event of runner.runLive({
    userId: 'u-1',
    sessionId: session.id,
    liveRequestQueue,
    runConfig: createRunConfig({
      sessionResumption: {transparent: true, handle: latestHandle},
    }),
  })) {
    if (event.liveSessionResumptionUpdate?.newHandle) {
      latestHandle = event.liveSessionResumptionUpdate.newHandle;
    }
  }

  return latestHandle;
}
```

### Live audio storage (`runConfig.saveLiveBlob`)

Set `saveLiveBlob: true` in `createRunConfig` and give the `Runner` an artifact service. `Runner.runLive` then saves the audio that the user sends and the audio that the model returns, and yields an event for each saved file:

```ts
import {
  InMemoryArtifactService,
  InMemorySessionService,
  LiveRequestQueue,
  LlmAgent,
  Runner,
  createRunConfig,
} from '@google/adk';

export async function runLiveSessionWithSavedAudio(
  agent: LlmAgent,
  liveRequestQueue: LiveRequestQueue,
): Promise<string[]> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'live-app',
    userId: 'u-1',
  });
  const runner = new Runner({
    appName: 'live-app',
    agent,
    sessionService,
    artifactService: new InMemoryArtifactService(),
  });
  const savedAudioUris: string[] = [];

  for await (const event of runner.runLive({
    userId: 'u-1',
    sessionId: session.id,
    liveRequestQueue,
    runConfig: createRunConfig({saveLiveBlob: true}),
  })) {
    const fileUri = event.content?.parts?.[0]?.fileData?.fileUri;
    if (fileUri?.includes('/_adk_live/')) {
      savedAudioUris.push(fileUri);
    }
  }

  return savedAudioUris;
}
```

The flow caches each `audio/*` blob from `liveRequestQueue.sendRealtime` and each `audio/*` `inlineData` part of a model event, and saves each side as one artifact:

- **When the turn completes** (`turnComplete`), the flow saves the user audio and the model audio. It yields the user-audio event, then the model-audio event, then the `turnComplete` event.
- **When the user interrupts the model** (`interrupted`), the flow saves the model audio only. It yields the `interrupted` event first, so that a client can stop queued playback at once, and the model-audio event after it. The user audio stays cached until the next `turnComplete`.
- **The artifact name** is `adk_live_audio_storage_input_audio_<ms>.<ext>` for user audio and `adk_live_audio_storage_output_audio_<ms>.<ext>` for model audio. `<ms>` is the time of the first cached chunk in milliseconds since the Unix epoch. `<ext>` is the MIME subtype without parameters (`audio/pcm;rate=24000` gives `pcm`), or `bin` when the subtype is not safe in a file name.
- **The event** has `content.role` `'user'` or `'model'`, the author `'user'` or the agent name, the invocation id and branch of the invocation, and the timestamp of the first chunk. Its one part is `fileData` with the full MIME type and `fileUri` set to `artifact://<appName>/<userId>/<sessionId>/_adk_live/<filename>#<revision>`. `Runner.runLive` appends the event to the session, and does not append the events that carry the inline audio.
- **Later model requests** do not get the saved-audio events. A model cannot resolve the `artifact://` reference, so `CONTENT_REQUEST_PROCESSOR` leaves out each `fileData` part whose `fileUri` starts with `artifact://` and contains `/_adk_live/`, in `runAsync` and in `runLive`. It sends the stored transcriptions of the session as text instead. The Gemini live connection also removes audio parts and these references from the history that it replays after an agent transfer or a new connection. It replays each content that still has a part, so inline image and video parts stay.
- **Live transcriptions** preserve `partial`: `LlmAgent` forwards `llmResponse.partial` onto `inputTranscription` and `outputTranscription` events so `Runner.runLive` streams intermediate (`partial: true`) transcriptions without persisting them and persists completed (`partial: false`) transcriptions.

### Compositional Function Calling (`supportCfc: true`)

Pass `createRunConfig({supportCfc: true, streamingMode: StreamingMode.SSE})` on `InvocationContext` or `Runner.runAsync` to route `callLlmAsync` through `runLiveFlow` with `[Modality.TEXT]` while executing tool calls in live mode:

```ts
import {
  InvocationContext,
  LlmAgent,
  PluginManager,
  StreamingMode,
  createEvent,
  createRunConfig,
  createSession,
} from '@google/adk';

export async function runWithCfc(agent: LlmAgent): Promise<void> {
  const session = createSession({
    id: 's-cfc',
    appName: 'cfc-app',
    userId: 'u-1',
    events: [
      createEvent({
        invocationId: 'inv-cfc',
        author: 'user',
        content: {role: 'user', parts: [{text: 'Compute the latest total.'}]},
      }),
    ],
  });
  const ctx = new InvocationContext({
    invocationId: 'inv-cfc',
    agent,
    session,
    runConfig: createRunConfig({
      supportCfc: true,
      streamingMode: StreamingMode.SSE,
    }),
    pluginManager: new PluginManager(),
  });

  for await (const event of agent.runAsync(ctx)) {
    // Receives live-processed tool calls, tool responses, and model turns.
    void event;
  }
}
```

### Structured output with tools

Combine `outputSchema` with `FunctionTool` instances and run `runner.runAsync` in a standard `for await` loop:

```ts
import {
  AgentTransferLlmRequestProcessor,
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
} from '@google/adk';
import {z} from 'zod';

const lookupRegionQuota = new FunctionTool({
  name: 'lookupRegionQuota',
  description: 'Returns available compute quota for a region.',
  parameters: z.object({region: z.string()}),
  execute: async ({region}) => ({region, quotaAvailable: true}),
});

const quotaReportSchema = z.object({
  region: z.string(),
  quotaAvailable: z.boolean(),
});

export const structuredAgent = new LlmAgent({
  name: 'structuredQuotaAgent',
  model: 'gemini-flash-latest',
  tools: [lookupRegionQuota],
  outputSchema: quotaReportSchema,
  outputKey: 'quotaReport',
});

export const transferProcessor = new AgentTransferLlmRequestProcessor();

export async function readFirstEvent(
  runner: InMemoryRunner,
  userId: string,
  sessionId: string,
): Promise<void> {
  for await (const event of runner.runAsync({
    userId,
    sessionId,
    newMessage: {role: 'user', parts: [{text: 'Check us-central1 quota.'}]},
  })) {
    void event;
    break;
  }
}
```

### Context caching and static instructions (`CONTEXT_CACHE_REQUEST_PROCESSOR` and `staticInstruction`)

Set `staticInstruction` on `LlmAgent` to keep static text and multimodal references stable at the front of each request while routing dynamic `instruction` text into fenced user content. `CONTEXT_CACHE_REQUEST_PROCESSOR` is included in `LlmAgent`'s default request processor chain and populates `cacheConfig`, `cacheMetadata`, and `cacheableContentsTokenCount` whenever `invocationContext.contextCacheConfig` is configured (`CacheMetadata.expireTime` and `createdAt` use Unix epoch seconds):

```ts
import {
  CONTEXT_CACHE_REQUEST_PROCESSOR,
  ContextCacheRequestProcessor,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createCacheMetadata,
  createContextCacheConfig,
  createEvent,
  createSession,
  isContextCacheRequestProcessor,
} from '@google/adk';

export const cachedPolicyAgent = new LlmAgent({
  name: 'cachedPolicyAgent',
  model: 'gemini-flash-latest',
  staticInstruction: {
    role: 'user',
    parts: [
      {text: 'Follow the attached handbook verbatim.'},
      {
        fileData: {
          fileUri: 'gs://example-bucket/handbook.pdf',
          mimeType: 'application/pdf',
        },
      },
    ],
  },
  instruction: 'Active customer tier: {tier}.',
});

export const hasContextCacheProcessor =
  cachedPolicyAgent.requestProcessors.some(isContextCacheRequestProcessor);
export const customCacheProcessor = new ContextCacheRequestProcessor();
export const matchesSingleton = isContextCacheRequestProcessor(
  CONTEXT_CACHE_REQUEST_PROCESSOR,
);

export function buildCachedInvocationContext(
  invocationId: string,
): InvocationContext {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const priorCache = createCacheMetadata({
    cacheName:
      'projects/example-project/locations/us-central1/cachedContents/handbook-1',
    expireTime: nowSeconds + 1800,
    fingerprint: 'handbook-v1',
    invocationsUsed: 1,
    contentsCount: 2,
    createdAt: nowSeconds - 60,
  });

  const session = createSession({
    id: 's-cache',
    appName: 'policy-app',
    userId: 'u-1',
    state: {tier: 'enterprise'},
    events: [
      createEvent({
        invocationId: 'inv-previous',
        author: cachedPolicyAgent.name,
        cacheMetadata: priorCache,
        usageMetadata: {promptTokenCount: 2048},
      }),
      createEvent({
        invocationId,
        author: 'user',
        content: {role: 'user', parts: [{text: 'Summarize escalation steps.'}]},
      }),
    ],
  });

  return new InvocationContext({
    invocationId,
    agent: cachedPolicyAgent,
    session,
    contextCacheConfig: createContextCacheConfig({
      cacheIntervals: 10,
      ttlSeconds: 1800,
      minTokens: 1024,
    }),
    pluginManager: new PluginManager(),
  });
}
```

### Handling tool errors with `onToolErrorCallback`

Configure `onToolErrorCallback` on `LlmAgent` to recover from thrown tool errors or unresolvable tool names (detected with `isToolNotFound(tool)`) after plugin error hooks run:

```ts
import {
  FunctionTool,
  LlmAgent,
  isToolNotFound,
  type SingleOnToolErrorCallback,
} from '@google/adk';
import {z} from 'zod';

const lookupAccount = new FunctionTool({
  name: 'lookupAccount',
  description: 'Fetches an account record by ID.',
  parameters: z.object({accountId: z.string()}),
  execute: async ({accountId}) => {
    throw new Error(`Account service unavailable for ${accountId}`);
  },
});

const recoverToolError: SingleOnToolErrorCallback = ({tool, error}) => {
  if (isToolNotFound(tool)) {
    return {error: `Unknown tool '${tool.name}'. Use lookupAccount.`};
  }
  return {status: 'fallback', reason: error.message};
};

export const resilientAgent = new LlmAgent({
  name: 'resilientAgent',
  model: 'gemini-flash-latest',
  tools: [lookupAccount],
  onToolErrorCallback: recoverToolError,
});
```

## Limitations

- **`outputSchema` is ignored in live sessions and skipped under `supportCfc`**: Outside `'task'` mode, `runLiveFlow` logs a warning and ignores `agent.outputSchema` (and the internal request processors and `LlmAgent.runOneStepAsync` skip `outputSchema` and `set_model_response` when `liveRequestQueue` or `runConfig.supportCfc` is active). Use a tool that writes to `toolContext.state` during live sessions instead.

- **Custom `requestProcessors` and `responseProcessors` replace the defaults**: Passing `requestProcessors` or `responseProcessors` to `new LlmAgent({...})` replaces the default processor array rather than appending to it. Because several internal processors such as `BASIC_LLM_REQUEST_PROCESSOR`, `IDENTITY_LLM_REQUEST_PROCESSOR`, `INSTRUCTIONS_LLM_REQUEST_PROCESSOR`, and `NL_PLANNING_REQUEST_PROCESSOR` are not exported from the root `@google/adk` barrel, use `beforeModelCallback` and `afterModelCallback` when you want to keep the full default chain intact, or mutate `agent.requestProcessors.push(...)` and `agent.responseProcessors.push(...)` after constructing the `LlmAgent`.
- **Synchronous CPU work blocks sibling parallel tools on the single-threaded event loop**: Although `Promise.allSettled` starts every filtered tool call in a batch concurrently, synchronous functions and `async` functions that do not `await` block the Node.js or browser event loop until they return or reach an `await` point.
- **Live session reconnects are bounded**: `runLiveFlow` retries recoverable live connection drops and `goAway` signals up to 5 times when a resumption handle is present, and throws once the cap is exceeded.
- **`supportCfc` requires Gemini 2.0 or newer and forces text modality**: `Runner.runAsync` throws if `runConfig.supportCfc` is enabled on a model earlier than Gemini 2.0 (accepting numbered versions `>= 2` such as `gemini-2.5-flash` as well as current unnumbered names such as `gemini-flash-latest`), and `applyLiveRunConfig` overrides `liveConnectConfig.responseModalities` to `[Modality.TEXT]`.
- **`stop_streaming` cancellation timeout is 1 second**: `stop_streaming` calls `task.cancel()` and waits up to 1000 ms for the background `Task` to settle. If a custom task ignores `AbortSignal` and stays pending past 1000 ms, `stop_streaming` logs a warning and returns `{status: 'The task is not cancelled yet for <name>.'}`.
- **`saveLiveBlob` saves audio only, in a bounded cache**: Blobs with a MIME type other than `audio/*`, such as image or video frames, are not saved. Neither is a blob whose `data` or `mimeType` is not a string, which a `LiveRequest` from unvalidated JSON can carry. Each of the two caches holds at most 10 MiB of audio; when a new chunk exceeds the limit, the flow evicts the oldest chunks, so a turn longer than the limit loses its start. The flow drops the cached audio of a turn, and yields no event for it, when the `Runner` has no artifact service, a cached chunk is not valid base64, or the save fails. Audio that is still cached when the live session ends is not saved. When the agent transfers to another agent, that agent takes over the cached audio: its first save puts this audio at the start of its files and names the new agent as the author of the model audio. A saved-audio event stays in the session, but its `artifact://` reference is not sent to a model. A model gets what was said only as the text of the transcription events, so enable `inputAudioTranscription` and `outputAudioTranscription` when later turns need the spoken context.
- **`AudioTranscriber` is internal**: `AudioTranscriber` (`core/src/flows/llm_flows/audio_transcriber.ts`) is an internal helper and is not re-exported from the top-level `@google/adk` barrel; live audio sessions emit native `inputTranscription` and `outputTranscription` events on `LlmAgent`.

## Related samples

- [samples/flows/](../../../samples/flows/README.md) - Runnable offline sample demonstrating custom `BaseLlmRequestProcessor` and `BaseLlmResponseProcessor` stages with concurrent parallel tool execution and foreign-agent thought filtering, live streaming tool execution and `stop_streaming` via `handleFunctionCallsLive`, live session resumption on `goAway`, Compositional Function Calling (`supportCfc`), `outputSchema` combined with tools, live audio storage (`saveLiveBlob`), and context caching (`CONTEXT_CACHE_REQUEST_PROCESSOR`, `isContextCacheRequestProcessor`) with `staticInstruction` and fenced dynamic instructions.

## Related guides

- [Tools](../tools/index.md) - `BaseTool`, `FunctionTool` with `_callLive` streaming, `LongRunningFunctionTool`, `AgentTool`, and `ToolContext`.
- [Code executors](../code_executors/index.md) - Server-side and client-side code executors and `CodeExecutionResponseProcessor`.
- [Planners](../planners/index.md) - `BasePlanner`, `BuiltInPlanner`, and `PlanReActPlanner` used by the planning processors.
- [Auth](../auth/index.md) - `AuthConfig`, `AuthHandler`, and `AUTH_PREPROCESSOR` credential resumption.
