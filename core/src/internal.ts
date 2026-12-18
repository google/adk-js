/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @packageDocumentation
 * Internal helpers exposed for sibling ADK packages (such as
 * `@google/adk-devtools` and `@google/adk-integrations`). Not part of the
 * public `@google/adk` API.
 *
 * Node-only entry point: `isStrictlyInside` imports `node:path`, so
 * `core/package.json` intentionally omits a `browser` export condition for
 * `@google/adk/internal`.
 */

export {
  parseConversationScenariosJson,
  parseSessionInputJson,
} from './cli/cli_eval.js';
export {
  ADK_EVAL_STORAGE_URI_ENV,
  createEvalManagers,
  resolveEvalStorageUri,
} from './cli/eval_storage.js';
export type {
  CreateEvalManagersOptions,
  EvalManagers,
} from './cli/eval_storage.js';
export {
  DotAdkFolder,
  dotAdkFolderForAgent,
} from './cli/utils/dot_adk_folder.js';
export type {DotAdkFolderForAgentOptions} from './cli/utils/dot_adk_folder.js';
export {ADK_DISABLE_LOAD_DOTENV_ENV_VAR} from './cli/utils/envs.js';
export {
  PerAgentDatabaseSessionService,
  PerAgentFileArtifactService,
  createLocalArtifactService,
  createLocalDatabaseSessionService,
  createLocalSessionService,
} from './cli/utils/local_storage.js';
export type {
  CreateLocalArtifactServiceOptions,
  CreateLocalDatabaseSessionServiceOptions,
  CreateLocalSessionServiceOptions,
  PerAgentStorageOptions,
} from './cli/utils/local_storage.js';
export {
  isStrictlyInside,
  parseLocalFileUri,
} from './cli/utils/path_validation.js';
export {isTransientUserContent} from './models/llm_request.js';
export {resolveCacheConfig, useOneHourTtl} from './models/prompt_cache.js';
export {
  INTERNAL_STATE_PREFIX,
  assertCallerAllowedStateKeys,
  internalStateKey,
  isCallerAllowedStateKey,
  isInternalStateKey,
  publicState,
  tempInternalStateKey,
} from './sessions/internal_state.js';
export {
  GoogleOAuthCredentialsImpl,
  isGoogleOAuthCredentialsImpl,
} from './tools/google_credentials.js';
export {isLiveArtifactPart} from './utils/content_utils.js';
export {Aclosing} from './utils/context_utils.js';
export {isEnvEnabled} from './utils/env_aware_utils.js';
export {isInvocationCancellation} from './utils/error_utils.js';
export {
  assertAllowedContentFileUris,
  assertAllowedInboundUserParts,
  collectContentFileUris,
} from './utils/file_uri_policy.js';
export type {
  CollectedFileUri,
  InboundUserPartsOptions,
} from './utils/file_uri_policy.js';
export {JsonPathTracker} from './utils/json_path_tracker.js';
export {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  parseReasoningEngineResourceName,
  validateGcpResourcePath,
} from './utils/resource_name_validation.js';
export type {
  AssertSafeGcpResourceIdOptions,
  ReasoningEngineResourceName,
  ValidateGcpResourcePathOptions,
} from './utils/resource_name_validation.js';
export {loadYamlFile} from './utils/yaml_utils.js';
