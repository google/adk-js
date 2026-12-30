# Spanner toolset (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `executeSpannerQuery`, `embedContents`)

`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `executeSpannerQuery`, and `embedContents` in `@google/adk-integrations` equip an ADK `LlmAgent` with first-party tools for inspecting Cloud Spanner database schemas, running read-only SQL queries, performing vector similarity search (including preconfigured vector store tables), embedding text via `@google/genai`, and building custom `GoogleTool` instances with template or parameterized SQL.

## Introduction

The Spanner integration provides up to eight built-in tools wrapped in `GoogleTool`:

- `list_table_names` (`listTableNames`): lists committed tables in a database schema. Supports both GoogleSQL (`INFORMATION_SCHEMA.TABLES` with `SPANNER_STATE = 'COMMITTED'`, default `named_schema` `''`) and PostgreSQL (`information_schema.tables` with `spanner_state = 'COMMITTED'`, default `named_schema` `'public'`).
- `get_table_schema` (`getTableSchema`): retrieves column definitions, `KEY_COLUMN_USAGE` constraint arrays, and table metadata for a GoogleSQL table as `{status: 'SUCCESS', results: {schema, metadata}}`.
- `list_table_indexes` (`listTableIndexes`): retrieves index metadata for a GoogleSQL table.
- `list_table_index_columns` (`listTableIndexColumns`): retrieves index column metadata for each index of a GoogleSQL table.
- `list_named_schemas` (`listNamedSchemas`): lists user-defined named schemas in a GoogleSQL database.
- `execute_sql` (`executeSpannerSql`): executes a read-only SQL query and returns `{status: 'SUCCESS', rows}` with up to `maxExecutedQueryResultRows` positional rows (default `50`), setting `result_is_likely_truncated: true` when `maxExecutedQueryResultRows` rows are returned. Included only when `SpannerCapabilities.DATA_READ` is enabled.
- `similarity_search` (`similaritySearch`): embeds a text `query` and runs exact kNN or approximate ANN vector similarity search on a table column, returning `{status: 'SUCCESS', rows}` with selected columns followed by the `distance` column. Included only when `SpannerCapabilities.DATA_READ` is enabled.
- `vector_store_similarity_search` (`vectorStoreSimilaritySearch`): embeds a text `query` client-side via `embedContents` and searches the preconfigured vector store table defined by `SpannerToolSettings.vectorStoreSettings`, exposing only `{query: string}` to the model. Included only when `SpannerCapabilities.DATA_READ` is enabled and `vectorStoreSettings` is configured.

`SpannerCredentialsConfig` extends `BaseGoogleCredentialsConfig` with default token cache key `'__adk_internal_spanner_token_cache'` and defaults `scopes` to `SPANNER_DEFAULT_SCOPE` (`['https://www.googleapis.com/auth/spanner.admin', 'https://www.googleapis.com/auth/spanner.data']`).

`SpannerToolSettings` configures `capabilities` (defaulting to `[SpannerCapabilities.DATA_READ]`), `maxExecutedQueryResultRows` (defaulting to `50`), and optional `vectorStoreSettings` (`SpannerVectorStoreSettings`).

## Installation and environment setup

Install `@google/adk-integrations` along with `@google/adk` and the optional `@google-cloud/spanner` peer dependency:

```bash
npm install @google/adk @google/adk-integrations @google-cloud/spanner
```

## Get started

### Equipping an agent with `SpannerToolset` and `SpannerVectorStoreSettings`

Create a `SpannerCredentialsConfig`, configure `SpannerToolSettings` (optionally with `SpannerVectorStoreSettings` to enable `vector_store_similarity_search`), and pass a `SpannerToolset` to `LlmAgent`:

```ts
import {LlmAgent} from '@google/adk';
import {
  SpannerCapabilities,
  SpannerCredentialsConfig,
  SpannerToolSettings,
  SpannerToolset,
  SpannerVectorStoreSettings,
} from '@google/adk-integrations';

const credentialsConfig = new SpannerCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'demo-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'demo-client-secret',
});

