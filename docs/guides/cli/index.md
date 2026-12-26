# CLI and Evaluation Utilities

The CLI utilities in `@google/adk` prepare an agent's environment, state, logging, runner lifecycle, and evaluation datasets when running from the command line, the development server, or an automated test harness. This guide covers `.env` discovery (`walkToRootUntilFound`, `loadDotenvForAgent`), session-to-eval conversion and state initialization (`convertSessionToEvalInvocations`, `convertSessionToEvalFormat`, `createEmptyState`), CLI log routing (`setupAdkLogger`, `logToTmpFolder`), runner cleanup (`closeRunners`), container deployment (`adk deploy cloud_run`, `adk deploy agent_engine`, `adk deploy gke`), and batch evaluation (`runEvals`, `prettyPrintEvalResult`, `getRegisteredEvalMetrics`, `LocalEvalSetsManager`, `LocalEvalSetResultsManager`, `convertEvalSetToSchema`, `loadEvalSetFromFile`, `getEvaluationCriteriaOrDefault`, `parseAndGetEvalsToRun`).

- `walkToRootUntilFound` and `loadDotenvForAgent` - Locate a `.env` file by walking up from an agent directory to the filesystem root and load its variables into `process.env` (unless `ADK_DISABLE_LOAD_DOTENV` is enabled).
- `createEmptyState`, `convertSessionToEvalInvocations`, and `convertSessionToEvalFormat` - Initialize `{var}` placeholders referenced across agent trees, `Workflow` graphs, and `ParallelWorker` nodes, and convert recorded `Session` events into structured `EvalInvocation` or `EvaluationItem` turns.
- `setupAdkLogger` and `logToTmpFolder` - Route the global ADK logger to `stderr` or to a timestamped log file in the system temporary folder with a `.latest.log` symlink.
- `closeRunners` - Close multiple `Runner` instances concurrently with a 30-second timeout (`RUNNER_CLEANUP_TIMEOUT_MS`).
- `runEvals`, `prettyPrintEvalResult`, `getRegisteredEvalMetrics`, `getEvalSetsManager`, `GetEvalSetsManagerOptions`, `LocalEvalSetsManager`, `LocalEvalSetResultsManager`, `convertEvalSetToSchema`, `loadEvalSetFromFile`, `ConversationScenario`, `ConversationScenarios`, `getEvaluationCriteriaOrDefault`, and `parseAndGetEvalsToRun` - Manage local `.evalset.json` datasets (`EvalSet` and `EvalCase`, with either `conversation` or `conversationScenario`), resolve `gs://` or `file://` eval storage URIs (`ADK_EVAL_STORAGE_URI`), inspect registered `MetricInfo` descriptors, run multi-turn evaluation cases against an agent, score tool trajectory accuracy and ROUGE-1 response match, format vertical plain-text case results, and persist `EvalSetResult` records on disk.
- `AdkApiServer`, `ServerOptions`, `ApiCreateSessionRequest`, `ApiSaveArtifactRequest`, `ListAppsResponse`, `AppInfo`, `AppLanguage`, `UpdateMemoryRequest`, `UpdateSessionRequest`, `AdkApiClient` (`AdkApiClientConfig.authToken`, `RunAgentRequest`), `AdkWebServerClient` (`AdkWebServerClientOptions`, `RunAgentConformanceOptions`, `ConformanceRunMode`), `ServiceRegistry`, `isServiceRegistry`, `getServiceRegistry`, `loadServicesModule`, `createSessionServiceFromOptions`, `CreateSessionServiceFromOptionsParams`, `createMemoryServiceFromOptions`, `CreateMemoryServiceFromOptionsParams`, `createArtifactServiceFromOptions`, `CreateArtifactServiceFromOptionsParams`, `ServiceFactory`, `ServiceFactoryOptions`, `SessionServiceFactoryOptions`, `SessionServiceFactory`, `ArtifactServiceFactory`, `MemoryServiceFactory`, `AUTH_TOKEN_ENV_VAR`, `A2A_AUTH_TOKEN_ENV_VAR`, `BaseAgentLoader`, `AgentLoader`, `AgentChangeEventHandler`, `SharedValue`, `RecordingsPlugin` (`RecordingsPluginOptions`, `isRecordingsPlugin`), `ReplayPlugin` (`ReplayPluginOptions`, `isReplayPlugin`, `ReplayConfigError`, `isReplayConfigError`, `ReplayVerificationError`, `isReplayVerificationError`), recording schema types (`Recordings`, `Recording`, `LlmRecording`, `ToolRecording`), and re-exported server authenticators (`bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `isUserAuthorizedForTarget`, `toA2aUserBuilder`) in `@google/adk-devtools` - Configure server authentication, caller authorization, dev/eval route gating, typed session creation (`409 Conflict` on duplicate session IDs), session state patching (`PATCH /apps/:appName/users/:userId/sessions/:sessionId`), session-to-memory ingestion (`PATCH /apps/:appName/users/:userId/memory`), detailed application metadata (`GET /list-apps?detailed=true`), artifact upload (`POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts`), invocation resumption (`invocationId`), custom Web UI logos (`--logo-text`, `--logo-image-url`, `ServerOptions.logoText`, `ServerOptions.logoImageUrl`), reverse-proxy URL prefixes (`--url_prefix`, `ServerOptions.urlPrefix`), `--extra_plugins` loading (`ServerOptions.extraPlugins` with `isBasePlugin`), OpenTelemetry export (`--otel_to_cloud` and `OTEL_EXPORTER_OTLP_*`), `adk eval_set` (`create`, `add_eval_case`) commands, `adk conformance` commands, conformance HTTP/SSE testing (`AdkWebServerClient`), conformance interaction recording and replay plugins, service factories (`createSessionServiceFromOptions`, `createArtifactServiceFromOptions`, `createMemoryServiceFromOptions`), custom agent loaders, active-app tracking with `SharedValue`, and cached-runner invalidation on file reload.

## Introduction

An agent run through `adk run`, `adk web`, `adk api_server`, or `adk eval` needs surrounding setup before the first turn starts. Environment variables often live in a `.env` file several directories above the agent file, instruction templates such as `'Answer questions about {topic}'` expect every placeholder key to exist in `session.state`, and interactive sessions captured during development need a way to become repeatable regression tests.

`@google/adk` exports these building blocks directly so your own scripts and test suites can call the same functions the `@google/adk-devtools` CLI uses. Browser-safe helpers (`closeRunners`, `convertSessionToEvalInvocations`, `convertSessionToEvalFormat`, `createEmptyState`, and `isBaseRetrievalTool`) are also available from the `@google/adk` web entrypoint.

## Get started

This example initializes state placeholders with `createEmptyState`, runs one turn of a deterministic agent with `InMemoryRunner`, converts the resulting session into an `EvalCase` with `convertSessionToEvalInvocations`, and scores it with `runEvals`.

```ts
import {
  BaseAgent,
  convertSessionToEvalInvocations,
  createEmptyState,
  createEvent,
  EvalStatus,
  Event,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  runEvals,
} from '@google/adk';

class EchoEvalAgent extends BaseAgent {
  constructor() {
    super({
      name: 'echo_eval_agent',
      subAgents: [
        new LlmAgent({
          name: 'template_helper',
          model: 'gemini-flash-latest',
          instruction: 'Use tone {tone} for topic {topic}.',
        }),
      ],
    });
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const query =
      ctx.userContent?.parts?.map((part) => part.text ?? '').join('') ?? '';
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: `Handled: ${query}`}]},
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

const agent = new EchoEvalAgent();
const initialState = createEmptyState(agent, {tone: 'concise'});
// {tone: 'concise', topic: ''}

const runner = new InMemoryRunner({agent, appName: 'cli_demo'});
const session = await runner.sessionService.createSession({
  appName: 'cli_demo',
  userId: 'user-1',
  state: initialState,
});

for await (const _event of runner.runAsync({
  userId: 'user-1',
  sessionId: session.id,
  newMessage: {role: 'user', parts: [{text: 'check status'}]},
})) {
  // Consume events.
}

const updatedSession = await runner.sessionService.getSession({
  appName: 'cli_demo',
  userId: 'user-1',
  sessionId: session.id,
});
const conversation = convertSessionToEvalInvocations(updatedSession);

