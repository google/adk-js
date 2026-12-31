# MCP tool

`McpToolset` connects to a Model Context Protocol server, discovers the tools it
advertises, and gives an agent one `McpTool` per remote tool. The rest of
`core/src/tools/mcp/` and the schema utilities re-exported alongside it handle
the transport session, server resources, and the bidirectional conversion
between Gemini function declarations and MCP JSON Schemas.

## Introduction

A tool server that speaks the Model Context Protocol already publishes its tool
names, descriptions, and JSON Schema parameters over the wire. Wrapping each
remote operation in a hand-written `FunctionTool` duplicates the schema in your
application and requires a code change whenever the server adds or updates a
tool. `McpToolset` queries the server at runtime through `MCPSessionManager` and
builds the `McpTool` wrappers automatically.

Reach for `McpToolset` when the target service is an MCP server reached over
standard input and output, Streamable HTTP, or HTTP with Server-Sent Events.
When the service is an ordinary HTTP API with an OpenAPI v3 specification, use
[OpenAPIToolset](../openapi_tool/index.md) instead. When you are building an MCP
server yourself and want to expose an existing ADK tool's parameter schema as
JSON Schema, use `genaiSchemaToJsonSchema` or `toJsonSchema`.

| Symbol                                     | You touch it when                                                                      |
| :----------------------------------------- | :------------------------------------------------------------------------------------- |
| `McpToolset`                               | You want an agent to discover and call tools from an MCP server.                       |
| `StdioConnectionParams`                    | The MCP server runs as a local child process over `stdin` and `stdout`.                |
| `StreamableHTTPConnectionParams`           | The MCP server exposes a Streamable HTTP endpoint.                                     |
| `SseConnectionParams` / `SseServerParams`  | The MCP server exposes an HTTP+SSE endpoint.                                           |
| `LoadMcpResourceTool`                      | You want the agent to list and read MCP server resources into the prompt context.      |
| `McpTool`                                  | You are wrapping a single MCP `Tool` definition directly rather than listing a server. |
| `MCPSessionManager`                        | You are managing MCP client sessions or building `McpTool` instances yourself.         |
| `retryOnErrors` / `RetryOnErrorsOptions`   | You want an async MCP helper to retry once on non-cancellation errors.                 |
| `genaiSchemaToJsonSchema` / `toJsonSchema` | You need the JSON Schema equivalent of a Gemini `Schema` or `SchemaLike`.              |
| `toGeminiSchema`                           | You need the Gemini `Schema` equivalent of an MCP or JSON Schema object.               |

## Get started

Give `McpToolset` a connection configuration and pass the toolset in the
agent's `tools` array. The example below launches a local MCP server script over
standard input and output and hands every tool it advertises to an `LlmAgent`.

```ts
import {LlmAgent, McpToolset} from '@google/adk';
import type {StdioConnectionParams} from '@google/adk';

const connectionParams: StdioConnectionParams = {
  type: 'StdioConnectionParams',
  serverParams: {
    command: 'node',
    args: ['mcp_server.mjs'],
  },
};

const mcpToolset = new McpToolset(connectionParams);

export const rootAgent = new LlmAgent({
  name: 'mcp_assistant',
  model: 'gemini-flash-latest',
  description: 'Answers questions using tools from a local MCP server.',
  instruction:
    'Use the MCP tools to look up information requested by the user.',
  tools: [mcpToolset],
});
```

When the MCP server runs over HTTP instead of a child process, pass
`StreamableHTTPConnectionParams` for the Streamable HTTP transport or
`SseConnectionParams` for the HTTP+SSE transport.

```ts
import {McpToolset} from '@google/adk';
import type {
  SseConnectionParams,
  StreamableHTTPConnectionParams,
} from '@google/adk';

const streamableParams: StreamableHTTPConnectionParams = {
  type: 'StreamableHTTPConnectionParams',
  url: 'http://localhost:8788/mcp',
};

const sseParams: SseConnectionParams = {
  type: 'SseConnectionParams',
  url: 'http://localhost:8090/sse',
  headers: {Authorization: 'Bearer demo-token'},
};

const streamableToolset = new McpToolset(streamableParams);
const sseToolset = new McpToolset(sseParams);
```

## How it works

