# CLI and Evaluation Utilities Sample (`createEmptyState`, `convertSessionToEvalInvocations`, `runEvals`, `RecordingsPlugin`, and `ReplayPlugin`)

This sample demonstrates how the CLI evaluation utilities prepare state placeholders from an agent tree, convert a recorded `Session` into an evaluation dataset, run trajectory and response-match evaluations offline, and record and replay LLM and tool interactions with `RecordingsPlugin` and `ReplayPlugin`.

## Overview

`OrderSupportAgent` is a deterministic `BaseAgent` subclass that calls no model. It holds a child `LlmAgent` whose instruction references `{department}` and `{locale}` placeholders. On each turn:

- A query containing `'order'` emits a `lookup_order` `functionCall` event, its `functionResponse` event, and the final text `'Order ORD-100 has shipped.'`.
- Any other query replies with the active `locale` from `ctx.session.state`.

The `main()` driver calls `createEmptyState(rootAgent, {locale: 'en-GB'})` to populate `{department: '', locale: 'en-GB'}`, also inspects a `Workflow` graph via `createEmptyState(triageWorkflow, {priorityLevel: 'high'})` to populate `{ticketId: '', priorityLevel: 'high'}`, lists supported evaluation metric descriptors with `getRegisteredEvalMetrics()`, runs two turns through `InMemoryRunner`, converts the stored session into `EvalInvocation` records with `convertSessionToEvalInvocations`, wraps them in an `EvalCase`, parses evalset file path and ID selectors with `parseAndGetEvalsToRun`, scores the agent against that `EvalCase` with `runEvals(...)`, exercises `LocalEvalSetsManager` case CRUD (`createEvalSet`, `addEvalCase`, `getEvalCase`, `updateEvalCase`, `deleteEvalCase`), resolves a `file://` eval store via `getEvalSetsManager` to store a `ConversationScenario` eval case, persists and reloads the `EvalSetResult` with `LocalEvalSetResultsManager`, records one scripted LLM + tool turn to `generated-recordings.yaml` with `RecordingsPlugin` (`_adk_recordings_config`) and replays it offline without invoking the live model via `ReplayPlugin` (`_adk_replay_config`), and cleans up all runners with `closeRunners`.

## Sample Inputs

- `Check my order status`

  _Emits a `lookup_order` tool call and responds with `Order ORD-100 has shipped.`._

- `Thank you`

  _Responds with `[en-GB] Received: Thank you`._

## Running the Sample

The sample needs nothing beyond the workspace build: no API key and no external service.

Run the self-contained script directly to see state initialization, session-to-eval conversion, and evaluation scores:

```bash
npx tsx samples/cli/agent.ts
```

Or run the exported `rootAgent` interactively through the ADK CLI after building the workspace (persisting sessions and artifacts under `.adk/` when writable; pass `--session_service_uri memory://` and `--artifact_service_uri memory://` to keep runs in memory):

```bash
npm run build
npm run sample -- samples/cli/agent.ts
```

To use the browser UI instead, serve the file with `adk web`:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts
```

To persist sessions locally with SQLite (`SqliteSessionService` when Node's built-in `node:sqlite` is available on Node 22.13+ or 22.5+ with `--experimental-sqlite`, falling back to `DatabaseSessionService` otherwise), pass `--session_service_uri`:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts \
  --session_service_uri sqlite://./sessions.db
```

Add `--reload_agents` to pick up edits to `agent.ts` without a server restart. The server loads the changed agent again on the next request:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts --reload_agents
```

Attach extra plugins globally across every `Runner` created by `adk web` or `adk api_server` using `--extra_plugins` (comma-separated or repeated; relative paths resolve against `agents_dir`, or its parent directory for a single agent file):

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts --extra_plugins @google/adk#LoggingPlugin
```

Once a session exists, you can list detailed app metadata via `GET /list-apps?detailed=true`, upload an artifact via `POST /apps/:appName/users/:userId/sessions/:sessionId/artifacts`, patch its state directly without running the agent via `PATCH /apps/:appName/users/:userId/sessions/:sessionId`, resume a paused resumable invocation via `invocationId`, or ingest its events into the server's memory service via `PATCH /apps/:appName/users/:userId/memory`:

```bash
curl 'http://localhost:8000/list-apps?detailed=true'

curl -X POST http://localhost:8000/apps/agent/users/user-1/sessions/<session-id>/artifacts \
  -H 'Content-Type: application/json' \
  -d '{"filename":"note.txt","artifact":{"text":"hello world"}}'

curl -X PATCH http://localhost:8000/apps/agent/users/user-1/sessions/<session-id> \
  -H 'Content-Type: application/json' \
  -d '{"stateDelta":{"locale":"fr-FR"}}'

curl -X POST http://localhost:8000/run_sse \
  -H 'Content-Type: application/json' \
  -d '{"appName":"agent","userId":"user-1","sessionId":"<session-id>","invocationId":"<invocation-id>"}'

curl -X PATCH http://localhost:8000/apps/agent/users/user-1/memory \
  -H 'Content-Type: application/json' \
  -d '{"sessionId":"<session-id>"}'
```

