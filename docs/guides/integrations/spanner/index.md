# Spanner toolset (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`)

`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, and `getSpannerClient` in `@google/adk-integrations` equip an ADK `LlmAgent` with first-party tools for inspecting Cloud Spanner database schemas and running read-only SQL queries.

## Introduction

The Spanner integration provides six built-in tools wrapped in `GoogleTool`:

- `list_table_names` (`listTableNames`): lists committed tables in a database schema. Supports both GoogleSQL (`INFORMATION_SCHEMA.TABLES` with `SPANNER_STATE = 'COMMITTED'`, default `named_schema` `''`) and PostgreSQL (`information_schema.tables` with `spanner_state = 'COMMITTED'`, default `named_schema` `'public'`).
- `get_table_schema` (`getTableSchema`): retrieves column definitions, `KEY_COLUMN_USAGE` constraint arrays, and table metadata for a GoogleSQL table as `{status: 'SUCCESS', results: {schema, metadata}}`.
- `list_table_indexes` (`listTableIndexes`): retrieves index metadata for a GoogleSQL table.
- `list_table_index_columns` (`listTableIndexColumns`): retrieves index column metadata for each index of a GoogleSQL table.
- `list_named_schemas` (`listNamedSchemas`): lists user-defined named schemas in a GoogleSQL database.
- `execute_sql` (`executeSpannerSql`): executes a read-only SQL query and returns `{status: 'SUCCESS', rows}` with up to `maxExecutedQueryResultRows` positional rows (default `50`), setting `result_is_likely_truncated: true` when `maxExecutedQueryResultRows` rows are returned. Included only when `SpannerCapabilities.DATA_READ` is enabled.

`SpannerCredentialsConfig` extends `BaseGoogleCredentialsConfig` with `SPANNER_TOKEN_CACHE_KEY` (`internalStateKey('spanner_token_cache')`, `'__adk_internal_spanner_token_cache'`) and defaults `scopes` to `SPANNER_DEFAULT_SCOPE` (`['https://www.googleapis.com/auth/spanner.admin', 'https://www.googleapis.com/auth/spanner.data']`).

`SpannerToolSettings` configures `capabilities` (defaulting to `[SpannerCapabilities.DATA_READ]`) and `maxExecutedQueryResultRows` (defaulting to `50`).

## Installation and environment setup

Install `@google/adk-integrations` along with `@google/adk` and the optional `@google-cloud/spanner` peer dependency:

```bash
npm install @google/adk @google/adk-integrations @google-cloud/spanner
```

## Get started

### Equipping an agent with `SpannerToolset`

Create a `SpannerCredentialsConfig`, optionally configure `SpannerToolSettings`, and pass a `SpannerToolset` to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {
  SpannerCapabilities,
  SpannerCredentialsConfig,
  SpannerToolSettings,
  SpannerToolset,
} from '@google/adk-integrations';

const credentialsConfig = new SpannerCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'demo-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'demo-client-secret',
});

const spannerToolSettings = new SpannerToolSettings({
  capabilities: [SpannerCapabilities.DATA_READ],
  maxExecutedQueryResultRows: 50,
});

export const spannerToolset = new SpannerToolset({
  credentialsConfig,
  spannerToolSettings,
});

export const rootAgent = new LlmAgent({
  name: 'spannerAnalyst',
  model: 'gemini-flash-latest',
  instruction:
    'Inspect Cloud Spanner schemas and run read-only SQL queries to answer user questions.',
  tools: [spannerToolset],
});
```

## Configuration options

### `SpannerCredentialsConfigOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `credentials` | `GoogleCredentials` | `undefined` | Pre-existing credentials (`GoogleOAuthCredentials` or `GoogleAuthClient`, such as a `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` client). Mutually exclusive with `externalAccessTokenKey`, `clientId`, `clientSecret`, and non-empty `scopes`. |
| `externalAccessTokenKey` | `string` | `undefined` | Key in `toolContext.state` holding an external OAuth2 access token. Mutually exclusive with `credentials`, `clientId`, `clientSecret`, and non-empty `scopes`. Applications accepting untrusted `stateDelta` or initial session state must populate this key server-side rather than from caller input. |
| `clientId` | `string` | `undefined` | OAuth2 client ID for interactive user authorization. Required with `clientSecret` when `credentials` and `externalAccessTokenKey` are omitted. |
| `clientSecret` | `string` | `undefined` | OAuth2 client secret for interactive user authorization. |
| `scopes` | `readonly string[]` | `SPANNER_DEFAULT_SCOPE` | OAuth2 scopes requested during authorization. Defaults to `['https://www.googleapis.com/auth/spanner.admin', 'https://www.googleapis.com/auth/spanner.data']` when omitted or empty (including when `credentials` carries an empty `scopes` array). |
| `tokenCacheKey` | `string` | `SPANNER_TOKEN_CACHE_KEY` | Session state key used to cache serialized OAuth2 credentials (`internalStateKey('spanner_token_cache')`, `'__adk_internal_spanner_token_cache'`, by default; `client_secret` is omitted from cached state). Requires an ADK-internal state key (`internalStateKey(...)`, `user:__adk_internal_...`, or `temp:__adk_internal_...`) and rejects `app:`-prefixed keys, non-internal keys, empty/whitespace strings, and reserved prototype keys (`'__proto__'`, `'constructor'`, `'prototype'`). |

