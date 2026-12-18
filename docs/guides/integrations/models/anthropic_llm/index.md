# Anthropic Claude (`AnthropicLlm` and `Claude`)

`@google/adk-integrations` provides two `BaseLlm` implementations for Anthropic Claude models:

- `AnthropicLlm` connects an `LlmAgent` directly to the Anthropic Messages API using `ANTHROPIC_API_KEY`.
- `Claude` extends `AnthropicLlm` to call Claude models served on Google Cloud Vertex AI using `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`.

## Introduction

`AnthropicLlm` translates ADK `LlmRequest` payloads into Anthropic Messages API calls via `@anthropic-ai/sdk` and converts either the returned `Anthropic.Message` or streaming `RawMessageStreamEvent` stream into `LlmResponse` events. `Claude` inherits all request and response conversion from `AnthropicLlm` and overrides only `createClient()` to build an `AnthropicVertex` client from `@anthropic-ai/vertex-sdk`. The package exports `AnthropicLlm`, `AnthropicLlmParams`, `isAnthropicLlm`, `Claude`, `ClaudeParams`, `isClaude`, `MAX_TOKEN`, `ClaudeRole`, `ClaudeMessageBlockParam`, `ToolUseIdSanitizer`, `contentToMessageParam`, and `partToMessageBlock`.

## Installation and environment setup

`@anthropic-ai/sdk` and `@anthropic-ai/vertex-sdk` are optional peer dependencies of `@google/adk-integrations`. Each SDK is loaded lazily via dynamic `import()` on the first model call so that applications only install the client they use.

### Direct Anthropic API (`AnthropicLlm`)

Install `@anthropic-ai/sdk` and set `ANTHROPIC_API_KEY`:

```bash
npm install @google/adk @google/adk-integrations @anthropic-ai/sdk
export ANTHROPIC_API_KEY="your-anthropic-api-key"
```

`AnthropicLlm` also accepts `ANTHROPIC_AUTH_TOKEN` or any credential provider resolved by `@anthropic-ai/sdk`. If no credential can be resolved, `AnthropicLlm` throws an error that names `ANTHROPIC_API_KEY` and notes that Vertex AI callers should use `Claude`.

### Vertex AI (`Claude`)

Install both `@anthropic-ai/sdk` and `@anthropic-ai/vertex-sdk`:

```bash
npm install @google/adk @google/adk-integrations @anthropic-ai/sdk @anthropic-ai/vertex-sdk
```

Authenticate with Google Cloud Application Default Credentials (`gcloud auth application-default login`) and set the Vertex AI project and location environment variables:

```bash
export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
export GOOGLE_CLOUD_LOCATION="global"
```

`GOOGLE_CLOUD_LOCATION` accepts `global` as well as regional Vertex AI endpoints where Claude models are served (such as `us-east5` or `europe-west1`). If either variable is unset or empty, `Claude` throws an error when creating the client and notes that `AnthropicLlm` can be used with `ANTHROPIC_API_KEY` for the direct Anthropic API.

## Get started

### Calling the Anthropic API directly with `AnthropicLlm`

Create an `AnthropicLlm` instance and pass it to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {AnthropicLlm} from '@google/adk-integrations';

export const rootAgent = new LlmAgent({
  name: 'anthropic_assistant',
  model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
  instruction: 'Answer questions concisely.',
});
```

When `model` is omitted (`new AnthropicLlm()`), it defaults to `'claude-sonnet-5-5'`. `AnthropicLlm` is not registered in `LLMRegistry` by default so that `claude-*` model strings continue to resolve to `Claude` when `Claude` is registered; pass a `new AnthropicLlm(...)` instance directly to `LlmAgent`.

### Passing a `Claude` instance for Vertex AI

Create a `Claude` instance and pass it to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {Claude} from '@google/adk-integrations';

export const rootAgent = new LlmAgent({
  name: 'claude_assistant',
  model: new Claude({model: 'claude-sonnet-4-6@default'}),
  instruction: 'Answer questions concisely.',
});
```

When `model` is omitted (`new Claude()`), it defaults to `'claude-sonnet-4-6@default'`. `isAnthropicLlm` returns `true` for both `AnthropicLlm` and `Claude` instances, whereas `isClaude` returns `true` only for `Claude` instances.