Unlike a static specification parser, `McpToolset` does no network or process
I/O in its constructor. Discovery and execution happen on demand across short
sessions managed by `MCPSessionManager`.

**1. Discovery opens a session and lists the server's tools.** When the runner
or caller invokes `mcpToolset.getTools(context)`, `MCPSessionManager` lazily
imports `@modelcontextprotocol/sdk`, awaits `headerProvider(context)` when both
`headerProvider` and `context` are provided, opens a client connection using the
configured transport with those headers, calls `listTools()` with
`getRequestOptions(context?.invocationContext?.abortSignal)`, and closes the
discovery session in a `finally` block. The full `getTools` attempt is wrapped
in `retryOnErrors` with `context?.invocationContext?.abortSignal`, so a
non-cancellation error during session setup or `listTools()` triggers one retry.

**2. Each remote definition becomes an `McpTool`.** `McpToolset` wraps each
entry from `listTools()` in an `McpTool` and exposes the wrapped `Tool`
definition on `tool.rawMcpTool`. If the toolset was constructed with
`toolNamePrefix`, `getTools()` and `toolFilter` keep the unprefixed names and
`rawMcpTool` keeps the uncloned server `Tool` reference, while
`BaseToolset.getToolsWithPrefix()` (which `LlmAgent` calls) returns non-mutating
proxies named `${toolNamePrefix}_${tool.name}`. If the toolset was instead
constructed with the older `prefix` option, `getTools()` passes a shallow clone
renamed to `${prefix}_${tool.name}` before applying `toolFilter`. In both cases,
`McpTool` retains the unprefixed `originalName` for the wire call.

**3. Declarations emit JSON Schema by default.** When `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL` is enabled (the stable default), each `McpTool` emits `this.name`, `this.description`, `parametersJsonSchema` from `inputSchema`, and optional `responseJsonSchema` from `outputSchema`. Empty `{}` `outputSchema` values are omitted. `includeOutputSchema` controls `responseJsonSchema`: `true` always sends non-empty schemas, `false` never sends them, and `undefined` (default) drops schemas whose compact `JSON.stringify(outputSchema)` length exceeds 16,384 UTF-16 code units, logging a warning once per server tool name (and debug messages afterwards). Disable `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL` (via `ADK_DISABLE_JSON_SCHEMA_FOR_FUNC_DECL=1` or `withTemporaryFeatureOverride`) to fall back to `toGeminiSchema` for `parameters` and `response`, where JSON Schema type strings become Gemini `Type` enum values, nullable unions such as `['string', 'null']` or `anyOf` branches containing `{type: 'null'}` become `nullable: true`, and supported `format` values (`'int32'` and `'int64'` on `integer` or `number`, `'date-time'` and `'enum'` on `string`) are preserved while unsupported formats are dropped.

