/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Floo MCP: an agent that builds and runs production web apps on Floo.
 *
 * Floo is a remote Model Context Protocol server at
 * `https://api.getfloo.com/mcp` (Streamable HTTP). `McpToolset` connects to
 * it, discovers the tools it advertises, and wraps each one in an `McpTool`,
 * so the agent can list organizations and apps, create an app, plan and run
 * a deploy, read logs, and set environment variables without a local server
 * process or any Floo SDK.
 *
 * Authentication is a Floo API key sent as a Bearer header on the Streamable
 * HTTP transport. Floo also supports OAuth; see
 * https://getfloo.com/docs/guides/mcp for both flows.
 *
 * REQUIRES API keys. Set GEMINI_API_KEY and FLOO_KEY, then:
 *   npm run sample -- samples/tools/floo_mcp/agent.ts
 * Try "list my Floo apps, then create a new app and plan its first deploy".
 */

import {
  LlmAgent,
  McpToolset,
  type StreamableHTTPConnectionParams,
} from '@google/adk';

const FLOO_MCP_URL = process.env.FLOO_MCP_URL ?? 'https://api.getfloo.com/mcp';

const connectionParams: StreamableHTTPConnectionParams = {
  type: 'StreamableHTTPConnectionParams',
  url: FLOO_MCP_URL,
  transportOptions: {
    requestInit: {
      headers: process.env.FLOO_KEY
        ? {Authorization: `Bearer ${process.env.FLOO_KEY}`}
        : undefined,
    },
  },
};

const flooToolset = new McpToolset(connectionParams);

export const rootAgent = new LlmAgent({
  name: 'floo_deploy_agent',
  model: 'gemini-flash-latest',
  description:
    'Builds and runs production web apps on Floo: hosting, Postgres, auth, scheduled jobs and storage, managed through MCP.',
  instruction:
    'Use the Floo tools to help the user ship and run web apps. Start with ' +
    'list_orgs and list_apps to see what already exists. Use create_app to ' +
    'create an app, plan_deploy before deploying, list_deploys and get_logs ' +
    'to check a deploy, and set_env_var for configuration. Report the app, ' +
    'the deploy and any log errors you find.',
  tools: [flooToolset],
});
