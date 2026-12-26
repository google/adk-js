# Tools

Tools in the Agent Development Kit expose TypeScript functions, child agents, external tool ecosystems, and model-native capabilities to an `LlmAgent` during an invocation. Every tool extends `BaseTool` or is produced by a `BaseToolset`, participating in two lifecycle phases: mutating the outgoing `LlmRequest` before the model call via `processLlmRequest` and executing tool logic when the model emits a `FunctionCall` via `runAsync` or `_callLive`.

The `tools` subsystem provides core abstractions, ecosystem adapters, built-in model tools, and specialized tool families:

- `BaseTool`, `BaseAuthenticatedTool`, and `BaseToolset` - Abstract contracts for individual tools, credential-resolving tools, and dynamic collections of tools passed in an `LlmAgent` `tools` array (supporting `toolNamePrefix` via `getToolsWithPrefix` and a default no-op `close()`).
- `FunctionTool`, `AuthenticatedFunctionTool`, and `LongRunningFunctionTool` - Wrap synchronous, asynchronous, or async-generator TypeScript functions with Zod or `@google/genai` `Schema` declarations, optional `response` schemas, `CredentialManager` authentication, human-in-the-loop `requireConfirmation`, and live streaming via `_callLive`.
- `GoogleTool`, `BaseGoogleCredentialsConfig`, and `GoogleCredentialsManager` - Provide reusable Google OAuth2 / auth-client credential resolution, token caching, and tool-level `credentials` and `settings` injection while stripping internal configuration parameters from model declarations.
- `AgentTool`, `GoogleSearchAgentTool`, and `createGoogleSearchAgent` - Wraps any `BaseAgent` as a callable tool, validating arguments and outputs against `inputSchema` and `outputSchema` when wrapping an `LlmAgent`, forwarding session state and artifacts, and optionally propagating `GroundingMetadata` to temporary session state.
- `ToolContext` and `Context` - Provide tool callbacks with access to session `state`, `EventActions` mutations, `saveArtifact` and `loadArtifact`, `searchMemory`, credential exchange, and tool confirmation.
- `ToolboxToolset` - Adapt Google GenAI Toolbox toolsets into ADK tools.
- `GoogleSearchTool`, `isGoogleSearchTool`, `GoogleMapsGroundingTool`, `EnterpriseWebSearchTool`, `UrlContextTool`, `VertexAiSearchTool`, `isVertexAiSearchTool`, `DiscoveryEngineSearchTool`, `TransferToAgentTool`, `isTransferToAgentTool`, `TRANSFER_TO_AGENT_TOOL_NAME`, `ExitLoopTool`, `ExampleTool`, `LoadArtifactsTool`, `LoadMemoryTool`, `PreloadMemoryTool`, `loadWebPage`, and `getUserChoiceTool` - Built-in and utility tools for grounding, Google Maps grounding, URL context retrieval, Discovery Engine chunk search, enum-constrained agent transfers, loop control, few-shot prompting, artifact and memory injection, web page text extraction, and interactive user choice.
- [BaseRetrievalTool](retrieval/base_retrieval_tool/index.md) - Abstract base for client-side retrieval tools that return a single highest-scoring text chunk.
- [LlamaIndexRetrieval](retrieval/llama_index_retrieval/index.md) - Client-side retrieval tool backed by any object implementing `retrieve(query)`.
- [FilesRetrieval](retrieval/files_retrieval/index.md) - Client-side retrieval tool that indexes a local directory of documents.
- [OpenAPI tool](openapi_tool/index.md) - `OpenAPIToolset` and `RestApiTool` for generating authenticated REST tools from an OpenAPI specification.
- [API Hub tool](apihub_tool/index.md) - `APIHubToolset` for building REST tools from Google Cloud API Hub specifications.
- [Computer use](computer_use/index.md) - `BaseComputer`, `ComputerUseTool`, and `ComputerUseToolset` for letting a computer use model operate a browser or another computer.

## Introduction

An `LlmAgent` accepts a `tools` array whose entries can be `BaseTool` instances, `BaseToolset` providers, plain functions, or workflow nodes. Before each model call, the agent resolves its tools and invokes `toolset.processLlmRequest(toolContext, llmRequest)` on each `BaseToolset` (so a toolset can customize `llmRequest` once across all its tools) followed by `tool.processLlmRequest({toolContext, llmRequest})` on each active tool. Standard function-based tools append their `@google/genai` `FunctionDeclaration` from `_getDeclaration()` into `llmRequest.config.tools` and register themselves in `llmRequest.toolsDict` by tool name. Request-mutating tools such as `ExampleTool`, `PreloadMemoryTool`, `GoogleSearchTool`, `GoogleMapsGroundingTool`, `EnterpriseWebSearchTool`, `UrlContextTool`, and `VertexAiSearchTool` customize system instructions or built-in retrieval configurations directly on `llmRequest`.

