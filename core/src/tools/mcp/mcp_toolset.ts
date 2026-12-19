/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  BlobResourceContents,
  ListToolsResult,
  ReadResourceResult,
  Resource,
  TextResourceContents,
} from '@modelcontextprotocol/sdk/types.js';

import {ReadonlyContext} from '../../agents/readonly_context.js';
import {AuthCredential} from '../../auth/auth_credential.js';
import {AuthScheme} from '../../auth/auth_schemes.js';
import {AuthConfig} from '../../auth/auth_tool.js';
import {logger} from '../../utils/logger.js';
import {BaseTool} from '../base_tool.js';
import {BaseToolset, ToolPredicate} from '../base_toolset.js';

import {mergeHeaders, resolveAuthConfig} from './mcp_auth_utils.js';
import {MCPConnectionParams, MCPSessionManager} from './mcp_session_manager.js';
import {
  McpTool,
  type McpHeaderProvider,
  type McpRequireConfirmation,
} from './mcp_tool.js';

export type {
  SseConnectionParams,
  SseServerParams,
} from './mcp_session_manager.js';

/**
 * Options for the {@link McpToolset} constructor.
 */
export interface McpToolsetOptions {
  /** How to connect to the MCP server. */
  connectionParams: MCPConnectionParams;
  /** Restricts which tools reach the model, by name or predicate. */
  toolFilter?: ToolPredicate | string[];
  /**
   * Prefixes every discovered tool name inside {@link McpToolset.getTools} with
   * `${prefix}_` before `toolFilter` is applied. Prefer {@link toolNamePrefix}
   * when `getTools()` and `toolFilter` should keep unprefixed names, and avoid
   * setting both `prefix` and `toolNamePrefix` together because
   * {@link BaseToolset.getToolsWithPrefix} applies both prefixes.
   */
  prefix?: string;
  /**
   * Prefix that {@link BaseToolset.getToolsWithPrefix} prepends to each tool
   * name as `${toolNamePrefix}_` without mutating {@link McpToolset.getTools}
   * or changing `toolFilter` matching. Avoid combining with {@link prefix},
   * which applies both prefixes in `getToolsWithPrefix()`.
   */
  toolNamePrefix?: string;
  /**
   * The authentication configuration given to every discovered
   * {@link McpTool}. It applies to tool calls only, not to tool discovery or
   * resource reads. Give either this or `authScheme`, not both.
   */
  authConfig?: AuthConfig;
  /**
   * The auth scheme given to every discovered {@link McpTool}. With
   * `authCredential` and `credentialKey`, an alternative to `authConfig`.
   */
  authScheme?: AuthScheme;
  /** The raw credential for `authScheme`. Requires `authScheme`. */
  authCredential?: AuthCredential;
  /**
   * The key the credential is saved under in the credential service. Requires
   * `authScheme`. Defaults to a key derived from `authScheme` and
   * `authCredential`.
   */
  credentialKey?: string;
  /**
   * Whether discovered tools require user confirmation before running: a
   * boolean, or a predicate over the call arguments and tool context. Defaults
   * to `false`.
   */
  requireConfirmation?: McpRequireConfirmation;
  /**
   * Callback that supplies dynamic per-request HTTP headers from the current
   * invocation's {@link ReadonlyContext} for both tool discovery (`getTools`)
   * and discovered {@link McpTool} calls.
   */
  headerProvider?: McpHeaderProvider;
  /**
   * Controls whether discovered tools send `outputSchema` as
   * `responseJsonSchema` when `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL` is
   * enabled: `true` always sends non-empty schemas, `false` never sends them,
   * and `undefined` (default) drops schemas whose compact serialized length
   * exceeds 16,384 UTF-16 code units.
   */
  includeOutputSchema?: boolean;
}

function isMcpToolsetOptions(
  arg: MCPConnectionParams | McpToolsetOptions,
): arg is McpToolsetOptions {
  return typeof arg === 'object' && arg !== null && 'connectionParams' in arg;
}

