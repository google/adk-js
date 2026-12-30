/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Spanner Toolset (`SpannerToolset`, `GoogleTool`, `SpannerCredentialsConfig`, `SpannerToolSettings`, `SpannerVectorStoreSettings`, `executeSpannerQuery`)
 * ../../../docs/guides/integrations/spanner/index.md
 *
 * An `LlmAgent` equipped with `SpannerToolset` (including `SpannerVectorStoreSettings`
 * for `vector_store_similarity_search`) and custom `GoogleTool` queries using
 * `executeSpannerQuery` from `@google/adk-integrations` for inspecting Cloud Spanner
 * database schemas, running read-only template and parameterized SQL queries, and
 * performing vector similarity search.
 *
 * Prerequisites:
 *   npm install @google-cloud/spanner
 *   export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
 *   export SPANNER_INSTANCE_ID="your-spanner-instance-id"
 *   export SPANNER_DATABASE_ID="your-spanner-database-id"
 *   export SPANNER_VECTOR_STORE_TABLE="Documents"
 *   export GOOGLE_OAUTH_CLIENT_ID="your-oauth-client-id"
 *   export GOOGLE_OAUTH_CLIENT_SECRET="your-oauth-client-secret"
 *
 * Run:
 *   npm run build
 *   npm run sample -- samples/integrations/spanner/agent.ts
 */

import {GoogleTool, LlmAgent} from '@google/adk';
import {
  SpannerCapabilities,
  SpannerCredentialsConfig,
  SpannerToolSettings,
  SpannerToolset,
  SpannerVectorStoreSettings,
  executeSpannerQuery,
} from '@google/adk-integrations';
import {z} from 'zod';

const spannerProjectId =
  process.env['GOOGLE_CLOUD_PROJECT'] ?? 'sample-project-id';
const spannerInstanceId =
  process.env['SPANNER_INSTANCE_ID'] ?? 'sample-instance-id';
const spannerDatabaseId =
  process.env['SPANNER_DATABASE_ID'] ?? 'sample-database-id';
const spannerVectorStoreTable =
  process.env['SPANNER_VECTOR_STORE_TABLE'] ?? 'Documents';

const ALLOWED_TABLES = new Set(['Singers', 'Albums', 'Hotels']);

export const credentialsConfig = new SpannerCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'sample-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'sample-client-secret',
});

export const spannerVectorStoreSettings = new SpannerVectorStoreSettings({
  projectId: spannerProjectId,
  instanceId: spannerInstanceId,
  databaseId: spannerDatabaseId,
  tableName: spannerVectorStoreTable,
  contentColumn: 'content',
  embeddingColumn: 'embedding',
  vectorLength: 768,
  vertexAiEmbeddingModelName: 'text-embedding-005',
  // Defaults to EXACT_NEAREST_NEIGHBORS; pass APPROXIMATE_NEAREST_NEIGHBORS for ANN.
});

export const spannerToolSettings = new SpannerToolSettings({
  capabilities: [SpannerCapabilities.DATA_READ],
  maxExecutedQueryResultRows: 50,
  vectorStoreSettings: spannerVectorStoreSettings,
});

export const spannerToolset = new SpannerToolset({
  credentialsConfig,
  spannerToolSettings,
});

export const countRowsInTableTool = new GoogleTool({
  name: 'countRowsInTable',
  description:
    'Counts the total number of rows in an allowlisted Cloud Spanner table.',
  parameters: z.object({
    tableName: z
      .string()
      .describe(
        'The name of the table to count rows for (Singers, Albums, or Hotels).',
      ),
  }),
  credentialsConfig,
  toolSettings: spannerToolSettings,
  execute: async ({tableName, credentials, settings}, toolContext) => {
    if (!ALLOWED_TABLES.has(tableName)) {
      throw new Error(`Table name '${tableName}' is not allowed.`);
    }
    return executeSpannerQuery(
      {
        project_id: spannerProjectId,
        instance_id: spannerInstanceId,
        database_id: spannerDatabaseId,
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
  description:
    'Searches hotels for a specific city or town using a parameterized Spanner SQL query.',
  parameters: z.object({
    locationName: z
      .string()
      .describe(
        "The city or town name for the hotel search (for example 'Seattle').",
      ),
  }),
  credentialsConfig,
  toolSettings: spannerToolSettings,
  execute: async ({locationName, credentials, settings}, toolContext) =>
    executeSpannerQuery(
      {
        project_id: spannerProjectId,
        instance_id: spannerInstanceId,
        database_id: spannerDatabaseId,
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

export const rootAgent = new LlmAgent({
  name: 'spannerDataAssistant',
  model: 'gemini-flash-latest',
  description:
    'Explores Cloud Spanner schemas, indexes, and tables, runs read-only template and parameterized SQL queries, and performs vector similarity search using SpannerToolset and custom GoogleTool queries.',
  instruction:
    'You are a Cloud Spanner data assistant. Inspect table schemas and ' +
    'indexes before executing read-only SQL queries, vector store searches, ' +
    'or similarity searches, and use countRowsInTable or searchHotels when applicable.',
  tools: [spannerToolset, countRowsInTableTool, searchHotelsTool],
});
