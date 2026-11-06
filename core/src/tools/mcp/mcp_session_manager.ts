/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Client} from '@modelcontextprotocol/sdk/client/index.js';
import type {SSEClientTransportOptions} from '@modelcontextprotocol/sdk/client/sse.js';
import type {StdioServerParameters} from '@modelcontextprotocol/sdk/client/stdio.js';
import type {StreamableHTTPClientTransportOptions} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type {RequestOptions} from '@modelcontextprotocol/sdk/shared/protocol.js';

import {instrumentMcpFetch} from '../../telemetry/api/instrumentation.js';
import {
  headerEntries,
  HeadersInput,
  mergeTrackingHeaders,
} from '../../utils/client_labels.js';
import {formatError} from '../../utils/error_utils.js';
import {logger} from '../../utils/logger.js';
import {loadOptionalPeer, OptionalPeer} from '../../utils/optional_peer.js';

import {mergeHeaders} from './mcp_auth_utils.js';

/**
 * The optional peer backing every MCP connection.
 *
 * `@modelcontextprotocol/sdk` is the single largest transitive dependency
 * ADK ever pulled in, and it is only reachable through the MCP tools, so it
 * is loaded lazily from {@link MCPSessionManager.createSession}.
 */
const MCP_SDK: OptionalPeer = {
  packageName: '@modelcontextprotocol/sdk',
  feature: 'MCPSessionManager (and the MCP tools built on it)',
};

/** Surfaces a background transport error that would otherwise be dropped. */
function logTransportError(err: unknown): void {
  logger.error('MCP transport error: ' + formatError(err));
}

/**
 * Defines the parameters for establishing a connection to an MCP server using
 * standard input/output (stdio). This is typically used for running MCP servers
 * as local child processes.
 */
export interface StdioConnectionParams {
  type: 'StdioConnectionParams';
  serverParams: StdioServerParameters;
  /**
   * Request timeout in seconds for stdio MCP operations. When unset, the MCP
   * SDK applies its own default request timeout.
   */
  timeout?: number;
}

/**
 * Defines the parameters for establishing a connection to an MCP server over
 * HTTP using Server-Sent Events (SSE) for streaming.
 *
 * Usage:
 *  const connectionParams: StreamableHTTPConnectionParams = {
 *    type: 'StreamableHTTPConnectionParams',
 *    url: 'http://localhost:8788/mcp'
 *  };
 */
export interface StreamableHTTPConnectionParams {
  type: 'StreamableHTTPConnectionParams';
  url: string;
  /**
   * @deprecated
   * Use transportOptions.requestInit.headers instead.
   * This field will be ignored if transportOptions is provided even if no headers are specified in transportOptions.
   */
  header?: Record<string, unknown>;
  timeout?: number;
  sseReadTimeout?: number;
  terminateOnClose?: boolean;
  transportOptions?: StreamableHTTPClientTransportOptions;
}

/**
 * Defines the parameters for establishing a connection to an MCP server over
 * the HTTP+SSE transport.
 *
 * Usage:
 *  const connectionParams: SseConnectionParams = {
 *    type: 'SseConnectionParams',
 *    url: 'http://localhost:8090/sse'
 *  };
 */
export interface SseConnectionParams {
  type: 'SseConnectionParams';
  url: string;
  /**
   * @deprecated Use `headers` or `transportOptions.requestInit.headers` instead.
   */
  header?: Record<string, unknown>;
  /**
   * HTTP headers to send with the SSE and POST requests. Merged with
   * `transportOptions.requestInit.headers`, with `requestInit.headers` taking
   * precedence.
   */
  headers?: Record<string, unknown>;
  timeout?: number;
  sseReadTimeout?: number;
  transportOptions?: SSEClientTransportOptions;
}

/**
 * @deprecated Use {@link SseConnectionParams} instead.
 *
 * Alias for {@link SseConnectionParams}.
 */
export type SseServerParams = SseConnectionParams;

/**
 * A union of all supported MCP connection parameter types.
 */
export type MCPConnectionParams =
  StdioConnectionParams | SseConnectionParams | StreamableHTTPConnectionParams;