**4. Each tool call runs in its own session.** `McpTool` extends
`BaseAuthenticatedTool`. When the model invokes it, `runAsync` first checks
`requireConfirmation` (pausing with `skipSummarization = true` and requesting
approval before resolving credentials if needed). It then resolves a credential
when the tool has an `authConfig` (see
[Authenticating tool calls](#authenticating-tool-calls)), awaits `headerProvider`
with a `ReadonlyContext`, merges dynamic headers below explicit auth headers
(matched case-insensitively), opens a session through
`MCPSessionManager.createSession(headers)` wrapped in `retryOnErrors` (retrying
session creation once on non-cancellation errors while honoring
`toolContext.abortSignal`), calls `session.callTool` without retrying using the
unprefixed `originalName`, the model's arguments, and
`this.mcpSessionManager.getRequestOptions(toolContext.abortSignal)`, returns the
`CallToolResult`, and closes the session in `finally`. Calling
`mcpToolset.close()` closes any sessions that are still active on the session
manager.

## Configuration options

### McpToolset

`McpToolset` takes an `McpToolsetOptions` object,
`new McpToolset({connectionParams, toolFilter, toolNamePrefix, prefix, authConfig, headerProvider, requireConfirmation, includeOutputSchema})`,
or the positional arguments `new McpToolset(connectionParams, toolFilter, prefix)`.
Only the options object accepts `toolNamePrefix`, `headerProvider`, `requireConfirmation`, `includeOutputSchema`, and the authentication options.
The legacy names `MCPToolset`, `MCPToolsetOptions`, `MCPTool`, and
`MCPToolOptions` remain exported as `@deprecated` aliases to the same symbols.

| Option             | Type                        | Default     | Description                                                                                                         |
| :----------------- | :-------------------------- | :---------- | :------------------------------------------------------------------------------------------------------------------ |
| `connectionParams` | `MCPConnectionParams`       | required    | Transport parameters for `StdioConnectionParams`, `StreamableHTTPConnectionParams`, or `SseConnectionParams`.       |
| `toolFilter`       | `ToolPredicate \| string[]` | `[]`        | Selects which discovered tools `getTools()` returns.                                                                |
| `toolNamePrefix`   | `string`                    | `undefined` | Prepends `${toolNamePrefix}_` via `BaseToolset.getToolsWithPrefix()` without changing `getTools()` or `toolFilter`. |
| `prefix`           | `string`                    | `undefined` | Prepends `${prefix}_` inside `getTools()` before `toolFilter` runs.                                                 |
| `authConfig`       | `AuthConfig`                | `undefined` | Experimental. Authentication configuration given to every discovered `McpTool`; applies to tool calls only.         |
| `authScheme`       | `AuthScheme`                | `undefined` | Experimental. Alternative to `authConfig`: the auth scheme for every discovered `McpTool`.                          |
| `authCredential`      | `AuthCredential`            | `undefined` | The raw credential for `authScheme`. Requires `authScheme`.                                                         |
| `credentialKey`       | `string`                    | derived     | The credential service key for `authScheme`. Defaults to a key derived from `authScheme` and `authCredential`.      |
| `headerProvider`      | `McpHeaderProvider`         | `undefined` | Sync or async callback receiving `ReadonlyContext` to supply dynamic per-request HTTP headers.                      |
| `requireConfirmation` | `McpRequireConfirmation`    | `false`     | Boolean or sync/async `(args, toolContext?) => boolean` gate requiring human approval before running each tool.     |
| `includeOutputSchema` | `boolean`                   | `undefined` | Controls `responseJsonSchema` when `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL` is enabled: `true` always sends non-empty schemas, `false` never sends them, and `undefined` drops schemas over 16,384 UTF-16 code units. |

`toolFilter` accepts either a list of tool names or a `(tool, readonlyContext?) => boolean`
predicate. An empty array disables filtering and returns every tool.

Prefer `toolNamePrefix` over `prefix`: `toolNamePrefix` keeps `getTools()` and
`toolFilter` matching on the server's unprefixed tool names, preserves exact
object identity on `tool.rawMcpTool`, and applies `${toolNamePrefix}_` when
`LlmAgent` (or your code) calls `getToolsWithPrefix()`. Avoid setting both
`prefix` and `toolNamePrefix` together, because `getToolsWithPrefix()` applies
`toolNamePrefix` on top of names already prefixed by `prefix`. When using the
older `prefix` option with a string-array `toolFilter`, list the prefixed names
in `toolFilter` because `prefix` runs before filtering. Each `McpTool` exposes
the `@modelcontextprotocol/sdk` `Tool` definition it was constructed with via
the read-only `rawMcpTool` getter (including on proxies returned by
`getToolsWithPrefix()`).

### StdioConnectionParams

Use `StdioConnectionParams` when the MCP server runs as a local subprocess.

| Option         | Type                      | Default     | Description                                                                                                                                                    |
| :------------- | :------------------------ | :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `type`         | `'StdioConnectionParams'` | required    | Selects `StdioClientTransport`.                                                                                                                                |
| `serverParams` | `StdioServerParameters`   | required    | Command, arguments, environment, and working directory passed to the MCP SDK stdio transport.                                                                  |
| `timeout`      | `number`                  | `undefined` | Request timeout in seconds for stdio session initialization, tool discovery, resource operations, and tool execution. When unset, the MCP SDK default applies. |

`serverParams` is passed straight to `StdioClientTransport` from
`@modelcontextprotocol/sdk/client/stdio.js`, so any field supported by the MCP
SDK's `StdioServerParameters`, such as `command`, `args`, `env`, or `cwd`, works
without wrapper translation. `MCPSessionManager.getRequestOptions()` converts
`timeout` from seconds into milliseconds on the MCP SDK `RequestOptions`.

### StreamableHTTPConnectionParams

Use `StreamableHTTPConnectionParams` for MCP servers that implement the
Streamable HTTP transport.

| Option             | Type                                   | Default     | Description                                                                                                            |
| :----------------- | :------------------------------------- | :---------- | :--------------------------------------------------------------------------------------------------------------------- |
| `type`             | `'StreamableHTTPConnectionParams'`     | required    | Selects `StreamableHTTPClientTransport`.                                                                               |
| `url`              | `string`                               | required    | Endpoint URL of the Streamable HTTP MCP server.                                                                        |
| `transportOptions` | `StreamableHTTPClientTransportOptions` | `undefined` | Options forwarded to `StreamableHTTPClientTransport`, including `requestInit`, `reconnectionOptions`, and `sessionId`. |
| `header`           | `Record<string, unknown>`              | `undefined` | Deprecated fallback headers used only when `transportOptions.requestInit` is `undefined`.                              |
| `timeout`          | `number`                               | `undefined` | Connection timeout in seconds applied to `client.connect()`. When unset, the MCP SDK default applies.                  |
| `sseReadTimeout`   | `number`                               | `undefined` | Optional stream read timeout value carried on the parameter object.                                                    |
| `terminateOnClose` | `boolean`                              | `undefined` | Optional termination flag carried on the parameter object.                                                             |

`MCPSessionManager` merges the ADK tracking headers, `x-goog-api-client` and
`user-agent`, into `transportOptions.requestInit.headers` on a fresh copy so the
caller's `transportOptions` object is never mutated. Prefer
`transportOptions.requestInit.headers` over the deprecated `header` field: once
`transportOptions.requestInit` is defined, `header` is ignored.

### SseConnectionParams

Use `SseConnectionParams`, also exported under the alias `SseServerParams`, for
MCP servers that implement the HTTP+SSE transport.

| Option             | Type                        | Default     | Description                                                                                                         |
| :----------------- | :-------------------------- | :---------- | :------------------------------------------------------------------------------------------------------------------ |
| `type`             | `'SseConnectionParams'`     | required    | Selects `SSEClientTransport`.                                                                                       |
| `url`              | `string`                    | required    | SSE endpoint URL of the MCP server.                                                                                 |
| `headers`          | `Record<string, unknown>`   | `undefined` | HTTP headers merged into `requestInit.headers` when `transportOptions.requestInit` is `undefined`.                  |
| `header`           | `Record<string, unknown>`   | `undefined` | Deprecated alias for `headers`; takes precedence over `headers` when `transportOptions.requestInit` is `undefined`. |
| `transportOptions` | `SSEClientTransportOptions` | `undefined` | Options forwarded to `SSEClientTransport`, including `eventSourceInit` and `requestInit`.                           |
| `timeout`          | `number`                    | `undefined` | Connection timeout in seconds applied to `client.connect()`. When unset, the MCP SDK default applies.               |
| `sseReadTimeout`   | `number`                    | `undefined` | Optional SSE read timeout value carried on the parameter object.                                                    |

As with Streamable HTTP, `MCPSessionManager` merges the ADK tracking headers
into `requestInit.headers` without mutating the input object. When
`transportOptions.requestInit` is provided, its `headers` win over both `header`
and `headers`.

## Advanced applications

### Loading MCP server resources into the prompt

MCP servers can advertise named resources alongside tools. `McpToolset` exposes
`listResources()`, `getResourceInfo(name)`, and `readResource(name)` for manual
access, and `LoadMcpResourceTool` packages that flow into a tool the model can
call on its own.

```ts
import {LlmAgent, LoadMcpResourceTool, McpToolset} from '@google/adk';
import type {StdioConnectionParams} from '@google/adk';

const connectionParams: StdioConnectionParams = {
  type: 'StdioConnectionParams',
  serverParams: {command: 'node', args: ['mcp_server.mjs']},
};

const mcpToolset = new McpToolset(connectionParams);
const loadMcpResource = new LoadMcpResourceTool(mcpToolset);

export const rootAgent = new LlmAgent({
  name: 'resource_reader_agent',
  model: 'gemini-flash-latest',
  description: 'Reads MCP server resources and answers questions about them.',
  tools: [mcpToolset, loadMcpResource],
});
```

Before each model call, `LoadMcpResourceTool.processLlmRequest` calls
`mcpToolset.listResources()`. When the server advertises resources, the tool
appends system instructions naming them and telling the model to call
`load_mcp_resource` with `resource_names`. On the turn after the model calls
`load_mcp_resource`, `processLlmRequest` reads each requested resource through
`mcpToolset.readResource(name)` and appends the text or base64-encoded binary
`inlineData` parts to the outgoing `LlmRequest`.

### Authenticating tool calls

Authentication is experimental. Give `McpToolset` an `authConfig` to send a
credential with each tool call. Every `McpTool` that `getTools()` returns
carries the same `authConfig`, and resolves the credential through the
`BaseAuthenticatedTool` flow before it opens the session for the call. If no
credential is available yet, for example before the user completes an OAuth2
consent, the tool asks the client for one with `toolContext.requestCredential`
and returns `'Pending User Authorization.'` instead of calling the server.

The example below sends an API key in the `X-API-Key` header of a Streamable
HTTP server. An API key, like other simple credentials, goes in
`rawAuthCredential` and needs no exchange.

```ts
import {AuthCredentialTypes, McpToolset} from '@google/adk';

const apiKeyToolset = new McpToolset({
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

For OAuth2, give the scheme and the client credentials. The client runs the
consent flow; ADK exchanges the authorization code and sends the access token.

```ts
import {AuthCredentialTypes, McpToolset} from '@google/adk';

const oauthToolset = new McpToolset({
  connectionParams: {
    type: 'SseConnectionParams',
    url: 'https://mcp.example.com/sse',
  },
  authConfig: {
    authScheme: {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://auth.example.com/authorize',
          tokenUrl: 'https://auth.example.com/token',
          scopes: {'tools.read': 'Call the MCP tools'},
        },
      },
    },
    rawAuthCredential: {
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {
        clientId: process.env.MCP_CLIENT_ID,
        clientSecret: process.env.MCP_CLIENT_SECRET,
      },
    },
    credentialKey: 'mcp-oauth2',
  },
});
```

Instead of an `authConfig`, you can give `authScheme` and `authCredential`, as
the OpenAPI and API Hub toolsets take them. Without a `credentialKey`, the
toolset derives one from the scheme and the credential, leaving out the OAuth2
fields that change during sign-in (`state`, `authCode`, `accessToken` and the
like), so the key stays the same before and after the user signs in. Giving
`authConfig` together with any of `authScheme`, `authCredential` or
`credentialKey` throws an error, and so does `authCredential` or
`credentialKey` without `authScheme`.

```ts
import {AuthCredentialTypes, McpToolset} from '@google/adk';