When the model responds with a `FunctionCall` part, the ADK tool execution pipeline looks up the matching tool in `llmRequest.toolsDict`, constructs a `Context` aliased as `ToolContext` bound to the current `InvocationContext` and `functionCall.id`, and calls `tool.runAsync({args, toolContext})`. Any changes the tool makes to `toolContext.state` or `toolContext.actions` are packaged into the resulting `functionResponse` event and persisted by the runner.

## Get started

Define a typed `FunctionTool` with a Zod parameter schema, a `response` output schema, and a `ToolContext` state update, then wire it into an `LlmAgent`.

```ts
import {FunctionTool, LlmAgent, ToolContext} from '@google/adk';
import {Type} from '@google/genai';
import {z} from 'zod';

export const convertCurrencyTool = new FunctionTool({
  name: 'convert_currency',
  description: 'Converts an amount from USD to EUR and records the last query.',
  parameters: z.object({
    amountUsd: z.number().describe('Amount in US dollars.'),
  }),
  response: {
    type: Type.OBJECT,
    properties: {
      amountEur: {type: Type.NUMBER},
      currency: {type: Type.STRING},
    },
    required: ['amountEur', 'currency'],
  },
  execute: async ({amountUsd}, toolContext?: ToolContext) => {
    const amountEur = Number((amountUsd * 0.92).toFixed(2));
    if (toolContext) {
      toolContext.state.set('lastConvertedUsd', amountUsd);
    }
    return {amountEur, currency: 'EUR'};
  },
});

export const currencyAgent = new LlmAgent({
  name: 'currency_assistant',
  model: 'gemini-flash-latest',
  description: 'Converts USD amounts into EUR.',
  instruction:
    'Use convert_currency whenever the user asks for EUR conversion.',
  tools: [convertCurrencyTool],
});
```

## How it works