### Registering `Claude` with `LLMRegistry`

Register `Claude` once at startup so any `LlmAgent` can reference a Vertex AI `claude-*` model identifier by name:

```ts
import {LLMRegistry, LlmAgent} from '@google/adk';
import {Claude} from '@google/adk-integrations';

LLMRegistry.register(Claude);

export const rootAgent = new LlmAgent({
  name: 'claude_assistant',
  model: 'claude-sonnet-4-6@default',
  instruction: 'Answer questions concisely.',
});
```

## Supported models

`AnthropicLlm.supportedModels` and `Claude.supportedModels` define the pattern `/claude-.*/`, which matches any model identifier starting with `claude-`.

Model identifiers differ between the two APIs:

- **Anthropic API (`AnthropicLlm`)**: Uses plain model identifiers without `@` suffixes (such as `'claude-sonnet-5-5'`, `'claude-opus-5-5'`, `'claude-haiku-5-5'`, `'claude-sonnet-4-6'`, or `'claude-haiku-4-5-20251001'`). It does not accept Vertex AI `@default` or `@YYYYMMDD` version suffixes.
- **Vertex AI (`Claude`)**: Uses Vertex AI publisher model identifiers, which often include `@default` or `@YYYYMMDD` suffixes.

Current Claude model identifiers on Vertex AI include:

| Family        | Vertex AI model IDs                                                                                      |
| :------------ | :------------------------------------------------------------------------------------------------------- |
| Claude Sonnet | `claude-sonnet-4-6@default`                                                                              |
| Claude Opus   | `claude-opus-5@default`, `claude-opus-4-8@default`, `claude-opus-4-7@default`, `claude-opus-4-6@default` |
| Claude Haiku  | `claude-haiku-5-5@default`, `claude-haiku-4-5@20251001`, `claude-haiku-4-5`                              |

## Configuration options

`AnthropicLlmParams` (`new AnthropicLlm(params)`):

| Option      | Type     | Default               | Description                                                                                                 |
| :---------- | :------- | :-------------------- | :---------------------------------------------------------------------------------------------------------- |
| `model`     | `string` | `'claude-sonnet-5-5'` | The Anthropic API model identifier passed to `client.messages.create`.                                      |
| `maxTokens` | `number` | `8192`                | Default `max_tokens` passed to `client.messages.create` when `llmRequest.config?.maxOutputTokens` is unset. |

`ClaudeParams` (`new Claude(params)`):

| Option      | Type     | Default                       | Description                                                                                                 |
| :---------- | :------- | :---------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `model`     | `string` | `'claude-sonnet-4-6@default'` | The Vertex AI Claude model identifier passed to `client.messages.create`.                                   |
| `maxTokens` | `number` | `8192`                        | Default `max_tokens` passed to `client.messages.create` when `llmRequest.config?.maxOutputTokens` is unset. |

Each call requests `llmRequest.config?.maxOutputTokens ?? maxTokens` output tokens (`max_tokens`, defaulting to `8192`). `generateContentAsync(llmRequest, stream, abortSignal)` forwards `{signal: abortSignal}` to `client.messages.create` when an `AbortSignal` is provided, and populates `LlmResponse.modelVersion` from `message.model` (non-streaming) or `message_start` `event.message.model` (streaming).

## Streaming (`stream: true` and `StreamingMode.SSE`)

Calling `generateContentAsync(llmRequest, true, abortSignal)` directly or running an `LlmAgent` with `runConfig: {streamingMode: StreamingMode.SSE}` sends `{...requestParams, stream: true}` to `client.messages.create` and translates the resulting `RawMessageStreamEvent` stream:

- **Partial chunks (`partial: true`)**: Incremental `LlmResponse` events omit `finishReason` (keeping telemetry spans open until completion) and stream for:
  - Non-empty `thinking_delta` events (and non-empty initial `thinking` blocks) as `{text, thought: true}` parts without signatures.
  - Text chunks (`text_delta` and initial `text` blocks): leading whitespace is buffered per block until the first non-whitespace character arrives (avoiding orphan partial chunks for whitespace-only blocks), then flushed with that chunk, and all subsequent non-empty deltas stream verbatim preserving whitespace and newlines.
  - `tool_use` `content_block_start` (`{functionCall: {id, name, willContinue: true}}`) and `input_json_delta` chunks with incremental `partialArgs` from `JsonPathTracker` and `willContinue: true` (setting `modelVersion` from `message_start` or falling back to the requested model).