/**
 * A toolset that dynamically discovers and provides tools from a Model Context
 * Protocol (MCP) server.
 *
 * This class connects to an MCP server, retrieves the list of available tools,
 * and wraps each of them in an {@link McpTool} instance. This allows the agent
 * to seamlessly use tools from an external MCP-compliant service.
 *
 * The toolset can be configured with a filter to selectively expose a subset
 * of the tools provided by the MCP server.
 *
 * It can also be configured with `toolNamePrefix` (applied non-mutatingly by
 * {@link BaseToolset.getToolsWithPrefix}, e.g. by `LlmAgent`, while
 * `getTools()` and `toolFilter` keep unprefixed names) or with `prefix`
 * (applied inside `getTools()` before `toolFilter`). When the LLM invokes a
 * prefixed tool, the underlying `McpTool` sends its original unprefixed name
 * to the MCP server.
 *
 * @example
 * ```ts
 * import {McpToolset} from '@google/adk';
 * import type {StreamableHTTPConnectionParams} from '@google/adk';
 *
 * const connectionParams: StreamableHTTPConnectionParams = {
 *   type: 'StreamableHTTPConnectionParams',
 *   url: 'http://localhost:8788/mcp',
 * };
 *
 * const mcpToolset = new McpToolset(connectionParams);
 * const tools = await mcpToolset.getTools();
 * ```
 *
 * @example
 * ```ts
 * import {McpToolset} from '@google/adk';
 * import type {SseConnectionParams} from '@google/adk';
 *
 * const sseParams: SseConnectionParams = {
 *   type: 'SseConnectionParams',
 *   url: 'http://localhost:8090/sse',
 * };
 *
 * const sseToolset = new McpToolset(sseParams);
 * const sseTools = await sseToolset.getTools();
 * ```
 *
 * @example
 * ```ts
 * import {AuthCredentialTypes, McpToolset} from '@google/adk';
 *
 * const authToolset = new McpToolset({
 *   connectionParams: {
 *     type: 'StreamableHTTPConnectionParams',
 *     url: 'http://localhost:8788/mcp',
 *   },
 *   authConfig: {
 *     authScheme: {type: 'apiKey', in: 'header', name: 'X-API-Key'},
 *     rawAuthCredential: {
 *       authType: AuthCredentialTypes.API_KEY,
 *       apiKey: process.env.MCP_API_KEY,
 *     },
 *     credentialKey: 'mcp-api-key',
 *   },
 * });
 * ```
 *
 * Instead of `authConfig`, the options can give `authScheme`, an optional
 * `authCredential` and an optional `credentialKey`.
 *
 * Authentication is experimental. With an `authConfig`, each tool call sends
 * the resolved credential as HTTP headers; see {@link McpTool}. Dynamic headers
 * from `headerProvider` apply during `getTools(context)` when a context is
 * supplied and on every discovered tool call, while `requireConfirmation` gates
 * execution of discovered tools on human approval.
 */
export class McpToolset extends BaseToolset {
  private readonly mcpSessionManager: MCPSessionManager;
  private readonly authConfig?: AuthConfig;
  private readonly requireConfirmation: McpRequireConfirmation;
  private readonly headerProvider?: McpHeaderProvider;
  private readonly includeOutputSchema?: boolean;

  /**
   * @param options The connection parameters, tool filter, prefixing options,
   *     and optional authentication, confirmation, and header-provider
   *     configuration.
   */
  constructor(options: McpToolsetOptions);
  /**
   * @param connectionParams How to connect to the MCP server.
   * @param toolFilter Restricts which tools reach the model, by name or
   *     predicate.
   * @param prefix Prefixes every discovered tool name with `${prefix}_`.
   */
  constructor(
    connectionParams: MCPConnectionParams,
    toolFilter?: ToolPredicate | string[],
    prefix?: string,
  );
  constructor(
    paramsOrOptions: MCPConnectionParams | McpToolsetOptions,
    toolFilter: ToolPredicate | string[] = [],
    prefix?: string,
  ) {
    const options = isMcpToolsetOptions(paramsOrOptions)
      ? paramsOrOptions
      : {connectionParams: paramsOrOptions, toolFilter, prefix};
    if (!options.connectionParams) {
      throw new Error('MCPToolset needs connectionParams.');
    }
    super({
      toolFilter: options.toolFilter ?? [],
      prefix: options.prefix,
      toolNamePrefix: options.toolNamePrefix,
    });
    if (options.prefix && options.toolNamePrefix) {
      logger.warn(
        'McpToolset received both prefix and toolNamePrefix; getToolsWithPrefix() will apply toolNamePrefix on top of prefix.',
      );
    }
    this.mcpSessionManager = new MCPSessionManager(options.connectionParams);
    this.authConfig = resolveAuthConfig(options, 'MCPToolset');
    this.requireConfirmation = options.requireConfirmation ?? false;
    this.headerProvider = options.headerProvider;
    this.includeOutputSchema = options.includeOutputSchema;
  }

