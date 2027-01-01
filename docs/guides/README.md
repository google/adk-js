# ADK Developer Guides

This directory contains specific developer guides for the ADK TypeScript implementation. For the official ADK documentation, visit [adk.dev](https://adk.dev/). For the generated API reference, run `npm run docs`.

A guide covers one code unit in more depth than the published documentation carries, for a developer calling it from their own application. Guides mirror the source path under `core/src/`, so `core/src/tools/retrieval/files_retrieval.ts` is documented at `tools/retrieval/files_retrieval/index.md`.

This index is the only table of contents. A guide that is not listed here is unreachable, so add the entry in the same change that adds the guide.

## Index

### A2A (Agent-to-Agent)

Exposing ADK agents as A2A servers, unifying HTTP and A2A authentication (`AdkRequestAuthenticator`, `AuthenticatedCaller`, `bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `toA2aUserBuilder`, `isUserAuthorizedForTarget`, `bearerTokenUserBuilder`), and calling remote A2A peers (`toA2a`, `AgentCardBuilder`, `getA2AAgentCard`, `A2AAgentExecutor`, `AdkDefaultRequestHandler`, `getA2aRequestMetadata`, `RemoteA2AAgent`, and `AGENT_CARD_PATH`).

- [A2A](a2a/index.md) - `toA2a`, `ToA2aOptions` (including `runner`), `AdkRequestAuthenticator`, `AuthenticatedCaller`, `AuthRequestLike`, `bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `toA2aUserBuilder`, `isUserAuthorizedForTarget`, `bearerTokenUserBuilder`, `A2aUserBuilder`, `AgentCardBuilder`, `AgentCardBuilderOptions`, `isAgentCardBuilder`, `SkillSecurity`, `getA2AAgentCard`, `GetA2AAgentCardOptions`, `ResolveAgentCardOptions`, `AgentCardResolutionError`, `isAgentCardResolutionError`, `A2AAgentExecutor`, `AgentExecutorConfig`, `ExecutorContext`, `AgentRunRequest`, `A2ARequestToAgentRunRequestConverter`, `convertA2ARequestToAgentRunRequest`, `A2A_METADATA_KEY`, `AdkEventToA2AEventsConverter`, `AdkEventToA2AEventsConverterParams`, `convertEventToA2AEvents`, `A2AEvent`, `AdkDefaultRequestHandler`, `getA2aRequestMetadata`, `RemoteA2AAgent`, `RemoteA2AAgentConfig` (with `a2aRequestMetaProvider`), `A2ARequestMetaProvider`, `A2APartToGenAIPartConverter`, `GenAIPartToA2APartConverter`, `toA2APart`, `toGenAIPart`, and `AGENT_CARD_PATH`.

### Agents

Model-backed, workflow, and graph-backed agents (`BaseAgent`, `LlmAgent`, `SequentialAgent`, `ParallelAgent`, `LoopAgent`, and `LangGraphAgent`), validation helpers (`validateAgentName`, `validateGenerateContentConfig`), invocation contexts, and `RunConfig`.

- [Agents](agents/index.md) - `BaseAgent`, `BaseAgentState`, `createBaseAgentState`, `validateAgentName`, `LlmAgent`, `InstructionProviderObject`, `isInstructionProviderObject`, `McpInstructionProvider`, `isMcpInstructionProvider`, `OnModelErrorCallback`, `SingleOnModelErrorCallback`, `OnToolErrorCallback`, `SingleOnToolErrorCallback`, `validateGenerateContentConfig`, `SequentialAgent`, `SequentialAgentState`, `createSequentialAgentState`, `ParallelAgent`, `LoopAgent`, `LoopAgentState`, `createLoopAgentState`, `LangGraphAgent`, `InvocationContext` (with `canonicalToolsCache`), `ReadonlyContext` (with `runConfig`), `Context` (`getArtifactVersion`, aliased as `CallbackContext`), `ContextCacheConfig`, `RunConfig` (with `customMetadata`), and `LlmCallsLimitExceededError`.

### Apps

Top-level application container (`App`) bundling a validated name, root agent or workflow, plugins, context cache settings (`ContextCacheConfig`), sliding-window event compaction (`EventsCompactionConfig`, `BaseEventsSummarizer`, `LlmEventSummarizer`), and resumability settings (`ResumabilityConfig`).

- [Apps](apps/index.md) - `App`, `AppOptions`, `isApp`, `validateAppName`, `ContextCacheConfig`, `ResolvedContextCacheConfig`, `createContextCacheConfig`, `EventsCompactionConfig`, `createEventsCompactionConfig`, `BaseEventsSummarizer`, `isBaseEventsSummarizer`, `LlmEventSummarizer`, `LlmEventSummarizerOptions`, `isLlmEventSummarizer`, `ResumabilityConfig`, `createResumabilityConfig`, `Runner` integration, and CLI discovery.

### Artifacts

Versioned binary and text storage (`Part` payloads) scoped to an individual session or shared across a user's sessions via the `user:` prefix.

- [Artifacts](artifacts/index.md) - `BaseArtifactService`, `ArtifactVersion`, `InMemoryArtifactService`, `FileArtifactService`, `GcsArtifactService`, session-bound `ctx.artifactService` (`SessionArtifactService`), and `artifact://` URI utilities (`getArtifactUri`, `parseArtifactUri`, `isArtifactRef`, `GetArtifactUriParams`, `ParsedArtifactUri`).

### Auth

Credentials for tools that call protected APIs: how a credential is described, how the agent asks the user for one, and how it is exchanged for the credential a request carries.

- [Auth](auth/index.md) - `AuthCredential`, `AuthConfig`, `ExtendedOAuth2`, `CredentialManager`, `OAuth2DiscoveryManager`, `AuthorizationServerMetadata`, `ProtectedResourceMetadata`, `AuthHandler`, `AuthPreprocessor`, `AuthSchemeType`, and the OpenAPI credential exchangers.

### CLI

Environment loading, server authentication and authorization (`--auth_token`, `ADK_AUTH_TOKEN`), dev/eval route gating (`--enable_dev_routes`), WebSocket `/run_live` security, session-to-eval conversion, instruction placeholder initialization, log routing, runner cleanup, hardened container deployment (`adk deploy cloud_run`, `adk deploy agent_engine`, `adk deploy gke`), and batch evaluation utilities backing the ADK CLI and development server.

- [CLI and Evaluation Utilities](cli/index.md) - `AdkApiServer`, `ServerOptions`, `ApiCreateSessionRequest`, `ApiSaveArtifactRequest`, `ListAppsResponse`, `AppInfo`, `AppLanguage`, `UpdateMemoryRequest`, `UpdateSessionRequest`, `AdkApiClient`, `RunAgentRequest`, `AdkWebServerClient`, `AdkWebServerClientOptions`, `RunAgentConformanceOptions`, `ConformanceRunMode`, `ServiceRegistry`, `isServiceRegistry`, `getServiceRegistry`, `loadServicesModule`, `createSessionServiceFromOptions`, `CreateSessionServiceFromOptionsParams`, `createMemoryServiceFromOptions`, `CreateMemoryServiceFromOptionsParams`, `createArtifactServiceFromOptions`, `CreateArtifactServiceFromOptionsParams`, `ServiceFactory`, `ServiceFactoryOptions`, `SessionServiceFactoryOptions`, `SessionServiceFactory`, `ArtifactServiceFactory`, `MemoryServiceFactory`, `AUTH_TOKEN_ENV_VAR`, `A2A_AUTH_TOKEN_ENV_VAR`, `bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `isUserAuthorizedForTarget`, `isBasePlugin`, `--auth_token`, `--enable_dev_routes`, `--extra_plugins`, `--logo-text`, `--logo-image-url`, `--url_prefix` (`ServerOptions.urlPrefix`), `--otel_to_cloud` / `OTEL_EXPORTER_OTLP_*`, `ADK_DISABLE_LOAD_DOTENV`, `adk eval_set` (`create`, `add_eval_case`), `adk conformance` (`record` and `test`), WebSocket `/run_live` security, `GET /list-apps?detailed=true`, `POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts`, `PATCH /apps/:appName/users/:userId/sessions/:sessionId`, `invocationId` resume, `loadDotenvForAgent`, `walkToRootUntilFound`, `createEmptyState`, `convertSessionToEvalInvocations`, `convertSessionToEvalFormat`, `setupAdkLogger`, `logToTmpFolder`, `closeRunners`, `runEvals`, `prettyPrintEvalResult`, `getRegisteredEvalMetrics`, `MetricInfo`, `MetricValueInfo`, `MetricInterval`, `ListMetricsInfoResponse`, `CreateEvalSetRequest`, `ListEvalSetsResponse`, `RunEvalRequest`, `RunEvalResponse`, `ListEvalResultsResponse`, `LocalEvalSetsManager`, `LocalEvalSetResultsManager`, `EvalSetsManager`, `EvalSetResultsManager`, `GcsEvalSetsManager`, `GcsEvalSetResultsManager`, `createGcsEvalManagersFromUri`, `getEvalSetsManager`, `GetEvalSetsManagerOptions`, `ConversationScenario`, `ConversationScenarios`, `getEvaluationCriteriaOrDefault`, `parseAndGetEvalsToRun`, `--agent_engine_config_file` / `.agent_engine_config.json`, `adk deploy cloud_run` (including extra `gcloud` args), `adk deploy gke`, `adk deploy agent_engine`, `RecordingsPlugin`, `RecordingsPluginOptions`, `isRecordingsPlugin`, `ReplayPlugin`, `ReplayPluginOptions`, `isReplayPlugin`, `ReplayConfigError`, `isReplayConfigError`, `ReplayVerificationError`, `isReplayVerificationError`, `Recordings`, `Recording`, `LlmRecording`, and `ToolRecording`.

### Code executors

Executors that let an agent answer by writing code and running it, either server-side in Gemini or client-side in a process, a Docker container, a GKE gVisor Job, or a cloud sandbox.

- [Code executors](code_executors/index.md) - Choosing between server-side and client-side execution, `BaseCodeExecutor`, `BuiltInCodeExecutor`, `UnsafeLocalCodeExecutor`, `ContainerCodeExecutor`, `GkeCodeExecutor`, `AgentEngineSandboxCodeExecutor`, the code execution processors, and writing a custom executor.

### Errors

The error classes ADK throws on its own behalf, where each is thrown, and how to handle it.

- [ADK errors](errors/index.md) - `InputValidationError`, `NotFoundError`, `SessionNotFoundError`, `AlreadyExistsError`, `StaleSessionError`, `ToolExecutionError` with `ToolErrorType`, and `LlmCallsLimitExceededError`.

### Events

The record of everything that happens during an invocation, and the side effects attached to it.

- [Event](events/event/index.md) - The `Event` and `EventActions` shapes (including `agentState`, `endOfAgent`, `setModelResponse`, and `rewindBeforeInvocationId`), `CompactedEvent` (`isCompactedEvent` and `isScratchpadEvent`), `isFinalResponse`, and the fields that diverge from adk-python.

### Examples

Few-shot example structures (`Example`), dynamic example providers (`BaseExampleProvider`), Vertex AI Example Store integration (`VertexAiExampleStore`), and the `ExampleTool`.

- [Examples](examples/index.md) - `Example`, `BaseExampleProvider`, `isBaseExampleProvider`, `VertexAiExampleStore`, `ExampleTool`, and building few-shot prompt instructions.

### Flows

The `LlmAgent` request/response processor pipeline, context caching (`CONTEXT_CACHE_REQUEST_PROCESSOR` and `isContextCacheRequestProcessor`), `staticInstruction` and fenced dynamic-instruction routing, concurrent parallel tool-call execution and `stateDelta` merging, `outputSchema` with tools, deterministic stream cleanup, live session resumption (`sessionResumption`), live streaming function-call dispatch (`handleFunctionCallsLive` and `stop_streaming`), and Compositional Function Calling (`supportCfc`).

- [Flows](flows/index.md) - `BaseLlmRequestProcessor`, `BaseLlmResponseProcessor`, `CONTENT_REQUEST_PROCESSOR`, `CONTEXT_CACHE_REQUEST_PROCESSOR`, `ContextCacheRequestProcessor`, `isContextCacheRequestProcessor`, `staticInstruction`, `AgentTransferLlmRequestProcessor`, `CodeExecutionResponseProcessor`, `injectSessionState`, `handleFunctionCallsLive`, `onModelErrorCallback`, `FeatureName.PROGRESSIVE_SSE_STREAMING`, `sessionResumption`, `supportCfc`, and `saveLiveBlob`.

### Integrations

Third-party model and ecosystem integrations packaged in `@google/adk-integrations`.

- [BigQuery toolset](integrations/bigquery/index.md) - `BigQueryToolset` (with `toolNamePrefix`), `BigQueryCredentialsConfig` (extending `BaseGoogleCredentialsConfig`), `BigQueryToolConfig` (with `maximumBytesBilled`, `applicationName`, `computeProjectId`, `location`, and `jobLabels`), `GoogleTool`, `GoogleCredentialsManager`, `@deprecated` `BigQueryTool`, `getBigQueryClient`, `getJobInfo`, `executeSql` (with `dry_run`), `forecast`, `analyzeContribution`, `detectAnomalies`, `askDataInsights`, and the first-party BigQuery metadata, SQL query, time-series forecasting, contribution analysis, anomaly detection, and data insights tools.
- [Anthropic Claude](integrations/models/anthropic_llm/index.md) - `AnthropicLlm`, `Claude`, `LLMRegistry` registration for `claude-*` models, and Anthropic message and tool conversion helpers.
- [CrewAI tool](integrations/crewai/index.md) - `CrewaiTool`, `isCrewaiTool`, and adapting CrewAI tools into ADK tools.
- [LangChain tool](integrations/langchain/index.md) - `LangchainTool`, `isLangchainTool`, and adapting LangChain structured and simple tools into ADK tools.
- [BigQuery agent analytics](integrations/plugins/bigquery_agent_analytics_plugin/index.md) - `BigQueryAgentAnalyticsPlugin` from `@google/adk-integrations/bigquery`, logging agent events to BigQuery through the Storage Write API.
- [Spanner toolset](integrations/spanner/index.md) - `SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `SpannerCapabilities`, `executeSpannerSql`, `executeSpannerQuery`, `embedContents`, `similaritySearch`, `vectorStoreSimilaritySearch`, and the first-party Cloud Spanner schema inspection, read-only SQL query, parameterized custom `GoogleTool` queries, and vector similarity search tools.
- [Bigtable toolset](integrations/bigtable/index.md) - `BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`, `executeBigtableSql`, and the first-party Cloud Bigtable instance/table metadata and GoogleSQL query tools.

### Memory

Cross-session memory ingestion (`addSessionToMemory`) and retrieval (`searchMemory`) across in-memory keyword stores, Vertex AI RAG Engine corpora, and Vertex AI Agent Engine Memory Bank.

- [Memory](memory/index.md) - `BaseMemoryService`, `InMemoryMemoryService`, `VertexAiRagMemoryService`, `VertexAiMemoryBankService`, and the `LOAD_MEMORY` / `PRELOAD_MEMORY` tools.

### Models

The model an `LlmAgent` calls: the `BaseLlm` contract, the request and response shapes, and how a model name resolves to a class.

- [Models](models/index.md) - `BaseLlm`, `LlmRequest`, `LlmResponse`, `CacheMetadata`, `ContextCacheConfig`, `GeminiContextCacheManager`, `LLMRegistry`, `Gemini`, `Gemma` (`isGemma`, `GemmaParams`, `GemmaFunctionCallModel`), and `ApigeeLlm` (`ApigeeLlmParams`).

### Planners

Planning for an `LlmAgent` through its `planner` option: the model's built-in thinking, or a Plan-ReAct instruction for a model without it.

- [Planners](planners/index.md) - `BasePlanner`, `BuiltInPlanner`, `PlanReActPlanner`, and the `isBasePlanner` and `isBuiltInPlanner` type guards.

### Plugins

Runner-wide callbacks: a plugin observes or changes the user message, the run, each agent, each model request, each tool call and each event of a runner.

- [Plugins](plugins/index.md) - `BasePlugin` (including `close`), `PluginManager`, `PluginManagerOptions`, `PluginCallbackName`, `ContextFilterPlugin`, `ContextFilterPluginOptions`, `GlobalInstructionPlugin`, `MultimodalToolResultsPlugin`, `MultimodalToolResultsPluginOptions`, `MultimodalToolResultsRetention`, `ReflectAndRetryToolPlugin`, `ReflectAndRetryToolPluginOptions`, `TrackingScope`, `ToolReflectionContext`, `ToolReflectionGuidanceProvider`, `PerToolFailuresCounter`, `SaveFilesAsArtifactsPlugin`, `SaveFilesAsArtifactsPluginOptions`, `LoggingPlugin`, `LoggingPluginOptions`, `ToolResultClassifier`, `ToolResultClassification`, `toolResultClassification`, registration through `Runner`, `InMemoryRunner` and `App`, and the order, early exit, error handling, and shutdown of plugin callbacks.

### Runners

- [Runner](runners/index.md) - Running an agent for an application, the entry points (`runAsync`, `runEphemeral`, `runLive`, `runDebug` with `RunDebugOptions`), `rewindAsync` (`RewindAsyncParams`, `InvocationNotFoundError`), invocation resumption (`invocationId`, function-response inference, and branch stamping), post-invocation sliding-window event compaction (`EventsCompactionConfig`), `SessionNotFoundError`, `ContextCacheConfig` forwarding, non-mutating message role normalization, which agent answers a resumed conversation, archiving a finished conversation into memory, and closing toolsets and registered plugins with `runner.close()` (`pluginCloseTimeoutMs`) or `AsyncDisposable` (`await using`).

### Sessions

Conversations and their state: the events of each session, and the `app:`, `user:` and `temp:` scopes that state keys can carry.

- [Sessions](sessions/index.md) - `Session`, `State`, `BaseSessionService`, `InMemorySessionService`, `SqliteSessionService`, `isSqliteSessionService`, `DatabaseSessionService`, `VertexAiSessionService`, `getSessionServiceFromUri`, and `AlreadyExistsError`.

### Tools

Function, authenticated, Google, agent, structured-output, ecosystem-adapter, Discovery Engine search, transfer, and built-in model tools (`BaseTool`, `BaseAuthenticatedTool`, `BaseToolset`, `FunctionTool`, `AuthenticatedFunctionTool`, `LongRunningFunctionTool`, `GoogleTool`, `GoogleCredentialsManager`, `GoogleMapsGroundingTool`, `AgentTool`, `GoogleSearchAgentTool`, `createGoogleSearchAgent`, `DiscoveryEngineSearchTool`, `TransferToAgentTool`, `ToolContext`, `ToolboxToolset`, and built-in grounding and control-flow tools).

- [Tools](tools/index.md) - `BaseTool`, `BaseAuthenticatedTool`, `BaseToolset` (with `toolNamePrefix` and `getToolsWithPrefix`), `FunctionTool` (with `response` schema and `_callLive` streaming), `AuthenticatedFunctionTool`, `LongRunningFunctionTool`, `GoogleTool` and `GoogleCredentialsManager`, `GoogleMapsGroundingTool`, `AgentTool` (with `inputSchema`, `outputSchema`, and `propagateGroundingMetadata`), `GoogleSearchAgentTool`, `createGoogleSearchAgent`, `DiscoveryEngineSearchTool`, `TransferToAgentTool`, `ToolContext`, `ToolboxToolset`, and built-in utility tools.

#### Retrieval

Client-side retrieval tools. The agent calls a one-argument search function, your code answers it, and you choose the store, the chunking and the ranking. Start with `BaseRetrievalTool` if you are deciding between these and server-side retrieval.

- [BaseRetrievalTool](tools/retrieval/base_retrieval_tool/index.md) - The abstract base, and how client-side retrieval differs from `VertexRagRetrievalTool`.
- [LlamaIndexRetrieval](tools/retrieval/llama_index_retrieval/index.md) - Answers from a LlamaIndex retriever, or anything with a `retrieve` method.
- [FilesRetrieval](tools/retrieval/files_retrieval/index.md) - Builds the retriever for you from a directory of documents.

#### OpenAPI Tool

- [OpenAPI tool](tools/openapi_tool/index.md) - Turning an OpenAPI specification into one tool per operation, selecting the operations an agent gets, setting default headers with `RestApiTool.setDefaultHeaders`, and configuring the credential the requests carry.

#### Application Integration Tool

- [Application Integration tool](tools/application_integration_tool/index.md) - Tools for a Google Cloud Application Integration API trigger, or for the entities and actions of an Integration Connectors connection, and the credential they carry.

#### Google API Tool

- [Google API tool](tools/google_api_tool/index.md) - Converting Google API Discovery documents into OpenAPI v3 tools, configuring OpenID Connect or service account credentials, sending `additionalHeaders`, and using pre-configured Google API toolsets.

#### API Hub Tool

- [API Hub tool](tools/apihub_tool/index.md) - Building tools from an API registered in Google Cloud API Hub, the resource names it accepts, custom spec clients, and `SecretManagerClient`.

#### MCP Tool

- [MCP tool](tools/mcp_tool/index.md) - Connecting `McpToolset` (`@deprecated` alias `MCPToolset`, with `toolNamePrefix`, `prefix`, `headerProvider`, `requireConfirmation`, and `includeOutputSchema`) over stdio, Streamable HTTP, or SSE (with `timeout` applied to `client.connect()` and failed-session cleanup), retrying transient setup and discovery errors with `retryOnErrors` (`RetryOnErrorsOptions`), emitting JSON Schema declarations via `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL`, inspecting `McpTool.rawMcpTool`, loading MCP resources with `LoadMcpResourceTool`, and converting schemas with `toGeminiSchema` and `genaiSchemaToJsonSchema`.

#### Computer Use

- [Computer use](tools/computer_use/index.md) - Operating a browser or sandbox through `BaseComputer`, `ComputerUseTool`, `ComputerUseToolset`, and `adaptComputerUseTool`.

### Telemetry

- [Telemetry](telemetry/index.md) - The spans and attributes ADK writes, attaching exporters with `maybeSetOtelProviders`, `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`, and turning off message content in spans.
