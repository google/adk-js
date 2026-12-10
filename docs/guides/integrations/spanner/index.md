# Spanner toolset (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `executeSpannerQuery`)

`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `getSpannerClient`, and `executeSpannerQuery` in `@google/adk-integrations` equip an ADK `LlmAgent` with first-party tools for inspecting Cloud Spanner database schemas, running read-only SQL queries, performing vector similarity search, and building custom `GoogleTool` instances with template or parameterized SQL.

## Introduction

The Spanner integration provides seven built-in tools wrapped in `GoogleTool`:

- `list_table_names` (`listTableNames`): lists committed tables in a database schema. Supports both GoogleSQL (`INFORMATION_SCHEMA.TABLES` with `SPANNER_STATE = 'COMMITTED'`, default `named_schema` `''`) and PostgreSQL (`information_schema.tables` with `spanner_state = 'COMMITTED'`, default `named_schema` `'public'`).
- `get_table_schema` (`getTableSchema`): retrieves column definitions, `KEY_COLUMN_USAGE` constraint arrays, and table metadata for a GoogleSQL table as `{status: 'SUCCESS', results: {schema, metadata}}`.
- `list_table_indexes` (`listTableIndexes`): retrieves index metadata for a GoogleSQL table.
- `list_table_index_columns` (`listTableIndexColumns`): retrieves index column metadata for each index of a GoogleSQL table.
- `list_named_schemas` (`listNamedSchemas`): lists user-defined named schemas in a GoogleSQL database.
- `execute_sql` (`executeSpannerSql`): executes a read-only SQL query and returns `{status: 'SUCCESS', rows}` with up to `maxExecutedQueryResultRows` positional rows (default `50`), setting `result_is_likely_truncated: true` when `maxExecutedQueryResultRows` rows are returned. Included only when `SpannerCapabilities.DATA_READ` is enabled.
- `similarity_search` (`similaritySearch`): embeds a text `query` and runs exact kNN or approximate ANN vector similarity search on a table column, returning `{status: 'SUCCESS', rows}` with selected columns followed by the `distance` column. Included only when `SpannerCapabilities.DATA_READ` is enabled.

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

### Building custom Spanner tools with `GoogleTool` and `executeSpannerQuery`

Use `executeSpannerQuery` inside a custom `GoogleTool` (`@google/adk`) when you want fixed query templates or bound SQL parameters instead of letting the model author arbitrary SQL via `execute_sql`. Validate any interpolated identifier against an explicit allowlist, and pass `params` and `types` (or protobuf `paramTypes`) for parameterized queries:

```ts
import {GoogleTool} from '@google/adk';
import {
  SpannerCredentialsConfig,
  SpannerToolSettings,
  executeSpannerQuery,
} from '@google/adk-integrations';
import {z} from 'zod';

const credentialsConfig = new SpannerCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'demo-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'demo-client-secret',
});

const spannerToolSettings = new SpannerToolSettings({
  maxExecutedQueryResultRows: 50,
});

const ALLOWED_TABLES = new Set(['Singers', 'Albums', 'Hotels']);
const projectId = process.env['GOOGLE_CLOUD_PROJECT'] ?? 'demo-project-id';
const instanceId = process.env['SPANNER_INSTANCE_ID'] ?? 'demo-instance-id';
const databaseId = process.env['SPANNER_DATABASE_ID'] ?? 'demo-database-id';

export const countRowsInTableTool = new GoogleTool({
  name: 'countRowsInTable',
  description: 'Counts the rows in an allowlisted Spanner table.',
  parameters: z.object({
    tableName: z.string().describe('Allowlisted table name.'),
  }),
  credentialsConfig,
  toolSettings: spannerToolSettings,
  execute: async ({tableName, credentials, settings}, toolContext) => {
    if (!ALLOWED_TABLES.has(tableName)) {
      throw new Error(`Table name '${tableName}' is not allowed.`);
    }
    return executeSpannerQuery(
      {
        project_id: projectId,
        instance_id: instanceId,
        database_id: databaseId,
        query: `SELECT COUNT(*) AS row_count FROM ${tableName}`,
        credentials,
        settings,
      },
      toolContext,
    );
  },
});