1. **Declaration generation and schema conversion**: `FunctionTool._getDeclaration()` converts the configured `parameters` and optional `response` schemas into a `@google/genai` `FunctionDeclaration`. Callers can supply a Zod object schema or a `@google/genai` `Schema` for `parameters`, and any `SchemaLike` value for `response`. When `parameters` is omitted, `_getDeclaration()` emits `{type: Type.OBJECT, properties: {}}`. `toGeminiSchema` and OpenAPI schema conversion (`RestApiTool`) dereference local `$ref` pointers against `$defs`, Draft-07 `definitions`, and URI-fragment JSON Pointers (including `#`, `#/properties/...`, array indices, and `~1`/`~0`/percent-encoded keys) while preserving sibling overrides, leaving external `$ref` URIs untouched, enforcing recursion-depth (`128`) and `$ref`-expanded materialized entry (`10,000` objects, arrays, own property keys, array elements, and nested data payload entries) bounds (`InputValidationError`), excluding unsupported Gemini schema keywords such as `additionalProperties`, and breaking circular references cleanly without stripping user properties literally named `$defs` or `definitions`. The exported helpers `buildFunctionDeclarationUtil`, `buildFunctionDeclarationForLangchain`, and `buildFunctionDeclarationForParamsForCrewai` build `FunctionDeclaration` objects from normalized parameter schemas, mapping property type names to `@google/genai` `Type` enum values, annotating `nullable` and `required` fields from `anyOf` and `default` descriptors, stripping `anyOf`, `default`, `nullable`, and `title` when `vertexai` is `false`, and setting `declaration.response` when `vertexai` is `true`.
2. **Function execution, authentication, and confirmation**: When `FunctionTool.runAsync({args, toolContext})` runs, it validates `args` with `parameters.parse(args)` when `parameters` is a Zod object schema and evaluates `requireConfirmation`. If confirmation is required and not yet granted on `toolContext.toolConfirmation`, the tool requests confirmation through `toolContext.requestConfirmation` and sets `toolContext.actions.skipSummarization = true`. `BaseAuthenticatedTool` and `AuthenticatedFunctionTool` resolve credentials via `CredentialManager` before executing tool logic: when `authConfig?.authScheme` is configured, `runAsync` calls `credentialsManager.getAuthCredential(toolContext)`, requests credentials with `credentialsManager.requestCredential(toolContext)` and returns `responseForAuthRequired ?? 'Pending User Authorization.'` when no credential is available, or passes the resolved `AuthCredential` to `runAsyncImpl` or the `execute(input, toolContext, credential)` callback (while removing any `credential` property from the parameter schema). For asynchronous operations whose result arrives out of band, `LongRunningFunctionTool` sets `isLongRunning: true` and appends a warning note to the declaration description instructing the model not to re-invoke the tool while a call is already pending.
3. **Live streaming tool execution**: During bidirectional live runs, `FunctionTool._callLive({args, toolContext, invocationContext})` validates `args`, checks `invocationContext.activeStreamingTools[this.name]` for an active `stream`, and injects that stream as `inputStream` into a shallow copy of the arguments object when present. The tool `execute` callback yields incremental updates as an `AsyncGenerator` or `AsyncIterable`, or resolves a single value that `_callLive` yields once.
4. **Child agent delegation**: `AgentTool` exposes a child `BaseAgent` as a tool. Its declaration uses `agent.inputSchema` when the child is an `LlmAgent` with an explicit `inputSchema`, or defaults to `{type: Type.OBJECT, properties: {request: {type: Type.STRING}}, required: ['request']}`, and populates `declaration.response` on non-Gemini API variants. On `runAsync`, when the child `LlmAgent` has an `inputSchema`, `AgentTool` validates `args` with `parseWithSchema` and strips `null` and `undefined` fields before serializing the user message. If `toolContext.abortSignal` is already aborted, `runAsync` returns `''` without constructing a child `Runner`. Otherwise it runs a child `Runner` with a fresh ephemeral `InMemorySessionService` session created via `createSession`, inheriting the parent `appName` (falling back to `agent.name` when absent), forwarding `toolContext.invocationContext.credentialService`, calling `runner.pluginManager.setSkipClosingPlugins(true)` when `includePlugins` is `true` so shared parent plugins stay open, and closing the child `Runner` once in `finally` on every exit path. It uses `ForwardingArtifactService` to forward `saveArtifact` (including `customMetadata`), `loadArtifact`, `listArtifactKeys`, `deleteArtifact`, `listVersions`, `listArtifactVersions`, and `getArtifactVersion` to the parent context, seeds the child session with non-internal parent state (omitting `_adk*`, `temp:`, and `__adk_internal_*` keys), and excludes `temp:` and `__adk_internal_*` keys when merging child state deltas back into `toolContext.state`. From the last event with content, `AgentTool` joins non-thought text, executable code, and execution output in their original order. When the child `LlmAgent` defines an `outputSchema`, `AgentTool` joins only the non-thought text parts, parses them as JSON, validates the result against `outputSchema`, and strips `null` and `undefined` values before returning the structured object. When `propagateGroundingMetadata` (`AgentTool.propagateGroundingMetadata`, `false` by default) is `true`, `AgentTool` writes `GroundingMetadata` from the last child response event with content to `temp:_adk_grounding_metadata` on `toolContext.state`. `createGoogleSearchAgent(model)` builds a sub-agent configured solely with `GOOGLE_SEARCH` for built-in search grounding without client-side function calls, and `GoogleSearchAgentTool` wraps that sub-agent with `propagateGroundingMetadata` enabled.
5. **Ecosystem adapters**: `ToolboxToolset` adapts Google GenAI Toolbox toolsets into ADK tools. To adapt tools from external ecosystems such as CrewAI and LangChain, see the [CrewAI guide](../integrations/crewai/index.md) and [LangChain guide](../integrations/langchain/index.md) in `@google/adk-integrations`.
6. **Built-in model and control-flow tools**:
   - `GoogleSearchTool` (`GOOGLE_SEARCH`), `GoogleMapsGroundingTool` (`GOOGLE_MAPS_GROUNDING`), `EnterpriseWebSearchTool` (`ENTERPRISE_WEB_SEARCH`), `UrlContextTool` (`URL_CONTEXT`), and `VertexAiSearchTool` extend `BuiltInTool` and attach model-native grounding or URL-context configurations to `llmRequest.config.tools`, recognizing both simple (`gemini-2.5-flash`) and Vertex AI resource-path (`projects/.../locations/.../publishers/.../models/gemini-*`) model names.
   - `DiscoveryEngineSearchTool` (`isDiscoveryEngineSearchTool`) extends `FunctionTool` (exported from `@google/adk` Node entry points) and queries a Vertex AI Search data store or engine through the Discovery Engine `v1beta` REST `:search` API in `CHUNKS` mode (`numPreviousChunks: 0`, `numNextChunks: 0`), preferring `documentMetadata.structData.uri` over `documentMetadata.uri`, returning `{status: 'success', results}` or `{status: 'error', error_message}`, and rethrowing `AbortSignal` cancellations.
   - `TransferToAgentTool` (`isTransferToAgentTool`, `TRANSFER_TO_AGENT_TOOL_NAME`) extends `FunctionTool` to expose `'transfer_to_agent'` with an `enum` constraint on `agent_name` in `FunctionDeclaration.parameters` (and `parametersJsonSchema` when present), validating target names against `agentNames` before setting `toolContext.actions.transferToAgent` and returning `'Transfer queued'`.
   - `ExitLoopTool` and `EXIT_LOOP` set `toolContext.actions.escalate = true` and `toolContext.actions.skipSummarization = true` so a surrounding `LoopAgent` stops iterating.
   - `ExampleTool` validates an array of `Example` items or a `BaseExampleProvider` at construction time and appends few-shot examples to `llmRequest` system instructions on each turn.
   - `LoadArtifactsTool` and `LOAD_ARTIFACTS` list available session and user artifacts in system instructions, validate `artifact_names` as an array of strings (returning `{error, error_code: 'INVALID_ARGUMENTS'}` from `runAsync` and logging a warning while skipping invalid `functionResponse` payloads in `processLlmRequest`), and inject requested artifact `Part` payloads into the current turn `llmRequest.contents`.
   - `LoadMemoryTool` and `LOAD_MEMORY` together with `PreloadMemoryTool` and `PRELOAD_MEMORY` expose on-demand `load_memory` calls or automatic `<PAST_CONVERSATIONS>` instruction injection backed by `BaseMemoryService`.
   - `loadWebPage` and `LOAD_WEB_PAGE` fetch `http:` and `https:` URLs with pre-flight SSRF checks against localhost and non-global IP addresses, extracting readable text lines from the HTML body.
   - `getUserChoiceTool` is a pre-configured `LongRunningFunctionTool` named `get_user_choice` that accepts an `options: string[]` parameter and sets `skipSummarization = true` while awaiting user selection.

