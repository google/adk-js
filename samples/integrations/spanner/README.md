# Spanner Toolset Sample (`SpannerToolset`, `SpannerVectorStoreSettings`, and `executeSpannerQuery`)

This sample demonstrates how to equip an `LlmAgent` with `SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `SpannerCapabilities`, and custom `GoogleTool` queries powered by `executeSpannerQuery` from `@google/adk-integrations`.

## Overview

`spannerDataAssistant` is an `LlmAgent` configured with:

1. `SpannerCredentialsConfig` for OAuth2 client credentials and default `SPANNER_DEFAULT_SCOPE` (`https://www.googleapis.com/auth/spanner.admin` and `https://www.googleapis.com/auth/spanner.data`), caching credentials under `'__adk_internal_spanner_token_cache'`.
2. `SpannerToolSettings` enabling `SpannerCapabilities.DATA_READ`, capping query results at `50` rows (`maxExecutedQueryResultRows`), and configuring `SpannerVectorStoreSettings` (pointing to `SPANNER_VECTOR_STORE_TABLE`, defaulting to `'Documents'`, with `text-embedding-005` and `vectorLength: 768`).
3. `SpannerToolset` exposing `list_table_names`, `list_table_indexes`, `list_table_index_columns`, `list_named_schemas`, `get_table_schema`, `execute_sql`, `similarity_search`, and `vector_store_similarity_search` (prefixed with `spanner_` when attached to an `LlmAgent` via `getToolsWithPrefix()`).
4. Two custom `GoogleTool` instances using `executeSpannerQuery`:
   - `countRowsInTable`: runs a template SQL query (`SELECT COUNT(*)`) after checking `tableName` against an explicit allowlist (`Singers`, `Albums`, `Hotels`).
   - `searchHotels`: runs a parameterized SQL query binding `locationName` via `params` and `types`.

## Prerequisites

Install the optional `@google-cloud/spanner` peer dependency:

```bash
npm install @google-cloud/spanner
```

Configure your Google Cloud project, Spanner target (used by the custom `GoogleTool` examples), and OAuth2 client credentials:

```bash
export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
export SPANNER_INSTANCE_ID="your-spanner-instance-id"
export SPANNER_DATABASE_ID="your-spanner-database-id"
export SPANNER_VECTOR_STORE_TABLE="Documents"
export GOOGLE_OAUTH_CLIENT_ID="your-oauth-client-id"
export GOOGLE_OAUTH_CLIENT_SECRET="your-oauth-client-secret"
```

When using `vector_store_similarity_search` or `similarity_search` with `embedding_options.vertex_ai_embedding_model_name` (such as `"text-embedding-005"` in the sample prompts below), client-side query embedding uses `@google/genai` environment configuration rather than `SpannerCredentialsConfig` OAuth credentials. Configure Vertex AI access (with Application Default Credentials) in your environment; note that this process-wide variable also routes the sample agent's `gemini-flash-latest` model calls to Vertex AI:

```bash
export GOOGLE_GENAI_USE_ENTERPRISE="true"
export GOOGLE_CLOUD_LOCATION="us-central1"
```

## Sample Inputs

- `List the tables in Spanner instance my-instance and database my-database.`
- `Show the schema and indexes for table Singers in my-instance / my-database.`
- `Run SELECT SingerId, FirstName, LastName FROM Singers LIMIT 10.`
- `Count the rows in table Singers.`
- `Search for hotels in Seattle.`
- `Search table Products in my-instance / my-database for items matching "cleaning robot" using embedding column description_embedding and vertex_ai_embedding_model_name "text-embedding-005", returning product_name and price_in_cents.`
- `Search the configured Spanner vector store for "Spanner database optimization techniques for high QPS".`

## Running the Sample

Build the workspace, then run the exported `rootAgent` through the ADK CLI:

```bash
npm run build
npm run sample -- samples/integrations/spanner/agent.ts
```

To open the agent in the ADK web UI, start the web server on `samples/integrations` and select `spanner`:

```bash
adk web samples/integrations
```

Inside this repository, without the global `adk` command installed, run the CLI from the build output:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/integrations
```

`samples/` is type-checked against the built package types:

```bash
npm run build
npm run ts:check:samples
```

## Related Guides

- [Spanner toolset](../../../docs/guides/integrations/spanner/index.md) - `SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`, and `executeSpannerQuery`.
- [Tools](../../../docs/guides/tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