export const searchHotelsTool = new GoogleTool({
  name: 'searchHotels',
  description: 'Searches hotels in a city using a parameterized SQL query.',
  parameters: z.object({
    locationName: z.string().describe('City or town name.'),
  }),
  credentialsConfig,
  toolSettings: spannerToolSettings,
  execute: async ({locationName, credentials, settings}, toolContext) =>
    executeSpannerQuery(
      {
        project_id: projectId,
        instance_id: instanceId,
        database_id: databaseId,
        query:
          'SELECT name, rating, description FROM Hotels WHERE location_name = @locationName',
        params: {locationName},
        types: {locationName: 'string'},
        credentials,
        settings,
      },
      toolContext,
    ),
});
```

## Configuration options

### `SpannerCredentialsConfigOptions`

| Option                   | Type                | Default                   | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| :----------------------- | :------------------ | :------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `credentials`            | `GoogleCredentials` | `undefined`               | Pre-existing credentials (`GoogleOAuthCredentials` or `GoogleAuthClient`, such as a `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` client). Mutually exclusive with `externalAccessTokenKey`, `clientId`, `clientSecret`, and non-empty `scopes`.                                                                                                                                                                                                                                |
| `externalAccessTokenKey` | `string`            | `undefined`               | Key in `toolContext.state` holding an external OAuth2 access token. Mutually exclusive with `credentials`, `clientId`, `clientSecret`, and non-empty `scopes`. Applications accepting untrusted `stateDelta` or initial session state must populate this key server-side rather than from caller input.                                                                                                                                                                                        |
| `clientId`               | `string`            | `undefined`               | OAuth2 client ID for interactive user authorization. Required with `clientSecret` when `credentials` and `externalAccessTokenKey` are omitted.                                                                                                                                                                                                                                                                                                                                                 |
| `clientSecret`           | `string`            | `undefined`               | OAuth2 client secret for interactive user authorization.                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `scopes`                 | `readonly string[]` | `SPANNER_DEFAULT_SCOPE`   | OAuth2 scopes requested during authorization. Defaults to `['https://www.googleapis.com/auth/spanner.admin', 'https://www.googleapis.com/auth/spanner.data']` when omitted or empty (including when `credentials` carries an empty `scopes` array).                                                                                                                                                                                                                                            |
| `tokenCacheKey`          | `string`            | `SPANNER_TOKEN_CACHE_KEY` | Session state key used to cache serialized OAuth2 credentials (`internalStateKey('spanner_token_cache')`, `'__adk_internal_spanner_token_cache'`, by default; `client_secret` is omitted from cached state). Requires an ADK-internal state key (`internalStateKey(...)`, `user:__adk_internal_...`, or `temp:__adk_internal_...`) and rejects `app:`-prefixed keys, non-internal keys, empty/whitespace strings, and reserved prototype keys (`'__proto__'`, `'constructor'`, `'prototype'`). |

### `SpannerToolSettingsOptions`

| Option                       | Type                             | Default                           | Description                                                                                                                                                                          |
| :--------------------------- | :------------------------------- | :-------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `capabilities`               | `readonly SpannerCapabilities[]` | `[SpannerCapabilities.DATA_READ]` | Capabilities controlling which tool groups are exposed. Omitting `SpannerCapabilities.DATA_READ` excludes `execute_sql` and `similarity_search`. Defensively copied on construction. |
| `maxExecutedQueryResultRows` | `number`                         | `50`                              | Maximum number of rows returned by `execute_sql`. Must be a positive integer (`RangeError` otherwise).                                                                               |

### `SpannerToolsetOptions`

| Option                | Type                                                | Default                                          | Description                                                                                                                                                                               |
| :-------------------- | :-------------------------------------------------- | :----------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolFilter`          | `ToolPredicate \| readonly string[]`                | `undefined`                                      | Selects which enabled tools to expose. Following `BaseToolset` semantics, omitting `toolFilter` or passing an empty array `[]` exposes all enabled tools. Unknown tool names are skipped. |
| `toolNamePrefix`      | `string`                                            | `'spanner'` (`DEFAULT_SPANNER_TOOL_NAME_PREFIX`) | Prefix prepended as `${toolNamePrefix}_<toolName>` when `getToolsWithPrefix()` is called (used by `LlmAgent` and `SkillToolset`). Pass `''` to disable prefixing.                         |
| `credentialsConfig`   | `SpannerCredentialsConfig`                          | `undefined`                                      | Credentials configuration shared across all tools in the toolset.                                                                                                                         |
| `spannerToolSettings` | `SpannerToolSettings \| SpannerToolSettingsOptions` | `new SpannerToolSettings()`                      | Tool settings shared across all tools in the toolset.                                                                                                                                     |