## Configuration options

### `BaseToolParams`

The `BaseToolParams` interface defines the base properties accepted by the `BaseTool` constructor.

| Option           | Type                      | Default     | Description                                                                                  |
| :--------------- | :------------------------ | :---------- | :------------------------------------------------------------------------------------------- |
| `name`           | `string`                  | Required    | Tool identifier registered in `llmRequest.toolsDict` and emitted in `FunctionDeclaration`.   |
| `description`    | `string`                  | Required    | Natural-language description explaining when and how the model should call the tool.         |
| `isLongRunning`  | `boolean`                 | `false`     | Marks the tool as an asynchronous operation whose final result is supplied after invocation. |
| `customMetadata` | `Record<string, unknown>` | `undefined` | Optional JSON-serializable key-value metadata stored on the tool instance.                   |

Every `BaseTool` requires a `name` and `description`. Setting `isLongRunning` to `true` instructs the runner that the initial `runAsync` return value represents a pending status rather than a completed tool output.

### `ToolOptions`

The `ToolOptions` interface configures `new FunctionTool(options)` and `new LongRunningFunctionTool(options)`.

| Option                | Type                               | Default        | Description                                                                                            |
| :-------------------- | :--------------------------------- | :------------- | :----------------------------------------------------------------------------------------------------- |
| `name`                | `string`                           | `execute.name` | Tool name exposed to the model; required when `execute` is an anonymous function.                      |
| `description`         | `string`                           | Required       | Description included in the generated `FunctionDeclaration`.                                           |
| `parameters`          | `TParameters`                      | `undefined`    | Input parameter schema converted to `@google/genai` `Schema` and used for runtime argument validation. |
| `response`            | `SchemaLike`                       | `undefined`    | Optional return-value schema converted and attached to `FunctionDeclaration.response`.                 |
| `execute`             | `ToolExecuteFunction<TParameters>` | Required       | Synchronous, asynchronous, or async-generator function invoked with `input` and `toolContext`.         |
| `isLongRunning`       | `boolean`                          | `false`        | Marks the function tool as long-running; `LongRunningFunctionTool` forces this option to `true`.       |
| `customMetadata`      | `Record<string, unknown>`          | `undefined`    | Optional JSON-serializable key-value metadata forwarded to `BaseTool.customMetadata`.                  |
| `requireConfirmation` | `RequireConfirmation<TParameters>` | `false`        | Boolean or predicate gating execution on user approval via `toolContext.requestConfirmation`.          |

When `parameters` is a Zod object, `FunctionTool` parses incoming `args` before calling `execute` and converts the schema to a `@google/genai` `Schema` for `FunctionDeclaration.parameters`. Zod enum parameters (including `.default(...)` values) preserve `enum` and `default` on `FunctionDeclaration.parameters` and validate arguments at runtime. When `response` is supplied as a Zod schema or `@google/genai` `Schema`, `_getDeclaration()` populates `FunctionDeclaration.response` (mapping `z.void()` and `z.undefined()`, including `.optional()` and `.nullable()` wrappers, to `Type.NULL` while preserving `.describe()` metadata).

### `BaseAuthenticatedToolParams` and `AuthenticatedFunctionToolOptions`

The `BaseAuthenticatedToolParams` interface configures `BaseAuthenticatedTool` subclasses, and `AuthenticatedFunctionToolOptions<TParameters>` extends `ToolOptions<TParameters>` for `new AuthenticatedFunctionTool(options)`.

| Option                    | Type                                            | Default                                | Description                                                                                                                    |
| :------------------------ | :---------------------------------------------- | :------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------- |
| `authConfig`              | `AuthConfig`                                    | `undefined`                            | Authentication scheme and raw/exchanged credentials managed by `CredentialManager`; authentication is skipped when undefined.  |
| `responseForAuthRequired` | `Record<string, unknown> \| string`             | `'Pending User Authorization.'`        | Value returned by `runAsync` after calling `requestCredential(toolContext)` when no credential is available.                   |
| `execute`                 | `AuthenticatedToolExecuteFunction<TParameters>` | Required (`AuthenticatedFunctionTool`) | Callback invoked as `(input, toolContext, credential)` after credential resolution and `FunctionTool` validation/confirmation. |

When `authConfig?.authScheme` is present, `BaseAuthenticatedTool` and `AuthenticatedFunctionTool` construct a `CredentialManager` and resolve an `AuthCredential` before running tool logic. `AuthenticatedFunctionTool` removes any `credential` property from `parameters` (a Zod object or a `@google/genai` `Schema`), so the model is never asked to supply credentials and Zod validation does not require one; the credential reaches `execute` as its third argument. The credential travels with each call rather than on the tool instance, so concurrent calls on one tool, even with a shared `toolContext`, each get their own credential.