const schemeToolset = new McpToolset({
  connectionParams: {
    type: 'StreamableHTTPConnectionParams',
    url: 'http://localhost:8788/mcp',
  },
  authScheme: {type: 'apiKey', in: 'header', name: 'X-API-Key'},
  authCredential: {
    authType: AuthCredentialTypes.API_KEY,
    apiKey: process.env.MCP_API_KEY,
  },
});
```

`McpTool` turns the resolved credential into HTTP headers:

| Credential                                     | Headers sent                                                       |
| :--------------------------------------------- | :----------------------------------------------------------------- |
| OAuth2 with `accessToken`                      | `Authorization: Bearer <accessToken>`; no header without a token   |
| HTTP `bearer` with `token`                     | `Authorization: Bearer <token>`                                    |
| HTTP `basic` with `username` and `password`    | `Authorization: Basic <base64(username:password)>`                 |
| HTTP with another scheme and `token`           | `Authorization: <scheme> <token>`                                  |
| HTTP `additionalHeaders`                       | Added to the headers above; replaces a header of the same name     |
| API key with an `apiKey` scheme `in: 'header'` | `<scheme name>: <apiKey>`; another location or a blank name throws |
| Service account                                | None; a warning is logged, because it must be exchanged beforehand |

The headers are added on top of the connection's own headers
(`transportOptions.requestInit.headers`, or `header`/`headers` when
`requestInit` is absent). Header names are compared case-insensitively, so one
header is never sent twice in different casings, and the authentication header
wins. The ADK tracking headers are still merged in.

`McpTool` also takes an `McpToolOptions` object,
`new McpTool({mcpTool, mcpSessionManager, originalName, authConfig, headerProvider, requireConfirmation, includeOutputSchema})`, when you
build tools yourself. It accepts the same `authScheme`, `authCredential`,
`credentialKey`, `headerProvider`, `requireConfirmation`, and `includeOutputSchema` options as `McpToolset`, and exposes `tool.rawMcpTool` to read
back the MCP `Tool` definition it was constructed with.

### Providing dynamic per-request headers

Pass `headerProvider` (`McpHeaderProvider`) to `McpToolset` or `McpTool` when HTTP headers depend on the current `ReadonlyContext` (for example, a session identifier or tenant header from session state):

```ts
import {McpToolset, type McpHeaderProvider} from '@google/adk';