### `GetSpannerClientOptions`

| Option                  | Type                                           | Default                               | Description                                                                                                                                                                                                                                                                                                                                                 |
| :---------------------- | :--------------------------------------------- | :------------------------------------ | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projectId`             | `string`                                       | `process.env['GOOGLE_CLOUD_PROJECT']` | Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted or empty.                                                                                                                                                                                                                                                                        |
| `credentials`           | `GoogleCredentials`                            | `undefined`                           | Credentials passed to `@google-cloud/spanner`. `GoogleAuthClient` instances are wrapped in a prototype-preserving `Proxy` normalizing `getRequestHeaders()` and nested `getClient()` results to `Headers`; bearer-token `GoogleOAuthCredentials` are wrapped with `{getRequestHeaders, getAccessToken}`. Uses Application Default Credentials when omitted. |
| `userAgent`             | `string \| Array<string \| undefined \| null>` | `SPANNER_USER_AGENT`                  | Optional custom user-agent string(s) appended to `SPANNER_USER_AGENT` (`adk-spanner-tool google-adk/<version>`).                                                                                                                                                                                                                                            |
| `disableBuiltInMetrics` | `boolean`                                      | `true`                                | Disables `@google-cloud/spanner`'s built-in Cloud Monitoring metrics exporter by default.                                                                                                                                                                                                                                                                   |

### `SimilaritySearchArgs`, `SimilaritySearchEmbeddingOptions`, and `SimilaritySearchOptions`

`similaritySearch` accepts `SimilaritySearchArgs` (and validates model-provided inputs against `similaritySearchParameters` plus SQL-identifier and `additional_filter` allowlist rules). Calls through `GoogleTool` require JSON integers for `output_dimensionality`, `top_k`, and `num_leaves_to_search` (emitting `Type.INTEGER` schemas), while direct JavaScript calls to `similaritySearch` also accept base-10 integer strings:

| Option                                                                    | Type                                        | Default                     | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| :------------------------------------------------------------------------ | :------------------------------------------ | :-------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `embedding_options.vertex_ai_embedding_model_name`                        | `string`                                    | `undefined`                 | Public embedding model ID (for example `'text-embedding-005'` or `'publishers/google/models/text-embedding-005'` for Vertex AI, or `'models/text-embedding-005'` for the Gemini Developer API) embedded client-side via `@google/genai` `GoogleGenAI.models.embedContent`. Rejects `projects/...` resource paths, URL metacharacters, and `..` traversal segments. Uses the `@google/genai` environment configuration (`GOOGLE_GENAI_USE_ENTERPRISE=true` with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` for Vertex AI models such as `'text-embedding-005'`, or `GOOGLE_API_KEY` for Gemini Developer API models), not `SpannerCredentialsConfig` OAuth credentials. Setting `GOOGLE_GENAI_USE_ENTERPRISE=true` is process-wide and also routes `@google/adk` Gemini model calls in the same process to Vertex AI. Supports both GoogleSQL and PostgreSQL. Mutually exclusive with the other two model options. |
| `embedding_options.spanner_googlesql_embedding_model_name`                | `string`                                    | `undefined`                 | Registered GoogleSQL embedding model name queried via Spanner `ML.PREDICT`. GoogleSQL only; does not support `output_dimensionality`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `embedding_options.spanner_postgresql_vertex_ai_embedding_model_endpoint` | `string`                                    | `undefined`                 | Vertex AI endpoint (`projects/$project/locations/$location/publishers/google/models/$model`) queried via Spanner `spanner.ML_PREDICT_ROW`. PostgreSQL only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `embedding_options.output_dimensionality`                                 | `number`                                    | `undefined`                 | Optional positive integer output dimensionality for `vertex_ai_embedding_model_name` or `spanner_postgresql_vertex_ai_embedding_model_endpoint`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `additional_filter`                                                       | `string`                                    | `undefined`                 | Optional `WHERE` filter restricted to allowlisted comparisons (`=`, `!=`, `<`, `>`, `<=`, `>=`, `LIKE`, `IS`, `IS NOT`), `IN`/`NOT IN`, `BETWEEN ... AND ...`, boolean columns, `1=1`, `AND`/`OR`, and up to two levels of parentheses. Wrapped in parentheses when combined with `IS NOT NULL` in ANN queries.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `search_options.top_k`                                                    | `number`                                    | `4`                         | Positive integer number of nearest rows to return.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `search_options.distance_type`                                            | `SimilaritySearchDistanceType`              | `'COSINE'`                  | Distance metric: `'COSINE'`, `'EUCLIDEAN'`, or `'DOT_PRODUCT'`. Sorts ascending (`ORDER BY distance`) for `'COSINE'` and `'EUCLIDEAN'`, and descending (`ORDER BY distance DESC`) for `'DOT_PRODUCT'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `search_options.nearest_neighbors_algorithm`                              | `SimilaritySearchNearestNeighborsAlgorithm` | `'EXACT_NEAREST_NEIGHBORS'` | Search algorithm: `'EXACT_NEAREST_NEIGHBORS'` (GoogleSQL and PostgreSQL) or `'APPROXIMATE_NEAREST_NEIGHBORS'` (GoogleSQL only).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `search_options.num_leaves_to_search`                                     | `number`                                    | `1000`                      | Positive integer number of index leaves to search when `nearest_neighbors_algorithm` is `'APPROXIMATE_NEAREST_NEIGHBORS'`. Ignored for `'EXACT_NEAREST_NEIGHBORS'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