### `AgentToolConfig`

The `AgentToolConfig` interface configures `new AgentTool(config)`.

| Option                       | Type        | Default  | Description                                                                                                                                                                                                  |
| :--------------------------- | :---------- | :------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent`                      | `BaseAgent` | Required | Child agent invoked when the model calls the tool, using `agent.name` and `agent.description`.                                                                                                               |
| `skipSummarization`          | `boolean`   | `false`  | Configures whether summarization of the child agent output is skipped.                                                                                                                                       |
| `includePlugins`             | `boolean`   | `true`   | Inherits plugins from the parent runner context on the child runner; set to `false` for an isolated child runner.                                                                                            |
| `propagateGroundingMetadata` | `boolean`   | `false`  | Forwards `GroundingMetadata` from the last child content event to `toolContext.state` at `temp:_adk_grounding_metadata` when present (leaving any prior value unchanged if omitted) without session storage. |

When `agent` is an `LlmAgent` with `inputSchema`, `AgentTool` uses that schema as its parameter declaration, validates tool arguments with `parseWithSchema`, and strips `null` and `undefined` fields before running the child agent. When `agent` also defines `outputSchema`, `AgentTool` parses the final text response as JSON, validates it against `outputSchema`, and strips `null` and `undefined` fields. If `toolContext.abortSignal` is already aborted before runner construction, `AgentTool.runAsync` returns `''` without creating a child `Runner`; once constructed, the child `Runner` closes once on every exit path. By default (`includePlugins: true`), the child `Runner` inherits plugins registered on the parent invocation context and calls `PluginManager.setSkipClosingPlugins(true)` so shared parent plugins stay open while observing and gating nested `AgentTool` runs (such as `ToolCallIntegrityPlugin`). Set `includePlugins: false` to isolate the child runner and restore plugin-free nested execution.

### `GoogleSearchAgentToolConfig` and `createGoogleSearchAgent`

`createGoogleSearchAgent(model)` creates an `LlmAgent` named `google_search_agent` with `tools: [GOOGLE_SEARCH]` and instructions to answer queries directly with built-in Google Search grounding rather than client-side function calls. `GoogleSearchAgentTool` (`isGoogleSearchAgentTool`) extends `AgentTool` using `GoogleSearchAgentToolConfig` (all `AgentToolConfig` options with `agent` narrowed to `LlmAgent` and `propagateGroundingMetadata` fixed to `true`).

### `BaseToolsetOptions` and Tool Name Prefixing

`BaseToolset` accepts either `(toolFilter, prefix?, toolNamePrefix?)` or a `BaseToolsetOptions` object (`{toolFilter, prefix, toolNamePrefix}`), provides a default no-op `close()`, and exposes `getToolsWithPrefix(context)` to wrap returned tools in non-mutating `Proxy` instances prefixed with `${toolNamePrefix}_` without altering the underlying tool instances.

### `GoogleTool` and `BaseGoogleCredentialsConfig`

`GoogleTool` extends `FunctionTool` with `credentialsConfig` (`BaseGoogleCredentialsConfig`) and `toolSettings`. `BaseGoogleCredentialsConfig` accepts one of `credentials` (`GoogleOAuthCredentials` or a `GoogleAuthClient` such as `JWT`, `OAuth2Client`, or `GoogleAuth`), `externalAccessTokenKey`, or `clientId` and `clientSecret`, together with an optional `tokenCacheKey` that defaults to `'__adk_internal_google_token_cache'`. `tokenCacheKey` requires an ADK-internal state key (`__adk_internal_*`, `user:__adk_internal_*`, or `temp:__adk_internal_*`) so cached tokens remain user-scoped and redacted on egress while rejecting `app:`-prefixed keys, non-internal keys, non-strings, empty or whitespace-only strings, and prototype keys (`'__proto__'`, `'constructor'`, `'prototype'`).

Before executing the callback, `GoogleCredentialsManager` resolves credentials from pre-configured Google OAuth2 or auth-client instances, `externalAccessTokenKey`, cached tokens at `tokenCacheKey`, or interactive OAuth2 authorization code exchange. `fromAuthorizedUserInfo` pins `tokenUri` to `https://oauth2.googleapis.com/token` rather than trusting serialized `token_uri`, while refreshed OAuth credentials validate `tokenUri` and omit `client_secret` from `toJson()`. `GoogleTool` hides `credentials` and `settings` from model declarations, confirmation checks, and schema parsing, checks `abortSignal` before confirmation, injects resolved credentials and settings into `execute` only after validation passes, rethrows cancellations, and maps operational errors to `{status: 'ERROR', error_details}`.

### Structured output with tools (`set_model_response`)

