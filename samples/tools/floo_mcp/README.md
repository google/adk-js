# Floo MCP

## Overview

Floo - build and run production web apps with your agent: hosting, Postgres,
auth, scheduled jobs and storage, managed through MCP.

`McpToolset` connects to Floo's remote MCP server at
`https://api.getfloo.com/mcp` over Streamable HTTP, discovers the tools it
advertises, and gives the agent one `McpTool` per remote operation. There is
no local server to spawn and no Floo SDK to install: the sample is a single
`StreamableHTTPConnectionParams` plus a Bearer header.

- `floo_deploy_agent` receives the full `McpToolset`, including tools such as
  `list_orgs`, `list_apps`, `create_app`, `plan_deploy`, `list_deploys`,
  `get_logs` and `set_env_var`, plus Floo's sandbox tools.
- Authentication is the user's Floo API key, sent as
  `Authorization: Bearer $FLOO_KEY` through
  `transportOptions.requestInit.headers`. Floo also supports OAuth; see the
  Floo MCP guide linked below.

## Requirements

- `GEMINI_API_KEY`, for the model. A `.env` file in the working directory is
  loaded automatically.
- `FLOO_KEY`, a Floo API key. Set `FLOO_MCP_URL` only to point at a different
  Floo MCP endpoint; it defaults to `https://api.getfloo.com/mcp`.
- `@modelcontextprotocol/sdk`, the optional peer dependency `McpToolset`
  loads lazily.

## Running

Build once, then run the sample:

```bash
npm run build
npm run ts:check:samples
npm run sample -- samples/tools/floo_mcp/agent.ts
```

## Sample Inputs

- `list my Floo apps`

  `floo_deploy_agent` calls `list_orgs` and `list_apps` on the Floo server
  and reports the apps it finds.

- `create a new app and plan its first deploy`

  `floo_deploy_agent` calls `create_app`, then `plan_deploy`, and reports the
  plan before anything is deployed.

- `show me the logs for my last deploy`

  `floo_deploy_agent` calls `list_deploys`, then `get_logs`, and summarizes
  any errors in the output.

## How To

**Connect to a remote server over Streamable HTTP.** Unlike the bundled
`mcp_tool` sample, there is no subprocess: `StreamableHTTPConnectionParams`
points straight at the remote URL, and the Bearer header rides on
`transportOptions.requestInit.headers` (the deprecated top-level `header`
field is ignored when `transportOptions` is set).

```ts
const connectionParams: StreamableHTTPConnectionParams = {
  type: 'StreamableHTTPConnectionParams',
  url: 'https://api.getfloo.com/mcp',
  transportOptions: {
    requestInit: {
      headers: {Authorization: `Bearer ${process.env.FLOO_KEY}`},
    },
  },
};

const flooToolset = new McpToolset(connectionParams);
```

## Related Guides

- [MCP tool](../../../docs/guides/tools/mcp_tool/index.md) - Connecting `McpToolset` over stdio, Streamable HTTP, or SSE, reading MCP resources, and converting schemas with `toGeminiSchema` and `genaiSchemaToJsonSchema`.
- [Floo MCP guide](https://getfloo.com/docs/guides/mcp) - Floo's remote MCP server, its OAuth and API key auth, and the full tool list.