const spannerToolSettings = new SpannerToolSettings({
  capabilities: [SpannerCapabilities.DATA_READ],
  maxExecutedQueryResultRows: 50,
  vectorStoreSettings: new SpannerVectorStoreSettings({
    projectId: process.env['GOOGLE_CLOUD_PROJECT'] ?? 'demo-project-id',
    instanceId: process.env['SPANNER_INSTANCE_ID'] ?? 'demo-instance-id',
    databaseId: process.env['SPANNER_DATABASE_ID'] ?? 'demo-database-id',
    tableName: process.env['SPANNER_VECTOR_STORE_TABLE'] ?? 'Documents',
    contentColumn: 'content',
    embeddingColumn: 'embedding',
    vectorLength: 768,
    vertexAiEmbeddingModelName: 'text-embedding-005',
    // Defaults to EXACT_NEAREST_NEIGHBORS; pass APPROXIMATE_NEAREST_NEIGHBORS for ANN.
  }),
});

export const spannerToolset = new SpannerToolset({
  credentialsConfig,
  spannerToolSettings,
});

export const rootAgent = new LlmAgent({
  name: 'spannerAnalyst',
  model: 'gemini-flash-latest',
  instruction:
    'Inspect Cloud Spanner schemas, run read-only SQL queries, and search the vector store to answer user questions.',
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

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `credentials` | `GoogleCredentials` | `undefined` | Pre-existing credentials (`GoogleOAuthCredentials` or `GoogleAuthClient`, such as a `google-auth-library` `JWT`, `OAuth2Client`, or `GoogleAuth` client). Mutually exclusive with `externalAccessTokenKey`, `clientId`, `clientSecret`, and non-empty `scopes`. |
| `externalAccessTokenKey` | `string` | `undefined` | Key in `toolContext.state` holding an external OAuth2 access token. Mutually exclusive with `credentials`, `clientId`, `clientSecret`, and non-empty `scopes`. Applications accepting untrusted `stateDelta` or initial session state must populate this key server-side rather than from caller input. |
| `clientId` | `string` | `undefined` | OAuth2 client ID for interactive user authorization. Required with `clientSecret` when `credentials` and `externalAccessTokenKey` are omitted. |
| `clientSecret` | `string` | `undefined` | OAuth2 client secret for interactive user authorization. |
| `scopes` | `readonly string[]` | `SPANNER_DEFAULT_SCOPE` | OAuth2 scopes requested during authorization. Defaults to `['https://www.googleapis.com/auth/spanner.admin', 'https://www.googleapis.com/auth/spanner.data']` when omitted or empty (including when `credentials` carries an empty `scopes` array). |
| `tokenCacheKey` | `string` | `'__adk_internal_spanner_token_cache'` | Session state key used to cache serialized OAuth2 credentials (`'__adk_internal_spanner_token_cache'` by default; `client_secret` is omitted from cached state). Requires an ADK-internal state key (`__adk_internal_*`, `user:__adk_internal_...`, or `temp:__adk_internal_...`) and rejects `app:`-prefixed keys, non-internal keys, empty/whitespace strings, and reserved prototype keys (`'__proto__'`, `'constructor'`, `'prototype'`). |

### `SpannerToolSettingsOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `capabilities` | `readonly SpannerCapabilities[]` | `[SpannerCapabilities.DATA_READ]` | Capabilities controlling which tool groups are exposed. Omitting `SpannerCapabilities.DATA_READ` excludes `execute_sql`, `similarity_search`, and `vector_store_similarity_search`. Defensively copied on construction. |
| `maxExecutedQueryResultRows` | `number` | `50` | Maximum number of rows returned by `execute_sql`. Must be a positive integer (`RangeError` otherwise). |
| `vectorStoreSettings` | `SpannerVectorStoreSettings \| SpannerVectorStoreSettingsOptions` | `undefined` | Optional vector store table and embedding configuration enabling `vector_store_similarity_search`. |

### `SpannerVectorStoreSettingsOptions`

`new SpannerVectorStoreSettings(options)` (with `EXACT_NEAREST_NEIGHBORS` and `APPROXIMATE_NEAREST_NEIGHBORS` exported as `NearestNeighborsAlgorithm` constants) validates and stores vector store search settings:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `projectId` | `string` | Required | Google Cloud project ID hosting the Spanner database. |
| `instanceId` | `string` | Required | Cloud Spanner instance ID. |
| `databaseId` | `string` | Required | Cloud Spanner database ID. |
| `tableName` | `string` | Required | Name of the vector store table. |
| `contentColumn` | `string` | Required | Name of the content column returned by default when `selectedColumns` is omitted or empty. |
| `embeddingColumn` | `string` | Required | Name of the embedding column searched in `tableName`. |
| `vectorLength` | `number` | Required | Positive integer dimension of embeddings stored in `embeddingColumn` (throws `RangeError` otherwise). Forwarded as `outputDimensionality`. |
| `vertexAiEmbeddingModelName` | `string` | Required | Embedding model name or full resource path passed to `embedContents`. |
| `selectedColumns` | `readonly string[]` | `[contentColumn]` | Table columns returned alongside `distance`. Defensively copied on construction; empty arrays fall back to `[contentColumn]`. |
| `nearestNeighborsAlgorithm` | `NearestNeighborsAlgorithm` | `'EXACT_NEAREST_NEIGHBORS'` | Search algorithm: `EXACT_NEAREST_NEIGHBORS` (GoogleSQL and PostgreSQL) or `APPROXIMATE_NEAREST_NEIGHBORS` (GoogleSQL only). |
| `topK` | `number` | `4` | Positive integer number of nearest neighbors to return (`RangeError` otherwise). |
| `distanceType` | `SimilaritySearchDistanceType` | `'COSINE'` | Distance metric: `'COSINE'`, `'EUCLIDEAN'`, or `'DOT_PRODUCT'`. |
| `numLeavesToSearch` | `number` | `undefined` | Optional positive integer number of vector index leaves to search when `nearestNeighborsAlgorithm` is `APPROXIMATE_NEAREST_NEIGHBORS` (defaults to `1000` at query time). |
| `additionalFilter` | `string` | `undefined` | Optional developer-trusted SQL `WHERE` filter expression (blank strings normalize to `undefined`). |

### `SpannerToolsetOptions`

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `toolFilter` | `ToolPredicate \| readonly string[]` | `undefined` | Selects which enabled tools to expose. Following `BaseToolset` semantics, omitting `toolFilter` or passing an empty array `[]` exposes all enabled tools. Unknown tool names are skipped. |
| `toolNamePrefix` | `string` | `'spanner'` | Prefix prepended as `${toolNamePrefix}_<toolName>` when `getToolsWithPrefix()` is called (used by `LlmAgent` and `SkillToolset`). Pass `''` to disable prefixing. |
| `credentialsConfig` | `SpannerCredentialsConfig` | `undefined` | Credentials configuration shared across all tools in the toolset. |
| `spannerToolSettings` | `SpannerToolSettings \| SpannerToolSettingsOptions` | `new SpannerToolSettings()` | Tool settings shared across all tools in the toolset. |

### `SimilaritySearchArgs`, `SimilaritySearchEmbeddingOptions`, and `SimilaritySearchOptions`

`similaritySearch` accepts `SimilaritySearchArgs` (and validates model-provided inputs against SQL-identifier and `additional_filter` allowlist rules). Calls through `GoogleTool` require JSON integers for `output_dimensionality`, `top_k`, and `num_leaves_to_search` (emitting `Type.INTEGER` schemas), while direct JavaScript calls to `similaritySearch` also accept base-10 integer strings:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `embedding_options.vertex_ai_embedding_model_name` | `string` | `undefined` | Public embedding model ID (for example `'text-embedding-005'`, `'textembedding-gecko@003'`, `'publishers/google/models/text-embedding-005'` for Vertex AI, or `'models/text-embedding-005'` for the Gemini Developer API) embedded client-side via `embedContents` (`@google/genai` `GoogleGenAI.models.embedContent`). Rejects `projects/...` resource paths, URL metacharacters, and `..` traversal segments. Uses the `@google/genai` environment configuration (`GOOGLE_GENAI_USE_ENTERPRISE=true` with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` for Vertex AI models such as `'text-embedding-005'`, or `GOOGLE_API_KEY` for Gemini Developer API models), not `SpannerCredentialsConfig` OAuth credentials. Setting `GOOGLE_GENAI_USE_ENTERPRISE=true` is process-wide and also routes `@google/adk` Gemini model calls in the same process to Vertex AI. Supports both GoogleSQL and PostgreSQL. Mutually exclusive with the other two model options. |
| `embedding_options.spanner_googlesql_embedding_model_name` | `string` | `undefined` | Registered GoogleSQL embedding model name queried via Spanner `ML.PREDICT`. GoogleSQL only; does not support `output_dimensionality`. |
| `embedding_options.spanner_postgresql_vertex_ai_embedding_model_endpoint` | `string` | `undefined` | Vertex AI endpoint (`projects/$project/locations/$location/publishers/google/models/$model`) queried via Spanner `spanner.ML_PREDICT_ROW`. PostgreSQL only. |
| `embedding_options.output_dimensionality` | `number` | `undefined` | Optional positive integer output dimensionality for `vertex_ai_embedding_model_name` or `spanner_postgresql_vertex_ai_embedding_model_endpoint`. |
| `additional_filter` | `string` | `undefined` | Optional `WHERE` filter restricted to allowlisted comparisons (`=`, `!=`, `<`, `>`, `<=`, `>=`, `LIKE`, `IS`, `IS NOT`), `IN`/`NOT IN`, `BETWEEN ... AND ...`, boolean columns, `1=1`, `AND`/`OR`, and up to two levels of parentheses. Wrapped in parentheses when combined with `IS NOT NULL` in ANN queries. |
| `search_options.top_k` | `number` | `4` | Positive integer number of nearest rows to return. |
| `search_options.distance_type` | `SimilaritySearchDistanceType` | `'COSINE'` | Distance metric: `'COSINE'`, `'EUCLIDEAN'`, or `'DOT_PRODUCT'`. Sorts ascending (`ORDER BY distance`) for `'COSINE'` and `'EUCLIDEAN'`, and descending (`ORDER BY distance DESC`) for `'DOT_PRODUCT'`. |
| `search_options.nearest_neighbors_algorithm` | `SimilaritySearchNearestNeighborsAlgorithm` | `'EXACT_NEAREST_NEIGHBORS'` | Search algorithm: `'EXACT_NEAREST_NEIGHBORS'` (GoogleSQL and PostgreSQL) or `'APPROXIMATE_NEAREST_NEIGHBORS'` (GoogleSQL only). |
| `search_options.num_leaves_to_search` | `number` | `1000` | Positive integer number of index leaves to search when `nearest_neighbors_algorithm` is `'APPROXIMATE_NEAREST_NEIGHBORS'`. Ignored for `'EXACT_NEAREST_NEIGHBORS'`. |

### `VectorStoreSimilaritySearchArgs` and `EmbedContentsOptions`

`vectorStoreSimilaritySearch(args, toolContext?)` reads `settings.vectorStoreSettings` (a `SpannerVectorStoreSettings` instance or `SpannerVectorStoreSettingsOptions`) and runs similarity search for `{query}`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `query` | `string` | Required | User query string to embed and search against `vectorStoreSettings.embeddingColumn`. |
| `credentials` | `GoogleCredentials` | `undefined` | Credentials injected by `GoogleTool`. |
| `settings` | `SpannerToolSettings \| SpannerToolSettingsOptions` | `undefined` | Tool settings providing `vectorStoreSettings`. Returns `{status: 'ERROR', error_details: 'Spanner vector store settings are not set.'}` when omitted. |
| `toolContext` | `Context` | `undefined` | Optional tool context used for cooperative `AbortSignal` cancellation (also accepted as the second function argument). |

`embedContents(options)` (`EmbedContentsOptions`) embeds `contents: readonly string[]` via `@google/genai`:

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `vertexAiEmbeddingModelName` | `string` | Required | Embedding model name or full resource path. |
| `contents` | `readonly string[]` | Required | Text inputs to embed (`[]` short-circuits to `[]` after input validation). |
| `outputDimensionality` | `number` | `undefined` | Optional positive integer output dimensionality (`RangeError` otherwise). |
| `genaiClient` | `GoogleGenAI` | `undefined` | Optional pre-configured `GoogleGenAI` client instance; defaults to `new GoogleGenAI({})`. |
| `abortSignal` | `AbortSignal` | `undefined` | Optional signal for cooperative cancellation. |

### `ExecuteSpannerQueryArgs`

`executeSpannerQuery(args, toolContext?)` accepts `ExecuteSpannerQueryArgs` and returns `Promise<ExecuteSpannerQueryResult>` (`ExecuteSpannerQuerySuccessResult | SpannerToolErrorResult`):

| Option | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `project_id` | `string` | `undefined` | Google Cloud project ID. Falls back to `GOOGLE_CLOUD_PROJECT` when omitted or empty. |
| `instance_id` | `string` | Required | Cloud Spanner instance ID. |
| `database_id` | `string` | Required | Cloud Spanner database ID. |
| `query` | `string` | Required | Read-only GoogleSQL query to execute. |
| `params` | `Record<string, unknown>` | `undefined` | Named parameter values bound to placeholders in `query`. Must be a plain object when provided. |
| `types` | `Record<string, SpannerQueryParameterType>` | `undefined` | `@google-cloud/spanner` parameter type descriptors (such as `'string'`, `'float64'`, or `{type: 'array', child: {type: 'float64'}}`). Must be a plain object when provided. |
| `paramTypes` | `Record<string, unknown>` | `undefined` | Raw protobuf parameter type definitions keyed by parameter name. Must be a plain object when provided. |
| `credentials` | `GoogleCredentials` | `undefined` | Credentials injected by `GoogleTool`. |
| `settings` | `SpannerToolSettings \| SpannerToolSettingsOptions` | `undefined` | Tool settings controlling `maxExecutedQueryResultRows` (`50` by default). |
| `toolContext` | `Context` | `undefined` | Optional tool context used for cooperative `AbortSignal` cancellation (also accepted as the second function argument). |

### Helper functions and type guards

- `executeSpannerQuery(args, toolContext?)`: executes a read-only GoogleSQL query with optional `params`, `types`, and `paramTypes`, enforces `maxExecutedQueryResultRows`, validates that any defined `params`, `types`, or `paramTypes` value is a plain object, rejects PostgreSQL databases with `{status: 'ERROR', error_details}`, and propagates `AbortSignal` cancellations. Built-in `executeSpannerSql` delegates to `executeSpannerQuery` while restricting the model-facing `execute_sql` tool to `{project_id, instance_id, database_id, query}` (without accepting `params`, `types`, or `paramTypes`).
- `embedContents(options)`: embeds `contents` using `options.genaiClient ?? new GoogleGenAI({})`, validates non-empty finite numeric embedding vectors, wraps SDK errors with `{cause}`, and rethrows `AbortSignal` cancellations.
- `vectorStoreSimilaritySearch(args, toolContext?)`: performs kNN or ANN similarity search using developer-configured `SpannerVectorStoreSettings` without exposing connection, column, or SQL filter fields to the model.
- `isSpannerCredentialsConfig`, `isSpannerToolSettings`, `isSpannerVectorStoreSettings`, and `isSpannerToolset`: symbol-based type guards.

## How it works

1. **Prefixing (`getTools()` vs `getToolsWithPrefix()`)**: `toolset.getTools()` returns unprefixed `GoogleTool` names (`list_table_names`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, `get_table_schema`, `execute_sql`, `similarity_search`, and `vector_store_similarity_search` when `vectorStoreSettings` is configured). `LlmAgent` and `SkillToolset` call `getToolsWithPrefix()`, resolving `spanner_list_table_names`, `spanner_execute_sql`, `spanner_similarity_search`, `spanner_vector_store_similarity_search`, and sibling `spanner_*` names without mutating `getTools()`.
2. **Key casing**: TypeScript classes, constants, and type names (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `SpannerVectorStoreSettingsOptions`, `NearestNeighborsAlgorithm`, `EXACT_NEAREST_NEIGHBORS`, `APPROXIMATE_NEAREST_NEIGHBORS`, `ExecuteSpannerQueryArgs`, `SimilaritySearchArgs`, `VectorStoreSimilaritySearchArgs`, `EmbedContentsOptions`) use `PascalCase`/`SCREAMING_SNAKE_CASE`, and TypeScript functions, methods, and options (`executeSpannerQuery`, `embedContents`, `vectorStoreSimilaritySearch`, `vectorStoreSettings`, `paramTypes`, `similaritySearch`, `maxExecutedQueryResultRows`) use `camelCase`. Model-facing tool arguments (including fields on `SimilaritySearchArgs` and nested keys inside `embedding_options` and `search_options`, such as `vertex_ai_embedding_model_name`, `output_dimensionality`, `top_k`, `distance_type`, `nearest_neighbors_algorithm`, `num_leaves_to_search`) and response payloads (`status`, `rows`, `error_details`, `result_is_likely_truncated`) use `snake_case` to match `@google/adk` built-in tools.
3. **Resource cleanup**: Spanner tools release snapshots, database handles, and SDK clients in `finally` blocks, logging close failures at `warn` level without masking results or errors.
4. **PostgreSQL dialect handling**: `list_table_names` supports both GoogleSQL and PostgreSQL via `INFORMATION_SCHEMA.TABLES`. `similarity_search` and `vector_store_similarity_search` support PostgreSQL exact kNN (`spanner.cosine_distance`, `spanner.euclidean_distance`, `spanner.dot_product`) and return `{status: 'ERROR', error_details}` for `APPROXIMATE_NEAREST_NEIGHBORS`. `get_table_schema`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, and `execute_sql` return `{status: 'ERROR', error_details: 'PostgreSQL dialect is not supported.'}` on PostgreSQL databases.
5. **Non-JSON inspection and numeric safety**: `@google-cloud/spanner` `Int`, `Float`, `Float32`, and `Struct` wrappers are unwrapped in query results; `Int` values outside `Number.isSafeInteger` remain strings so 64-bit integers do not lose precision. `similarity_search` and `vector_store_similarity_search` bind query embedding vectors as pre-encoded protobuf `listValue` `numberValue` parameters without `paramTypes` so exact integer coordinates (such as `0` or `1`) stay numeric on the wire while Cloud Spanner infers `ARRAY<FLOAT32>` or `ARRAY<FLOAT64>` from the embedding column, and `executeSpannerQuery` wraps finite numbers for explicit `float64` or `float32` `types` descriptors with `Spanner.float` / `Spanner.float32`. Values containing `BigInt` or circular references fall back to `node:util` `inspect` serialization.
6. **`AbortSignal` propagation**: All (up to eight) tools, `executeSpannerQuery`, and `embedContents` inspect `toolContext?.abortSignal` (or `args.toolContext?.abortSignal` / `options.abortSignal`), check for cancellation before SDK import, during dialect resolution, during `@google/genai` `embedContent`, before snapshot acquisition, and mid-stream (destroying active streams), and rethrow cancellation errors so `GoogleTool` propagates invocation aborts instead of converting them into `{status: 'ERROR', error_details}`.

## Related guides

- [Spanner Sample](../../../../samples/integrations/spanner/README.md) - Runnable sample demonstrating `SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, and custom `GoogleTool` queries via `executeSpannerQuery`.
- [Tools](../../tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
- [Auth](../../auth/index.md) - `AuthConfig`, `AuthCredential`, and OAuth2 credential flows.