When an `LlmAgent` configures `outputSchema` together with function tools (or active transfer targets via `AgentTransferLlmRequestProcessor`) during a non-live, non-CFC invocation on a model that cannot combine native `responseSchema` with tools, `LlmAgent` attaches an internal `'set_model_response'` tool. The tool converts Zod, `@google/genai` `Schema`, or plain JSON Schema definitions into a `FunctionDeclaration` (wrapping array-of-object schemas under `items` and primitive/record/other schemas under `response`), strips optional nullish fields before parsing, stores validated outputs in `toolContext.actions.setModelResponse`, and returns actionable validation feedback to the model if parsing fails.

### `ToolboxToolsetOptions`

The `ToolboxToolsetOptions` interface configures `new ToolboxToolset(options)`.

| Option             | Type                                              | Default     | Description                                                                                    |
| :----------------- | :------------------------------------------------ | :---------- | :--------------------------------------------------------------------------------------------- |
| `serverUrl`        | `string`                                          | `undefined` | Base URL of the Google GenAI Toolbox server; required when `client` is not provided.           |
| `toolsetName`      | `string`                                          | `undefined` | Name of the Toolbox toolset to load; at least one of `toolsetName` or `toolNames` is required. |
| `toolNames`        | `readonly string[]`                               | `undefined` | Individual tool names to load from the Toolbox server.                                         |
| `authTokenGetters` | `Record<string, () => string \| Promise<string>>` | `{}`        | Mapping of authentication service names to functions returning authentication tokens.          |
| `boundParams`      | `Record<string, unknown>`                         | `{}`        | Mapping of parameter names bound to fixed values or value-producing functions.                 |
| `client`           | `ToolboxToolsetClientLike`                        | `undefined` | Optional pre-configured Toolbox client implementing `loadToolset`, `loadTool` and `close`.     |
| `toolFilter`       | `ToolPredicate \| string[]`                       | `[]`        | Optional filter restricting which loaded tools are returned by `getTools(context)`.            |
| `prefix`           | `string`                                          | `undefined` | Optional prefix prepended (`${prefix}_`) to every loaded tool name.                            |

`ToolboxToolset` extends `BaseToolset`, loads tools asynchronously via `getTools(context)` while forwarding `authTokenGetters` and `boundParams`, wraps functions and tool descriptors into `BaseTool` instances, and releases client resources via `close()`. Its `toolFilter` option accepts an array of tool names or a `ToolPredicate` function (`(tool, readonlyContext?) => boolean`).

### `GoogleSearchToolParams`

The `GoogleSearchToolParams` interface configures `new GoogleSearchTool(params)` (`GOOGLE_SEARCH` uses default options, and `isGoogleSearchTool` identifies instances across bundles).

| Option                  | Type      | Default | Description                                                                                                                                                     |
| :---------------------- | :-------- | :------ | :-------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bypassMultiToolsLimit` | `boolean` | `false` | Allows Gemini 1.x multi-tool requests and instructs `LlmAgent` to wrap the tool in `GoogleSearchAgentTool` when mixed tools or transfer targets are configured. |

### `VertexAiSearchToolParams`

The `VertexAiSearchToolParams` union of `DataStoreParams` and `SearchEngineParams` configures `new VertexAiSearchTool(params)` (`isVertexAiSearchTool` identifies instances across bundles).

| Option                  | Type                            | Default              | Description                                                                                                                                                |
| :---------------------- | :------------------------------ | :------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dataStoreId`           | `string`                        | `undefined`          | Vertex AI Search data store resource path; mutually exclusive with `searchEngineId`.                                                                       |
| `searchEngineId`        | `string`                        | `undefined`          | Vertex AI Search engine resource path; mutually exclusive with `dataStoreId`.                                                                              |
| `dataStoreSpecs`        | `VertexAISearchDataStoreSpec[]` | `undefined`          | Optional data store specifications; requires `searchEngineId` to be set.                                                                                   |
| `filter`                | `string`                        | `undefined`          | Filter expression applied to Vertex AI Search queries.                                                                                                     |
| `maxResults`            | `number`                        | `undefined`          | Maximum number of search results returned per query.                                                                                                       |
| `bypassMultiToolsLimit` | `boolean`                       | `false`              | Allows Gemini 1.x multi-tool requests and causes `LlmAgent` to substitute `DiscoveryEngineSearchTool` when mixed tools or transfer targets are configured. |
| `name`                  | `string`                        | `'vertex_ai_search'` | Optional tool name override forwarded to `DiscoveryEngineSearchTool` when `bypassMultiToolsLimit` substitution applies.                                    |
| `description`           | `string`                        | `'vertex_ai_search'` | Optional tool description override forwarded to `DiscoveryEngineSearchTool` when `bypassMultiToolsLimit` substitution applies.                             |

Exactly one of `dataStoreId` or `searchEngineId` must be supplied. Passing `dataStoreSpecs` without `searchEngineId` throws an error at construction time. Each `VertexAISearchDataStoreSpec` accepts `dataStore` and an optional AIP-160 `filter`. When `LlmAgent` substitutes `VertexAiSearchTool` with `DiscoveryEngineSearchTool`, it uses the constructor registered by the Node.js `@google/adk` entry point (with a dynamic import fallback for unbundled Node runs), so Node bundlers resolve it without relative external imports while browser bundles stay free of `google-auth-library`.

