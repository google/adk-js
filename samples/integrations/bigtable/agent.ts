/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Bigtable Toolset (`BigtableToolset`, `BigtableCredentialsConfig`, `BigtableToolSettings`)
 * ../../../docs/guides/integrations/bigtable/index.md
 *
 * An `LlmAgent` equipped with `BigtableToolset` from `@google/adk-integrations`
 * for inspecting Cloud Bigtable instances and tables and running GoogleSQL queries.
 *
 * Prerequisites:
 *   npm install @google-cloud/bigtable
 *   export GOOGLE_CLOUD_PROJECT="your-gcp-project-id"
 *   export GOOGLE_OAUTH_CLIENT_ID="your-oauth-client-id"
 *   export GOOGLE_OAUTH_CLIENT_SECRET="your-oauth-client-secret"
 *
 * Run:
 *   npm run build
 *   npm run sample -- samples/integrations/bigtable/agent.ts
 */

import {LlmAgent} from '@google/adk';
import {
  BigtableCredentialsConfig,
  BigtableToolSettings,
  BigtableToolset,
} from '@google/adk-integrations';

export const credentialsConfig = new BigtableCredentialsConfig({
  clientId: process.env['GOOGLE_OAUTH_CLIENT_ID'] ?? 'sample-client-id',
  clientSecret:
    process.env['GOOGLE_OAUTH_CLIENT_SECRET'] ?? 'sample-client-secret',
});

export const bigtableToolSettings = new BigtableToolSettings({
  maxQueryResultRows: 50,
});

export const bigtableToolset = new BigtableToolset({
  credentialsConfig,
  bigtableToolSettings,
});

export const rootAgent = new LlmAgent({
  name: 'bigtableDataAssistant',
  model: 'gemini-flash-latest',
  description:
    'Explores Cloud Bigtable instances, tables, and column families and runs GoogleSQL queries using BigtableToolset.',
  instruction:
    'You are a Cloud Bigtable data assistant. Inspect instances, tables, and ' +
    'column families before executing GoogleSQL queries.',
  tools: [bigtableToolset],
});
