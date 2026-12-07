# Bigtable Toolset Sample (`BigtableToolset`)

This sample demonstrates how to equip an `LlmAgent` with `BigtableToolset`, `BigtableCredentialsConfig`, and `BigtableToolSettings` from `@google/adk-integrations`.

## Overview

`bigtableDataAssistant` is an `LlmAgent` configured with:

1. `BigtableCredentialsConfig` for OAuth2 client credentials and default `BIGTABLE_DEFAULT_SCOPE` (`https://www.googleapis.com/auth/bigtable.admin` and `https://www.googleapis.com/auth/bigtable.data`), caching credentials under `BIGTABLE_TOKEN_CACHE_KEY` (`'__adk_internal_bigtable_token_cache'`).
2. `BigtableToolSettings` capping query results at `50` rows (`maxQueryResultRows`).
3. `BigtableToolset` exposing `list_instances`, `get_instance_info`, `list_tables`, `get_table_info`, and `execute_sql` (prefixed with `bigtable_` when attached to an `LlmAgent` via `getToolsWithPrefix()`).

## Prerequisites

Install the optional `@google-cloud/bigtable` peer dependency:

```bash
npm install @google-cloud/bigtable
```

Configure your Google Cloud project and OAuth2 client credentials:

```bash
export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
export GOOGLE_OAUTH_CLIENT_ID="your-oauth-client-id"
export GOOGLE_OAUTH_CLIENT_SECRET="your-oauth-client-secret"
```

## Sample Inputs

- `List the Bigtable instances in project my-gcp-project.`
- `Show the tables and column families in instance my-instance.`
- ``Run SELECT _key, cf['col'] FROM `my-table` LIMIT 10 in instance my-instance.``

## Running the Sample

Build the workspace, then run the exported `rootAgent` through the ADK CLI:

```bash
npm run build
npm run sample -- samples/integrations/bigtable/agent.ts
```

To open the agent in the ADK web UI, start the web server on `samples/integrations` and select `bigtable`:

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

- [Bigtable toolset](../../../docs/guides/integrations/bigtable/index.md) - `BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`, `getBigtableAdminClient`, and `getBigtableDataClient`.
- [Tools](../../../docs/guides/tools/index.md) - `BaseTool`, `FunctionTool`, `GoogleTool`, and `BaseToolset`.
