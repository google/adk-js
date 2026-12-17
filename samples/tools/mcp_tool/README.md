# MCP tool

## Overview

`McpToolset` connects to a Model Context Protocol server, discovers the tools it
advertises, and gives an agent one `McpTool` per remote operation. This sample
spawns `mcp_server.mjs`, a local stdio MCP server sitting beside `agent.ts`, and
exercises the whole MCP workflow without an external service:

- `mcp_server.mjs` defines an ADK `FunctionTool` (`lookup_service_status`) and
  converts its declaration parameters into an MCP `Tool` schema with
  `genaiSchemaToJsonSchema`, alongside a `list_incidents` tool and an
  `oncall_runbook` text resource.
- `mcp_oncall_agent` receives the full `McpToolset` plus `LoadMcpResourceTool`
  so it can call every server tool and load `oncall_runbook` into the prompt.
- `status_agent` receives a second `McpToolset` configured with
  `toolNamePrefix: 'ops'` and `toolFilter: ['lookup_service_status']`.

Set `GEMINI_API_KEY` to run the agent against the bundled stdio server, or set
`MCP_SSE_URL` (and optionally `MCP_SSE_TOKEN`) to connect over
`SseConnectionParams` instead:

```bash
npm run build
npm run ts:check:samples
npm run sample -- samples/tools/mcp_tool/agent.ts
```

## Sample Inputs

- `check the health of the checkout service`

  `mcp_oncall_agent` transfers to `status_agent`, which calls the prefixed tool
  `ops_lookup_service_status` with `{"service": "checkout"}`. The MCP server
  receives the unprefixed name `lookup_service_status` and returns
  `{"service": "checkout", "status": "healthy", "latencyMs": 42}`.

- `list all active incidents`

  `mcp_oncall_agent` calls `list_incidents` directly on `mcpToolset` and reports
  incident `INC-1042` on the `search` service.

- `is the search service healthy, and what does the oncall runbook say to do?`

  `mcp_oncall_agent` calls `lookup_service_status` for `search`, calls
  `load_mcp_resource` with `{"resource_names": ["oncall_runbook"]}` to read the
  `runbook://oncall/triage` resource into the next model request, and follows
  the runbook to inspect `list_incidents` and recommend escalation.

## Graph

```mermaid
graph TD
    RootAgent["mcp_oncall_agent"] -->|all tools| MainToolset("McpToolset")
    RootAgent -->|loads resources| ResourceTool("LoadMcpResourceTool")
    MainToolset --> LookupStatus("lookup_service_status")
    MainToolset --> ListIncidents("list_incidents")
    ResourceTool --> Runbook("oncall_runbook")
    RootAgent -->|transfers to| StatusAgent["status_agent"]
    StatusAgent -->|toolNamePrefix + toolFilter| StatusToolset("McpToolset (ops)")
    StatusToolset --> PrefixedLookup("ops_lookup_service_status")
```

## How To

**Connect over stdio or HTTP+SSE.** `StdioConnectionParams` launches a local
subprocess; `SseConnectionParams` connects to an HTTP+SSE endpoint and merges
any `headers` with the ADK tracking headers.

```ts
const stdioParams: StdioConnectionParams = {
  type: 'StdioConnectionParams',
  serverParams: {
    command: process.execPath,
    args: [SERVER_SCRIPT],
  },
};

const sseParams: SseConnectionParams | undefined = process.env.MCP_SSE_URL
  ? {
      type: 'SseConnectionParams',
      url: process.env.MCP_SSE_URL,
      headers: process.env.MCP_SSE_TOKEN
        ? {Authorization: `Bearer ${process.env.MCP_SSE_TOKEN}`}
        : undefined,
    }
  : undefined;
```

**Namespace and filter a toolset for a sub-agent.** `McpToolset` runs
`toolFilter` against the server's unprefixed tool names (`getTools()` returns
unprefixed `McpTool` instances whose `rawMcpTool` getter holds the original
server `Tool` definition), while `LlmAgent` calls `getToolsWithPrefix()` to
expose `ops_lookup_service_status` to `status_agent` without mutating the
underlying tool. `McpTool` sends the unprefixed name `lookup_service_status`
when calling the server.

```ts
const statusToolset = new McpToolset({
  connectionParams,
  toolFilter: ['lookup_service_status'],
  toolNamePrefix: 'ops',
  headerProvider: (readonlyContext) => ({
    'X-Session-Id': readonlyContext.sessionId,
  }),
});
```

**Supply dynamic headers or require confirmation.** `headerProvider` receives a
`ReadonlyContext` during `getTools(context)` and tool execution (with explicit
auth headers taking case-insensitive precedence). Pass `requireConfirmation` as
a boolean or `(args, toolContext?) => boolean` predicate when calls need human
approval before reaching the MCP server:

```ts
const gatedToolset = new McpToolset({
  connectionParams,
  requireConfirmation: (args) => args['action'] === 'restart',
});
```

**Authenticate tool calls (experimental).** Pass the options object with an
`authConfig` to send a credential with each tool call to an HTTP MCP server.
The bundled stdio server takes no credentials, and stdio connections ignore
authentication headers, so this sample's agent does not use it.

```ts
import {AuthCredentialTypes, McpToolset} from '@google/adk';

const authToolset = new McpToolset({
  connectionParams: {
    type: 'StreamableHTTPConnectionParams',
    url: 'http://localhost:8788/mcp',
  },
  authConfig: {
    authScheme: {type: 'apiKey', in: 'header', name: 'X-API-Key'},
    rawAuthCredential: {
      authType: AuthCredentialTypes.API_KEY,
      apiKey: process.env.MCP_API_KEY,
    },
    credentialKey: 'mcp-api-key',
  },
});
```

The options object also takes `authScheme` and `authCredential` in place of
`authConfig`; the credential key is then derived from them unless you give
`credentialKey`.

**Load MCP server resources into the prompt.** `LoadMcpResourceTool` lists the
server's resources before each model call and reads the ones the model requests
via `load_mcp_resource`.

```ts
const mcpToolset = new McpToolset(connectionParams);
const loadMcpResource = new LoadMcpResourceTool(mcpToolset);
```

**Expose an ADK tool schema from an MCP server.** Inside `mcp_server.mjs`,
`genaiSchemaToJsonSchema` converts a `FunctionTool` declaration schema into the
MCP `Tool` `inputSchema` returned from `ListToolsRequestSchema`.

```ts
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [lookupServiceStatusMcpTool, listIncidentsTool],
}));
```

## Related Guides

- [MCP tool](../../../docs/guides/tools/mcp_tool/index.md) - Connecting `McpToolset` over stdio, Streamable HTTP, or SSE, reading MCP resources, and converting schemas with `toGeminiSchema` and `genaiSchemaToJsonSchema`.
