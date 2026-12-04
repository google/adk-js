# Bigtable toolset (`BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`)

`BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`, `getBigtableAdminClient`, and `getBigtableDataClient` in `@google/adk-integrations` equip an ADK `LlmAgent` with first-party tools for inspecting Cloud Bigtable instances and tables and running GoogleSQL queries.

## Introduction

The Bigtable integration provides five built-in tools wrapped in `GoogleTool`:

- `list_instances` (`listBigtableInstances`): lists Cloud Bigtable instances in a Google Cloud project as `{status: 'SUCCESS', results}`, where each entry contains `project_id`, `instance_id`, `display_name`, normalized `state`, normalized `type`, and `labels`. Logs a warning when `failedLocations` is non-empty.
- `get_instance_info` (`getBigtableInstanceInfo`): retrieves normalized metadata for a single Bigtable instance (`project_id`, `instance_id`, `display_name`, `state`, `type`, and `labels`).
- `list_tables` (`listBigtableTables`): lists tables in a Bigtable instance as `{status: 'SUCCESS', results}`, where each entry contains `project_id`, `instance_id`, `table_id`, and `table_name`.
- `get_table_info` (`getBigtableTableInfo`): retrieves table metadata and column family names as `{status: 'SUCCESS', results: {project_id, instance_id, table_id, column_families}}`.
- `execute_sql` (`executeBigtableSql`): executes a GoogleSQL query against a Bigtable instance and returns `{status: 'SUCCESS', rows}` with up to `maxQueryResultRows` row objects (default `50`), setting `result_is_likely_truncated: true` when more than `maxQueryResultRows` rows are produced.

`BigtableCredentialsConfig` extends `BaseGoogleCredentialsConfig` with `BIGTABLE_TOKEN_CACHE_KEY` (`internalStateKey('bigtable_token_cache')`, `'__adk_internal_bigtable_token_cache'`) and defaults `scopes` to `BIGTABLE_DEFAULT_SCOPE` (`['https://www.googleapis.com/auth/bigtable.admin', 'https://www.googleapis.com/auth/bigtable.data']`).

`BigtableToolSettings` configures `maxQueryResultRows` (defaulting to `50`).

## Installation and environment setup

Install `@google/adk-integrations` along with `@google/adk` and the optional `@google-cloud/bigtable` peer dependency:

```bash
npm install @google/adk @google/adk-integrations @google-cloud/bigtable
```

## Get started

### Equipping an agent with `BigtableToolset`

Create a `BigtableCredentialsConfig`, optionally configure `BigtableToolSettings`, and pass a `BigtableToolset` to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {
  BigtableCredentialsConfig,
  BigtableToolSettings,
  BigtableToolset,
} from '@google/adk-integrations';

const credentialsConfig = new BigtableCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'demo-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'demo-client-secret',
});

const bigtableToolSettings = new BigtableToolSettings({
  maxQueryResultRows: 50,
});

export const bigtableToolset = new BigtableToolset({
  credentialsConfig,
  bigtableToolSettings,
});

