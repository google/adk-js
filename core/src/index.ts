/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {registerDefaultServiceAccountExchanger} from './auth/credential_manager.js';
import {DiscoveryEngineSearchTool} from './tools/discovery_engine_search_tool.js';
import {
  createGoogleSearchAgent,
  GoogleSearchAgentTool,
} from './tools/google_search_agent_tool.js';
import {registerGoogleSearchAgentToolFactory} from './tools/google_search_tool.js';
import {ServiceAccountCredentialExchanger} from './tools/openapi_tool/auth/credential_exchangers/service_account_exchanger.js';
import {registerDiscoveryEngineSearchTool} from './tools/vertex_ai_search_tool.js';
import {installNodeLogger} from './utils/logger_node.js';

// The Node entry point installs the winston-backed logger. `utils/logger.ts`
// itself must stay free of Node-only imports so that the browser entry point
// can reach it; see https://github.com/google/adk-js/issues/611.
// This call runs after the modules re-exported below are evaluated, so a module
// must log through the `logger` facade instead of holding the result of
// `getLogger()`.
installNodeLogger();
// Register Node-only and search wrapper factories so bundled runtimes
// resolve them without dynamic imports (keeping `index_web.ts` free of
// `node:crypto` and `google-auth-library` and avoiding a static
// `LlmAgent` <-> `AgentTool` cycle).
registerDefaultServiceAccountExchanger(
  () => new ServiceAccountCredentialExchanger(),
);
registerDiscoveryEngineSearchTool(DiscoveryEngineSearchTool);
registerGoogleSearchAgentToolFactory(
  (model) =>
    new GoogleSearchAgentTool({
      agent: createGoogleSearchAgent(model),
    }),
);