### `DiscoveryEngineSearchToolOptions`

The `DiscoveryEngineSearchToolOptions` interface configures `new DiscoveryEngineSearchTool(options)` (Node-only; imported from `@google/adk`).

| Option           | Type                                     | Default                                                            | Description                                                                                                     |
| :--------------- | :--------------------------------------- | :----------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------- |
| `dataStoreId`    | `string`                                 | `undefined`                                                        | Vertex AI Search data store resource path; mutually exclusive with `searchEngineId`.                            |
| `searchEngineId` | `string`                                 | `undefined`                                                        | Vertex AI Search engine resource path; mutually exclusive with `dataStoreId`.                                   |
| `dataStoreSpecs` | `readonly VertexAISearchDataStoreSpec[]` | `undefined`                                                        | Optional data store specifications (with per-store `filter`); requires `searchEngineId` to be set.              |
| `filter`         | `string`                                 | `undefined`                                                        | Optional AIP-160 filter expression applied to Discovery Engine search requests.                                 |
| `maxResults`     | `number`                                 | `undefined`                                                        | Maximum number of results (`pageSize`) to return; must be a positive integer.                                   |
| `searchClient`   | `DiscoveryEngineSearchClient`            | `undefined`                                                        | Optional custom client used instead of the default `GoogleAuth` + `fetch` client against the `v1beta` REST API. |
| `name`           | `string`                                 | `'discovery_engine_search'`                                        | Optional override for the function tool name advertised to the model.                                           |
| `description`    | `string`                                 | `"Search through Vertex AI Search's discovery engine search API."` | Optional override for the function tool description advertised to the model.                                    |

`DiscoveryEngineSearchTool` validates resource paths with `validateGcpResourcePath`, validates any `/locations/<location>/` segment, routes regional locations to `https://<location>-discoveryengine.googleapis.com` (keeping `https://discoveryengine.googleapis.com` for `global` or omitted locations), and exposes `{query}` to the model as a `FunctionTool` named `discovery_engine_search`. Built-in model-facing tool payloads keep `snake_case` keys (`artifact_names`, `error_code`, `error_message`), while TypeScript options and methods remain `camelCase`.

### `TransferToAgentToolOptions`

The `TransferToAgentToolOptions` interface configures `new TransferToAgentTool(options)` (`isTransferToAgentTool` identifies instances across bundles).

| Option       | Type                | Default  | Description                                                                   |
| :----------- | :------------------ | :------- | :---------------------------------------------------------------------------- |
| `agentNames` | `readonly string[]` | Required | Valid target agent names attached as an `enum` on the `agent_name` parameter. |

`TransferToAgentTool` defensively copies `agentNames` on construction and emits fresh `enum` array copies on `_getDeclaration()` (including empty `[]` when `agentNames` is empty). Calling `runAsync` rejects names outside `agentNames` without modifying `toolContext.actions`, and requires `toolContext` (`'toolContext is required.'`).

## Advanced applications

### Delegating structured tasks with `AgentTool`, `inputSchema`, and `outputSchema`

Wrap a specialist `LlmAgent` that declares both `inputSchema` and `outputSchema` in an `AgentTool` so a parent orchestrator calls it with validated arguments and receives a validated structured response with `null` and `undefined` fields stripped.

```ts
import {AgentTool, LlmAgent} from '@google/adk';
import {z} from 'zod';

const ticketAnalyzer = new LlmAgent({
  name: 'ticket_analyzer',
  model: 'gemini-flash-latest',
  description: 'Classifies support tickets by severity and component.',
  instruction: 'Return a JSON object matching the output schema.',
  inputSchema: z.object({
    subject: z.string(),
    body: z.string(),
    priorityHint: z.string().nullable().optional(),
  }),
  outputSchema: z.object({
    severity: z.enum(['low', 'medium', 'high']),
    component: z.string(),
  }),
});

export const ticketTool = new AgentTool({
  agent: ticketAnalyzer,
  skipSummarization: false,
});
```

### Streaming live updates from `FunctionTool._callLive`

Define an async-generator `FunctionTool` that reads incremental `LiveRequest` messages from `inputStream` during a live streaming invocation and yields updates as they arrive.

```ts
import {FunctionTool, LiveRequestQueue} from '@google/adk';
import {z} from 'zod';

export const liveSensorMonitor = new FunctionTool({
  name: 'monitor_sensor',
  description: 'Streams threshold alerts from a live request queue.',
  parameters: z.object({
    threshold: z.number(),
  }),
  execute: async function* (args: Record<string, unknown>) {
    const threshold = Number(args.threshold ?? 0);
    const inputStream = args.inputStream as LiveRequestQueue | undefined;
    if (!inputStream) {
      return;
    }
    for await (const request of inputStream) {
      const text = request.content?.parts?.[0]?.text;
      const reading = text !== undefined ? Number(text) : Number.NaN;
      if (!Number.isNaN(reading) && reading >= threshold) {
        yield {alert: true, reading};
      }
    }
  },
});
```

### Adapting GenAI Toolbox tools

