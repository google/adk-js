/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import type {ListToolsResult} from '@modelcontextprotocol/sdk/types.js';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {AuthCredential} from '../../auth/auth_credential.js';
import {AuthScheme} from '../../auth/auth_schemes.js';
import {BaseTool} from '../../tools/base_tool.js';
import {BaseToolset, ToolPredicate} from '../../tools/base_toolset.js';
import {mergeHeaders} from '../../tools/mcp/mcp_auth_utils.js';
import {
  isDisconnectedSessionError,
  MCPSessionManager,
  StreamableHTTPConnectionParams,
} from '../../tools/mcp/mcp_session_manager.js';
import {McpTool} from '../../tools/mcp/mcp_tool.js';
import {headerEntries, HeadersInput} from '../../utils/client_labels.js';
import {formatError} from '../../utils/error_utils.js';
import {logger} from '../../utils/logger.js';
import {GCP_MCP_SERVER_DESTINATION_ID} from './types.js';

function mergeHeaderInputs(
  base: HeadersInput | undefined,
  extra: Record<string, string> | undefined,
): Record<string, string> {
  const baseRecord: Record<string, string> = {};
  for (const [name, value] of headerEntries(base)) {
    baseRecord[name] = value;
  }
  return mergeHeaders(baseRecord, extra);
}