- **Silent accumulation and ignored events**: `signature_delta` events and `redacted_thinking` blocks accumulate silently until the final `partial: false` response so encrypted signatures round-trip without leaking opaque strings as partial text. Server-tool `content_block_start` block types and `citations_delta` events are ignored gracefully.
- **Final aggregated response (`partial: false`)**: Blocks are ordered numerically by block index, empty or whitespace-only whole `text` blocks are skipped, non-truncated `tool_use` JSON arguments are parsed into plain objects (defaulting empty or whitespace-only JSON to `{}`), and `finishReason`, `usageMetadata`, `cacheCreationTokenCount`, and `modelVersion` are attached.
- **Cancellation and unexpected EOF**: If `abortSignal` aborts mid-stream, iteration exits cleanly without parsing incomplete tool arguments or emitting a final response, and early consumer `break` aborts the underlying stream controller in `finally`. If a stream ends without `message_stop` or `stop_reason`, `tool_use` blocks are omitted without parsing incomplete JSON and the final response carries `finishReason: FinishReason.FINISH_REASON_UNSPECIFIED` with `errorCode: FinishReason.FINISH_REASON_UNSPECIFIED` and a stream-ended `errorMessage`.

## Finish reason mapping

`AnthropicLlm` and `Claude` populate `LlmResponse.finishReason` from the Anthropic response's `message.stop_reason` via `toGoogleGenaiFinishReason`:

| Anthropic `stop_reason`                                       | `LlmResponse.finishReason`               |
| :------------------------------------------------------------ | :--------------------------------------- |
| `'end_turn'`, `'stop_sequence'`, `'tool_use'`, `'pause_turn'` | `FinishReason.STOP`                      |
| `'max_tokens'`, `'model_context_window_exceeded'`             | `FinishReason.MAX_TOKENS`                |
| `'refusal'`                                                   | `FinishReason.SAFETY`                    |
| `null`, `undefined`, or unrecognized values                   | `FinishReason.FINISH_REASON_UNSPECIFIED` |

## Function calling

When an `LlmAgent` is configured with tools, `AnthropicLlm` and `Claude` translate ADK tool declarations and tool execution turns as follows:

1. **Tool collection**: Collects `functionDeclarations` across every `Tool` entry in `llmRequest.config?.tools`.
2. **Schema conversion**: Converts `FunctionDeclaration.parameters` via `genaiSchemaToJsonSchema`, clones the resulting schema, and omits an empty top-level `required` array. When `FunctionDeclaration.parametersJsonSchema` is set, it clones that schema instead. In both cases, it recursively lowercases JSON Schema `type` values across subschema keywords and sets `input_schema.type` to `'object'` with `properties` defaulting to `{}`.
3. **Tool choice**: When `tools` contains one or more function declarations, sets `tool_choice` to `{type: 'auto'}`.
4. **Tool-use ID preservation and sanitization**: Client-generated `adk-*` function call and response IDs are preserved in `LlmRequest.contents` for Claude requests, and any missing or invalid `tool_use` / `tool_result` IDs (not matching `^[a-zA-Z0-9_-]{1,128}$`) are mapped consistently within each request to `toolu_fallback_<N>`.
5. **Tool result serialization**: Converts each `functionResponse` part into a `tool_result` block:
   - When `response.content` is a non-empty array, `{type: 'text', text}` entries contribute their `text`, string entries pass through unchanged, and other structured objects or primitives serialize with `JSON.stringify`, joined with `'\n'`.
   - When `response.content` is a non-empty string, it passes through unchanged. Empty `response.content` values (`''` or `[]`) fall through to the full-object `JSON.stringify(response)` rule below.
   - When `'result'` is the sole key in `response`, string values of `response.result` are sent unchanged, non-null structured values (`object`, `array`, `number`, `boolean`) are serialized with `JSON.stringify(response.result)`, and `null` or `undefined` becomes `''`.
   - When `response` contains any other keys (including sibling keys alongside `'result'`), the non-empty `response` object is serialized with `JSON.stringify(response)`.
   - Sets `is_error: true` when `response.is_error`, `response.isError`, or `response.error` is truthy, and `false` otherwise.