for await (const result of runEvals({
  evalCasesByEvalSetId: {
    demoSet: [{evalId: 'statusCase', conversation}],
  },
  rootAgent: agent,
})) {
  process.stdout.write(
    `${result.eval_id}: ${EvalStatus[result.final_eval_status]}\n`,
  );
}
```

## How it works

Each helper handles one stage of preparing, observing, or evaluating an agent run.

### Environment loading

`walkToRootUntilFound(folder, filename)` checks `path.join(folder, filename)`. When that path exists and is a regular file, it returns the resolved absolute path; otherwise it moves to `path.dirname(folder)` and repeats until it reaches the filesystem root, where it returns `''`.

`loadDotenvForAgent(agentName, agentParentFolder, filename)` resolves the starting directory from `agentParentFolder` and `agentName`, walks up with `walkToRootUntilFound`, and parses the first `.env` file it finds. Existing keys in `process.env` are overwritten so that switching between agents in the same process updates the active configuration.

When `agentParentFolder` is given, `agentName` must be a single path segment inside it. When it is omitted, `agentName` can be a path, but it must not be `.` or contain a `..` segment. `filename` must be a single path segment. Invalid input throws `InputValidationError` before any file is read. These checks compare strings only and do not follow symlinks.

Setting `ADK_DISABLE_LOAD_DOTENV` to a truthy value (`1`, `true`, `yes`, or `on`, case-insensitive) disables automatic `.env` file loading across `loadDotenvForAgent`, `adk run`, `adk web`, `adk api_server`, `adk eval`, `adk eval_set`, and `ServiceRegistry`. `loadDotenvForAgent` still validates its path arguments before skipping disk reads and logs a skip message, while `adk deploy agent_engine` still reads `<agentDir>/.env` to populate the deployed container's runtime environment.

When deploying to Vertex AI Agent Engine (`adk deploy agent_engine`, `adk deploy agent-engine`, `adk deploy reasoning_engine`, or `adk deploy reasoning-engine`), `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` defined in the agent directory's `.env` file are automatically resolved as the target Google Cloud project and region when `--project` or `--region` flags are omitted. If `--project` or `--region` is explicitly specified on the command line, the explicit CLI option takes precedence. Agent Engine deployments also set `spec.agentFramework` to `'google-adk'` when creating or updating a Reasoning Engine resource, and include `'spec.agent_framework'` in `updateMask` on updates.

Because Vertex AI IAM fronts the deployed container, `adk deploy agent_engine` / `adk deploy reasoning_engine` starts the container without ADK bearer authentication by default (logging a startup `SECURITY WARNING` when binding `0.0.0.0` without `ADK_AUTH_TOKEN`). To add container-level bearer authentication, configure `ADK_AUTH_TOKEN` (which protects both the HTTP API and A2A) or `ADK_A2A_AUTH_TOKEN` (which protects only `/a2a/*` routes) in the agent directory's `.env` file (or `.agent_engine_config.json` / `DeployToAgentEngineOptions.env`); the CLI validates non-empty tokens before staging, rejects unsupported CLI auth flags (`--auth_token`, `--a2a_auth_token`, `--auth_token_secret`, `--auth_token_secret_name`) on `adk deploy agent_engine` / `reasoning_engine`, redacts `=<value>` from unknown-option stderr errors, and displays `.env` / `.agent_engine_config.json` setup guidance. Set `--adk_version` (default: this CLI's version) to a `@google/adk-devtools` version compatible with the generated server flags.

### Agent Engine config file (`--agent_engine_config_file`)

`adk deploy agent_engine` (and `agent-engine`, `reasoning_engine`, `reasoning-engine`) accepts `--agent-engine-config-file, --agent_engine_config_file <string>` (`DeployToAgentEngineOptions.agentEngineConfigFile`). When omitted, deployment looks for `<agentDir>/.agent_engine_config.json` and ignores a missing fallback file; when an explicit path is empty or missing on disk, deployment fails before staging or running Cloud Build.

- **Supported fields**: Accepts both `camelCase` and `snake_case` config keys (including nested `spec` / `deploymentSpec` equivalents) for `displayName`, `description`, `labels`, `encryptionSpec` (`kmsKeyName`), `serviceAccount`, `minInstances` (`>= 0`), `maxInstances` (`>= 1`), `containerConcurrency` (`>= 1`), `resourceLimits`, `pscInterfaceConfig`, and `env` / `envVars` / `env_vars` (as an object map or `{name, value}` array). User-defined `env` and `labels` keys are preserved verbatim.
- **Precedence**: `explicit CLI/caller options > .env (for env vars) > config file > built-in defaults`. Environment variables are merged per key rather than replaced wholesale, so variables defined only in `.agent_engine_config.json` survive alongside `.env` and caller `env` entries. An empty `displayName` falls back to `appName` on create and is omitted (along with `'display_name'` in `updateMask`) on update. Platform-injected runtime env vars are stripped, and override notices log sorted env variable names only without printing values.
- **Updates (`--agent_engine_id`)**: Only caller- or config-supplied fields are sent in `config` and `updateMask`, preserving server-managed settings when fields are omitted (`encryptionSpec` is immutable after creation and is sent on creation only).

### ADK service options

The ADK CLI commands (`run`, `web`, `api_server` / `api-server`, `deploy cloud_run` / `deploy cloud-run`, `deploy gke`, `deploy agent_engine` / `deploy agent-engine`, and `deploy reasoning_engine` / `deploy reasoning-engine`) support configurable backend services via `--session-service-uri` (`--session_service_uri`), `--artifact-service-uri` (`--artifact_service_uri`), and `--memory-service-uri` (`--memory_service_uri`):

- `--session-service-uri, --session_service_uri <string>`: Session service URI. Built-in schemes include:
  - `memory://`: In-memory session service (`InMemorySessionService`).
  - `sqlite://<path_to_sqlite_file>`: Local `SqliteSessionService` backed by Node's built-in `node:sqlite` module (available on Node 22.13+, or 22.5+ with `--experimental-sqlite`). Bare `sqlite://` falls back to `InMemorySessionService`. When `node:sqlite` is unavailable (for example on Node.js < 22.13 without `--experimental-sqlite`), `ServiceRegistry` falls back to `getSessionServiceFromUri` (`DatabaseSessionService`, forwarding `sessionDbOptions`); when `SqliteSessionService` is used, `sessionDbOptions` are ignored with a warning (programmatic `getSessionServiceFromUri('sqlite://...')` in `@google/adk` always uses `DatabaseSessionService`).
  - `postgres://`, `postgresql://`, `mysql://`, `mariadb://`, `mssql://`: Database-backed session services (`DatabaseSessionService`, forwarding `sessionDbOptions`).
  - `vertexai://`: Vertex AI session service using environment defaults.
  - `agentengine://<agent_engine>`: Agent Engine sessions (`VertexAiSessionService`), supporting both short resource IDs (`agentengine://123`) with project and region from the environment or `.env`, and full resource names (`agentengine://projects/{project}/locations/{location}/reasoningEngines/{id}`).
- `--artifact-service-uri, --artifact_service_uri <string>`: Artifact service URI. Built-in schemes include `memory://` (`InMemoryArtifactService`), `gs://<bucket>` (`GcsArtifactService`), and `file://<path>` (`FileArtifactService`, which requires an absolute local or `localhost` path such as `file:///abs/path`; relative paths such as `file://./artifacts` and non-local hosts are rejected with `InputValidationError`).
- `--memory-service-uri, --memory_service_uri <string>`: Memory service URI. Built-in schemes include:
  - `memory://`: In-memory memory service (`InMemoryMemoryService`).
  - `rag://<rag_corpus_id>` or `rag://projects/{project}/locations/{location}/ragCorpora/{id}`: Vertex AI RAG memory service (`VertexAiRagMemoryService`).
  - `agentengine://<agent_engine>`: Agent Engine memory bank (`VertexAiMemoryBankService`), supporting both short resource IDs (`agentengine://123`) with project and region from the environment or `.env`, and full resource names (`agentengine://projects/{project}/locations/{location}/reasoningEngines/{id}`).

#### Service factories and local `.adk/` defaults

`@google/adk-devtools` exports `createSessionServiceFromOptions` (`CreateSessionServiceFromOptionsParams`), `createMemoryServiceFromOptions` (`CreateMemoryServiceFromOptionsParams`), and `createArtifactServiceFromOptions` (`CreateArtifactServiceFromOptionsParams`):

- **URI resolution and fallbacks:** When a service URI is provided, each factory logs the credential-redacted URI and resolves it through `getServiceRegistry()`. Unregistered session and memory URIs throw with a credential-redacted URI (all built-in database, SQLite, memory, Vertex AI, and Agent Engine session schemes are registered in `ServiceRegistry`, which forwards `sessionDbOptions` to `DatabaseSessionService`); unregistered artifact URIs warn and fall back to `InMemoryArtifactService` unless `strictUri: true` is passed (used by `adk run`, `adk web`, and `adk api_server`).
- **Local storage defaults (`adk run` vs. servers):** When no session or artifact URI is supplied and `useLocalStorage` is `true` (factory default), `createSessionServiceFromOptions` and `createArtifactServiceFromOptions` default to per-agent local `.adk/` storage (`<baseDir>/<appName>/.adk/session.db` and `<baseDir>/<appName>/.adk/artifacts` when `perAgent` is `true`, the default) or single-agent storage directly under `<baseDir>/.adk/session.db` and `<baseDir>/.adk/artifacts` when `perAgent` is `false`. `adk run` passes `perAgent: false` so sessions and artifacts persist in `<agentDir>/.adk/` when URIs are omitted (and closes closable session services on exit). `adk web` and `adk api_server` pass `useLocalStorage: false`, `strictUri: true`, and `perAgent: !isSingleFile` (so `ADK_FORCE_LOCAL_STORAGE=1` stores `.adk/` directly in a single agent file's directory or per-agent when pointing at an agents directory), and `AdkApiServer.stop()` closes owned closable session services on shutdown (controlled by `ServerOptions.ownsSessionService`, which defaults to `true` when `sessionService` is omitted and is set to `true` by `adk web` and `adk api_server`). Local storage automatically falls back to in-memory services when `ADK_DISABLE_LOCAL_STORAGE` is enabled, Cloud Run (`K_SERVICE`) or Kubernetes (`KUBERNETES_SERVICE_HOST`) is detected, `baseDir` is missing or not writable, `node:sqlite` is unavailable (for sessions), or directory creation throws `EACCES`/`EPERM`/`EROFS`. Setting `ADK_FORCE_LOCAL_STORAGE=1` overrides `useLocalStorage: false` and cloud-runtime detection whenever `baseDir` is writable.

#### Pluggable service URI registry (`ServiceRegistry` and `loadServicesModule`)

`@google/adk-devtools` exports `ServiceRegistry`, `isServiceRegistry`, `getServiceRegistry()`, `loadServicesModule(agentsDir)`, and the factory types (`ServiceFactory`, `ServiceFactoryOptions`, `SessionServiceFactoryOptions`, `SessionServiceFactory`, `ArtifactServiceFactory`, `MemoryServiceFactory`). `getServiceRegistry()` returns a process-global `Symbol.for` singleton shared across CommonJS and ESM module copies, and `adk web`, `adk api_server`, and `adk run` call `await loadServicesModule(...)` after loading `.env` and before resolving service URIs (using the parent directory when given a single agent file).

`loadServicesModule(agentsDir)` supports two local registration mechanisms:

1. **YAML configuration (`services.yaml` or `services.yml`)**: Declare `services` entries with `scheme`, `type` (`'session'`, `'artifact'`, or `'memory'`), and `class` (`'<moduleSpecifier>#<exportName>'` or `<moduleSpecifier>` for default exports). Bare package specifiers resolve via Node module resolution, falling back to `agentsDir`'s `node_modules`, and each loaded class is constructed with `new ServiceClass({...options, uri})`. Invalid entries (missing fields or unknown `type`) log a warning and are skipped; malformed YAML, invalid `scheme` values, or invalid/unimportable `class` specifiers log a warning and stop before loading code modules.
2. **Code registration (`services.{js,mjs,cjs,ts,mts,cts}`)**: Checked after YAML files (first matching file wins) so code registrations can overwrite matching YAML schemes via `getServiceRegistry().registerSessionService(...)`, `registerArtifactService(...)`, or `registerMemoryService(...)`. Top-level `services.*` files in an agents directory are ignored during multi-agent discovery.

JavaScript files (`.js`, `.mjs`, `.cjs`) are imported directly via Node. TypeScript files (`.ts`, `.mts`, `.cts`) are compiled via `esbuild` using `AgentLoader`'s module-type detection (`.cts` as CommonJS, `.mts` as ESM, `.ts` following the nearest `package.json` `"type"`) with packages kept external and the nearest `package.json`'s `node_modules` directory linked. Use `new ServiceRegistry()` for isolated tests:

```yaml
# services.yaml
services:
  - scheme: custom-session
    type: session
    class: ./services/custom_session_service.ts#CustomSessionService
```

```ts
// services.ts (placed in your agents directory; use new ServiceRegistry() for isolated tests)
import {InMemorySessionService} from '@google/adk';
import {getServiceRegistry} from '@google/adk-devtools';

getServiceRegistry().registerSessionService(
  'custom-session',
  (_uri, _options) => new InMemorySessionService(),
);
```

### Server authentication and authorization

`adk api_server`, `adk web`, and programmatic `AdkApiServer` instances support request authentication and caller-to-`userId` authorization across HTTP API endpoints, A2A mounts, and WebSocket `/run_live` upgrades.

#### CLI flags, environment variables, and programmatic options

- `--auth-token, --auth_token <string>` (env `ADK_AUTH_TOKEN`, exported as `AUTH_TOKEN_ENV_VAR`): Configures a shared bearer token for HTTP API requests (and for A2A requests when `--a2a_auth_token` / `ADK_A2A_AUTH_TOKEN` is unset). Callers must send `Authorization: Bearer <token>`. Note that the bundled dev UI does not send bearer tokens, so `adk web --auth_token` is meant for API clients only. Both `adk web` and `adk api_server` also load `ADK_AUTH_TOKEN` and `ADK_A2A_AUTH_TOKEN` from the nearest `.env` file (with `override: true`), so a token added to `.env` for Agent Engine also takes effect locally where the dev UI cannot send bearer tokens.
- `--a2a-auth-token, --a2a_auth_token <string>` (env `ADK_A2A_AUTH_TOKEN`, exported as `A2A_AUTH_TOKEN_ENV_VAR`): Sets an A2A-specific shared bearer token for `/a2a/*` routes, overriding the primary HTTP API authenticator on A2A paths.

In TypeScript, `ServerOptions` accepts:

- `authentication?: AdkRequestAuthenticator`: Custom or built-in authenticator function (mutually exclusive with `authToken`).
- `authToken?: string`: Shared bearer token (mutually exclusive with `authentication`; falls back to `ADK_AUTH_TOKEN`). Passing an explicit empty or whitespace-only string throws, whereas an empty `ADK_AUTH_TOKEN` environment variable counts as unset.
- `a2aAuthToken?: string`: Shared bearer token for `/a2a/*` only (falls back to `ADK_A2A_AUTH_TOKEN`, then to `authentication` / `authToken` / `ADK_AUTH_TOKEN`). Passing an explicit empty or whitespace-only string throws, whereas an empty `ADK_A2A_AUTH_TOKEN` counts as unset.

On the client side, `AdkApiClient` (`new AdkApiClient({backendUrl, authToken})`) attaches `Authorization: Bearer <token>` on all HTTP and SSE requests when `AdkApiClientConfig.authToken` is set, and `AdkApiClient.runAsync` forwards optional `invocationId` (making `newMessage` optional when resuming a paused invocation). `AdkApiClient.createSession` accepts `ApiCreateSessionRequest` (`{sessionId?, state?, events?}`) alongside `appName` and `userId` and sends them in the JSON body of `POST /apps/:appName/users/:userId/sessions` (`POST /apps/:appName/users/:userId/sessions/:sessionId` on `AdkApiServer` is deprecated). Both session-creation endpoints delegate directly to `sessionService.createSession` and return HTTP `409 Conflict` (`{error: 'Session already exists: <sessionId>'}` or the underlying error message) when `AlreadyExistsError` is thrown. This assumes `BaseSessionService.createSession` enforces session-ID uniqueness and throws `AlreadyExistsError` on conflict (`InMemorySessionService` and `DatabaseSessionService` do so, custom services registered via `ServiceRegistry` should do the same, and `VertexAiSessionService` does not yet translate backend conflicts to `AlreadyExistsError`). For conformance testing, `AdkWebServerClient` (`new AdkWebServerClient({baseUrl, timeoutMs, authToken}: AdkWebServerClientOptions)` implementing `AsyncDisposable`) provides `getSession`, `createSession`, `updateSession`, `deleteSession`, streaming `runAgent(request: RunAgentRequest, options?: RunAgentConformanceOptions)` over `POST /run_sse` (forwarding `invocationId` and omitting `newMessage` when undefined), and `close()`, applying `timeoutMs` per HTTP request and per header/chunk read phase in `runAgent`. `updateSession({appName, userId, sessionId, stateDelta})` sends `PATCH /apps/:appName/users/:userId/sessions/:sessionId` with `{stateDelta}` and returns the updated `Session`. When `options.mode` is `'record'` or `'replay'`, `runAgent` requires both `testCaseDir` and a non-negative safe integer `userMessageIndex` and attaches `_adk_recordings_config` or `_adk_replay_config` (`{dir, user_message_index, streaming_mode}`) to a shallow copy of `request.stateDelta` without mutating `request`.

#### Loopback compatibility, non-loopback bind warnings, and public routes

- **Loopback vs. non-loopback hosts:** The default `--host localhost` (as well as `127.0.0.0/8` and `::1`) permits unauthenticated local development when no authenticator or token is configured. Binding to a non-loopback host such as `--host 0.0.0.0` without `authentication`, `authToken`, or `ADK_AUTH_TOKEN` logs a startup `SECURITY WARNING` and continues starting.
- **Public routes:** When authentication is active, the following routes remain public: `GET`/`HEAD /health`, `GET`/`HEAD /`, `GET`/`HEAD /dev-ui/*` when `serveDebugUI` is `true`, and `GET /a2a/:appName/.well-known/agent-card.json` when `a2a` is enabled.
- **Unauthorized responses:** Requests to any other route without valid credentials receive HTTP `401 Unauthorized` with `WWW-Authenticate: Bearer realm="adk-api-server"` and `{error: 'Unauthorized'}`.

#### Shared deployment tokens vs. per-user authenticators

ADK distinguishes two caller kinds on `AuthenticatedCaller` (`kind: 'service'` vs. `kind: 'user'`):

- **Shared deployment tokens (`kind: 'service'`):** `bearerTokenAuthenticator(token, options?)` verifies `Authorization: Bearer <token>` in constant time (comparing SHA-256 digests). By default it returns `kind: 'service'` with `userId: 'bearer-token'` (representing a trusted backend-for-frontend (BFF) or operator authenticated with `authToken` / `ADK_AUTH_TOKEN` that may act across user IDs and call service-only dev/eval routes); for A2A-only tokens (`a2aAuthToken` / `ADK_A2A_AUTH_TOKEN` or `bearerTokenUserBuilder`), it sets `userId: 'a2a-bearer-token'` and applies only to `/a2a/*` routes. Pass `{bindToUser: true, userId}` to bind a static token to a single `kind: 'user'` principal instead.
- **Per-user authenticators (`kind: 'user'`):**
  - `googleIdTokenAuthenticator(options)` verifies Google OIDC ID tokens from `Authorization: Bearer <id_token>` using `google-auth-library`. `audience` is required; `allowedIssuers` defaults to `['https://accounts.google.com', 'accounts.google.com']`; `userIdClaim` is `'sub' | 'email'` (default `'sub'`). Optional `allowedEmails` and `allowedDomains` restrict principals (when `hd` is absent, `allowedDomains` falls back to the `email` domain only for `<project>.iam.gserviceaccount.com`, `gmail.com`, and `googlemail.com`). `requireVerifiedEmail` defaults to `true` when `userIdClaim === 'email'`, `allowedEmails`, or `allowedDomains` is configured (otherwise `false`).
  - `googleIapAuthenticator(options)` verifies signed Google Cloud Identity-Aware Proxy (IAP) JWT assertions from `X-Goog-IAP-JWT-Assertion`, caching IAP public keys per authenticator instance according to `Cache-Control` `max-age` with rate-limited refresh on unknown `kid`. `audience` is required; `allowedIssuers` defaults to `['https://cloud.google.com/iap']`; `userIdClaim` defaults to `'sub'`. Unsigned `X-Goog-Authenticated-User-Email` and `X-Goog-Authenticated-User-Id` headers are never trusted. Because standard IAP JWTs omit `hd`, restrict IAP IAM to your organization or use `allowedEmails` when setting `allowedDomains`.
  - Custom `AdkRequestAuthenticator` functions accept an `AuthRequestLike` (`{headers, method?, url?}`) and return an `AuthenticatedCaller` (`{authenticated: true, kind: 'user' | 'service', userId, claims?}`) or `null`/`undefined`.
- **Caller-to-`userId` authorization (`403 Forbidden`):** `AdkApiServer` checks `isUserAuthorizedForTarget(caller, targetUserId)` on every user-scoped route: `/apps/:appName/users/:userId/...` (sessions, memory, artifacts, and event graph), `POST /run`, `POST /run_sse`, `POST /api/reasoning_engine`, `POST /api/stream_reasoning_engine`, and WebSocket `GET /run_live`. A `kind: 'service'` caller is authorized for any `targetUserId`; a `kind: 'user'` caller must match `caller.userId === targetUserId` or receives HTTP `403 Forbidden`. On `/api/reasoning_engine` and `/api/stream_reasoning_engine`, omitting `userId` / `user_id` defaults to `caller.userId` for `kind: 'user'` callers (instead of `'default-user'`).

```ts
import {AdkApiServer, googleIdTokenAuthenticator} from '@google/adk-devtools';

const server = new AdkApiServer({
  agentsDir: './agents',
  host: '0.0.0.0',
  port: 8080,
  authentication: googleIdTokenAuthenticator({
    audience: 'https://my-agent.example.com',
    allowedDomains: ['example.com'],
    userIdClaim: 'email',
  }),
});

await server.start();
```

### Development and evaluation route gating

`ServerOptions.enableDevRoutes` controls whether `AdkApiServer` mounts debugging, agent-graph, and evaluation endpoints and registers its in-memory OpenTelemetry span exporters. It defaults to `serveDebugUI ?? false`: off by default in `adk api_server` and on in `adk web`.

Pass `--enable-dev-routes` or `--enable_dev_routes` to `adk api_server` to expose these routes without enabling the dev UI:

```bash
adk api_server path/to/agents --enable_dev_routes
```

When `enableDevRoutes` is `false`, none of the following route groups are mounted:

- Trace routes: `GET /debug/trace/:eventId`, `GET /debug/trace/session/:sessionId`, and their `/dev/apps/:appName/debug/trace/*` aliases.
- Structure and event graph routes: `GET /dev/apps/:appName/build_graph`, `GET /dev/apps/:appName/build_graph_image`, and `GET /apps/:appName/users/:userId/sessions/:sessionId/events/:eventId/graph`.
- Evaluation routes: `/apps/:appName/eval-sets*` and `/apps/:appName/eval_sets*` (including `/add-session`, `/add_session`, `/eval-cases/:evalCaseId`, `/evals`, `/evals/:evalCaseId`, `/run`, and `/run_eval`), `/apps/:appName/eval-results*` and `/apps/:appName/eval_results*`, `/apps/:appName/eval_metrics`, `/apps/:appName/metrics-info`, and their `/dev/apps/:appName/*` aliases (including `GET /dev/apps/:appName/metrics-info`).

When authentication is active and `enableDevRoutes` is `true`, all debug trace, structure-graph, and evaluation routes (including `POST /apps/:appName/eval-sets/:evalSetId/add-session`, `POST /apps/:appName/eval_sets/:evalSetId/add_session`, and their `/dev/...` aliases) require a `kind: 'service'` caller and return `403 Forbidden` to `kind: 'user'` callers. Among the `enableDevRoutes`-gated endpoints, only the user-scoped event graph route (`GET /apps/:appName/users/:userId/sessions/:sessionId/events/:eventId/graph`) allows `kind: 'user'` callers, enforcing `isUserAuthorizedForTarget(caller, userId)`.

### Memory ingestion (`PATCH /apps/:appName/users/:userId/memory`)

`AdkApiServer` exposes `PATCH /apps/:appName/users/:userId/memory` on both `adk web` and `adk api_server` (regardless of `enableDevRoutes`).

- **Request body (`UpdateMemoryRequest`):** Accepts `{sessionId: string}` (or `{session_id: string}` at the JSON wire boundary). Missing, non-object, null, or invalid `sessionId` values return HTTP `400`.
- **Authorization and lookup:** Validates `appName` and `userId` as safe single path segments (`400` on invalid input), enforces authentication (`401`) and `isUserAuthorizedForTarget(caller, userId)` (`403` before session lookup), returns HTTP `404` without calling `memoryService.addSessionToMemory` when the session is missing, and returns HTTP `200` with `{}` after ingesting the session into `AdkApiServer`'s configured `memoryService` (which defaults to `InMemoryMemoryService`).

### Session state patching (`PATCH /apps/:appName/users/:userId/sessions/:sessionId`)

`AdkApiServer` exposes `PATCH /apps/:appName/users/:userId/sessions/:sessionId` on both `adk web` and `adk api_server` (regardless of `enableDevRoutes`) to update session state without running an agent.

- **Request body (`UpdateSessionRequest`):** Accepts `{stateDelta: Record<string, unknown>}` (or `{state_delta: ...}` at the JSON wire boundary). Missing, non-object, null, or conflicting aliases, as well as disallowed internal `__adk_internal_*` keys (bare or `app:`/`user:`/`temp:`-scoped), dangerous prototype keys (`__proto__`, `constructor`, `prototype`, bare or scoped), or nested own `__proto__` keys, return HTTP `400` before session lookup. Ordinary, `user:*`, and `temp:*` keys are allowed for all callers, while `app:*` keys are allowed only when authentication is disabled or the authenticated caller has `kind: 'service'` (returning HTTP `400` to `kind: 'user'` callers).
- **Authorization, persistence, and response:** Enforces authentication (`401`) and `isUserAuthorizedForTarget(caller, userId)` (`403` before lookup), returns HTTP `404` (`{error: 'Session not found: <sessionId>'}`) when missing, appends a `p-<uuid>` user event with `actions.stateDelta`, and returns `publicSession(session)`.

### Detailed app listing (`GET /list-apps?detailed=true`)

`GET /list-apps` accepts an optional boolean `detailed` query parameter (`true`/`1`/`yes`/`on` or `false`/`0`/`no`/`off`; non-boolean or repeated values return HTTP `400`):

- When `detailed` is `false` or omitted, the endpoint returns `string[]` from `agentLoader.listAgents()`.
- When `detailed` is `true`, the endpoint calls `agentLoader.listAgentsDetailed()` and returns `ListAppsResponse` (`{apps: AppInfo[]}`), where each `AppInfo` carries `name`, `rootAgentName`, `description`, `language` (`'typescript' | 'javascript'`), and `isComputerUse` (`boolean`). `BaseAgentLoader.listAgentsDetailed()` (inherited by `AgentLoader`) loads each agent, infers `language` via `AgentFile.getLanguage()` from the original source file extension before bundling (defaulting to `'typescript'` when a custom loader omits `getLanguage()`), unwraps `App`, detects `ComputerUseToolset` via `isComputerUseToolset`, and logs and skips agents that fail to load.

### Artifact upload (`POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts`)

`AdkApiServer` exposes `POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts` accepting `ApiSaveArtifactRequest` (`{filename, artifact, customMetadata?}`, also supporting the `custom_metadata` wire alias and `snake_case` `Part` subfields):

- **Security and validation (`400`, `401`, `403`):** Enforces request authentication (`401`), caller-to-`userId` authorization (`403`), artifact filename validation, non-empty `Part` validation without forged tool/model fields, prototype-tampering keys, or conflicting `camelCase`/`snake_case` keys, same-app/user/(session) scope validation for `artifact://` references, and `fileUriPolicy` checks for external `fileData.fileUri` references (`400` on validation or policy failures).
- **Persistence and responses:** Persists via `artifactService.saveArtifact` and returns HTTP `200` with the resulting `ArtifactVersion` from `artifactService.getArtifactVersion`. Unexpected storage errors are logged server-side and return HTTP `500` with `{error: 'Failed to save artifact'}` (or `{error: 'Artifact metadata unavailable'}` if metadata lookup returns `undefined`).

### Resuming invocations over HTTP (`POST /run`, `POST /run_sse`)

`POST /run` and `POST /run_sse` accept optional `invocationId` (`invocationId` or `invocation_id`) alongside optional `newMessage`, forwarding `invocationId` to `Runner.runAsync` so clients (`AdkApiClient.runAsync` and `AdkWebServerClient.runAgent` via `RunAgentRequest`) can resume paused resumable invocations with or without a `newMessage`.

- **Validation before execution:** Both endpoints reject non-string or blank `invocationId` values, path separators/traversal, control characters, leading/trailing whitespace, conflicting `invocationId` / `invocation_id` aliases, or requests omitting both `newMessage` and `invocationId` with HTTP `400` before session lookup, `Runner` invocation, or SSE header flush. On `POST /run`, a `SessionNotFoundError` thrown before any events are produced maps to HTTP `404`. Resuming without `newMessage` requires an `App` configured with `resumabilityConfig: {isResumable: true}`.

### Custom Web UI logo (`--logo-text`, `--logo-image-url`, and `/dev-ui` config)

`adk web` accepts `--logo-text, --logo_text <string>` and `--logo-image-url, --logo_image_url <string>` (registered via `webOptions` on `adk web` only, forwarded to `ServerOptions.logoText` and `ServerOptions.logoImageUrl`).

- **Validation:** Both `logoText` and `logoImageUrl` must be provided together as non-empty trimmed strings without control characters when `serveDebugUI` is `true`. `logoImageUrl` allows only `http:` / `https:` URLs (without embedded credentials or backslashes) or safe relative paths (without `//`, `\\`, or traversal segments), rejecting schemes such as `javascript:`, `data:`, `vbscript:`, and `file:`. Constructing `AdkApiServer` with `serveDebugUI: true` and invalid or half-specified logo options throws synchronously.
- **In-memory config endpoints:** When `serveDebugUI` is `true`, `AdkApiServer` registers `GET /dev-ui/assets/config/runtime-config.json` (with `Cache-Control: no-store`, returning `{backendUrl: ''}` or the normalized `urlPrefix` plus `logo: {text, imageUrl}` when configured) and `GET /dev-ui/config` (returning `{logoText, logoImageUrl}` with `null` when unset, using `camelCase` keys consistent with `AdkApiServer`'s other JSON responses) before mounting static browser assets so runtime config overrides bundled static files without writing to disk. When `serveDebugUI` is `false`, neither route is mounted.

### Reverse-proxy URL prefix (`--url_prefix` and `ServerOptions.urlPrefix`)

`adk web` and `adk api_server` accept `--url-prefix, --url_prefix <string>` and forward it as `ServerOptions.urlPrefix` to `AdkApiServer`.

- **Accepted values and normalization:** Accepts a root-relative path starting with `'/'` (such as `'/adk'` or `'/api/v1'`), trimming leading and trailing whitespace and stripping trailing slashes. Empty string `''` and `'/'` are treated as unset (`undefined`).
- **Validation:** `AdkApiServer` validates `urlPrefix` in its constructor regardless of `serveDebugUI`, throwing `InputValidationError` on blank whitespace-only strings, values not starting with `'/'` (including `http:`/`https:` or other URL schemes), control characters, interior whitespace, backslashes, `'//'`, query strings, fragments, characters that require percent-encoding on the wire, malformed `%` escapes, and `.` / `..` or percent-encoded separator and control-character segments.
- **Routing, redirects, and `backendUrl`:** When `urlPrefix` is non-empty, `AdkApiServer` unconditionally strips a matching `urlPrefix` (`req.path === urlPrefix` or `req.path.startsWith(urlPrefix + '/')`, case-sensitive, preserving query strings) from incoming HTTP and A2A requests, accepts WebSocket upgrades on both `/run_live` and `<urlPrefix>/run_live`, and prefixes generated A2A Agent Card URLs with `<urlPrefix>` (supporting both prefix-stripping and prefix-retaining proxies; avoid configuring a prefix that collides with a built-in top-level route segment such as `/api` or `/dev-ui`). When `serveDebugUI` is `true`, `GET /` and bare `GET /dev-ui` redirect (`302`) to `<normalized>/dev-ui/` (or `'/dev-ui/'` when unset, preserving any query string) without looping on `GET /dev-ui/`, and `GET /dev-ui/assets/config/runtime-config.json` sets `backendUrl` to the normalized prefix (or `''` when unset).

### Extra plugins (`--extra_plugins` and `ServerOptions.extraPlugins`)

`adk web` and `adk api_server` accept `--extra-plugins, --extra_plugins <string>` (repeatable and comma-separated), and `ServerOptions.extraPlugins` accepts `ReadonlyArray<string | BasePlugin>`.

- **Specifier resolution:** String entries accept `<moduleSpecifier>#<exportName>` or a bare `<moduleSpecifier>` (resolving `default` or a unique `BasePlugin` export). Specifiers split on the last `#`, so a filesystem path containing `#` requires an explicit `#<exportName>` suffix (otherwise the trailing segment after `#` is treated as the export name). Relative and absolute file paths resolve against `agentsDir` (or `process.cwd()` when unset, and the parent directory when `agentsDir` points to a single agent file); bare package specifiers fall back to `node_modules` resolution from that base directory (preferring ESM `exports` over CommonJS) when not resolvable from `@google/adk-devtools`. Class exports are instantiated by trying `new Plugin()` first so optional defaults apply, falling back to `new Plugin(specifier)` and then `new Plugin({name: specifier})` if an earlier attempt throws or does not yield a `BasePlugin` with a non-empty `name`.
- **Cross-bundle detection:** Uses `isBasePlugin` from `@google/adk` (backed by `Symbol.for('google.adk.basePlugin')` on `BasePlugin.prototype`) to recognize both plugin instances and subclass prototypes across bundle copies without `instanceof`.
- **Runner registration and fault isolation:** Extra plugins are attached to each created `Runner` alongside `App.plugins` without mutating `App.plugins`. Any specifier that fails to resolve or instantiate logs an error and is skipped, and any extra plugin whose `name` collides with `App.plugins` or an earlier extra plugin logs a warning and is skipped so remaining plugins and the server keep running.

### OpenTelemetry export (`--otel_to_cloud` and `OTEL_EXPORTER_OTLP_*`)

`adk web`, `adk api_server`, `adk run`, and the `adk deploy` commands accept `--otel-to-cloud, --otel_to_cloud [boolean]` (or `ServerOptions.otelToCloud` / `ADK_TRACE_TO_CLOUD`) to export OpenTelemetry spans, logs, and metrics to Google Cloud Observability (Cloud Trace, Cloud Logging, and Cloud Monitoring).

When `otelToCloud` is `false` and one or more standard OTLP endpoint environment variables (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT`) are set, `AdkApiServer` initializes OTel providers via `maybeSetOtelProviders` with any dev-route internal span processors and OTLP exporters configured from those environment variables.

### Conformance CLI (`adk conformance`)

The top-level `adk conformance` command group remains hidden (`{hidden: true}`) while `AdkApiServer` does not mount conformance plugins automatically by default (pass `--extra_plugins @google/adk-devtools#RecordingsPlugin` or `@google/adk-devtools#ReplayPlugin` on `adk web` or `adk api_server` in trusted local or CI test environments), alongside the existing `adk integration conformance` in-process YAML runner:

- `adk conformance record [paths...] <streaming-mode>`: Validates explicit test directories (defaulting to `./tests` when omitted) and a trailing case-insensitive streaming mode (`none`, `sse`, or `bidi`), forwarding `{paths, streamingMode}` to `runConformanceRecord` in `dev/src/conformance/cli_record.ts`. `runConformanceRecord` supports `StreamingMode.NONE` and `StreamingMode.SSE` (rejecting `StreamingMode.BIDI`), discovers `spec.yaml` files recursively, clears prior generated YAML files for the selected mode, creates a session with `initialState`, executes each `UserMessage` (resolving pending `functionResponse.id` values from non-partial `functionCall` events), and writes `generated-session.yaml` or `generated-session-sse.yaml` without `_adk_recordings_config`.
- `adk conformance test [paths...]`: Validates explicit test directories (defaulting to `./tests`) and accepts `--mode <replay|live>` (default `replay`), `--generate-report, --generate_report` (boolean flag, default `false`), `--report-dir, --report_dir <string>`, and `--streaming-mode, --streaming_mode <string>`, forwarding them to `runConformanceTest` in `dev/src/conformance/cli_test.ts`. `ConformanceTestRunner` and `runConformanceTest` support `StreamingMode.NONE` and `StreamingMode.SSE` (skipping cases without `generated-recordings.yaml` or `generated-recordings-sse.yaml` in `replay` mode), compare final events and session state via `compareEvents` and `compareSession`, clean up created sessions on both pass and fail paths, and throw an error if any test fails, a requested mode finds zero tests, or no mode runs any tests.

Remaining limitations: `AdkApiServer` does not mount `RecordingsPlugin` or `ReplayPlugin` by default (attach them explicitly via `--extra_plugins @google/adk-devtools#RecordingsPlugin` / `--extra_plugins @google/adk-devtools#ReplayPlugin` or `ServerOptions.extraPlugins` in trusted local or CI test environments only), `--mode live` fails with an unimplemented test result, `--generate_report` throws a not-yet-implemented error, and multi-response SSE replay turns still require model-level streaming replay (`ReplayPlugin.beforeModelCallback` throws `ReplayConfigError` on multiple substantive non-partial `llmResponses`). Use `adk integration conformance` to run the existing in-process YAML conformance tests today.

### Conformance recording and replay (`RecordingsPlugin` and `ReplayPlugin`)

`@google/adk-devtools` exports `RecordingsPlugin` (`isRecordingsPlugin`), `ReplayPlugin` (`isReplayPlugin`), `ReplayConfigError` (`isReplayConfigError`), `ReplayVerificationError` (`isReplayVerificationError`), and the schema interfaces (`Recordings`, `Recording`, `LlmRecording`, and `ToolRecording`) for capturing and replaying agent LLM and tool interactions in YAML files.

- **Per-invocation activation:** Both plugins remain inert unless session state contains `_adk_recordings_config` (for `RecordingsPlugin`) or `_adk_replay_config` (for `ReplayPlugin`) with a non-empty `dir` string and a non-negative integer `user_message_index` (or `userMessageIndex`). Conflicting non-`undefined` camelCase and `snake_case` aliases or ASCII control characters in `dir` are rejected, and per-invocation state is isolated by `invocationId` and cleaned up on both `afterRunCallback` and `onRunErrorCallback`.
- **Output filenames and streaming modes:** `streaming_mode` (or `streamingMode`) defaults to `'none'` (`generated-recordings.yaml`) when omitted and selects `generated-recordings-sse.yaml` when `'sse'`. Unsupported modes such as `'bidi'`, `null`, or `''` throw (`ReplayConfigError` in `ReplayPlugin`).
- **Snapshotting and redaction:** `RecordingsPlugin` snapshots `LlmRequest`, `LlmResponse`, and tool arguments/results at callback time without mutating live objects, omits `toolsDict`, `httpOptions`/`abortSignal` on `config` and `liveConnectConfig`, and `cacheConfig.createHttpOptions` (plus `cacheConfig.httpOptions`/`abortSignal` and empty `config`/`cacheConfig` objects), retains pending LLM recordings across partial and non-partial chunks within a model call until the next `beforeModelCallback` or run end, wraps non-plain-object tool results (`{result}` for scalars/`null`, `{results}` for arrays, plain object conversion for `Map`/class instances/`toJSON`), normalizes legacy `llmResponse` entries to `llm_responses` on write, preserves user-defined maps and raw JSON schemas verbatim, and writes atomically via a unique sibling temporary file and `rename`.
- **`ReplayPlugin` verification and tool execution:** `new ReplayPlugin(options?)` attaches loaded recordings at `_adk_replay_config._adk_replay_recordings`, verifies `LlmRequest` snapshots (ignoring `liveConnectConfig`, `toolsDict`, `config.httpOptions`, `config.labels`, `config.abortSignal`, `cacheConfig.createHttpOptions`, `cacheConfig.httpOptions`/`abortSignal`, empty `config`/`cacheConfig` objects, and nullish SDK fields) and strict per-agent tool call names/args/counts, skips `AgentTool` execution while invoking non-`AgentTool` tools for side effects (allowing throws only when the recorded `toolResponse.response` carries `'error'` and the throw is not an abort/cancellation), and returns deep-cloned tool responses so downstream `afterToolCallback` mutations do not alter cached recordings. Passing `(recordings, context)` directly to `new ReplayPlugin(recordings, context)` remains supported as a `@deprecated` legacy overload for `TestRunner`.
- **Inner `AgentTool` runner isolation:** `AgentTool` strips `_adk*` state keys when initializing child sessions, so nested `AgentTool` runners do not inherit `_adk_recordings_config` or `_adk_replay_config`.
- **Server usage with `--extra_plugins`:** `AdkApiServer` does not register `RecordingsPlugin` or `ReplayPlugin` by default. For local or CI `adk conformance` server runs, pass `--extra_plugins @google/adk-devtools#RecordingsPlugin` or `--extra_plugins @google/adk-devtools#ReplayPlugin` (or `ServerOptions.extraPlugins`).
- **Trust-boundary guidance:** `_adk_recordings_config` and `_adk_replay_config` read filesystem paths (`dir`) from caller-writable session state, which is permitted by caller state-key validation. Register `RecordingsPlugin` and `ReplayPlugin` (including via `--extra_plugins`) only in local or CI conformance test runners, never on shared or untrusted multi-tenant servers.

```bash
# Attach RecordingsPlugin or ReplayPlugin to a local/CI conformance test server
adk api_server path/to/agents --extra_plugins @google/adk-devtools#RecordingsPlugin
adk api_server path/to/agents --extra_plugins @google/adk-devtools#ReplayPlugin
```

The programmatic example below uses a deterministic `BaseLlm` stub so it runs offline without credentials. If your agent uses a string model name such as `'gemini-flash-latest'`, `Gemini` still checks `GOOGLE_GENAI_API_KEY`, `GOOGLE_API_KEY`, or `GEMINI_API_KEY` (or Vertex AI environment configuration) at model resolution time even though `ReplayPlugin` short-circuits outbound model calls.

```ts
import {
  BaseLlm,
  type BaseLlmConnection,
  closeRunners,
  InMemoryRunner,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import {RecordingsPlugin, ReplayPlugin} from '@google/adk-devtools';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

class DemoLlm extends BaseLlm {
  constructor(private readonly failIfCalled = false) {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    _request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    if (this.failIfCalled) {
      throw new Error('Live model should not be invoked during replay.');
    }
    yield {
      content: {role: 'model', parts: [{text: 'Recorded reply'}]},
      partial: false,
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connect is not used.');
  }
}

const recordingsDir = await fs.mkdtemp(
  path.join(os.tmpdir(), 'adk-conformance-'),
);
const runnersToClose: InMemoryRunner[] = [];
try {
  const recordRunner = new InMemoryRunner({
    agent: new LlmAgent({name: 'demoAgent', model: new DemoLlm(false)}),
    appName: 'conformanceDemo',
    plugins: [new RecordingsPlugin()],
  });
  runnersToClose.push(recordRunner);
  const recordSession = await recordRunner.sessionService.createSession({
    appName: 'conformanceDemo',
    userId: 'user-1',
    state: {
      _adk_recordings_config: {dir: recordingsDir, user_message_index: 0},
    },
  });
  for await (const _event of recordRunner.runAsync({
    userId: 'user-1',
    sessionId: recordSession.id,
    newMessage: {role: 'user', parts: [{text: 'hello'}]},
  })) {
    // Drain recorded events.
  }

  const replayRunner = new InMemoryRunner({
    agent: new LlmAgent({name: 'demoAgent', model: new DemoLlm(true)}),
    appName: 'conformanceDemo',
    plugins: [new ReplayPlugin()],
  });
  runnersToClose.push(replayRunner);
  const replaySession = await replayRunner.sessionService.createSession({
    appName: 'conformanceDemo',
    userId: 'user-1',
    state: {
      _adk_replay_config: {dir: recordingsDir, user_message_index: 0},
    },
  });
  for await (const _event of replayRunner.runAsync({
    userId: 'user-1',
    sessionId: replaySession.id,
    newMessage: {role: 'user', parts: [{text: 'hello'}]},
  })) {
    // Drain replayed events.
  }
} finally {
  await closeRunners(runnersToClose);
  await fs.rm(recordingsDir, {recursive: true, force: true});
}
```

### WebSocket `/run_live` security

`AdkApiServer` accepts bidirectional live streaming upgrades on `GET /run_live` and enforces the following checks before sending `101 Switching Protocols`:

1. **Request target and `Host` syntax:** Rejects malformed `Host` headers (credentials, path, query, fragment, or invalid syntax) or non-origin-form URLs with `400 Bad Request` (and non-`/run_live` paths with `404 Not Found`).
2. **DNS-rebinding `Host` guard:** When bound to a loopback address, rejects non-loopback `Host` headers with `403 Forbidden` unless the host is permitted by `--allow_origins` (`ServerOptions.allowOrigins`) or `--allowed_hosts` (`ServerOptions.allowedHosts`). Setting `--allow_origins '*'` disables this loopback DNS-rebinding `Host` guard.
3. **`Origin` validation:** When an `Origin` header is present, rejects cross-origin upgrades whose origin neither matches the request `Host` authority nor appears in `--allow_origins` (or `'*'`) with `403 Forbidden`.
4. **Authentication:** When an authenticator is configured on the server, authenticates the upgrade request before handshake completion and rejects unauthenticated requests with `401 Unauthorized` (`WWW-Authenticate: Bearer realm="adk-api-server"`).
5. **Method, RFC 6455 handshake, and parameters:** Requires `GET` (`405 Method Not Allowed`), validates `Connection: Upgrade`, `Upgrade: websocket`, `Sec-WebSocket-Version: 13`, and a canonical 16-byte base64 `Sec-WebSocket-Key` (`400 Bad Request`), and validates `app_name`/`appName`, `user_id`/`userId`, and `session_id`/`sessionId` query parameters as safe path segments (`400 Bad Request`).
6. **Caller-to-`userId` authorization:** Enforces `isUserAuthorizedForTarget(caller, userId)` and rejects mismatches with `403 Forbidden` _before_ looking up the session, preventing session-ID probing via `404` vs. `403`.
7. **Modalities, framing, and backpressure limits:** Restricts `modalities` query parameters to `TEXT`, `AUDIO`, `IMAGE`, and `VIDEO` (`400 Bad Request` otherwise). After upgrade, the frame parser enforces mandatory client masking, control-frame rules (unfragmented, max 125 bytes), strict UTF-8 and valid close codes, and a 16 MiB maximum incoming message payload (closing with `1009` on overflow). An inbound request queue pauses socket reads at 4 MiB or 64 queued messages and closes with `1009` if queued inbound requests exceed 16 MiB or 256 messages. Outbound writes enforce a 16 MiB socket buffer limit (closing stalled connections on backpressure), skip redundant Pong replies when backpressured, and flush close or upgrade-rejection responses with a 2-second timeout.

### Reloading agents and serving them over A2A

`adk web`, `adk api_server`, and `adk run` accept `--reload-agents, --reload_agents [boolean]` (default `false`). With the option, `adk web` and `adk api_server` watch the agents directory for changes to JavaScript and TypeScript files (`.js`, `.cjs`, `.mjs`, `.ts`, `.mts`, `.cts`) and load the changed agent again on the next request:

- A change to `<agents dir>/<name>.<ext>`, or to a file below `<agents dir>/<name>/`, reloads only the agent `<name>`, when that agent was loaded or failed to load earlier. Several change events for one save still reload only that agent. The other agents keep their compiled bundles.
- A change to any other JavaScript or TypeScript file, such as a new agent or a helper that several agents share, reloads every agent.
- A change to any other file is ignored.

An agent that imports a file from the directory of another agent is not reloaded when that file changes. Keep shared code inside `<agents dir>` outside individual `<agents dir>/<name>/` subdirectories (for example, in `<agents dir>/shared/`), or restart the server. `adk run` with `--reload_agents` watches the one agent file that it runs and uses the reloaded agent or `App` (applying `plugins` and `resumabilityConfig` while keeping the active session's `appName`) for the next turn; `adk run --replay` also preserves an exported `App` (`app.name`, `plugins`, and `resumabilityConfig`) when constructing its `Runner`.

```bash
adk web path/to/agents --reload_agents
```

`adk web` and `adk api_server` accept `--a2a [boolean]` (default `false`). With the option, the server serves each agent that it loaded at startup over the Agent2Agent (A2A) protocol below `/a2a/<appName>` (with JSON-RPC at `/a2a/<appName>/jsonrpc` and REST at `/a2a/<appName>/rest`).

- **Custom `agent.json` card preservation:** When `<agents dir>/<appName>/agent.json` exists in directory mode — or `<dirname(agents_dir)>/agent.json` exists in single-file mode — `AdkApiServer` passes that file to `toA2a` so `GET /a2a/<appName>/.well-known/agent-card.json` preserves the card's configured `url` and metadata instead of overwriting `url` with `--host` and `--port`. `toA2a` requires an absolute `url` on the card (for example `http://localhost:8000/a2a/<appName>/jsonrpc` or `http://localhost:8000/a2a/<appName>/rest`).
- **Auto-generated fallback and error isolation:** When no `agent.json` file exists — or when a custom `BaseAgentLoader` has no `agentsDir` or serves a multi-segment `appName` — `AdkApiServer` falls back to generating the `AgentCard` automatically from the agent definition. If loading `agent.json` or mounting one agent fails, `AdkApiServer` closes and evicts any newly created `Runner`, logs the error, and continues mounting the remaining A2A agents.

`--a2a-auth-token, --a2a_auth_token <string>` sets an A2A-specific shared bearer token for `/a2a/*`, and callers must send `Authorization: Bearer <token>`. The `ADK_A2A_AUTH_TOKEN` environment variable sets the same token when the option is absent. Setting only `--a2a_auth_token` / `ADK_A2A_AUTH_TOKEN` protects `/a2a/*` without authenticating the primary HTTP API, so non-loopback binds still log a startup `SECURITY WARNING` unless primary API authentication (`--auth_token`, `ADK_AUTH_TOKEN`, or `authentication`) is also configured. When neither `--a2a_auth_token` nor `ADK_A2A_AUTH_TOKEN` is set, A2A falls back to the server's primary `--auth_token` / `ADK_AUTH_TOKEN` or programmatic `authentication`. Without any configured authentication, loopback binds allow unauthenticated local testing, while non-loopback binds log a startup `SECURITY WARNING`.

```bash
export ADK_A2A_AUTH_TOKEN=<token>
adk api_server path/to/agents --a2a
```

`adk deploy cloud_run` and `adk deploy gke` both accept `--a2a` and `--a2a_auth_token` (as well as `--auth_token`, which also protects A2A when `--a2a_auth_token` is omitted). `adk deploy agent_engine` and `adk deploy reasoning_engine` accept `--a2a` and read optional `ADK_AUTH_TOKEN` / `ADK_A2A_AUTH_TOKEN` values from the deployment environment (the agent directory's `.env` file, `.agent_engine_config.json`, or `DeployToAgentEngineOptions.env`).

### Deploying to Cloud Run (`adk deploy cloud_run`)

`adk deploy cloud_run [agents_dir]` (`cloud-run`) stages bundled agent files into a private temporary directory, generates a `Dockerfile` starting `adk api_server` (or `adk web` with `--with_ui`) on `--host=0.0.0.0`, and runs `gcloud run deploy`. When `[agents_dir]` is omitted, `agentPath` defaults to `process.cwd()`.

ADK bearer-token authentication (`--auth_token`, `--auth_token_secret`, and `--a2a_auth_token`) is opt-in. If you pass `-- --allow-unauthenticated` without configuring API authentication (`--auth_token`, `--auth_token_secret`, or `ADK_AUTH_TOKEN` via `gcloud` flags before `--`), the CLI logs a `SECURITY WARNING`.

```bash
# Recommended: mount ADK_AUTH_TOKEN from Secret Manager and require Cloud Run IAM
adk deploy cloud_run path/to/agent \
  --project my-gcp-project \
  --region us-central1 \
  --service_name support-agent \
  --auth_token_secret adk-api-token:latest \
  -- --no-allow-unauthenticated --memory=1Gi --labels=env=prod
```

When combining Cloud Run IAM (`-- --no-allow-unauthenticated`) with an ADK bearer token (`--auth_token_secret` or `--auth_token`), callers must send the Google IAM identity token in `X-Serverless-Authorization: Bearer <id_token>` and the ADK bearer token in `Authorization: Bearer <adk_token>`. Sending the Google IAM identity token in `Authorization` causes ADK's `bearerTokenAuthenticator` to compare it against `ADK_AUTH_TOKEN` and return `401 Unauthorized`. To rely solely on Cloud Run IAM without an ADK bearer token, deploy with `adk deploy cloud_run path/to/agent -- --no-allow-unauthenticated` instead.

Key options (all accept both `--snake_case` and `--kebab-case` spellings):

- `--auth-token, --auth_token <string>`: Shared bearer token forwarded to Cloud Run as `ADK_AUTH_TOKEN` via a `0o600` YAML `--flags-file` (`--update-env-vars`) stored inside a separate `0o700` temporary directory outside `tempFolder` (never written into `tempFolder`, the `Dockerfile`, or `--env-vars-file`, which wipes existing service env vars). Supports commas and Windows `cmd.exe` metacharacters on all platforms, is mutually exclusive with `--auth_token_secret`, and protects `/a2a/*` when `--a2a_auth_token` is omitted.
- `--auth-token-secret, --auth_token_secret <secret:version>`: Secret Manager reference (`<secret>:<version>` or `projects/<project>/secrets/<secret>:<version>`) mounted as `ADK_AUTH_TOKEN` via Cloud Run `--update-secrets`. When migrating an existing service from `--auth_token`, remove the plain environment variable first (`gcloud run services update <service> --remove-env-vars=ADK_AUTH_TOKEN`) before switching.
- `--a2a-auth-token, --a2a_auth_token <string>`: Optional A2A-specific shared bearer token forwarded as `ADK_A2A_AUTH_TOKEN` through the same private `--flags-file` (`--update-env-vars`, never written into the image). Whenever inline bearer tokens are passed via `--auth_token`, `--a2a_auth_token`, or `gcloud` env-var flags, `adk deploy cloud_run` caps `gcloud --verbosity` at `info` and sets `CLOUDSDK_CORE_DISABLE_FILE_LOGGING=1` and `CLOUDSDK_CORE_LOG_HTTP=0` so `gcloud` does not log plaintext tokens to `stderr` or `~/.config/gcloud/logs`. If `--a2a` is enabled without any configured API or A2A token, the CLI prints a security warning.
- **Extra `gcloud` flags and Cloud Run IAM passthrough (`-- --no-allow-unauthenticated` / `-- --allow-unauthenticated`):** Pass extra `gcloud` flags after `--` (unknown flags before `--` are rejected by the CLI). Cloud Run's `--no-allow-unauthenticated` and `--allow-unauthenticated` control Google Cloud IAM ingress to the service. For example, to require Cloud Run IAM without an additional ADK bearer token, run `adk deploy cloud_run . -- --no-allow-unauthenticated`; to expose the service publicly with ADK bearer-token auth, run `adk deploy cloud_run . --auth_token_secret <secret:version> -- --allow-unauthenticated`.
  - **Conflict checks**: Extra arguments before any nested `--` cannot override ADK-managed flags (`--source`, `--project`, `--port`, `--verbosity`, `--flags-file`, `--region` when set, `--log-http` when redacting logs, env-var flags when `--auth_token` or `--a2a_auth_token` is set, or secret flags when `--auth_token_secret` is set) or assign `ADK_AUTH_TOKEN` / `ADK_A2A_AUTH_TOKEN` as both an environment variable and a Secret Manager binding.
  - **Label merging**: Both `--labels=k1=v1,k2=v2` (single or repeated) and space-separated `--labels k1=v1` before any nested `--` are merged with `created-by=adk` into a single `--labels` flag. Empty `--labels=` values are ignored without trailing commas, and `--labels` without a value throws `InputValidationError`.
- **Windows `gcloud` execution:** On Windows, native `.exe`/`.com` tools (such as `kubectl`) spawn directly with `shell: false`, and `gcloud` runs directly through `CLOUDSDK_PYTHON` (or `<cloud-sdk>/platform/bundledpython/python.exe`) plus `<cloud-sdk>/lib/gcloud.py` with `shell: false`. If Python cannot be resolved and execution falls back to `gcloud.cmd`, the deployer fails closed on paths or arguments containing spaces (such as user temp directories with spaces) or `cmd.exe` metacharacters unless `CLOUDSDK_PYTHON` or a space-free `--temp_folder` is configured.
- `--allow-origins, --allow_origins <string>`, `--log-level, --log_level <string>` (or `-v, --verbose`), `--a2a [boolean]`, `--otel-to-cloud` / `--with-cloud-trace`, `--adk-version`, and the `--session-service-uri`, `--artifact-service-uri`, and `--memory-service-uri` options.
- `--with-ui, --with_ui [boolean]`: Deploys `adk web` instead of `adk api_server` and logs a warning because ADK Web is intended for development only and has access to all data.

### Deploying to Google Kubernetes Engine (`adk deploy gke`)

`adk deploy gke [agents_dir]` stages compiled agent bundles into a private temporary directory (`0o700`), builds and pushes a timestamp-tagged container image (`gcr.io/<project>/<serviceName>:<YYYYMMDD-HHMMSS>`) with Cloud Build (`gcloud builds submit`), writes a Kubernetes manifest (`deployment.yaml`, mode `0o600` without following symlinks where supported) containing an `apps/v1` `Deployment`, a `v1` `Service`, and (when inline tokens are supplied) an `Opaque` `Secret`, fetches cluster credentials via `gcloud container clusters get-credentials`, applies the manifest with `kubectl apply -f`, and removes temporary staging files on exit. Because each deploy builds a new timestamp-tagged image, `kubectl apply` rolls out the updated Pods automatically; no token-derived hash annotation is written into `Deployment` metadata (preserving the `deployments/get` vs. `secrets/get` RBAC boundary), so after rotating a `Secret` in place without rebuilding the image, run `kubectl rollout restart deployment/<serviceName>` (printed after authenticated deploys).

ADK bearer-token authentication (`--auth_token` and `--auth_token_secret_name`) is opt-in. `adk deploy gke` defaults to `'ClusterIP'` and logs a `SECURITY WARNING` when deploying a `LoadBalancer` or `NodePort` `Service` without API authentication (or when `--a2a` is enabled without authentication).

```bash
adk deploy gke path/to/agent \
  --project my-gcp-project \
  --region us-central1 \
  --cluster_name my-gke-cluster \
  --service_name support-agent \
  --auth_token_secret_name my-existing-adk-secret
```

Key options (all accept both `--snake_case` and `--kebab-case` spellings):

- `--cluster-name, --cluster_name <string>`: Target GKE cluster name (required).
- `--project [string]`: Google Cloud project ID. Falls back to `gcloud config get-value project` when omitted.
- `--region <string>`: GKE cluster region. When omitted, `--region` and `GOOGLE_CLOUD_LOCATION` are omitted cleanly.
- `--service-name, --service_name <string>`: Kubernetes `Deployment` and `Service` name (must be a valid RFC 1123 DNS label; default `'adk-default-service-name'`).
- `--service-type, --service_type <string>`: Kubernetes `Service` type: `'ClusterIP'` (default), `'NodePort'`, or `'LoadBalancer'`. When `'ClusterIP'` is used, the service stays internal to the cluster and the CLI logs a `kubectl port-forward svc/<serviceName> <port>:80` command for local testing.
- `--auth-token, --auth_token <string>`: Shared bearer token for the HTTP API (and A2A fallback). Emits a Kubernetes `Opaque` `Secret` named `<serviceName>-auth` (hashed if needed to fit the 63-character label limit) and mounts `ADK_AUTH_TOKEN` via `valueFrom.secretKeyRef`. Mutually exclusive with `--auth_token_secret_name`. Tokens are never written into the `Dockerfile` or image.
- `--auth-token-secret-name, --auth_token_secret_name <string>`: Name of an existing Kubernetes `Secret` (valid RFC 1123 DNS subdomain) containing an `ADK_AUTH_TOKEN` key to mount via `valueFrom.secretKeyRef` instead of generating a new `Secret`.
- `--a2a-auth-token, --a2a_auth_token <string>`: Optional A2A-specific shared bearer token. Stored in the generated `<serviceName>-auth` `Secret` (or a separate `<serviceName>-auth-a2a` `Secret` when combined with `--auth_token_secret_name`) and mounted as `ADK_A2A_AUTH_TOKEN` via `valueFrom.secretKeyRef`.
- **Health probes and `--with_ui`:** API-server deployments include HTTP `/health` `startupProbe` (`periodSeconds: 5`, `failureThreshold: 24`), `readinessProbe`, and `livenessProbe` on the container port. `--with-ui, --with_ui [boolean]` omits those probes and logs a development-only security warning.
- `--port <number>` (default `8000`), `--app-name, --app_name <string>`, `--temp-folder, --temp_folder <string>`, `--adk-version, --adk_version [string]`, `--allow-origins, --allow_origins <string>`, `--otel-to-cloud, --otel_to_cloud [boolean]`, `--trace-to-cloud, --trace_to_cloud [boolean]`, `--a2a [boolean]`, and the `--session-service-uri`, `--artifact-service-uri`, and `--memory-service-uri` options.

### Session conversion and empty state

`createEmptyState(agent, initializedStates)` accepts a `BaseAgent` or `BaseNode` root (including `Workflow` and `ParallelWorker`). It traverses `agent.subAgents`, `workflow.graph.nodes`, and `parallelWorker.inner` while tracking visited nodes so cyclic graphs terminate cleanly. For every `LlmAgent` whose `instruction` is a string, it finds `{var}` word placeholders (`/{([\w]+)}/g`) and sets each key to `''`. Keys passed in `initializedStates` are copied on top so caller-supplied values win over the empty defaults.

### Programmatic agent loaders in `@google/adk-devtools`

`@google/adk-devtools` exports `BaseAgentLoader` (`isBaseAgentLoader` and `AgentFileHandle`), the filesystem-backed `AgentLoader` (`AgentFile`, `FileModuleType`, `AgentFileOptions`, `AgentLoadFailure`), `AgentChangeEventHandler` (`AgentChangeEventHandlerOptions` and `CachingAgentLoader`), `SharedValue` (`isSharedValue` and `SharedValueOptions`), and `ServerOptions` for programmatic `AdkApiServer` setups:

- Subclass `BaseAgentLoader` to serve agents from memory or a custom registry via `listAgents()` and `getAgentFile(agentName)` without writing temporary files (`readReadme` and `getResetFunc` on `AgentFileHandle` are optional, and `disposeAll()` defaults to a no-op).
- When `AgentLoader.getAgentFile(agentName)` cannot find an agent, the error lists available agents, shows the expected `<agents_dir>/<agentName>/agent.ts` or `app.ts` directory layout, and appends a `HINT:` when `agentsDirPath` directly contains an `agent.*` or `app.*` file (indicating the command may have been run inside an agent directory instead of its parent).
- `AdkApiServer` exposes `runnersToClean: Set<string>` and `currentAppNameRef: SharedValue<string>`. When an app name is added to `runnersToClean`, the next request retires the cached `Runner` and builds a fresh one.
- Passing `reloadAgents: true` with `agentsDir` and a custom `BaseAgentLoader` attaches `AgentChangeEventHandler` so edits to `.js`, `.cjs`, `.mjs`, `.ts`, `.mts`, `.cts`, `.yaml`, or `.yml` files inside agent directories (ignoring `node_modules` and dot-prefixed directories) call `removeAgentFromCache` (when implemented) and add affected agent names to `runnersToClean`.
- Pass `registerProcessors` on `ServerOptions` to receive the active OpenTelemetry `TracerProvider` during `AdkApiServer` telemetry initialization.

```ts
import {LlmAgent, type RunnableRoot} from '@google/adk';
import {
  AdkApiServer,
  type AgentFileHandle,
  BaseAgentLoader,
  type ServerOptions,
} from '@google/adk-devtools';

class InMemoryAgentLoader extends BaseAgentLoader {
  constructor(private readonly agents: ReadonlyMap<string, RunnableRoot>) {
    super();
  }

  override async listAgents(): Promise<string[]> {
    return [...this.agents.keys()].sort();
  }

  override async getAgentFile(agentName: string): Promise<AgentFileHandle> {
    const agent = this.agents.get(agentName);
    if (!agent) {
      throw new Error(`Agent '${agentName}' not found.`);
    }
    return {
      load: async () => agent,
      retain: () => ({async [Symbol.asyncDispose](): Promise<void> {}}),
      async [Symbol.asyncDispose](): Promise<void> {},
    };
  }
}

const supportAgent = new LlmAgent({
  name: 'supportAgent',
  model: 'gemini-flash-latest',
  instruction: 'Answer support questions.',
});
const options: ServerOptions = {
  agentLoader: new InMemoryAgentLoader(new Map([['supportApp', supportAgent]])),
  port: 8000,
};
const server = new AdkApiServer(options);
```

`convertSessionToEvalInvocations(session)` scans `session.events` in order and groups each `author === 'user'` event that has non-empty `content.parts` with all subsequent non-user events until the next user turn, returning an array of `EvalInvocation` records:

- `userContent` and `invocationId` are copied from the user event. `creationTimestamp` is the user event's `timestamp` converted from milliseconds to seconds, the unit that every `EvalSet`, `EvalCase`, and `EvalInvocation` uses.
- Every `part.functionCall` on subsequent non-user events is appended to `intermediateData.toolUses`.
- Non-empty `part.text` entries on each subsequent event are grouped into `[author, parts]` tuples. All tuples except the last are stored in `intermediateData.intermediateResponses`, and the last tuple's parts become `finalResponse`.

`convertSessionToEvalFormat(session)` (deprecated in favor of `convertSessionToEvalInvocations`) returns legacy `EvaluationItem` records (`{query, expected_tool_use, expected_intermediate_agent_responses, reference}`). It skips user events with missing or empty `parts`, preserves text parts on events that also carry a `functionCall`, and ignores empty-string `''` agent text parts.

### Log routing

`setupAdkLogger(level)` installs a logger via `setLogger` that formats records with an ISO timestamp and level name and writes them to `process.stderr`.

`logToTmpFolder(options)` creates `<os.tmpdir()>/<subFolder>/<logFilePrefix>.<logFileTimestamp>.log` (defaulting `subFolder` to `'agents_log'` with `<subFolder>_<uid>` fallback when the shared directory is a symlink, not a directory, or owned by another user, and defaulting `logFileTimestamp` to `YYYYMMDD_HHMMSS_<pid>`), routes the global ADK logger to write to that file descriptor, prints `Log setup complete: <logFilepath>` to `process.stderr`, and updates `<logFilePrefix>.latest.log` in the same folder when symbolic links are supported. If `<logFilePrefix>.latest.log` is an existing symlink (including a dangling link), it is replaced; if a non-symlink file or directory exists at that path, it is preserved untouched and `Cannot create symlink for latest log file: file exists at <path>` is logged as a warning. When symlink creation throws, `logToTmpFolder` logs a warning that includes the error's message. It then writes `To access latest log: tail -F <latestLogLink>` to `process.stderr` when symlink creation succeeds, or `To access latest log: tail -F <logFilepath>` when symlink creation fails or is skipped. The folder is created with mode `0o700` and the log file with mode `0o600`.

On the CLI, `adk web`, `adk api_server` (`api-server`), `adk run`, `adk eval`, `adk deploy cloud_run` (`cloud-run`), `adk deploy agent_engine` (`agent-engine`), `adk deploy reasoning_engine` (`reasoning-engine`), and `adk deploy gke` accept `-v, --verbose` as a shorthand for `--log_level debug`. When both `-v` / `--verbose` and an explicit `--log-level` / `--log_level` option are passed in either order, the explicit `--log_level` value takes precedence.

### Evaluation runner

`runEvals` accepts either a `RunEvalsOptions` object or positional arguments. Each entry in `evalCasesByEvalSetId` can be an array of `EvalCase` or `EvalEntry` objects, or a list of case IDs to filter from an `.evalset.json` file loaded via `loadEvalSetFromFile`. For each case, it:

1. Calls `resetFunc()` when provided.
2. Creates an isolated session whose id starts with `EVAL_SESSION_ID_PREFIX` (`'___eval___session___'`) and whose state is populated via `createEmptyState`.
3. Runs every user turn in the case through a `Runner` (closing each `runner.runAsync` stream deterministically on early exit or rejection) and converts the recorded session with `convertSessionToEvalFormat`.
4. Scores each requested `EvalMetric`:
   - `TOOL_TRAJECTORY_SCORE_KEY` (`'tool_trajectory_avg_score'`): `1.0` for a turn when the actual `expected_tool_use` list matches the expected list in length, `tool_name`, and deep `tool_input`; `0.0` otherwise.
   - `RESPONSE_MATCH_SCORE_KEY` (`'response_match_score'`) and `RESPONSE_EVALUATION_SCORE_KEY` (`'response_evaluation_score'`): unigram ROUGE-1 F1 score in `[0, 1]` between the expected `reference` and the actual `reference`.
5. Yields an `EvalResult` (`EvalCaseResult`) with `eval_set_id`, `session_details`, per-invocation and overall metric results, and sets `final_eval_status` to `EvalStatus.PASSED`, `EvalStatus.FAILED`, or `EvalStatus.NOT_EVALUATED`. Callers consuming `runEvals` (including `adk eval` and `AdkApiServer`) also finalize its generator deterministically on early exit.

`prettyPrintEvalResult(evalResult)` formats an `EvalCaseResult` (`EvalResult`) as wrapped vertical plain-text sections on `process.stdout` with case status, overall metric lines (`Metric: ..., Status: ..., Score: ..., Threshold: ...`), and per-invocation prompt, expected/actual responses, formatted tool calls, and metric statuses (using `(none)` for empty strings and `'N/A'` when `score` is `undefined`). Passing `--print_detailed_results` (`--print-detailed-results`) to `adk eval` prints the `Eval Run Summary` followed by `prettyPrintEvalResult` output for each case.

`getRegisteredEvalMetrics()` returns fresh `MetricInfo[]` descriptors (`{metricName, description, metricValueInfo: {interval: {minValue: 0, openAtMin: false, maxValue: 1, openAtMax: false}}, requiresThreshold: true}`) for the three supported metrics (`MetricInfo`, `MetricValueInfo`, `MetricInterval`, and `ListMetricsInfoResponse` are exported from `@google/adk`). On `AdkApiServer` when `enableDevRoutes` is enabled, `GET /apps/:appName/eval_metrics` returns `MetricInfo[]`, and both `GET /apps/:appName/metrics-info` and `GET /dev/apps/:appName/metrics-info` return `ListMetricsInfoResponse` (`{metricsInfo: MetricInfo[]}`), validating `appName` as a single path segment (HTTP 400 on invalid input) and requiring a `kind: 'service'` caller when authentication is active.

`@google/adk` also exports `CreateEvalSetRequest`, `ListEvalSetsResponse`, `RunEvalRequest` (with `evalCaseIds?: string[]` and required `@deprecated evalIds: string[]`), `RunEvalResponse`, and `ListEvalResultsResponse`. When `enableDevRoutes` is enabled, `AdkApiServer` mounts the hyphenated evaluation routes under both `/apps/:appName/...` and `/dev/apps/:appName/...` alongside the legacy underscore routes (all requiring a `kind: 'service'` caller when authentication is active):

- `POST .../eval-sets`: Accepts `CreateEvalSetRequest` (`evalSet` or `eval_set`) and returns the created `EvalSet` (legacy `POST .../eval_sets/:evalSetId` returns `{}`).
- `GET .../eval-sets`: Returns `ListEvalSetsResponse` (`{evalSetIds}`, defaulting to `[]` on `NotFoundError`; legacy `GET .../eval_sets` returns `string[]`).
- `POST .../eval-sets/:evalSetId/add-session` (and `.../add_session`): Adds a session as an `EvalCase`.
- `GET` / `PUT` / `DELETE .../eval-sets/:evalSetId/eval-cases/:evalCaseId` (and `.../evals/:evalCaseId`): Reads, updates, or deletes an `EvalCase`.
- `POST .../eval-sets/:evalSetId/run`: Accepts `RunEvalRequest` (preferring non-empty `evalCaseIds` over `evalIds`, treating explicit `null` on optional fields as omitted, with `evalMetrics` entries accepting `metricName` or `metric_name` and a finite `threshold`) and returns `RunEvalResponse` (`{runEvalResults}`; legacy `POST .../eval_sets/:evalSetId/run_eval` returns `RunEvalResult[]`).
- `GET .../eval-results`: Returns `ListEvalResultsResponse` (`{evalResultIds}`; legacy `GET .../eval_results` returns `string[]`), returning HTTP 400 on `InputValidationError`.
- `GET .../eval-results/:evalResultId` (and `.../eval_results/:evalResultId`): Returns `EvalSetResult`.

### Managing eval sets, persisting evaluation results, and closing runners

`LocalEvalSetsManager(agentsDir)` manages local `.evalset.json` files under `<agentsDir>/<appName>/<evalSetId>.evalset.json`:

- `createEvalSet(appName, evalSetId)`, `getEvalSet(appName, evalSetId)`, and `listEvalSets(appName)` create, read, and list `EvalSet` datasets. `createEvalSet` throws `InputValidationError` when the eval set already exists. `loadEvalSetFromFile(filePath, evalSetId)` and `convertEvalSetToSchema(evalSetId, json)` read both structured `EvalSet` JSON files and legacy `EvalEntry[]` arrays. A legacy `mock_tool_output` becomes an entry in `intermediateData.toolResponses` that has the same `id` as its tool use, so `runEvals` still stubs that tool call.
- Each `EvalCase` specifies either a static `conversation` (`EvalInvocation[]`) or a `conversationScenario` (`ConversationScenario`: `{startingPrompt, conversationPlan}`), never both (`normalizeEvalCase` enforces this XOR rule, and `runEvals` rejects scenario-only cases with `InputValidationError` — mapped to HTTP `400` by `AdkApiServer` — until dynamic user simulation is supported).
- `addEvalCase(appName, evalSetId, evalCase)`, `getEvalCase(appName, evalSetId, evalCaseId)`, `updateEvalCase(appName, evalSetId, updatedEvalCase)`, and `deleteEvalCase(appName, evalSetId, evalCaseId)` perform CRUD operations on individual `EvalCase` records, throwing `NotFoundError` when the target eval set or eval case does not exist and `InputValidationError` when an ID fails `/^[a-zA-Z0-9_]+$/` or path-segment validation.
- `addEvalCase`, `updateEvalCase`, and `deleteEvalCase` write the whole eval set back to disk in the structured `EvalSet` JSON format. A legacy `EvalEntry[]` `.evalset.json` file that you change through these methods is therefore rewritten as an `EvalSet` object, and it is no longer a legacy array.

#### Managing eval sets from the CLI (`adk eval_set`)

Use `adk eval_set` (`eval-set`) to create eval sets and add `ConversationScenario`-based eval cases:

```bash
adk eval_set create path/to/agents/my_app my_eval_set
adk eval_set add_eval_case path/to/agents/my_app my_eval_set \
  --scenarios_file scenarios.json \
  --session_input_file session_input.json
```

`adk eval_set create` and `adk eval_set add_eval_case` (`add-eval-case`, accepting `--scenarios-file` / `--scenarios_file` and `--session-input-file` / `--session_input_file`) load `<agent_dir>/.env` before resolving storage via `getEvalSetsManager({evalStorageUri, agentsDir, storageOptions}: GetEvalSetsManagerOptions)`, supporting explicit `--eval_storage_uri` (`gs://<bucket name>` or local `file://<path>`), the `ADK_EVAL_STORAGE_URI` environment variable, or `LocalEvalSetsManager(agentsDir)` when unset. `add_eval_case` validates that the target `evalSetId` exists even when the scenarios list is empty, computes a deterministic 8-character SHA-256 hex `evalId` from each scenario's canonical ASCII-escaped JSON (`{"conversation_plan": ..., "starting_prompt": ...}`) for cross-CLI deduplication in shared eval stores, and skips cases whose `evalId` already exists in the eval set.

`LocalEvalSetResultsManager(agentsDir)` persists, loads, and lists `EvalSetResult` records under `<agentsDir>/<appName>/.adk/eval_history/<evalSetResultName>.evalset_result.json`. `saveEvalSetResult({appName, evalSetId, evalCaseResults})` converts case results to camelCase `RunEvalResult` entries, strips internal session metadata with `publicSession`, writes a new record, and returns it; `getEvalSetResult(appName, evalSetResultId)` and `listEvalSetResults(appName)` read records back. It rejects an `appName`, `evalSetId`, or `evalSetResultId` that contains path separators or traversal segments. It writes each record as camelCase JSON (`evalSetResultId`, `evalSetResultName`, `evalSetId`, `evalCaseResults`, `creationTimestamp` in seconds). It reads files with camelCase or snake_case keys, including legacy double-encoded JSON strings.

`LocalEvalSetsManager` implements the `EvalSetsManager` interface and `LocalEvalSetResultsManager` implements the `EvalSetResultsManager` interface. Each interface method can return its value directly or as a promise, so callers `await` every call. The development server (`AdkApiServer`) accepts any implementation through its `evalSetsManager` and `evalSetResultsManager` options, and uses the local managers when you do not set them.

### Configuring eval storage (`gs://`, `file://`, and `ADK_EVAL_STORAGE_URI`)

`adk web`, `adk api_server`, `adk eval`, and `adk eval_set` accept `--eval-storage-uri, --eval_storage_uri <string>` and fall back to the `ADK_EVAL_STORAGE_URI` environment variable when the flag is omitted or blank. Supported URIs are `gs://<bucket name>` (when the URI has a path such as `gs://my-bucket/some/path`, only the bucket is used) and local absolute `file://<path>` URIs (`file:///abs/path` or `file://localhost/abs/path`, creating the target directory if missing and rejecting non-local hosts, UNC `//` paths, credentials, ports, query strings, fragments, raw or `%5C`-encoded backslashes, and control characters with `InputValidationError`). Without `--eval_storage_uri` or `ADK_EVAL_STORAGE_URI`, the commands store eval data under the agents directory (`LocalEvalSetsManager` and `LocalEvalSetResultsManager`).

```bash
adk eval path/to/agents/my_app my_eval_set:case_1,case_2
adk eval path/to/agents/my_app my_eval_set --eval_storage_uri file:///tmp/adk-evals

export GOOGLE_CLOUD_PROJECT=my-project
adk web --eval_storage_uri gs://my-bucket path/to/agents
adk eval path/to/agents/my_app my_eval_set:case_1,case_2 --eval_storage_uri gs://my-bucket
```

`adk eval` loads the target file or directory entry (`app`, `agent`, or `index` across `.js`, `.ts`, `.mjs`, `.cjs`, `.mts`, and `.cts`) through `AgentFile` — honoring `--compile [boolean]`, `--bundle [boolean]`, and `--file-type, --file_type <cjs|esm>` — and reads any exported `resetData` hook via `agentFile.getResetFunc()`. It accepts either existing eval set file paths or eval set IDs (mixing file paths and IDs in one invocation is rejected). Existing regular files take precedence over eval set IDs with the same name in the working directory; otherwise each eval set ID is read from the configured local, `file://`, or `gs://` storage and the command fails when an ID is not there. It saves the results to the configured eval results manager in both cases, and `--print_detailed_results` (`--print-detailed-results`) writes per-case details with `prettyPrintEvalResult` after the `Eval Run Summary`.

The bucket uses this layout:

| Data            | Blob name                                                            |
| :-------------- | :------------------------------------------------------------------- |
| Eval set        | `<appName>/evals/eval_sets/<evalSetId>.evalset.json`                 |
| Eval set result | `<appName>/evals/eval_history/<evalSetResultId>.evalset_result.json` |

`getEvalSetsManager({evalStorageUri, agentsDir, storageOptions}: GetEvalSetsManagerOptions)` returns an `EvalSetsManager` for `gs://`, local `file://`, `ADK_EVAL_STORAGE_URI`, or `agentsDir`, delegating `gs://` URIs to `createGcsEvalManagersFromUri(evalStorageUri, storageOptions?)`. `createGcsEvalManagersFromUri` builds a `GcsEvalSetsManager` and a `GcsEvalSetResultsManager` (`GcsEvalManagers`), taking the project from `storageOptions.projectId` or `GOOGLE_CLOUD_PROJECT` and throwing `InputValidationError` without repeating the raw URI when the URI is invalid, no project is set, or the bucket does not exist.

```ts
import {createGcsEvalManagersFromUri} from '@google/adk';

const {evalSetsManager, evalSetResultsManager} =
  await createGcsEvalManagersFromUri('gs://my-bucket');
const evalSetIds = await evalSetsManager.listEvalSets('my_app');
const resultIds = await evalSetResultsManager.listEvalSetResults('my_app');
```

The GCS managers implement the same interfaces as the local managers, with async methods. They validate app names and IDs before they call the storage service, and they map a storage 404 response on a list call to `NotFoundError`. They need the optional peer dependency `@google-cloud/storage`. If it is not installed, the first call fails with an error that names the install command, `npm install @google-cloud/storage`.

`closeRunners(runners)` invokes `runner.close()` concurrently across all provided `Runner` instances and waits up to `RUNNER_CLEANUP_TIMEOUT_MS` (`30000` ms), logging a warning if any runner close task does not complete in time.

## Configuration options

### loadDotenvForAgent and walkToRootUntilFound

| Parameter           | Type     | Default  | Description                                                                                    |
| :------------------ | :------- | :------- | :--------------------------------------------------------------------------------------------- |
| `agentName`         | `string` | required | The agent name. A directory or file path is accepted only when `agentParentFolder` is omitted. |
| `agentParentFolder` | `string` | optional | The parent directory used to resolve `agentName`.                                              |
| `filename`          | `string` | `'.env'` | The file name to search for while walking up to the root.                                      |

### LogToTmpFolderOptions

| Option             | Type       | Default                | Description                                                                                  |
| :----------------- | :--------- | :--------------------- | :------------------------------------------------------------------------------------------- |
| `level`            | `LogLevel` | `LogLevel.INFO`        | Minimum `LogLevel` written to the file.                                                      |
| `subFolder`        | `string`   | `'agents_log'`         | Subfolder created inside `os.tmpdir()` (falls back to `<subFolder>_<uid>` if unsafe).        |
| `logFilePrefix`    | `string`   | `'agent'`              | Filename prefix for `<prefix>.<logFileTimestamp>.log` and `<prefix>.latest.log`.             |
| `logFileTimestamp` | `string`   | `YYYYMMDD_HHMMSS_<pid>` | Timestamp segment in the generated log filename.                                             |

### RunEvalsOptions

| Option                 | Type                                                       | Default                   | Description                                                                                                                      |
| :--------------------- | :--------------------------------------------------------- | :------------------------ | :------------------------------------------------------------------------------------------------------------------------------- |
| `evalCasesByEvalSetId` | `Record<string, Array<EvalEntry \| EvalCase> \| string[]>` | required                  | Map from evalset identifier or file path to the `EvalCase` or `EvalEntry` cases to run, or to case IDs to select from that file. |
| `rootAgent`            | `BaseAgent`                                                | required                  | The root agent under evaluation.                                                                                                 |
| `resetFunc`            | `() => void \| Promise<void>`                              | `undefined`               | Optional hook invoked before each `EvalEntry`.                                                                                   |
| `evalMetrics`          | `EvalMetric[]`                                             | `DEFAULT_CRITERIA`        | Metrics and thresholds (`tool_trajectory_avg_score: 1.0`, `response_match_score: 0.8`).                                          |
| `printDetailedResults` | `boolean`                                                  | `false`                   | When `true`, prints per-case metric scores to stdout.                                                                            |
| `sessionService`       | `BaseSessionService`                                       | `InMemorySessionService`  | Session service used to store the `___eval___session___` runs.                                                                   |
| `artifactService`      | `BaseArtifactService`                                      | `InMemoryArtifactService` | Artifact service passed to the evaluation `Runner`.                                                                              |

### `RecordingsPluginOptions` and `ReplayPluginOptions`

| Option          | Type     | Default            | Description                                                                                                          |
| :-------------- | :------- | :----------------- | :------------------------------------------------------------------------------------------------------------------- |
| `name` (record) | `string` | `'adk_recordings'` | Plugin instance name registered on the `Runner`.                                                                     |
| `name` (replay) | `string` | `'adk_replay'`     | Plugin instance name in config-driven mode (the `@deprecated` legacy positional constructor uses `'replay-plugin'`). |

### `_adk_recordings_config` and `_adk_replay_config` session state

| Key                                       | Type              | Default  | Description                                                                                                     |
| :---------------------------------------- | :---------------- | :------- | :-------------------------------------------------------------------------------------------------------------- |
| `dir`                                     | `string`          | required | Directory holding `generated-recordings.yaml` or `generated-recordings-sse.yaml`. Must not carry control chars. |
| `user_message_index` (`userMessageIndex`) | `number`          | required | Zero-based non-negative integer index of the user turn to record or replay.                                     |
| `streaming_mode` (`streamingMode`)        | `'none' \| 'sse'` | `'none'` | Selects `generated-recordings.yaml` (`'none'`) or `generated-recordings-sse.yaml` (`'sse'`).                    |
| `_adk_replay_recordings`                  | `Recordings`      | output   | Attached onto `_adk_replay_config` in session state by `ReplayPlugin.beforeRunCallback`.                        |

## Advanced applications

### Filtering eval cases from CLI arguments

`parseAndGetEvalsToRun(evalsToRunInfo)` splits CLI specifications of the form `'path/to/set.evalset.json:case_1,case_2'` or `'eval_set_id:case_1,case_2'` into a map from file path or eval set ID to trimmed case IDs, ignoring empty and whitespace-only entries in the comma-separated list. An entry without a colon maps to an empty array `[]`, indicating that all cases in the eval set should run.

```ts
import {parseAndGetEvalsToRun} from '@google/adk';

const mapping = parseAndGetEvalsToRun([
  'weather:sunny_day,rainy_day',
  'billing.evalset.json',
]);
// {
//   weather: ['sunny_day', 'rainy_day'],
//   'billing.evalset.json': [],
// }
```

### Identifying retrieval tools in custom graph renderers

`BaseRetrievalTool` instances carry a cross-bundle symbol brand checked by `isBaseRetrievalTool(obj)`. The development server's agent graph renderer uses `isBaseRetrievalTool` to label retrieval tools with `🔎` and draw them with a `'cylinder'` shape instead of the `'box'` shape used for regular function tools.

## Limitations

- `createEmptyState` only inspects `LlmAgent` instances whose `instruction` is a static `string`. Placeholders inside an `InstructionProvider` function are not extracted statically.
- `loadDotenvForAgent`, `logToTmpFolder`, `setupAdkLogger`, `runEvals`, the GCS eval managers, and the server authentication primitives (`bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `toA2aUserBuilder`, `isUserAuthorizedForTarget`) use Node.js modules (`node:crypto`, `node:fs`, `node:http`, `node:os`, `node:path`) and are exported from the Node `@google/adk` entrypoint (and `@google/adk/a2a` / `@google/adk-devtools` for server auth), not the browser bundle.
- `getAgentGraph(rootAgent, highlightsPairs, true)` requires the Graphviz `dot` binary to be installed on `PATH` when rendering a PNG buffer.
- `ReplayPlugin.beforeModelCallback` supports single substantive non-partial `llmResponses` entries (merging unset `usageMetadata`, `cacheMetadata`, `groundingMetadata`, `citationMetadata`, `avgLogprobs`, `logprobsResult`, and `finishReason` from trailing content-less non-partial chunks, including trailing non-`STOP` stream-close chunks emitted after a content chunk) and throws `ReplayConfigError` when `llmResponses` contains multiple substantive non-partial responses, which require model-level streaming replay.
- `PluginManager` wraps exceptions thrown by plugin callbacks in `Error(..., {cause})`. When running through `Runner` and `LlmAgent`, errors from `beforeRunCallback` and `PluginManager`/request-processor `beforeToolCallback` calls propagate wrapped with `{cause}`, whereas errors thrown during `LlmAgent`'s model/postprocess step (such as `beforeModelCallback` or turn-time `beforeToolCallback` mismatches) are caught by `LlmAgent` and emitted as an event with `errorCode: 'UNKNOWN_ERROR'` (without invoking `onModelErrorCallback`, which handles model-call errors only).

## Related samples

- [samples/cli/](../../../samples/cli/README.md) - Demonstrates `createEmptyState`, `convertSessionToEvalInvocations`, `parseAndGetEvalsToRun`, `runEvals`, `getEvalSetsManager`, `ConversationScenario`, `LocalEvalSetsManager`, `ServiceRegistry`, `RecordingsPlugin`, and `ReplayPlugin` offline with a deterministic agent.

## Related guides

- [A2A (Agent-to-Agent)](../a2a/index.md) - `toA2a`, `AdkRequestAuthenticator`, `AuthenticatedCaller`, `bearerTokenAuthenticator`, `googleIdTokenAuthenticator`, `googleIapAuthenticator`, `toA2aUserBuilder`, and unified HTTP + A2A authentication.
- [Sessions](../sessions/index.md) - `Session`, `State`, and `InMemorySessionService` used during evaluation runs.
- [BaseRetrievalTool](../tools/retrieval/base_retrieval_tool/index.md) - The retrieval tool base class identified by `isBaseRetrievalTool`.