const headerProvider: McpHeaderProvider = (readonlyContext) => ({
  'X-Session-Id': readonlyContext.sessionId,
});

const tenantToolset = new McpToolset({
  connectionParams: {
    type: 'StreamableHTTPConnectionParams',
    url: 'http://localhost:8788/mcp',
  },
  headerProvider,
});
```

The callback may return headers synchronously or as a `Promise`. Returned header names and values are validated, throwing `InputValidationError` on invalid header names, control characters, or non-string values. When combined with `authConfig` or `authScheme`, explicit authentication headers take case-insensitive precedence over conflicting headers returned by `headerProvider`. `McpToolset.getTools(context)` invokes `headerProvider(context)` only when `context` is provided.

### Requiring user confirmation before tool calls

Pass `requireConfirmation` (`McpRequireConfirmation`) to pause execution and request human approval before invoking the MCP server. It accepts either a boolean or a sync/async predicate `(args, toolContext?) => boolean`:

```ts
import {McpToolset, type McpRequireConfirmation} from '@google/adk';

const requireConfirmation: McpRequireConfirmation = (args) =>
  args['action'] === 'delete';

const gatedToolset = new McpToolset({
  connectionParams: {
    type: 'StreamableHTTPConnectionParams',
    url: 'http://localhost:8788/mcp',
  },
  requireConfirmation,
});
```

When confirmation is required and `toolContext.toolConfirmation` is absent, `McpTool.runAsync` calls `toolContext.requestConfirmation`, sets `toolContext.actions.skipSummarization = true` so the turn pauses cleanly, and returns `{error: 'This tool call requires confirmation, please approve or reject.'}`. On resume, the runner's confirmation request processor calls `McpTool.checkRequireConfirmation` to validate the approval before re-running the tool (or returning `{error: 'This tool call is rejected.'}` if denied).

### Retrying transient MCP errors

`retryOnErrors(fn, options?)` wraps an async function so a failure on the first attempt logs at `debug` and runs the function one more time:

```ts
import {retryOnErrors, type RetryOnErrorsOptions} from '@google/adk';