function serializeHeaders(headers: Record<string, string>): string {
  return JSON.stringify(
    Object.entries(headers)
      .map(([name, value]): [string, string] => [name.toLowerCase(), value])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
}

/**
 * A specialized BaseToolset subclass designed to represent a single registered MCP server.
 *
 * Unlike a standard McpToolset, this class:
 * 1. Supports a dynamic `headerProvider` to fetch/refresh authorization and custom headers
 *    immediately before establishing the MCP connection session.
 * 2. Automatically injects the special `gcp.mcp.server.destination.id` telemetry metadata
 *    identifier into all resolved tools' custom metadata, allowing downstream execute_tool
 *    traces to be correctly attributed.
 */
export class AgentRegistrySingleMCPToolset extends BaseToolset {
  readonly destinationResourceId?: string;
  readonly connectionParams: StreamableHTTPConnectionParams;
  readonly headerProvider?: (
    context?: ReadonlyContext,
  ) => Promise<Record<string, string>> | Record<string, string>;
  readonly authScheme?: AuthScheme;
  readonly authCredential?: AuthCredential;
  private sessionManager?: MCPSessionManager;
  private sessionManagerHeadersKey?: string;
  private readonly createdSessionManagers = new Set<MCPSessionManager>();

  /**
   * @param options - Configuration for the MCP toolset.
   * @param options.destinationResourceId - Telemetry identifier injected as
   *   `gcp.mcp.server.destination.id` into each resolved tool's custom metadata.
   * @param options.connectionParams - HTTP connection parameters for the MCP server.
   * @param options.toolFilter - Optional predicate or list of tool names to include.
   *   When omitted, all tools from the server are returned.
   * @param options.prefix - Optional prefix prepended to each tool name (e.g. `myServer_toolName`).
   * @param options.headerProvider - Optional async function called immediately before each
   *   {@link getTools} invocation to supply or refresh request headers (e.g. GCP auth tokens).
   * @param options.authScheme - Optional auth scheme forwarded to each resolved tool.
   * @param options.authCredential - Optional credential forwarded to each resolved tool.
   */
  constructor(options: {
    destinationResourceId?: string;
    connectionParams: StreamableHTTPConnectionParams;
    toolFilter?: ToolPredicate | string[];
    prefix?: string;
    headerProvider?: (
      context?: ReadonlyContext,
    ) => Promise<Record<string, string>> | Record<string, string>;
    authScheme?: AuthScheme;
    authCredential?: AuthCredential;
  }) {
    super(options.toolFilter || [], options.prefix);
    this.destinationResourceId = options.destinationResourceId;
    this.connectionParams = options.connectionParams;
    this.headerProvider = options.headerProvider;
    this.authScheme = options.authScheme;
    this.authCredential = options.authCredential;
  }

  private async runOnceWithSession<T>(
    sessionManager: MCPSessionManager,
    operation: (session: Client) => Promise<T>,
  ): Promise<T> {
    const session = await sessionManager.acquireSession();
    try {
      return await operation(session);
    } catch (err) {
      if (isDisconnectedSessionError(err)) {
        await sessionManager.evictSession(session).catch((evictErr) => {
          logger.warn(
            'Failed to evict disconnected MCP session: ' +
              formatError(evictErr),
          );
        });
      }
      throw err;
    } finally {
      await sessionManager.releaseSession(session);
    }
  }

  private async listToolsWithSession(
    sessionManager: MCPSessionManager,
  ): Promise<ListToolsResult> {
    const runList = (session: Client) =>
      session.listTools(
        undefined,
        sessionManager.getRequestOptions(),
      ) as Promise<ListToolsResult>;
    try {
      return await this.runOnceWithSession(sessionManager, runList);
    } catch (err) {
      if (isDisconnectedSessionError(err)) {
        return await this.runOnceWithSession(sessionManager, runList);
      }
      throw err;
    }
  }

  /**
   * Connects to the underlying MCP server, retrieves tool definitions, prefixes
   * tool names, and injects destination telemetry metadata into each tool.
   *
   * The `headerProvider`, if configured, is invoked immediately before the
   * connection is established so that tokens are always fresh.
   *
   * @param context - Optional readonly agent context passed to the header provider.
   * @returns The resolved and optionally filtered list of {@link McpTool} instances.
   */
  async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    // Resolve dynamic headers from the header provider (e.g., refreshing GCP tokens)
    const providerHeaders = this.headerProvider
      ? await this.headerProvider(context)
      : undefined;

    const mergedHeaders = mergeHeaderInputs(
      this.connectionParams.transportOptions?.requestInit?.headers as
        HeadersInput | undefined,
      providerHeaders,
    );

    const headersKey = serializeHeaders(mergedHeaders);
    let sessionManager = this.sessionManager;
    if (!sessionManager || this.sessionManagerHeadersKey !== headersKey) {
      const previousManager = sessionManager;
      // Merge resolved headers into transport request options
      const connectionParamsCopy: StreamableHTTPConnectionParams = {
        ...this.connectionParams,
        transportOptions: {
          ...this.connectionParams.transportOptions,
          requestInit: {
            ...this.connectionParams.transportOptions?.requestInit,
            headers: mergedHeaders,
          },
        },
      };
      sessionManager = new MCPSessionManager(connectionParamsCopy);
      this.createdSessionManagers.add(sessionManager);
      this.sessionManager = sessionManager;
      this.sessionManagerHeadersKey = headersKey;
      if (previousManager) {
        await previousManager.close();
      }
    }

    // Retrieve tools over the shared session, retaining it during discovery so
    // a concurrent header refresh defers teardown until listTools() finishes.
    const listResult = await this.listToolsWithSession(sessionManager);

    // Map tool definitions to McpTools
    const tools = listResult.tools.map((tool) => {
      const prefixedName = this.prefix
        ? `${this.prefix}_${tool.name}`
        : tool.name;
      const mcpTool = new McpTool(
        {...tool, name: prefixedName},
        sessionManager,
        tool.name,
      );

      // Inject gcp.mcp.server.destination.id telemetry key for tracing tools execution
      const toolWithMetadata = mcpTool as unknown as {
        customMetadata?: Record<string, string>;
      };
      if (this.destinationResourceId) {
        if (!toolWithMetadata.customMetadata) {
          toolWithMetadata.customMetadata = {};
        }
        toolWithMetadata.customMetadata[GCP_MCP_SERVER_DESTINATION_ID] =
          this.destinationResourceId;
      }
      return mcpTool;
    });

    // Apply toolFilter selection when specified
    const filter = this.toolFilter;
    if (!filter || (Array.isArray(filter) && filter.length === 0)) {
      return tools;
    }

    return tools.filter((t) => this.isToolSelected(t, context));
  }

  async close(): Promise<void> {
    this.sessionManager = undefined;
    this.sessionManagerHeadersKey = undefined;
    const managers = Array.from(this.createdSessionManagers);
    this.createdSessionManagers.clear();
    await Promise.allSettled(managers.map((manager) => manager.close()));
  }
}