You can also customize the `adk web` header logo (both flags are required together) and print detailed evaluation invocation tables with `adk eval --print_detailed_results`:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts \
  --logo-text "Support Bot" \
  --logo-image-url "https://example.com/logo.png"

# Skip automatic .env loading when managing environment variables externally
ADK_DISABLE_LOAD_DOTENV=1 node dev/dist/esm/cli_entrypoint.js run samples/cli/agent.ts

node dev/dist/esm/cli_entrypoint.js eval samples/cli/agent.ts <evalset-file> \
  --print_detailed_results
```

When running `adk web` or `adk api_server` behind a reverse proxy or API gateway, pass a root-relative `--url_prefix` (for example, `/adk` or `/api/v1`) so `AdkApiServer` strips the prefix path on incoming HTTP, A2A, and `/run_live` WebSocket requests (supporting both prefix-stripping and prefix-retaining proxies), prefixes generated A2A Agent Card URLs, sets `runtime-config.json` (`backendUrl`), and preserves query strings on prefixed `/` and `/dev-ui` redirects:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts --url_prefix /adk
```

Add `--a2a` to also serve the agent over the Agent2Agent (A2A) protocol below `/a2a/agent` (JSON-RPC at `/a2a/agent/jsonrpc` and REST at `/a2a/agent/rest`). Use `api_server` with `--auth_token` (or the `ADK_AUTH_TOKEN` environment variable) to protect both the HTTP API and `/a2a/*` endpoints with a shared bearer token, or add `--a2a_auth_token` (`ADK_A2A_AUTH_TOKEN`) to set a separate A2A-specific bearer token:

```bash
# Protect both the HTTP API and A2A with one shared bearer token
ADK_AUTH_TOKEN=<token> node dev/dist/esm/cli_entrypoint.js api_server samples/cli/agent.ts --a2a

# Or pass flags directly (using an A2A-specific token to override /a2a/* auth)
node dev/dist/esm/cli_entrypoint.js api_server samples/cli/agent.ts \
  --a2a \
  --auth_token <api-token> \
  --a2a_auth_token <a2a-token>
```

When serving `api_server` on a non-loopback interface such as `--host 0.0.0.0` without `--auth_token` / `ADK_AUTH_TOKEN`, the server logs a startup `SECURITY WARNING`. Add `--enable_dev_routes` to `api_server` if you need debug trace, agent graph, or evaluation routes without running the dev UI. Note that `adk web`'s bundled dev UI does not send bearer tokens, so `adk web --auth_token` is meant for API clients only; to test the dev UI alongside an authenticated A2A surface locally, pass `--a2a_auth_token` on `adk web`:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts --a2a --a2a_auth_token <token>
```

If a sibling `agent.json` sits beside `agent.ts` (or `<agentsDir>/<appName>/agent.json` in directory mode), `AdkApiServer` passes it to `toA2a` and preserves its configured `url` instead of overwriting it with `--host` and `--port`; `toA2a` requires an absolute `url` (such as `http://localhost:8000/a2a/agent/jsonrpc` or `http://localhost:8000/a2a/agent/rest`), and falls back to an auto-generated card when `agent.json` is absent.

To keep eval sets and eval results in a Google Cloud Storage bucket or a local `file://` directory instead of the agents directory, add `--eval_storage_uri` (or set `ADK_EVAL_STORAGE_URI`) on `adk web`, `adk api_server`, `adk eval`, or `adk eval_set`. For `gs://`, the bucket must exist, `GOOGLE_CLOUD_PROJECT` must name its project, and the optional peer `@google-cloud/storage` must be installed:

```bash
npm install @google-cloud/storage
export GOOGLE_CLOUD_PROJECT=<your project>
node dev/dist/esm/cli_entrypoint.js web samples/cli/agent.ts --eval_storage_uri gs://<bucket name>
```

The UI then saves eval sets to `<appName>/evals/eval_sets/` and eval results to `<appName>/evals/eval_history/` in the bucket.

`samples/` is not an npm workspace, so it is type-checked separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [CLI and Evaluation Utilities](../../docs/guides/cli/index.md) - Server authentication (`--auth_token`, `ADK_AUTH_TOKEN`), `--enable_dev_routes`, custom Web UI logo (`--logo-text`, `--logo-image-url`), reverse-proxy `--url_prefix` (`ServerOptions.urlPrefix`), `ADK_DISABLE_LOAD_DOTENV`, session state patching (`PATCH /apps/:appName/users/:userId/sessions/:sessionId`), `invocationId` resume, WebSocket `/run_live` security, `ServiceRegistry` (`isServiceRegistry`, `getServiceRegistry`, `loadServicesModule`, and automatic `services.yaml` / `services.ts` registration), `getEvalSetsManager`, `adk eval_set`, `ConversationScenario`, `loadDotenvForAgent`, `walkToRootUntilFound`, `createEmptyState`, `convertSessionToEvalInvocations`, `setupAdkLogger`, `logToTmpFolder`, `closeRunners`, `getRegisteredEvalMetrics`, `LocalEvalSetsManager`, `LocalEvalSetResultsManager`, `createGcsEvalManagersFromUri`, `runEvals`, `prettyPrintEvalResult`, `RecordingsPlugin`, `ReplayPlugin`, and Cloud Run / GKE / Agent Engine deployments.
