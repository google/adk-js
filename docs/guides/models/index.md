# Models (`BaseLlm`, `LlmRequest`, `LlmResponse`, `CacheMetadata`, `GeminiContextCacheManager`, `LLMRegistry`, `Gemini`, and `Gemma`)

A model in the Agent Development Kit (ADK) is a `BaseLlm` subclass that turns an `LlmRequest` into a stream of `LlmResponse` objects. An `LlmAgent` gets its model from the `model` option, as an instance or as a name that `LLMRegistry` resolves.

All models extend `BaseLlm`. The package exports these implementations:

- `Gemini` - Calls Gemini through the Gemini API or Vertex AI. It is registered by default, so a `gemini-…` or `model-optimizer-…` name (as well as Vertex AI endpoint and publisher model paths) resolves to it.
- `Gemma` (`isGemma`, `GemmaParams`, `GemmaFunctionCallModel`) - A `Gemini` subclass for Gemma 3 models exposed through the Gemini API (`GoogleLLMVariant.GEMINI_API`). It is registered by default, so a `gemma-3…` name resolves to it.
- `ApigeeLlm` - A `Gemini` subclass that reaches the provider through an Apigee proxy. It is registered by default, so an `apigee/…` name resolves to it.
- `ChromeBuiltInLlm` - Calls Chrome's built-in on-device model through the Prompt API. It is registered by default, so a `chrome-on-device` or `chrome/…` name resolves to it.
- `RoutedLlm` - Delegates each request to one of several models that a router function selects. You create it directly; it has no name pattern.

`@google/adk-integrations` also exports [`Claude`](../integrations/models/anthropic_llm/index.md) for Anthropic Claude models on Vertex AI.

## Introduction

An `LlmAgent` builds one `LlmRequest` for each model call. The request holds the conversation `contents`, a `config` with the system instruction, the tool declarations and the generation settings, and a `toolsDict` that maps tool names to tools. The agent gives the request to `generateContentAsync` on its model and turns each `LlmResponse` into an `Event`.

You work with models directly when you:

- **Choose a provider.** Give the agent a `Gemini` instance, or a name that the registry resolves.
- **Write your own model.** Extend `BaseLlm`, implement `generateContentAsync` and `connect`, and register the class so that agents can use it by name.
- **Build requests yourself.** Use `appendInstructions` to add a system instruction to an `LlmRequest`, the same way that `LlmAgent` does.

## Get started

Extend `BaseLlm`, register the class with `LLMRegistry`, and give the model name to an `LlmAgent`:

```ts
import {
  BaseLlm,
  BaseLlmConnection,
  LLMRegistry,
  LlmAgent,
  LlmRequest,
  LlmResponse,
} from '@google/adk';

class EchoLlm extends BaseLlm {
  static override readonly supportedModels = [/echo-v1|echo-v2/];

  async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    const last = llmRequest.contents[llmRequest.contents.length - 1];
    yield {
      content: {role: 'model', parts: last?.parts ?? []},
      turnComplete: true,
    };
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error(`Live connection is not supported for ${this.model}.`);
  }
}

LLMRegistry.register(EchoLlm);

export const rootAgent = new LlmAgent({
  name: 'echo_agent',
  model: 'echo-v1',
  instruction: 'Repeat what the user says.',
});
```

## How it works

### Requests and responses

`LlmRequest` is a plain object. `appendInstructions(llmRequest, instructions)` accepts either `readonly string[]` or a multimodal `Content` object, initializes `llmRequest.config` only when something is appended, and returns `Content[]` (an empty array or a `Content` with no text, `inlineData`, or `fileData` parts is a no-op that leaves `config` untouched). String arrays are joined with a blank line (`\n\n`) and appended to `config.systemInstruction`. For a `Content` object, non-empty `text` parts are extracted into `config.systemInstruction`, while `inlineData` and `fileData` parts are replaced with placeholder reference strings and appended to `llmRequest.contents` as user `Content` entries (which are also returned). `LlmRequest` also carries `liveConnectConfig` for bidirectional live settings such as `sessionResumption`, plus optional `cacheConfig` (`ContextCacheConfig`), `cacheMetadata` (`CacheMetadata`), and `cacheableContentsTokenCount` for Gemini context caching.