export const rootAgent = new LlmAgent({
  name: 'bigtableAnalyst',
  model: 'gemini-flash-latest',
  instruction:
    'Inspect Cloud Bigtable instances and tables and run GoogleSQL queries to answer user questions.',
  tools: [bigtableToolset],
});
```

## Configuration options

### `BigtableCredentialsConfigOptions`

| Option                   | Type                | Default                    | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| :----------------------- | :------------------ | :------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials`            | `GoogleCredentials` | `undefined`                | Pre-existing credentials (`GoogleOAuthCredentials` or `GoogleAuthClient`, such as a `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` client). Mutually exclusive with `externalAccessTokenKey`, `clientId`, `clientSecret`, and non-empty `scopes`.                                                                                                                                                                                                                                  |
| `externalAccessTokenKey` | `string`            | `undefined`                | Key in `toolContext.state` holding an external OAuth2 access token. Mutually exclusive with `credentials`, `clientId`, `clientSecret`, and non-empty `scopes`.                                                                                                                                                                                                                                                                                                                                   |
| `clientId`               | `string`            | `undefined`                | OAuth2 client ID for interactive user authorization. Required with `clientSecret` when `credentials` and `externalAccessTokenKey` are omitted.                                                                                                                                                                                                                                                                                                                                                   |
| `clientSecret`           | `string`            | `undefined`                | OAuth2 client secret for interactive user authorization.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `scopes`                 | `readonly string[]` | `BIGTABLE_DEFAULT_SCOPE`   | OAuth2 scopes requested during authorization. Defaults to `['https://www.googleapis.com/auth/bigtable.admin', 'https://www.googleapis.com/auth/bigtable.data']` when omitted or empty (including when `credentials` carries an empty `scopes` array).                                                                                                                                                                                                                                            |
| `tokenCacheKey`          | `string`            | `BIGTABLE_TOKEN_CACHE_KEY` | Session state key used to cache serialized OAuth2 credentials (`internalStateKey('bigtable_token_cache')`, `'__adk_internal_bigtable_token_cache'`, by default; `client_secret` is omitted from cached state). Requires an ADK-internal state key (`internalStateKey(...)`, `user:__adk_internal_...`, or `temp:__adk_internal_...`) and rejects `app:`-prefixed keys, non-internal keys, empty/whitespace strings, and reserved prototype keys (`'__proto__'`, `'constructor'`, `'prototype'`). |

### `BigtableToolSettingsOptions`

| Option               | Type     | Default                                                  | Description                                                                                            |
| :------------------- | :------- | :------------------------------------------------------- | :----------------------------------------------------------------------------------------------------- |
| `maxQueryResultRows` | `number` | `50` (`DEFAULT_BIGTABLE_MAX_EXECUTED_QUERY_RESULT_ROWS`) | Maximum number of rows returned by `execute_sql`. Must be a positive integer (`RangeError` otherwise). |

### `BigtableToolsetOptions`

| Option                 | Type                                                  | Default                                            | Description                                                                                                                                                                    |
| :--------------------- | :---------------------------------------------------- | :------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolFilter`           | `ToolPredicate \| readonly string[]`                  | `undefined`                                        | Selects which tools to expose. Following `BaseToolset` semantics, omitting `toolFilter` or passing an empty array `[]` exposes all five tools. Unknown tool names are skipped. |
| `toolNamePrefix`       | `string`                                              | `'bigtable'` (`DEFAULT_BIGTABLE_TOOL_NAME_PREFIX`) | Prefix prepended as `${toolNamePrefix}_<toolName>` when `getToolsWithPrefix()` is called (used by `LlmAgent` and `SkillToolset`). Pass `''` to disable prefixing.              |
| `credentialsConfig`    | `BigtableCredentialsConfig`                           | `undefined`                                        | Credentials configuration shared across all tools in the toolset.                                                                                                              |
| `bigtableToolSettings` | `BigtableToolSettings \| BigtableToolSettingsOptions` | `new BigtableToolSettings()`                       | Tool settings shared across all tools in the toolset.                                                                                                                          |

### `GetBigtableClientOptions`

| Option           | Type                                           | Default                               | Description                                                                                                                                                                                                                                                                                                                                                  |
| :--------------- | :--------------------------------------------- | :------------------------------------ | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`      | `string`                                       | `process.env['GOOGLE_CLOUD_PROJECT']` | Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted or empty.                                                                                                                                                                                                                                                                         |
| `credentials`    | `GoogleCredentials`                            | `undefined`                           | Credentials passed to `@google-cloud/bigtable`. `GoogleAuthClient` instances are wrapped in a prototype-preserving `Proxy` normalizing `getRequestHeaders()` and nested `getClient()` results to `Headers`; bearer-token `GoogleOAuthCredentials` are wrapped with `{getRequestHeaders, getAccessToken}`. Uses Application Default Credentials when omitted. |
| `userAgent`      | `string \| Array<string \| undefined \| null>` | `BIGTABLE_USER_AGENT`                 | Optional custom user-agent string(s) appended to `BIGTABLE_USER_AGENT` (`adk-bigtable-tool google-adk/<version>`).                                                                                                                                                                                                                                           |
| `metricsEnabled` | `boolean`                                      | `false`                               | Enables or disables `@google-cloud/bigtable`'s client-side Cloud Monitoring metrics exporter. Disabled by default to avoid background metric timers on per-call clients.                                                                                                                                                                                     |