const options: RetryOnErrorsOptions = {
  signal: abortController.signal,
  operationName: 'connectMcp',
};

const connectWithRetry = retryOnErrors(
  () => sessionManager.createSession(),
  options,
);
const client = await connectWithRetry();
```

Cancellation errors are never retried. When `options.signal?.aborted` is `true`, or when the thrown error (or any error in its `.cause` chain) has `name` set to `'AbortError'` or `'InvocationAbortedError'`, `retryOnErrors` rethrows the original error immediately.

`McpToolset.getTools(context)` wraps discovery in `retryOnErrors`, and `McpTool` wraps `MCPSessionManager.createSession(headers)` in `retryOnErrors`. Remote `session.callTool(...)` requests are intentionally not retried so non-idempotent tools never run twice on the server, and `listResources()`, `getResourceInfo()`, and `readResource()` do not retry.

### Exposing an ADK tool schema from an MCP server

When you already have an ADK `BaseTool`, such as a `FunctionTool`, and want to
serve it from an MCP server built with `@modelcontextprotocol/sdk/server`,
extract the tool's `FunctionDeclaration` via `tool._getDeclaration()` and
convert `declaration.parameters` into a JSON Schema object with
`genaiSchemaToJsonSchema`.

```ts
import {FunctionTool, genaiSchemaToJsonSchema} from '@google/adk';
import {z} from 'zod';

const lookupTicket = new FunctionTool({
  name: 'lookup_ticket',
  description: 'Looks up a support ticket by its identifier.',
  parameters: z.object({
    ticketId: z.string().describe('The ticket identifier, such as T-100.'),
  }),
  execute: async ({ticketId}) => ({ticketId, status: 'open'}),
});

