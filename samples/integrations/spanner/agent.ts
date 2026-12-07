/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Spanner Toolset (`SpannerToolset`, `SpannerCredentialsConfig`, `SpannerToolSettings`)
 * ../../../docs/guides/integrations/spanner/index.md
 *
 * An `LlmAgent` equipped with `SpannerToolset` from `@google/adk-integrations`
 * for inspecting Cloud Spanner database schemas, running read-only SQL
 * queries, and performing vector similarity search.
 *
 * Prerequisites:
 *   npm install @google-cloud/spanner
 *   export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
 *   export GOOGLE_OAUTH_CLIENT_ID="your-oauth-client-id"
 *   export GOOGLE_OAUTH_CLIENT_SECRET="your-oauth-client-secret"
 *
 * Run:
 *   npm run build
 *   npm run sample -- samples/integrations/spanner/agent.ts
 */

import {LlmAgent} from '@google/adk';
import {
  SpannerCapabilities,
  SpannerCredentialsConfig,
  SpannerToolSettings,
  SpannerToolset,
} from '@google/adk-integrations';

export const credentialsConfig = new SpannerCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'sample-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'sample-client-secret',
});

export const spannerToolSettings = new SpannerToolSettings({
  capabilities: [SpannerCapabilities.DATA_READ],
  maxExecutedQueryResultRows: 50,
});

export const spannerToolset = new SpannerToolset({
  credentialsConfig,
  spannerToolSettings,
});

export const rootAgent = new LlmAgent({
  name: 'spannerDataAssistant',
  model: 'gemini-flash-latest',
  description:
    'Explores Cloud Spanner schemas, indexes, and tables, runs read-only SQL queries, and performs vector similarity search using SpannerToolset.',
  instruction:
    'You are a Cloud Spanner data assistant. Inspect table schemas and ' +
    'indexes before executing read-only SQL queries or similarity searches.',
  tools: [spannerToolset],
});