### Helper functions and type guards

- `getBigtableAdminClient(options?)`: constructs a `BigtableAdminClient` wrapping the lazily imported `@google-cloud/bigtable` SDK for instance and table metadata calls.
- `getBigtableDataClient(options?)`: constructs a `BigtableDataClient` wrapping `@google-cloud/bigtable` for GoogleSQL query execution via `Instance.prepareStatement()` and `Instance.createExecuteQueryStream()`.
- `getExecuteBigtableSqlDescription(settings?)`: returns the model-facing description for `execute_sql`, interpolating `maxQueryResultRows` with singular/plural agreement.
- `resolveBigtableMaxQueryResultRows(value?)`: validates a positive integer row limit or returns `50`.
- `isBigtableAdminClient`, `isBigtableDataClient`, `isBigtableCredentialsConfig`, `isBigtableToolSettings`, and `isBigtableToolset`: symbol-based type guards.

## How it works

1. **Prefixing (`getTools()` vs `getToolsWithPrefix()`)**: `toolset.getTools()` returns unprefixed `GoogleTool` names (`list_instances`, `get_instance_info`, `list_tables`, `get_table_info`, and `execute_sql`). `LlmAgent` and `SkillToolset` call `getToolsWithPrefix()`, resolving `bigtable_list_instances`, `bigtable_execute_sql`, and sibling `bigtable_*` names without mutating `getTools()`.
2. **Key casing**: TypeScript APIs, classes, and client options (`BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`, `getBigtableAdminClient`, `getBigtableDataClient`, `GetBigtableClientOptions`) use `camelCase`. Model-facing tool parameters and response payloads (`project_id`, `instance_id`, `table_id`, `display_name`, `table_name`, `column_families`, `query`, `error_details`, `result_is_likely_truncated`) use `snake_case` to match `@google/adk` built-in tools.
3. **Resource cleanup**: Metadata tools close `BigtableAdminClient` in `finally` (logging close failures at `warn` level), and `executeBigtableSql` stops active query streams early when the row cap is exceeded and closes `BigtableDataClient` in `finally` (logging close failures at `error` level) without discarding results.
4. **Value normalization and non-JSON serialization**: `QueryResultRow`, nested `Struct`, and `EncodedKeyMap` values are unwrapped into plain objects using `Object.defineProperty`. `bigint` (`INT64`) values normalize to JS numbers within `[Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]` or decimal strings outside safe range, and `Buffer`/`Uint8Array` (`BYTES`) values encode to base64 strings. Any remaining non-JSON-serializable field value (such as circular references) falls back to `node:util` `inspect` serialization.
5. **`AbortSignal` propagation**: All five tools inspect `toolContext?.abortSignal` (or `args.toolContext?.abortSignal`), check for cancellation before SDK import, around admin and `prepareStatement` RPCs, and mid-stream (destroying active streams), and rethrow cancellation errors so `GoogleTool` propagates invocation aborts instead of converting them into `{status: 'ERROR', error_details}`.

## Related guides

- [Bigtable Sample](../../../../samples/integrations/bigtable/README.md) - Runnable sample demonstrating `BigtableToolset`, `BigtableCredentialsConfig`, and `BigtableToolSettings`.
- [Tools](../../tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
- [Auth](../../auth/index.md) - `AuthConfig`, `AuthCredential`, and OAuth2 credential flows.
