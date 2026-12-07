# Flows Sample (`BaseLlmRequestProcessor`, `BaseLlmResponseProcessor`, Concurrent Parallel Tools, `handleFunctionCallsLive`, `sessionResumption`, `supportCfc`, `SetModelResponseTool`, `Aclosing`, `saveLiveBlob`, `CONTEXT_CACHE_REQUEST_PROCESSOR`, and `staticInstruction`)

This sample demonstrates how the ADK LLM flow subsystem prepares requests (including excluding foreign-agent `thought` parts), transforms responses, executes multiple `functionCall` parts concurrently while preserving call-order responses and out-of-order `toolContext.state` updates, runs live streaming tools with `stop_streaming`, resumes dropped live sessions via `sessionResumption`, routes Compositional Function Calling (`runConfig.supportCfc`) through the live flow, pairs `outputSchema` with tools (`SetModelResponseTool`), `isAgentTransferLlmRequestProcessor`, and deterministic `Aclosing` stream consumption, saves the audio of a live turn as artifacts (`runConfig.saveLiveBlob`), and pairs `CONTEXT_CACHE_REQUEST_PROCESSOR` with multimodal `staticInstruction` and fenced dynamic instructions.

## Overview

`flowsShowcaseAgent` (`rootAgent`) is an `LlmAgent` configured with a custom `BaseLlmRequestProcessor` (`RequestAuditProcessor`), `CONTENT_REQUEST_PROCESSOR`, and a custom `BaseLlmResponseProcessor` (`ResponseStampProcessor`) backed by a deterministic offline `BaseLlm` (`FlowDemoLlm`). In addition to exporting `rootAgent` for the ADK CLI, the direct `main()` script demonstrates concurrent parallel tool calls (`lookupServiceStatus`), live streaming tool execution and cancellation via `handleFunctionCallsLive` (`monitorMetric` and `stop_streaming`), live session resumption across `goAway` (`createRunConfig({sessionResumption: {transparent: true}})`), Compositional Function Calling (`createRunConfig({supportCfc: true})`), structured output with tools (`SetModelResponseTool`) consumed through `Aclosing`, live audio storage (`createRunConfig({saveLiveBlob: true})` with `InMemoryArtifactService`), and context caching (`CONTEXT_CACHE_REQUEST_PROCESSOR`, `isContextCacheRequestProcessor`, `createContextCacheConfig`, `createCacheMetadata`) with `staticInstruction` and fenced dynamic `instruction`.

## Sample Inputs

- `Check the payments and checkout services.`

  _Runs `RequestAuditProcessor` to append the active session channel to `systemInstruction`, excludes foreign-agent `thought` parts in `CONTENT_REQUEST_PROCESSOR`, executes two `lookupServiceStatus` calls concurrently while retaining out-of-order `checkedServices` state updates and call-ordered responses, and prefixes the final model response with `[flow-processed]` in `ResponseStampProcessor`._

## Graph

```mermaid
graph TD
    ReqProc["RequestAuditProcessor"] --> Agent["flowsShowcaseAgent"]
    ContentProc["CONTENT_REQUEST_PROCESSOR"] --> Agent
    Agent -->|concurrent calls| Tool["lookupServiceStatus"]
    Agent --> RespProc["ResponseStampProcessor"]
```

## How To

**Attach custom request and response processors and concurrent tools to `LlmAgent`.** Pass `BaseLlmRequestProcessor` and `BaseLlmResponseProcessor` instances in `requestProcessors` and `responseProcessors`:

```ts
export const rootAgent = new LlmAgent({
  name: 'flowsShowcaseAgent',
  model: flowDemoLlm,
  instruction: 'Check service health with lookupServiceStatus.',
  tools: [lookupServiceStatus],
  requestProcessors: [new RequestAuditProcessor(), CONTENT_REQUEST_PROCESSOR],
  responseProcessors: [new ResponseStampProcessor()],
});
```

**Start and cancel an async-generator streaming tool in live mode.** Call `handleFunctionCallsLive` with a `FunctionTool` whose `execute` function is an `AsyncGeneratorFunction`, then stop it by dispatching the built-in `stop_streaming` function call with `{function_name}`:

```ts
const stopResponse = await handleFunctionCallsLive({
  invocationContext: ctx,
  functionCallEvent: createEvent({
    invocationId: ctx.invocationId,
    author: rootAgent.name,
    content: {
      role: 'model',
      parts: [
        {
          functionCall: {
            id: 'call-stop-1',
            name: 'stop_streaming',
            args: {function_name: 'monitorMetric'},
          },
        },
      ],
    },
  }),
  toolsDict: {
    monitorMetric,
    stop_streaming: stopStreaming,
  },
  beforeToolCallbacks: [],
  afterToolCallbacks: [],
});
```

**Resume a live session across `goAway` reconnects.** Pass `sessionResumption` in `createRunConfig` when calling `Runner.runLive`:

```ts
for await (const event of runner.runLive({
  userId: 'user-1',
  sessionId: session.id,
  liveRequestQueue,
  runConfig: createRunConfig({
    sessionResumption: {transparent: true},
  }),
})) {
  void event;
}
```

**Run Compositional Function Calling (`supportCfc`).** Pass `createRunConfig({supportCfc: true})` to route `LlmAgent.runAsync` through `runLiveFlow`:

```ts
const ctx = new InvocationContext({
  invocationId: 'inv-cfc-demo',
  agent: cfcAgent,
  session,
  runConfig: createRunConfig({
    supportCfc: true,
    streamingMode: StreamingMode.NONE,
  }),
  pluginManager: new PluginManager(),
});
```

**Save the audio of a live session (`saveLiveBlob`).** Pass `createRunConfig({saveLiveBlob: true})` to `Runner.runLive` on a `Runner` that has an artifact service, and read the `fileData` reference of each saved-audio event:

```ts
for await (const event of runner.runLive({
  userId,
  sessionId: session.id,
  liveRequestQueue,
  runConfig: createRunConfig({saveLiveBlob: true}),
})) {
  const fileData = event.content?.parts?.[0]?.fileData;
  if (fileData) {
    process.stdout.write(
      `[${event.author}] saved ${fileData.mimeType}: ${fileData.fileUri}\n`,
    );
  } else if (event.turnComplete) {
    process.stdout.write(`[${event.author}] turnComplete\n`);
  }
}
```

**Combine context caching with `staticInstruction` and dynamic `instruction`.** Pass `staticInstruction` on `LlmAgent` and `contextCacheConfig` on `InvocationContext` (`CacheMetadata.expireTime` and `createdAt` use Unix epoch seconds):

```ts
const nowSeconds = Math.floor(Date.now() / 1000);
const priorCache = createCacheMetadata({
  cacheName:
    'projects/example-project/locations/us-central1/cachedContents/handbook-cache',
  expireTime: nowSeconds + 1800,
  fingerprint: 'handbook-v1',
  invocationsUsed: 1,
  contentsCount: 2,
  createdAt: nowSeconds - 60,
});
```

## Running the Sample

The sample uses offline `BaseLlm` implementations (`FlowDemoLlm`, `ResumableLiveDemoLlm`, `LiveAudioDemoLlm`, and `StaticCacheDemoLlm`), so no API key is required.

Run the self-contained script directly to execute all seven flow demos (processors + concurrent parallel tools, live streaming tools + `stop_streaming`, live session resumption, `supportCfc`, `outputSchema` with tools + `Aclosing`, live audio storage with `saveLiveBlob`, and context caching with `staticInstruction`):

```bash
npm run build
npx tsx samples/flows/agent.ts
```

Or run the exported `rootAgent` interactively through the ADK CLI:

```bash
npm run build
npm run sample -- samples/flows/agent.ts
```

`samples/` is not an npm workspace, so it is type-checked separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [Flows](../../docs/guides/flows/index.md) - Request and response processors, context caching (`CONTEXT_CACHE_REQUEST_PROCESSOR`), `staticInstruction` routing, concurrent parallel function-call handling, live session resumption, `handleFunctionCallsLive`, `supportCfc`, and `saveLiveBlob`.