6. **Truncated tool calls, safety refusals, and empty non-`STOP` responses**:
   - When `stop_reason` is `'max_tokens'` or `'model_context_window_exceeded'` and the final content block is a `tool_use` block, `tool_use` blocks are omitted without parsing incomplete JSON so partial tool arguments are not executed, preceding text and thinking parts stay intact, `errorCode` is set to `FinishReason.MAX_TOKENS`, and `errorMessage` advises increasing `maxOutputTokens` or shortening the context and retrying.
   - When `stop_reason` is `'refusal'`, `tool_use` blocks are omitted in both streaming and non-streaming modes (without parsing incomplete JSON in streaming mode), `errorCode` is set to `FinishReason.SAFETY`, and `errorMessage` reports that tool calls were not returned while preserving any preceding text or thinking parts.
   - When a non-`STOP` response has no non-thought text and no `functionCall` parts (such as `'refusal'` or `'max_tokens'` with only thinking or whitespace) and no truncated-tool error was set, `errorCode` is set to `finishReason` and `errorMessage` reports `Claude stopped with <finishReason> (<stopReason>) and no content.`.
   - Whenever no parts remain, `LlmResponse.content` is omitted (`undefined`) so `LlmAgent` persists the error and token usage metadata rather than discarding an empty-parts response.

## Extended thinking

`AnthropicLlm` and `Claude` translate `llmRequest.config?.thinkingConfig` into the Anthropic `thinking` request parameter via `buildAnthropicThinkingParam`:

| `thinkingConfig.thinkingBudget` | Anthropic `thinking` parameter                     |
| :------------------------------ | :------------------------------------------------- |
| `undefined` or `null`           | Throws `Error` (`thinkingBudget must be set`)      |
| `0`                             | `{type: 'disabled'}`                               |
| `< 0` (for example, `-1`)       | `{type: 'adaptive', display: 'summarized'}`        |
| `> 0`                           | `{type: 'enabled', budget_tokens: thinkingBudget}` |

When `llmRequest.config` or `llmRequest.config.thinkingConfig` is unset, `thinking` is omitted from `client.messages.create`.

Adaptive thinking (`thinkingBudget: -1`) is required on the newest Claude models (such as Claude Opus 4.7+, which reject `{type: 'enabled'}`) and recommended for Claude 4.6 models. `display: 'summarized'` requests thinking text in the response because recent Claude models omit it by default.

```ts
import {LlmAgent} from '@google/adk';
import {AnthropicLlm} from '@google/adk-integrations';

export const rootAgent = new LlmAgent({
  name: 'thinking_assistant',
  model: new AnthropicLlm({model: 'claude-opus-4-7'}),
  instruction: 'Reason step by step before answering.',
  generateContentConfig: {
    thinkingConfig: {
      thinkingBudget: -1,
    },
  },
});
```

### Thinking blocks and multi-turn history

- **Response conversion**:
  - `thinking` blocks convert to `Part` objects with `{thought: true, text: block.thinking}` (plus `thoughtSignature: block.signature` when `block.signature` is non-empty).
  - `redacted_thinking` blocks convert to `Part` objects with `{thought: true, thoughtSignature: block.data}` (with `text` omitted).
  - Empty or whitespace-only `text` blocks in the Anthropic response are skipped when building `LlmResponse.content.parts`.