### `SpannerToolSettingsOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `capabilities` | `readonly SpannerCapabilities[]` | `[SpannerCapabilities.DATA_READ]` | Capabilities controlling which tool groups are exposed. Omitting `SpannerCapabilities.DATA_READ` excludes `execute_sql`. Defensively copied on construction. |
| `maxExecutedQueryResultRows` | `number` | `50` | Maximum number of rows returned by `execute_sql`. Must be a positive integer (`RangeError` otherwise). |

### `SpannerToolsetOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `toolFilter` | `ToolPredicate \| readonly string[]` | `undefined` | Selects which enabled tools to expose. Following `BaseToolset` semantics, omitting `toolFilter` or passing an empty array `[]` exposes all enabled tools. Unknown tool names are skipped. |
| `toolNamePrefix` | `string` | `'spanner'` (`DEFAULT_SPANNER_TOOL_NAME_PREFIX`) | Prefix prepended as `${toolNamePrefix}_<toolName>` when `getToolsWithPrefix()` is called (used by `LlmAgent` and `SkillToolset`). Pass `''` to disable prefixing. |
| `credentialsConfig` | `SpannerCredentialsConfig` | `undefined` | Credentials configuration shared across all tools in the toolset. |
| `spannerToolSettings` | `SpannerToolSettings \| SpannerToolSettingsOptions` | `new SpannerToolSettings()` | Tool settings shared across all tools in the toolset. |

### `GetSpannerClientOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `projectId` | `string` | `process.env['GOOGLE_CLOUD_PROJECT']` | Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted or empty. |
| `credentials` | `GoogleCredentials` | `undefined` | Credentials passed to `@google-cloud/spanner`. `GoogleAuthClient` instances are wrapped in a prototype-preserving `Proxy` normalizing `getRequestHeaders()` and nested `getClient()` results to `Headers`; bearer-token `GoogleOAuthCredentials` are wrapped with `{getRequestHeaders, getAccessToken}`. Uses Application Default Credentials when omitted. |
| `userAgent` | `string \| Array<string \| undefined \| null>` | `SPANNER_USER_AGENT` | Optional custom user-agent string(s) appended to `SPANNER_USER_AGENT` (`adk-spanner-tool google-adk/<version>`). |
| `disableBuiltInMetrics` | `boolean` | `true` | Disables `@google-cloud/spanner`'s built-in Cloud Monitoring metrics exporter by default. |

### Helper functions and type guards

- `getSpannerClient(options?)`: constructs a `SpannerClient` wrapping the lazily imported `@google-cloud/spanner` SDK.
- `getExecuteSpannerSqlDescription(settings?)`: returns the model-facing description for `execute_sql`, interpolating `maxExecutedQueryResultRows` with singular/plural agreement.
- `resolveMaxExecutedQueryResultRows(value?)`: validates a positive integer row limit or returns `50`.
- `isSpannerClient`, `isSpannerCredentialsConfig`, `isSpannerToolSettings`, and `isSpannerToolset`: symbol-based type guards.

## How it works

1. **Prefixing (`getTools()` vs `getToolsWithPrefix()`)**: `toolset.getTools()` returns unprefixed `GoogleTool` names (`list_table_names`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, `get_table_schema`, and `execute_sql`). `LlmAgent` and `SkillToolset` call `getToolsWithPrefix()`, resolving `spanner_list_table_names`, `spanner_execute_sql`, and sibling `spanner_*` names without mutating `getTools()`.
2. **Key casing**: TypeScript APIs, classes, and client options (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `getSpannerClient`, `GetSpannerClientOptions`, `SpannerDatabaseTarget`) use `camelCase`. Model-facing tool parameters and response payloads (`project_id`, `instance_id`, `database_id`, `table_name`, `table_id`, `named_schema`, `query`, `error_details`, `result_is_likely_truncated`) use `snake_case` to match `@google/adk` built-in tools.
3. **Resource cleanup**: `SpannerClient.withDatabase` and `withSnapshot` release snapshots, database handles, and SDK clients in `finally` blocks, logging close failures at `warn` level without masking results or errors.
4. **PostgreSQL dialect handling**: `list_table_names` supports both GoogleSQL and PostgreSQL via `INFORMATION_SCHEMA.TABLES`. `get_table_schema`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, and `execute_sql` return `{status: 'ERROR', error_details: 'PostgreSQL dialect is not supported.'}` on PostgreSQL databases.
5. **Non-JSON inspection and numeric safety**: `@google-cloud/spanner` `Int`, `Float`, `Float32`, and `Struct` wrappers are unwrapped in query results; `Int` values outside `Number.isSafeInteger` remain strings so 64-bit integers do not lose precision. Values containing `BigInt` or circular references fall back to `node:util` `inspect` serialization.
6. **`AbortSignal` propagation**: All six tools inspect `toolContext?.abortSignal` (or `args.toolContext?.abortSignal`), check for cancellation before SDK import, during dialect resolution, before snapshot acquisition, and mid-stream (destroying active streams), and rethrow cancellation errors so `GoogleTool` propagates invocation aborts instead of converting them into `{status: 'ERROR', error_details}`.

## Related guides

- [Spanner Sample](../../../../samples/integrations/spanner/README.md) - Runnable sample demonstrating `SpannerToolset`, `SpannerCredentialsConfig`, and `SpannerToolSettings`.
- [Tools](../../tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
- [Auth](../../auth/index.md) - `AuthConfig`, `AuthCredential`, and OAuth2 credential flows.