const declaration = lookupTicket._getDeclaration();
const mcpToolDefinition = {
  name: lookupTicket.name,
  description: lookupTicket.description,
  inputSchema:
    declaration?.parametersJsonSchema ??
    (declaration?.parameters
      ? genaiSchemaToJsonSchema(declaration.parameters)
      : {}),
};
```

`mcpToolDefinition` has the MCP `Tool` shape `{name, description, inputSchema}`,
ready to return from a `ListToolsRequestSchema` handler.

### Converting schemas directly

The schema conversion functions are also exported for callers that translate
schemas outside a tool wrapper. `toGeminiSchema` converts a JSON Schema or
OpenAPI schema into a `@google/genai` `Schema`, and `genaiSchemaToJsonSchema`
converts a Gemini `Schema` into a standard JSON Schema record. For callers
holding either a Gemini `Schema` or a Zod schema, `toJsonSchema` accepts both.

```ts
import {genaiSchemaToJsonSchema, toGeminiSchema} from '@google/adk';

const geminiSchema = toGeminiSchema({
  type: 'object',
  properties: {
    query: {type: 'string'},
  },
  required: ['query'],
});

const jsonSchema = geminiSchema ? genaiSchemaToJsonSchema(geminiSchema) : {};
```

## Limitations

**Optional peer dependency.** `@modelcontextprotocol/sdk` is an optional peer
dependency loaded lazily when `MCPSessionManager.createSession()` runs. Install
it in any application that opens an MCP session; without it, `createSession()`
throws an error naming the missing package. Schema helpers such as
`genaiSchemaToJsonSchema`, `toJsonSchema`, and `toGeminiSchema` run without the
MCP SDK package installed at runtime.

**Per-operation sessions and connect cleanup.** `McpToolset.getTools()`, `listResources()`,
`getResourceInfo()`, `readResource()`, and `McpTool.runAsync()` each open a
client session and close it in a `finally` block. If `client.connect()` fails
inside `MCPSessionManager.createSession()`, the session manager calls
`client.close()` (logging any cleanup failure as a warning without masking the
original connect error) before rethrowing with `{cause}`. In `readResource(name)`,
resolving the resource name to a URI via `getResourceInfo(name)` and reading the
resource contents open two sequential sessions. A stdio MCP server therefore
starts a fresh subprocess for each discovery or tool call unless the server is
hosted externally over Streamable HTTP or SSE.

**Authentication is experimental and covers tool calls only.**
`McpToolset.getTools()`, `listResources()`, `getResourceInfo()`, and
`readResource()` send no `authConfig` headers, so configure discovery
credentials on the connection parameters. `headerProvider` applies to
`getTools(context)` (when `context` is supplied) and to `McpTool` calls, not
to `listResources()`, `getResourceInfo()`, or `readResource()`. Stdio connections
ignore HTTP headers. API keys are supported only in a header.

**Predicate filter evaluates with optional context.** Passing a `ToolPredicate` function as
`toolFilter` evaluates the predicate for every discovered tool. When `getTools()` is called without
a context argument, the predicate receives `undefined` for its second parameter.

**Timeout fields on connection parameters.**
`StdioConnectionParams.timeout` is in seconds. When it is set,
`MCPSessionManager` applies it to `client.connect()` and
`MCPSessionManager.getRequestOptions()` applies it to stdio `listTools`,
`listResources`, `readResource`, and `callTool` requests. For
`StreamableHTTPConnectionParams` and `SseConnectionParams`, `timeout` (in
seconds) applies only to `client.connect()`, while `getRequestOptions()` omits
it so per-request timeouts use the MCP SDK default. The `sseReadTimeout` and
`terminateOnClose` fields on `StreamableHTTPConnectionParams` and
`SseConnectionParams` are accepted on the parameter interfaces for
configuration compatibility; configure HTTP/SSE transport-level options through
`transportOptions` when the MCP SDK transport requires them.

## Related samples

- [MCP tool](../../../../samples/tools/mcp_tool/README.md) - Connects an agent to a local stdio MCP server, loads MCP resources, and converts an ADK `FunctionTool` schema into an MCP `Tool` definition with `genaiSchemaToJsonSchema`.
- [Tool samples](../../../../samples/tools/README.md) - The tool sample category, how to run and type-check the samples, and what CI verifies.