- **Request conversion and round-tripping**:
  - `Part` objects with `thought: true` and non-empty `text` (or `text: ''` with a non-empty `thoughtSignature`) convert back to `{type: 'thinking', thinking: part.text, signature: part.thoughtSignature ?? ''}`.
  - `Part` objects with `thought: true`, no `text`, and a non-empty `thoughtSignature` convert back to `{type: 'redacted_thinking', data: part.thoughtSignature}`.
  - `{thought: true}` parts without non-empty `text` and without a non-empty `thoughtSignature` throw an error when passed directly to `partToMessageBlock`.
  - Content-free `thoughtSignature` parts (for example, trailing signature parts produced by another model in a shared session) are dropped with a warning. When a `thoughtSignature` is attached alongside real content (`text`, `functionCall`, or `functionResponse`), the content block is kept and `thoughtSignature` is ignored.
  - Empty text parts (`text: ''` with no `thoughtSignature` or other payload, including unsigned `{thought: true, text: ''}`) are skipped. If skipping empty text parts leaves a `user` turn with no content blocks, a single `{type: 'text', text: '.'}` placeholder block is emitted so user/assistant alternation stays intact. Any turn whose parts are all dropped is omitted from `messages`.

## Prompt caching

`AnthropicLlm` and `Claude` support Anthropic prompt caching breakpoints in both non-streaming and streaming (`stream: true` / `StreamingMode.SSE`) modes. Enable prompt caching by setting `contextCacheConfig` on `App` (or directly on `Runner` / `InMemoryRunner`):

```ts
import {App, InMemoryRunner, LlmAgent} from '@google/adk';
import {AnthropicLlm} from '@google/adk-integrations';

const rootAgent = new LlmAgent({
  name: 'cachedAssistant',
  model: new AnthropicLlm({model: 'claude-sonnet-5-5'}),
  instruction: 'Answer questions using the provided reference material.',
});

const app = new App({
  name: 'cachedAssistantApp',
  rootAgent,
  contextCacheConfig: {
    ttlSeconds: 3600,
    minTokens: 1024,
  },
});

export const runner = new InMemoryRunner({app});
```

### Breakpoint placement and TTL mapping

Claude evaluates cached prefixes in the order **tools → system → messages** and allows up to four breakpoints per request. When `contextCacheConfig` is active, `AnthropicLlm` and `Claude` attach up to three breakpoints without mutating the caller's `LlmRequest`:

1. **Tools**: Attaches `cache_control` to the last tool definition when `tools` is non-empty.
2. **System instruction**: Converts a non-empty `system` string into `[{type: 'text', text, cache_control}]`. Empty or unset system instructions remain `undefined` so empty text blocks are never sent.
3. **Conversation messages**: Walks `messages` and each array `message.content` backwards and attaches `cache_control` to the last cacheable block, skipping only `thinking` and `redacted_thinking` blocks because Claude rejects `cache_control` on reasoning blocks. Any other block type (`text`, `tool_use`, `tool_result`, `image`, `document`, and future block types) can hold the breakpoint.

Claude looks back at most 20 blocks to find the previous conversation breakpoint. A turn that adds more than 20 blocks (for example, many parallel tool calls and their results) writes the conversation cache again instead of reading it. The tools and system breakpoints still read from cache.

Configuration options on `ContextCacheConfig` map to Anthropic requests as follows:

- **TTL mapping (`ttlSeconds`, default `1800`)**: Values below `3600` seconds send `{type: 'ephemeral'}` with `ttl` omitted so Claude uses its default 5-minute cache lifetime. Values of `3600` seconds or higher send `{type: 'ephemeral', ttl: '1h'}` for Claude's 1-hour cache tier.
- **Minimum token gating (`minTokens`, default `0`)**: Turn 1 (before a previous prompt token count exists) still sends breakpoints. On later turns, if the prior turn's recorded prompt token count (`llmRequest.cacheableContentsTokenCount`) is strictly less than `minTokens`, breakpoints are omitted and `system` remains a plain string.

### Token usage and OpenTelemetry reporting

Both streaming and non-streaming responses report cache token accounting across `LlmResponse` and OpenTelemetry:

- `usageMetadata.promptTokenCount` equals `input_tokens + cache_read_input_tokens + cache_creation_input_tokens` (uncached input plus cache reads and cache writes).
- `usageMetadata.cachedContentTokenCount` reports `cache_read_input_tokens` when numeric (preserving `0`, omitting `null` or `undefined`).
- `LlmResponse.cacheCreationTokenCount` reports `cache_creation_input_tokens` when numeric (preserving `0`, omitting `null` or `undefined`).
- `usageMetadata.thoughtsTokenCount` is set to `Math.min(thinking_tokens, output_tokens)` when `output_tokens_details.thinking_tokens` is numeric (preserving `0`, omitting `null` or `undefined`).
- `usageMetadata.candidatesTokenCount` is set to `output_tokens - (thoughtsTokenCount ?? 0)` so thinking tokens are not double-counted.
- `usageMetadata.totalTokenCount` equals `promptTokenCount + output_tokens`.
- OpenTelemetry `generate_content` spans export `gen_ai.usage.cache_read.input_tokens` from `usageMetadata.cachedContentTokenCount` and `gen_ai.usage.cache_creation.input_tokens` from `LlmResponse.cacheCreationTokenCount`.

During streaming, `message_delta` refreshes `output_tokens` and overrides `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, and `output_tokens_details.thinking_tokens` whenever `message_delta` reports numeric values (including `0`), while preserving counts from `message_start` or an earlier `message_delta` when a field is omitted or `null`.

## Image input and code execution parts

`AnthropicLlm` and `Claude` convert these `Part` kinds in `LlmRequest.contents` in addition to text, function calls and thinking:

| `Part`                                    | Anthropic content block                                                                |
| :---------------------------------------- | :------------------------------------------------------------------------------------- |
| `inlineData` with an `image/*` `mimeType` | `{type: 'image', source: {type: 'base64', media_type, data}}`                          |
| `executableCode`                          | A `text` block: `Code:` and the code in a language-tagged fence (defaults to `python`) |
| `codeExecutionResult`                     | A `text` block: `Execution Result:` and the output in a `code_output` fence            |

- **Image types**: `media_type` is the `mimeType` without parameters, in lower case. It must be `image/jpeg`, `image/png`, `image/gif` or `image/webp`. A different image type throws `Unsupported Anthropic image MIME type: <mimeType>`.
- **Image data**: `inlineData.data` is a base64 string and is sent unchanged. An image part without `data` throws an error.
- **User turns only**: Claude accepts an image on a `user` turn only (including turns with an omitted `role`, which map to `'user'`). An image part on an assistant turn (`role` `'model'` or `'assistant'`) is dropped, and a warning is logged.

```ts
import type {Content} from '@google/genai';

// The base64 text of a PNG file.
declare const pngBase64: string;

const newMessage: Content = {
  role: 'user',
  parts: [
    {text: 'What is in this image?'},
    {inlineData: {mimeType: 'image/png', data: pngBase64}},
  ],
};
```

Code execution parts are sent as text, so a session that used a code executor with a different model can continue with Claude.

## Limitations

- **Live connections**: `connect()` is not supported and rejects with an `Error`.
- **Thinking level and effort**: `thinkingConfig.thinkingBudget` is mapped to Anthropic's `thinking` parameter, but `thinkingConfig.thinkingLevel` and Anthropic's `output_config.effort` parameter are not mapped.
- **PDFs, audio, and file data**: `inlineData` parts that are not images (such as PDF or audio) and `fileData` parts throw an unsupported part error. Images are sent on `user` turns only.
- **Generation parameters**: `temperature`, `topP`, `topK`, and `stopSequences` from `llmRequest.config` are not forwarded to `client.messages.create` (`maxOutputTokens` is forwarded as `max_tokens`).
- **Tracking headers**: `BaseLlm.trackingHeaders` is not passed to `Anthropic` or `AnthropicVertex`.
- **Structured output without tools**: `LlmAgent.outputSchema` is not enforced unless combined with tool use.

## Related guides

- [Models](../../../models/index.md) - `BaseLlm`, `LlmRequest`, `LlmResponse`, `LLMRegistry`, and `Gemini`.

## Related samples

- [samples/integrations/anthropic/](../../../../../samples/integrations/anthropic/README.md) - An `LlmAgent` using `AnthropicLlm` with `ANTHROPIC_API_KEY` and a structured `FunctionTool`.
- [samples/integrations/claude/](../../../../../samples/integrations/claude/README.md) - An `LlmAgent` using `Claude` on Vertex AI with a structured `FunctionTool`.