Wrap GenAI Toolbox clients so they run inside an ADK `LlmAgent` without rewriting their tool handlers. To adapt CrewAI or LangChain tools, see the [CrewAI guide](../integrations/crewai/index.md) and [LangChain guide](../integrations/langchain/index.md) in `@google/adk-integrations`.

```ts
import {ToolboxToolset} from '@google/adk';
import {z} from 'zod';

export const asyncToolboxToolset = new ToolboxToolset({
  serverUrl: 'http://127.0.0.1:5000',
  toolsetName: 'support_tools',
  toolNames: ['escalate_ticket'],
  authTokenGetters: {
    support_auth: () => 'bearer-token',
  },
  boundParams: {
    tenantId: 'default-tenant',
  },
  client: {
    loadToolset: async () => [
      {
        name: 'search_kb',
        description: 'Searches the support knowledge base.',
        parameters: z.object({query: z.string()}),
        execute: async ({query}: {query: string}) => ({matched: query}),
      },
    ],
    loadTool: async (name: string) => ({
      name,
      description: `Executes ${name}`,
      execute: async (input: unknown) => ({tool: name, input}),
    }),
  },
});
```

## Limitations

- **Runtime reflection of plain TypeScript function types**: TypeScript erases type annotations at compile time. Pass a Zod object schema or `@google/genai` `Schema` to `FunctionTool` `parameters` and `response`, or pass a parameter schema map to `buildFunctionDeclarationUtil`, so the generated `FunctionDeclaration` carries typed properties.
- **Model and single-tool constraints on built-in grounding and URL tools**: `GoogleSearchTool` and `VertexAiSearchTool` throw an error if combined with other tools on a Gemini 1.x model (including `projects/.../models/gemini-1.*` paths) unless `bypassMultiToolsLimit: true` is configured or a Gemini 2+ model is used, while `EnterpriseWebSearchTool` always throws when combined with other tools on a Gemini 1.x model. When `bypassMultiToolsLimit: true` is set inside an `LlmAgent` with multiple tools or reachable transfer targets, `LlmAgent` wraps `GoogleSearchTool` in `GoogleSearchAgentTool` and replaces `VertexAiSearchTool` with the registered Node-only `DiscoveryEngineSearchTool`. `GoogleMapsGroundingTool` (`GOOGLE_MAPS_GROUNDING`) rejects Gemini 1.x models, and rejects non-Gemini models unless `ADK_DISABLE_GEMINI_MODEL_ID_CHECK` is enabled. `UrlContextTool` requires a Gemini 2+ model and throws on Gemini 1.x or non-Gemini models.
- **DNS rebinding window in `loadWebPage`**: `loadWebPage` validates URL schemes, rejects localhost hostnames, resolves DNS addresses up front to block private, loopback, link-local, and reserved IPs, and disables HTTP redirects with `redirect: 'manual'`. Because global `fetch` performs its own DNS lookup when opening the socket, a time-of-check/time-of-use window remains between pre-flight resolution and connection establishment.

## Related samples

- [`samples/tools/`](../../../samples/tools/README.md) - Runnable tool samples covering `FunctionTool` with `response` schema and `_callLive` streaming, `AuthenticatedFunctionTool`, `BaseAuthenticatedTool`, `GoogleTool` with `BaseGoogleCredentialsConfig`, `BaseToolset.getToolsWithPrefix`, `LongRunningFunctionTool`, `AgentTool` with `inputSchema` and `outputSchema`, `GoogleSearchAgentTool`, `createGoogleSearchAgent`, `DiscoveryEngineSearchTool`, `GoogleMapsGroundingTool` (`GOOGLE_MAPS_GROUNDING`), `TransferToAgentTool`, `ExitLoopTool`, `ToolboxToolset`, `ToolContext` state and artifact operations, retrieval tools, OpenAPI toolsets, and API Hub toolsets.

## Related guides

- [BaseRetrievalTool](retrieval/base_retrieval_tool/index.md) - Abstract base for client-side retrieval tools and comparison with server-side RAG.
- [LlamaIndexRetrieval](retrieval/llama_index_retrieval/index.md) - Client-side retrieval tool backed by a LlamaIndex retriever.
- [FilesRetrieval](retrieval/files_retrieval/index.md) - Directory-backed client-side retrieval tool.
- [OpenAPI tool](openapi_tool/index.md) - Generating `RestApiTool` instances from an OpenAPI specification with `OpenAPIToolset`.
- [API Hub tool](apihub_tool/index.md) - Fetching OpenAPI specs from Google Cloud API Hub with `APIHubToolset`.
- [Artifacts](../artifacts/index.md) - Versioned binary and text artifact storage accessed through `toolContext.saveArtifact` and `LOAD_ARTIFACTS`.
- [Memory](../memory/index.md) - Cross-session memory services accessed through `toolContext.searchMemory`, `LOAD_MEMORY`, and `PRELOAD_MEMORY`.
- [CrewAI tool](../integrations/crewai/index.md) - Adapting CrewAI tools in `@google/adk-integrations`.
- [LangChain tool](../integrations/langchain/index.md) - Adapting LangChain tools in `@google/adk-integrations`.