/**
 * Returns `headers` with each of `extraHeaders` added on top.
 *
 * Header names are compared case-insensitively, so an extra header replaces a
 * caller header of the same name in any casing, and two extra headers that
 * differ only in casing collapse to the later one. Caller headers that are not
 * replaced keep their original names. When there are no extra headers,
 * `headers` is returned as is.
 */
function overlayHeaders(
  headers: HeadersInput | undefined,
  extraHeaders: Record<string, string> | undefined,
): HeadersInput | undefined {
  if (!extraHeaders || Object.keys(extraHeaders).length === 0) {
    return headers;
  }
  const extra = mergeHeaders(extraHeaders);
  const replaced = new Set(
    Object.keys(extra).map((name) => name.toLowerCase()),
  );
  return [
    ...headerEntries(headers).filter(
      ([name]) => !replaced.has(name.toLowerCase()),
    ),
    ...Object.entries(extra),
  ];
}

/**
 * Builds the options for a streamable HTTP transport, with `extraHeaders` and
 * the ADK tracking headers merged into `requestInit.headers`.
 *
 * The deprecated `header` field is used only when
 * `transportOptions.requestInit` is undefined. The result is a new object, so
 * the caller's `transportOptions` is never modified.
 */
function buildTransportOptions(
  params: StreamableHTTPConnectionParams,
  extraHeaders?: Record<string, string>,
): StreamableHTTPClientTransportOptions {
  const {transportOptions, header} = params;
  const callerHeaders =
    transportOptions?.requestInit === undefined
      ? (header as Record<string, string> | undefined)
      : transportOptions.requestInit.headers;
  return {
    ...transportOptions,
    requestInit: {
      ...transportOptions?.requestInit,
      headers: mergeTrackingHeaders(
        overlayHeaders(callerHeaders, extraHeaders),
      ),
    },
    fetch: instrumentMcpFetch(transportOptions?.fetch),
  };
}

/**
 * Normalizes a legacy `Record<string, unknown>` header map into string pairs,
 * skipping nullish values.
 */