### `ExecuteSpannerQueryArgs`

`executeSpannerQuery(args, toolContext?)` accepts `ExecuteSpannerQueryArgs` and returns `Promise<ExecuteSpannerQueryResult>` (`ExecuteSpannerQuerySuccessResult | SpannerToolErrorResult`):

| Option        | Type                                                | Default     | Description                                                                                                                                                                 |
| :------------ | :-------------------------------------------------- | :---------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `project_id`  | `string`                                            | `undefined` | Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted or empty.                                                                                        |
| `instance_id` | `string`                                            | Required    | Cloud Spanner instance ID.                                                                                                                                                  |
| `database_id` | `string`                                            | Required    | Cloud Spanner database ID.                                                                                                                                                  |
| `query`       | `string`                                            | Required    | Read-only GoogleSQL query to execute.                                                                                                                                       |
| `params`      | `Record<string, unknown>`                           | `undefined` | Named parameter values bound to placeholders in `query`. Must be a plain object when provided.                                                                              |
| `types`       | `Record<string, SpannerQueryParameterType>`         | `undefined` | `@google-cloud/spanner` parameter type descriptors (such as `'string'`, `'float64'`, or `{type: 'array', child: {type: 'float64'}}`). Must be a plain object when provided. |
| `paramTypes`  | `Record<string, unknown>`                           | `undefined` | Raw protobuf parameter type definitions keyed by parameter name. Must be a plain object when provided.                                                                      |
| `credentials` | `GoogleCredentials`                                 | `undefined` | Credentials injected by `GoogleTool`.                                                                                                                                       |
| `settings`    | `SpannerToolSettings \| SpannerToolSettingsOptions` | `undefined` | Tool settings controlling `maxExecutedQueryResultRows` (`50` by default).                                                                                                   |
| `toolContext` | `Context`                                           | `undefined` | Optional tool context used for cooperative `AbortSignal` cancellation (also accepted as the second function argument).                                                      |

### Helper functions and type guards

- `executeSpannerQuery(args, toolContext?)`: executes a read-only GoogleSQL query with optional `params`, `types`, and `paramTypes`, enforces `maxExecutedQueryResultRows`, validates that any defined `params`, `types`, or `paramTypes` value is a plain object, rejects PostgreSQL databases with `{status: 'ERROR', error_details}`, and propagates `AbortSignal` cancellations. Built-in `executeSpannerSql` delegates to `executeSpannerQuery` while restricting the model-facing `execute_sql` tool to `{project_id, instance_id, database_id, query}` (without accepting `params`, `types`, or `paramTypes`).
- `getSpannerClient(options?)`: constructs a `SpannerClient` wrapping the lazily imported `@google-cloud/spanner` SDK. `SpannerQueryOptions.types` accepts `SpannerQueryParameterType` values (`string` or `{type, child}` array descriptors such as `{type: 'array', child: {type: 'float64'}}`).
- `getExecuteSpannerSqlDescription(settings?)`: returns the model-facing description for `execute_sql`, interpolating `maxExecutedQueryResultRows` with singular/plural agreement.
- `resolveMaxExecutedQueryResultRows(value?)`: validates a positive integer row limit or returns `50`.
- `isSpannerClient`, `isSpannerCredentialsConfig`, `isSpannerToolSettings`, and `isSpannerToolset`: symbol-based type guards.