// Also available as `@google/adk/a2a`, which does not evaluate the rest of
// this barrel.
export * from './a2a/index.js';
export {InvocationContext} from './agents/invocation_context.js';
export type {WorkflowInstructionScope} from './agents/invocation_context.js';
export {
  isMcpInstructionProvider,
  McpInstructionProvider,
} from './agents/mcp_instruction_provider.js';
export type {
  McpInstructionProviderOptions,
  McpPromptArgumentsProvider,
} from './agents/mcp_instruction_provider.js';
export {FileArtifactService} from './artifacts/file_artifact_service.js';
export {GcsArtifactService} from './artifacts/gcs_artifact_service.js';
export {getArtifactServiceFromUri} from './artifacts/registry.js';
export {
  bearerTokenAuthenticator,
  extractBearerToken,
  googleIapAuthenticator,
  googleIdTokenAuthenticator,
  isUserAuthorizedForTarget,
  timingSafeEqualStrings,
} from './auth/server_auth.js';
export type {
  AdkRequestAuthenticator,
  AuthenticatedCaller,
  AuthRequestLike,
  BearerTokenAuthenticatorOptions,
  GoogleIapAuthenticatorOptions,
  GoogleIdTokenAuthenticatorOptions,
} from './auth/server_auth.js';
export {
  AgentEngineSandboxCodeExecutor,
  type AgentEngineSandboxCodeExecutorOptions,
} from './code_executors/agent_engine_sandbox_code_executor.js';
export {CodeExecutionLanguage} from './code_executors/code_execution_utils.js';
export {
  ContainerCodeExecutor,
  type ContainerCodeExecutorOptions,
} from './code_executors/container_code_executor.js';
export {
  GkeCodeExecutor,
  isGkeCodeExecutor,
  type GkeCodeExecutorOptions,
} from './code_executors/gke_code_executor.js';
export {
  UnsafeLocalCodeExecutor,
  type UnsafeLocalCodeExecutorOptions,
} from './code_executors/unsafe_local_code_executor.js';
export * from './common.js';
export {LocalEnvironment} from './environment/local_environment.js';
export type {LocalEnvironmentOptions} from './environment/local_environment.js';
export {VertexAiMemoryBankService} from './memory/vertex_ai_memory_bank_service.js';
export type {VertexAiMemoryBankServiceOptions} from './memory/vertex_ai_memory_bank_service.js';
export {VertexAiRagMemoryService} from './memory/vertex_ai_rag_memory_service.js';
export type {VertexAiRagMemoryServiceOptions} from './memory/vertex_ai_rag_memory_service.js';
export {
  DebugLoggingPlugin,
  isDebugLoggingPlugin,
} from './plugins/debug_logging_plugin.js';
export {DatabaseSessionService} from './sessions/database_session_service.js';
export type {DatabaseSessionServiceOptions} from './sessions/database_session_service.js';
export {getSessionServiceFromUri} from './sessions/registry.js';
export {
  isSqliteSessionService,
  SqliteSessionService,
} from './sessions/sqlite_session_service.js';
export {VertexAiSessionService} from './sessions/vertex_ai_session_service.js';
export type {
  VertexAiCreateSessionRequest,
  VertexAiSessionServiceOptions,
} from './sessions/vertex_ai_session_service.js';
export {GCPSkillRegistry} from './skills/gcp_skill_registry.js';
export type {GCPSkillRegistryOptions} from './skills/gcp_skill_registry.js';
export {
  loadAllSkillsInDir,
  loadSkillFromDir,
  loadSkillFromZipBuffer,
  validateSkillDir,
} from './skills/loader.js';
export {
  APIHubToolset,
  type APIHubToolsetOptions,
} from './tools/apihub_tool/apihub_toolset.js';
export {
  APIHubClient,
  type APIHubApi,
  type APIHubApiVersion,
  type APIHubClientOptions,
  type BaseAPIHubClient,
} from './tools/apihub_tool/clients/apihub_client.js';
export {
  SecretManagerClient,
  type SecretManagerClientOptions,
} from './tools/apihub_tool/clients/secret_client.js';
export {
  ApplicationIntegrationToolset,
  type ApplicationIntegrationToolsetOptions,
} from './tools/application_integration_tool/application_integration_toolset.js';
export {
  actionRequest,
  actionResponse,
  ConnectionsClient,
  CONNECTOR_BASE_SPEC,
  connectorPayload,
  createOperation,
  createOperationRequest,
  deleteOperation,
  deleteOperationRequest,
  executeCustomQueryRequest,
  getActionOperation,
  getOperation,
  getOperationRequest,
  listOperation,
  listOperationRequest,
  updateOperation,
  updateOperationRequest,
  type ActionSchema,
  type ConnectionDetails,
  type ConnectionsClientOptions,
  type ConnectorSpec,
  type EntityOperationOptions,
  type EntitySchemaAndOperations,
  type EntitySchemaOperationOptions,
  type GetActionOperationOptions,
} from './tools/application_integration_tool/clients/connections_client.js';
export {
  IntegrationClient,
  type IntegrationClientOptions,
} from './tools/application_integration_tool/clients/integration_client.js';
export {
  IntegrationConnectorTool,
  type IntegrationConnectorToolOptions,
} from './tools/application_integration_tool/integration_connector_tool.js';
export {
  BashToolPolicy,
  ExecuteBashTool,
  isBashToolPolicy,
  isExecuteBashTool,
} from './tools/bash_tool.js';
export type {
  BashToolErrorResult,
  BashToolPolicyOptions,
  BashToolResult,
  BashToolSuccessResult,
  ExecuteBashToolOptions,
} from './tools/bash_tool.js';
export {
  DiscoveryEngineSearchTool,
  isDiscoveryEngineSearchTool,
} from './tools/discovery_engine_search_tool.js';
export type {
  DiscoveryEngineSearchChunkItem,
  DiscoveryEngineSearchClient,
  DiscoveryEngineSearchDocumentMetadata,
  DiscoveryEngineSearchRequest,
  DiscoveryEngineSearchResponse,
  DiscoveryEngineSearchResultEntry,
  DiscoveryEngineSearchResultItem,
  DiscoveryEngineSearchToolOptions,
  DiscoveryEngineToolResult,
} from './tools/discovery_engine_search_tool.js';
export {LOAD_WEB_PAGE, loadWebPage} from './tools/load_web_page.js';
export type {LoadWebPageOptions} from './tools/load_web_page.js';
export {
  credentialToParam,
  INTERNAL_AUTH_PREFIX,
  openidRecordToSchemeCredential,
  openidUrlToSchemeCredential,
  recordToAuthScheme,
  serviceAccountRecordToSchemeCredential,
  serviceAccountSchemeCredential,
  tokenToSchemeCredential,
} from './tools/openapi_tool/auth/auth_helpers.js';
export type {OpenIdConfig} from './tools/openapi_tool/auth/auth_helpers.js';
export {AutoAuthCredentialExchanger} from './tools/openapi_tool/auth/credential_exchangers/auto_auth_credential_exchanger.js';
export type {CustomCredentialExchangers} from './tools/openapi_tool/auth/credential_exchangers/auto_auth_credential_exchanger.js';
export {
  AuthCredentialMissingError,
  BaseAuthCredentialExchanger,
} from './tools/openapi_tool/auth/credential_exchangers/base_auth_credential_exchanger.js';
export {
  exchangeCredential,
  generateAuthToken,
  OAuth2BearerExchanger,
} from './tools/openapi_tool/auth/credential_exchangers/oauth2_exchanger.js';
export {ServiceAccountCredentialExchanger} from './tools/openapi_tool/auth/credential_exchangers/service_account_exchanger.js';
export {
  createApiParameter,
  generateParamDoc,
  generateReturnDoc,
  getTypeHint,
} from './tools/openapi_tool/common/common.js';
export type {ApiParameterInit} from './tools/openapi_tool/common/common.js';
export {OpenApiSpecParser} from './tools/openapi_tool/openapi_spec_parser/openapi_spec_parser.js';
export type {
  OperationEndpoint,
  ParsedOperation,
} from './tools/openapi_tool/openapi_spec_parser/openapi_spec_parser.js';
export {OperationParser} from './tools/openapi_tool/openapi_spec_parser/operation_parser.js';
export type {ApiParameter} from './tools/openapi_tool/openapi_spec_parser/operation_parser.js';
export {
  ToolAuthHandler,
  ToolContextCredentialStore,
} from './tools/openapi_tool/openapi_spec_parser/tool_auth_handler.js';
export type {
  AuthPreparationResult,
  ToolAuthHandlerOptions,
} from './tools/openapi_tool/openapi_spec_parser/tool_auth_handler.js';
export {OpenAPIToolset} from './tools/openapi_tool/openapi_toolset.js';
export {
  createRestApiTool,
  createRestApiToolFromJson,
  RestApiTool,
} from './tools/openapi_tool/rest_api_tool.js';
export type {ParsedOperationInput} from './tools/openapi_tool/rest_api_tool.js';
export {FilesRetrieval} from './tools/retrieval/files_retrieval.js';
export type {
  FilesRetrievalConstructorParams,
  FilesRetrievalParams,
  LlamaIndexEmbeddingModel,
} from './tools/retrieval/files_retrieval.js';
export {LoadSkillResourceTool} from './tools/skill/load_skill_resource_tool.js';
export {
  RunSkillInlineScriptErrorCode,
  RunSkillInlineScriptTool,
} from './tools/skill/run_skill_inline_script_tool.js';
export {RunSkillScriptTool} from './tools/skill/run_skill_script_tool.js';
export {SkillToolset} from './tools/skill/skill_toolset.js';
export type {JsonObject} from './utils/json_utils.js';
export {validatePathSegment} from './utils/resource_name_validation.js';