  async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    let headers: Record<string, string> | undefined;
    if (this.headerProvider && context) {
      const providedHeaders = await this.headerProvider(context);
      const mergedHeaders = mergeHeaders(providedHeaders);
      if (Object.keys(mergedHeaders).length > 0) {
        headers = mergedHeaders;
      }
    }
    const session = await this.mcpSessionManager.createSession(headers);

    const toolDefinitions: ListToolsResult['tools'] = [];
    try {
      let cursor: string | undefined;
      do {
        const result = await session.listTools(
          cursor === undefined ? undefined : {cursor},
          this.mcpSessionManager.getRequestOptions(),
        );
        toolDefinitions.push(...result.tools);
        cursor = result.nextCursor;
      } while (cursor !== undefined);
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }
    logger.debug(`number of tools: ${toolDefinitions.length}`);
    for (const tool of toolDefinitions) {
      logger.debug(`tool: ${tool.name}`);
    }

    const tools = toolDefinitions.map((tool) => {
      const mcpTool = this.prefix
        ? {...tool, name: `${this.prefix}_${tool.name}`}
        : tool;
      return new McpTool({
        mcpTool,
        mcpSessionManager: this.mcpSessionManager,
        originalName: tool.name,
        authConfig: this.authConfig,
        requireConfirmation: this.requireConfirmation,
        headerProvider: this.headerProvider,
        includeOutputSchema: this.includeOutputSchema,
      });
    });

    return tools.filter((tool) => this.isToolSelected(tool, context));
  }

  /**
   * Lists the names of the resources advertised by the MCP server.
   *
   * @return The resource names available on the server.
   */
  async listResources(): Promise<string[]> {
    const session = await this.mcpSessionManager.createSession();
    try {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const result = await session.listResources(
          cursor === undefined ? undefined : {cursor},
          this.mcpSessionManager.getRequestOptions(),
        );
        names.push(...result.resources.map((resource) => resource.name));
        cursor = result.nextCursor;
      } while (cursor !== undefined);
      return names;
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }
  }

  /**
   * Returns metadata for the resource whose name matches `name`.
   *
   * @param name The advertised name of the resource.
   * @return The matching MCP `Resource`.
   * @throws If no resource with the given name is advertised by the server.
   */
  async getResourceInfo(name: string): Promise<Resource> {
    const session = await this.mcpSessionManager.createSession();
    try {
      let cursor: string | undefined;
      do {
        const result = await session.listResources(
          cursor === undefined ? undefined : {cursor},
          this.mcpSessionManager.getRequestOptions(),
        );
        const resource = result.resources.find(
          (candidate) => candidate.name === name,
        );
        if (resource) {
          return resource;
        }
        cursor = result.nextCursor;
      } while (cursor !== undefined);
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }

    throw new Error(`Resource with name '${name}' not found.`);
  }

  /**
   * Reads the contents of the named resource from the MCP server.
   *
   * The resource name is resolved to a URI via {@link getResourceInfo} before
   * reading. Binary contents are returned base64-encoded, exactly as provided
   * by the server (never decoded and re-encoded).
   *
   * @param name The advertised name of the resource to read.
   * @return The resource contents (text and/or base64-encoded binary).
   * @throws If the resource is unknown or has no URI.
   */
  async readResource(
    name: string,
  ): Promise<Array<TextResourceContents | BlobResourceContents>> {
    const resourceInfo = await this.getResourceInfo(name);
    if (!resourceInfo.uri) {
      throw new Error(`Resource '${name}' has no URI.`);
    }

    const session = await this.mcpSessionManager.createSession();
    try {
      const result = (await session.readResource(
        {
          uri: resourceInfo.uri,
        },
        this.mcpSessionManager.getRequestOptions(),
      )) as ReadResourceResult;
      return result.contents;
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }
  }

  async close(): Promise<void> {
    const sessions = this.mcpSessionManager.getActiveSessions();
    await Promise.allSettled(
      sessions.map((session) => this.mcpSessionManager.closeSession(session)),
    );
  }
}

/** @deprecated Use {@link McpToolsetOptions} instead. */
export type MCPToolsetOptions = McpToolsetOptions;

/** @deprecated Use {@link McpToolset} instead. */
export const MCPToolset = McpToolset;

/** @deprecated Use {@link McpToolset} instead. */
export type MCPToolset = McpToolset; // eslint-disable-line no-redeclare -- TypeScript companion type for deprecated value alias; js/recommended enables JS no-redeclare.