`LlmResponse` is a plain object too. A model sets `partial: true` on a streamed chunk, `turnComplete: true` at the end of a turn, and `errorCode` and `errorMessage` when the model returns no content. `createLlmResponse(response)` makes an `LlmResponse` from a `GenerateContentResponse` of the `@google/genai` SDK. It copies the first candidate—including `citationMetadata`, `avgLogprobs`, and `logprobsResult` when present—or sets the error fields (while preserving any candidate `citationMetadata` and logprobs) when there is no candidate content. When `Gemini` streams, the final aggregated response carries `errorCode` and `errorMessage` only when the finish reason is not `STOP`, preserves `citationMetadata`, accumulates `logprobsResult` across chunks, and computes a token-weighted `avgLogprobs` when `chosenCandidates` counts are present (falling back to the last chunk's value otherwise). `LlmResponse` also exposes `cacheMetadata` when Gemini context caching is active. In the default `LlmAgent` flow, final streaming responses that carry only `citationMetadata` or logprobs (with no `content`, error, `interrupted`, `usageMetadata`, or `cacheMetadata`) are skipped and not saved to the session, while `usageMetadata`-only and `cacheMetadata`-only reports are kept; all metadata-only responses reach callers that invoke `Gemini.generateContentAsync` directly.

On live connections, an `LlmResponse` can also carry `liveSessionResumptionUpdate` and `goAway`.

### Context caching

When `llmRequest.cacheConfig` is set (built with `createContextCacheConfig(...)`) and `useInteractionsApi` is `false`, `Gemini.generateContentAsync` uses `GeminiContextCacheManager` (`isGeminiContextCacheManager`) to manage explicit context caches (`GoogleGenAI.caches`). Requests whose `config.tools` include a `CallableTool` skip explicit caching so the client-side tool stays intact on `config.tools`, clearing any caller-supplied `config.cachedContent` from the sent request without deleting a pre-created seed cache. `Gemini.generateContentAsync` emits a `handle_context_caching` OpenTelemetry span (`cache_action` and, when active, `cache_name`), and `GeminiContextCacheManager` emits a nested `create_cache` span (`cache_contents_count`, `model`, `ttl_seconds`, and `cache_name`) during explicit cache creation.

- **Two-turn dynamic lifecycle**: On an initial request without `config.cachedContent`, `handleContextCaching` returns fingerprint-only `CacheMetadata` (`cacheName`, `expireTime`, `invocationsUsed`, and `createdAt` are `undefined`). When running through `LlmAgent` with `ContextCacheRequestProcessor`, ADK propagates `cacheMetadata` (incrementing `invocationsUsed` on reuse across invocations) and `cacheableContentsTokenCount` automatically; callers driving `Gemini.generateContentAsync` directly pass the previous response's `cacheMetadata` and prior prompt token count on the next `LlmRequest`. Once `cacheableContentsTokenCount` meets `cacheConfig.minTokens` and the model's explicit-cache floor (2,048 tokens for `gemini-2.5-*`, 4,096 tokens for `gemini-3*`, or server-enforced for opaque endpoints), subsequent matching requests create a cache with `ttlSeconds` (plus optional `createHttpOptions`) and trim cached prefix contents while always keeping at least the final content in `llmRequest.contents`.
- **Pre-created seed caches**: Setting `llmRequest.config.cachedContent` on the initial request attaches that seed cache with `createdAt: undefined`. ADK accepts `{id}`, `cachedContents/{id}`, `locations/{location}/cachedContents/{id}`, and `projects/{project}/locations/{location}/cachedContents/{id}` resource names (standard project IDs or numeric project numbers without colons), and reuses the seed cache within TTL and `cacheIntervals` without ever deleting it. Once its estimated `expireTime` passes or `invocationsUsed` exceeds `cacheIntervals` with unchanged instructions and tools, ADK creates its own cache from the request's `systemInstruction`, `tools`, and `contents` and replaces `config.cachedContent`.
- **Validation, cleanup, and refusal tracking**: `createContextCacheConfig` applies the defaults below and validates numeric bounds (`RangeError`), while `createCacheMetadata` and `validateCacheMetadata` validate `CacheMetadata` using Unix epoch seconds for `expireTime` and `createdAt`. `isCacheExpiringSoon` checks a 2-minute buffer and `formatCacheMetadata` produces a log summary. Active caches created by ADK are deleted via `cleanupCache` when invalidated. If a model reports that explicit context caching is unsupported, the refusal is remembered per client and backend scope so subsequent requests skip `caches.create` after a single warning.

| Option (`ContextCacheConfig` via `createContextCacheConfig`) | Type          | Default     | Description                                                                       |
| :----------------------------------------------------------- | :------------ | :---------- | :-------------------------------------------------------------------------------- |
| `cacheIntervals`                                             | `number`      | `10`        | Maximum number of invocations (`1`–`100`) to reuse a cache before refreshing it.  |
| `ttlSeconds`                                                 | `number`      | `1800`      | Time-to-live for created caches in seconds (positive integer).                    |
| `minTokens`                                                  | `number`      | `0`         | Minimum prior-request prompt tokens required to enable explicit caching.          |
| `createHttpOptions`                                          | `HttpOptions` | `undefined` | Optional `@google/genai` `HttpOptions` forwarded to `caches.create` (not logged). |

### Model resolution

`LLMRegistry.register(ModelClass)` records each pattern in the static `supportedModels` of the class. `LLMRegistry.resolve(name)` returns the class whose pattern matches the **whole** name, and `LLMRegistry.newLlm(name)` creates an instance of it. A pattern such as `echo-v1|echo-v2` matches `echo-v1` and `echo-v2`, but not `echo-v10` or `my-echo-v1`. When no pattern matches, `resolve` throws an error. The registry keeps the 32 most recent results in a cache.

An `LlmAgent` with a string `model` calls `LLMRegistry.newLlm`. An agent without a `model` uses the model of its nearest ancestor `LlmAgent`.

### Gemini options

Pass a `GeminiParams` object to `new Gemini(...)` when you need custom credentials, headers, or retry settings instead of a model name string.

| Option               | Type                     | Default              | Description                                                                                      |
| :------------------- | :----------------------- | :------------------- | :----------------------------------------------------------------------------------------------- |
| `model`              | `string`                 | `'gemini-2.5-flash'` | The Gemini model name or Vertex AI endpoint resource path.                                       |
| `apiKey`             | `string`                 | `undefined`          | The Gemini API key; falls back to `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`, or `GEMINI_API_KEY`. |
| `vertexai`           | `boolean`                | `false`              | Uses the Vertex AI backend when `true` or when `GOOGLE_GENAI_USE_VERTEXAI` is enabled.           |
| `project`            | `string`                 | `undefined`          | The Google Cloud project ID for Vertex AI; falls back to `GOOGLE_CLOUD_PROJECT`.                 |
| `location`           | `string`                 | `undefined`          | The Google Cloud location for Vertex AI; falls back to `GOOGLE_CLOUD_LOCATION`.                  |
| `headers`            | `Record<string, string>` | `undefined`          | Additional HTTP headers merged with the ADK tracking headers.                                    |
| `retryOptions`       | `HttpRetryOptions`       | `undefined`          | Retry settings forwarded to the underlying `@google/genai` client `httpOptions`.                 |
| `speechConfig`       | `SpeechConfig`           | `undefined`          | Per-agent speech configuration for live connections, overriding request-level `speechConfig`.    |
| `useInteractionsApi` | `boolean`                | `false`              | Sends requests through the stateful Interactions API instead of `generateContent`.               |

### Gemma options

`Gemma` adapts Gemma 3 models on the Gemini API by moving `systemInstruction` and `config.tools` function declarations into user prompt text, converting `functionCall` and `functionResponse` history parts to text, and parsing inline JSON (`GemmaFunctionCallModel`) from completed responses back into `functionCall` parts. Pass a `GemmaParams` object to `new Gemma(...)` when configuring options directly:

| Option         | Type                     | Default            | Description                                                                                      |
| :------------- | :----------------------- | :----------------- | :----------------------------------------------------------------------------------------------- |
| `model`        | `string`                 | `'gemma-3-27b-it'` | The Gemma 3 model ID (must start with `'gemma-'`).                                               |
| `apiKey`       | `string`                 | `undefined`        | The Gemini API key; falls back to `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`, or `GEMINI_API_KEY`. |
| `headers`      | `Record<string, string>` | `undefined`        | Additional HTTP headers merged with the ADK tracking headers.                                    |
| `retryOptions` | `HttpRetryOptions`       | `undefined`        | Retry settings forwarded to the underlying `@google/genai` client `httpOptions`.                 |

Vertex AI is not supported for `Gemma`; `apiBackend` always resolves to `GoogleLLMVariant.GEMINI_API` even if Vertex AI environment variables are set. Use `isGemma(model)` to detect `Gemma` instances across package copies.

### Streaming with Gemini

With streaming on, `Gemini` yields each text chunk as a partial response, and then yields one merged response that holds all of the text of the turn. When a chunk starts with inline data, such as audio, `Gemini` yields it as it arrives and keeps the text before it buffered, instead of yielding that text as a separate merged response first. Text that comes before and after the audio is still in the merged response at the end of the turn. A chunk that starts with text and also carries inline data still flushes the buffered text first.

### Live connections

`connect` returns a `BaseLlmConnection` for bidirectional streaming. `receive()` on a `Gemini` connection yields the messages of one turn and ends after the message that completes the turn. Call `receive()` again for the next turn. `LlmAgent` does this for you in `runLive`: it calls `receive()` again until a call yields nothing.

When the model is interrupted, the connection yields the text it has so far, and then always yields a response with `interrupted: true`.

`Gemini.connect` forwards `llmRequest.liveConnectConfig`, including `sessionResumption`, to the live session. Configuring `speechConfig` on `new Gemini(...)` or `new ApigeeLlm(...)` sets per-agent voice and speech options for live connections and overrides `llmRequest.liveConnectConfig.speechConfig` when set, while leaving `speechConfig` `undefined` preserves request-level settings such as `RunConfig.speechConfig`. On the Gemini API backend, `Gemini.connect` removes `sessionResumption.transparent` because only Vertex AI supports transparent resumption. Whenever the server sends `sessionResumptionUpdate`, `receive()` on the returned `BaseLlmConnection` yields an `LlmResponse` with `liveSessionResumptionUpdate`. Pass `newHandle` in `liveConnectConfig.sessionResumption.handle` on the next `connect` call to resume a live session. When the server plans to close the connection, `receive()` yields an `LlmResponse` with `goAway` so the caller can reconnect.

## Related samples

- [samples/models/](../../../samples/models/README.md) - A `BaseAgent` that builds an `LlmRequest`, calls `appendInstructions` with both string arrays and multimodal `Content`, creates a custom `BaseLlm` with `LLMRegistry.newLlm`, and converts its response (including `citationMetadata`, `avgLogprobs`, and `logprobsResult`) with `createLlmResponse`, with no API key (or runs `Gemma` via `ADK_SAMPLE_MODEL=gemma-3-27b-it`).

## Related guides

- [Claude on Vertex AI](../integrations/models/anthropic_llm/index.md) - Calling Anthropic Claude models on Vertex AI with `Claude` from `@google/adk-integrations`.
- [Planners](../planners/index.md) - How a planner changes the `LlmRequest` before the model call and the response after it.