export * from './integrations/agent_registry/agent_registry.js';
export {runWithAgentEngineContext} from './telemetry/export/agent_engine.js';
export {
  agentRuntimeRequestHooks,
  type AgentRuntimeRequestHooks,
} from './telemetry/export/agent_runtime.js';
export * from './telemetry/export/google_cloud.js';
export * from './telemetry/export/setup.js';
export * from './tools/google_api_tool/index.js';
// Also available as `@google/adk/tools/mcp`, which does not evaluate the rest
// of this barrel.
export {
  convertEvalSetToSchema,
  DEFAULT_CRITERIA,
  EVAL_SESSION_ID_PREFIX,
  EvalStatus,
  getEvaluationCriteriaOrDefault,
  getRegisteredEvalMetrics,
  getRootAgent,
  loadEvalSetFromFile,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  MISSING_EVAL_DEPENDENCIES_MESSAGE,
  normalizeEvalCase,
  parseAndGetEvalsToRun,
  prettyPrintEvalResult,
  RESPONSE_EVALUATION_SCORE_KEY,
  RESPONSE_MATCH_SCORE_KEY,
  runEvals,
  TOOL_TRAJECTORY_SCORE_KEY,
  tryGetResetFunc,
} from './cli/cli_eval.js';
export type {
  AddSessionToEvalSetRequest,
  CreateEvalSetRequest,
  EvalCaseResult,
  EvalEntry,
  EvalInitialSession,
  EvalMetric,
  EvalMetricResult,
  EvalResult,
  EvalSetItem,
  EvalSetResult,
  EvalSetResultsManager,
  EvalSetsManager,
  InvocationEvalMetricResult,
  ListEvalResultsResponse,
  ListEvalSetsResponse,
  ListMetricsInfoResponse,
  MetricInfo,
  MetricInterval,
  MetricValueInfo,
  RunEvalRequest,
  RunEvalResponse,
  RunEvalResult,
  RunEvalsOptions,
  SaveEvalSetResultParams,
} from './cli/cli_eval.js';
export {getEvalSetsManager} from './cli/eval_storage.js';
export type {GetEvalSetsManagerOptions} from './cli/eval_storage.js';
export {
  createGcsEvalManagersFromUri,
  GcsEvalSetResultsManager,
  GcsEvalSetsManager,
} from './cli/gcs_eval_managers.js';
export type {GcsEvalManagers} from './cli/gcs_eval_managers.js';
export {loadDotenvForAgent, walkToRootUntilFound} from './cli/utils/envs.js';
export {
  LOGGING_FORMAT,
  logToTmpFolder,
  setupAdkLogger,
} from './cli/utils/logs.js';
export type {LogToTmpFolderOptions} from './cli/utils/logs.js';
export * from './tools/mcp/index.js';