## How it works

1. **Prefixing (`getTools()` vs `getToolsWithPrefix()`)**: `toolset.getTools()` returns unprefixed `GoogleTool` names (`list_table_names`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, `get_table_schema`, `execute_sql`, and `similarity_search`). `LlmAgent` and `SkillToolset` call `getToolsWithPrefix()`, resolving `spanner_list_table_names`, `spanner_execute_sql`, `spanner_similarity_search`, and sibling `spanner_*` names without mutating `getTools()`.
2. **Key casing**: TypeScript classes and type names (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `GetSpannerClientOptions`, `SpannerDatabaseTarget`, `ExecuteSpannerQueryArgs`, `ExecuteSpannerQuerySuccessResult`, `ExecuteSpannerQueryResult`, `SimilaritySearchArgs`, `SimilaritySearchEmbeddingOptions`, `SimilaritySearchOptions`) use `PascalCase`, and TypeScript functions, methods, and client options (`getSpannerClient`, `executeSpannerQuery`, `paramTypes`, `similaritySearch`, `projectId`, `maxExecutedQueryResultRows`) use `camelCase`. Model-facing tool arguments (including fields on `SimilaritySearchArgs` and nested keys inside `embedding_options` and `search_options`, such as `vertex_ai_embedding_model_name`, `output_dimensionality`, `top_k`, `distance_type`, `nearest_neighbors_algorithm`, `num_leaves_to_search`) and response payloads (`status`, `rows`, `error_details`, `result_is_likely_truncated`) use `snake_case` to match `@google/adk` built-in tools.
3. **Resource cleanup**: `SpannerClient.withDatabase` and `withSnapshot` release snapshots, database handles, and SDK clients in `finally` blocks, logging close failures at `warn` level without masking results or errors.
4. **PostgreSQL dialect handling**: `list_table_names` supports both GoogleSQL and PostgreSQL via `INFORMATION_SCHEMA.TABLES`. `similarity_search` supports PostgreSQL exact kNN (`spanner.cosine_distance`, `spanner.euclidean_distance`, `spanner.dot_product`) using either `vertex_ai_embedding_model_name` or `spanner_postgresql_vertex_ai_embedding_model_endpoint`, and returns `{status: 'ERROR', error_details}` for `APPROXIMATE_NEAREST_NEIGHBORS`. `get_table_schema`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, and `execute_sql` return `{status: 'ERROR', error_details: 'PostgreSQL dialect is not supported.'}` on PostgreSQL databases.
5. **Non-JSON inspection and numeric safety**: `@google-cloud/spanner` `Int`, `Float`, `Float32`, and `Struct` wrappers are unwrapped in query results; `Int` values outside `Number.isSafeInteger` remain strings so 64-bit integers do not lose precision. `similarity_search` binds query embedding vectors as pre-encoded protobuf `listValue` `numberValue` parameters without `paramTypes` so exact integer coordinates (such as `0` or `1`) stay numeric on the wire while Cloud Spanner infers `ARRAY<FLOAT32>` or `ARRAY<FLOAT64>` from the embedding column. When callers of `SpannerClient` pass explicit `float64` or `float32` descriptors in `SpannerQueryOptions.types`, finite numbers are wrapped with `Spanner.float` / `Spanner.float32` so integer coordinates encode as `numberValue`. Values containing `BigInt` or circular references fall back to `node:util` `inspect` serialization.
6. **`AbortSignal` propagation**: All seven tools and `executeSpannerQuery` inspect `toolContext?.abortSignal` (or `args.toolContext?.abortSignal`), check for cancellation before SDK import, during dialect resolution, during `@google/genai` `embedContent`, before snapshot acquisition, and mid-stream (destroying active streams), and rethrow cancellation errors so `GoogleTool` propagates invocation aborts instead of converting them into `{status: 'ERROR', error_details}`.

## Related guides

- [Spanner Sample](../../../../samples/integrations/spanner/README.md) - Runnable sample demonstrating `SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, and custom `GoogleTool` queries via `executeSpannerQuery`.
- [Tools](../../tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
- [Auth](../../auth/index.md) - `AuthConfig`, `AuthCredential`, and OAuth2 credential flows.