function normalizeHeaderRecord(
  record?: Record<string, unknown>,
): Record<string, string> | undefined {
  if (!record) {
    return undefined;
  }
  const entries: Array<[string, string]> = [];
  for (const [name, value] of Object.entries(record)) {
    if (value !== undefined && value !== null) {
      entries.push([name, String(value)]);
    }
  }
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Overlays `override` headers onto `base`, comparing header names
 * case-insensitively so `override` replaces matching headers in `base`.
 */
function mergeHeaderInputs(
  base: HeadersInput | undefined,
  override: HeadersInput | undefined,
): HeadersInput | undefined {
  if (!base) {
    return override;
  }
  const overrideEntries = headerEntries(override);
  if (overrideEntries.length === 0) {
    return base;
  }
  const replaced = new Set(overrideEntries.map(([name]) => name.toLowerCase()));
  return [
    ...headerEntries(base).filter(
      ([name]) => !replaced.has(name.toLowerCase()),
    ),
    ...overrideEntries,
  ];
}

/**
 * Builds the options for an SSE transport, with `header` (deprecated),
 * `headers`, `transportOptions.requestInit.headers`, `extraHeaders`, and the
 * ADK tracking headers merged into `requestInit.headers` (in increasing order
 * of precedence). The result is a new object, so the caller's
 * `transportOptions` is never modified.
 */
function buildSseTransportOptions(
  params: SseConnectionParams,
  extraHeaders?: Record<string, string>,
): SSEClientTransportOptions {
  const {transportOptions, header, headers} = params;
  const paramHeaders = mergeHeaders(
    normalizeHeaderRecord(header),
    normalizeHeaderRecord(headers),
  );
  const callerHeaders = mergeHeaderInputs(
    Object.keys(paramHeaders).length > 0 ? paramHeaders : undefined,
    transportOptions?.requestInit?.headers as HeadersInput | undefined,
  );
  return {
    ...transportOptions,
    requestInit: {
      ...transportOptions?.requestInit,
      headers: mergeTrackingHeaders(
        overlayHeaders(callerHeaders, extraHeaders),
      ),
    },
    fetch: instrumentMcpFetch(transportOptions?.fetch),
  };
}

/**
 * Manages Model Context Protocol (MCP) client sessions.
 *
 * This class is responsible for establishing and managing connections to MCP
 * servers. It supports different transport protocols like Standard I/O (Stdio)
 * and Server-Sent Events (SSE) over HTTP, determined by the provided
 * connection parameters.
 *
 * The primary purpose of this manager is to abstract away the details of
 * session creation and connection handling, providing a simple interface for
 * creating new MCP client instances that can be used to interact with
 * remote tools.
 *
 * Each call to {@link MCPSessionManager.createSession} opens a new session.
 * HTTP-based sessions can carry extra headers, such as the authentication
 * headers of one tool call; stdio sessions ignore them.
 */
export class MCPSessionManager {
  private readonly connectionParams: MCPConnectionParams;
  private readonly activeSessions = new Set<Client>();

  constructor(connectionParams: MCPConnectionParams) {
    this.connectionParams = connectionParams;
  }

  /**
   * Builds per-request options for MCP client operations.
   *
   * For a stdio connection with a configured `timeout`, the timeout is
   * converted from seconds to milliseconds. Otherwise the MCP SDK applies its
   * own default request timeout.
   *
   * @param signal Optional abort signal to attach to the request.
   * @return The request options for the MCP SDK client.
   */
  getRequestOptions(signal?: AbortSignal): RequestOptions {
    const options: RequestOptions = signal !== undefined ? {signal} : {};
    if (
      this.connectionParams.type === 'StdioConnectionParams' &&
      this.connectionParams.timeout !== undefined
    ) {
      options.timeout = this.connectionParams.timeout * 1000;
    }
    return options;
  }

  /**
   * Opens a new MCP client session.
   *
   * @param headers Extra HTTP headers for this session. They are added on top
   *     of the connection's own headers, and replace a connection header of
   *     the same name in any casing. Stdio connections ignore them.
   * @return The connected MCP client.
   */
  async createSession(headers?: Record<string, string>): Promise<Client> {
    const {Client} = await loadOptionalPeer(
      MCP_SDK,
      () => import('@modelcontextprotocol/sdk/client/index.js'),
    );
    const client = new Client({name: 'MCPClient', version: '1.0.0'});

    try {
      switch (this.connectionParams.type) {
        case 'StdioConnectionParams': {
          const {StdioClientTransport} = await loadOptionalPeer(
            MCP_SDK,
            () => import('@modelcontextprotocol/sdk/client/stdio.js'),
          );
          const transport = new StdioClientTransport(
            this.connectionParams.serverParams,
          );
          transport.onerror = logTransportError;
          await client.connect(transport, this.getRequestOptions());
          break;
        }
        case 'StreamableHTTPConnectionParams': {
          const {StreamableHTTPClientTransport} = await loadOptionalPeer(
            MCP_SDK,
            () => import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
          );
          const transport = new StreamableHTTPClientTransport(
            new URL(this.connectionParams.url),
            buildTransportOptions(this.connectionParams, headers),
          );
          transport.onerror = logTransportError;
          await client.connect(transport);
          break;
        }
        case 'SseConnectionParams': {
          const {SSEClientTransport} = await loadOptionalPeer(
            MCP_SDK,
            () => import('@modelcontextprotocol/sdk/client/sse.js'),
          );
          const transport = new SSEClientTransport(
            new URL(this.connectionParams.url),
            buildSseTransportOptions(this.connectionParams, headers),
          );
          transport.onerror = logTransportError;
          await client.connect(transport);
          break;
        }
        default: {
          // Triggers compile error if a case is missing.
          const _exhaustiveCheck: never = this.connectionParams;
          break;
        }
      }
    } catch (err) {
      throw new Error('Failed to create MCP session: ' + formatError(err), {
        cause: err,
      });
    }

    this.activeSessions.add(client);
    return client;
  }

  async closeSession(client: Client): Promise<void> {
    if (this.activeSessions.has(client)) {
      this.activeSessions.delete(client);
      await client.close();
    }
  }

  getActiveSessions(): Client[] {
    return Array.from(this.activeSessions);
  }
}
