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

const inFlightPeerLoads = new Map<string, Promise<unknown>>();

function loadMcpSdkModule<T>(key: string, load: () => Promise<T>): Promise<T> {
  const existing = inFlightPeerLoads.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }
  const pending = loadOptionalPeer(MCP_SDK, load).finally(() => {
    if (inFlightPeerLoads.get(key) === pending) {
      inFlightPeerLoads.delete(key);
    }
  });
  inFlightPeerLoads.set(key, pending);
  return pending;
}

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
   * @deprecated
   * Use transportOptions.requestInit.headers instead.
   * This field will be ignored if transportOptions is provided even if no headers are specified in transportOptions.
   */
  header?: Record<string, unknown>;
  /**
   * HTTP headers to send with the SSE and POST requests when
   * `transportOptions.requestInit` is not provided.
   */
  headers?: Record<string, unknown>;
  timeout?: number;
  sseReadTimeout?: number;
  transportOptions?: SSEClientTransportOptions;
}

/**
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
 * Serializes extra per-call headers into a canonical case-insensitive key so
 * shared HTTP/SSE sessions are isolated per credential or header set.
 */
function serializeSessionHeaders(
  headers: Record<string, string> | undefined,
): string {
  if (!headers) {
    return '';
  }
  const normalized = mergeHeaders(headers);
  const entries = Object.entries(normalized);
  if (entries.length === 0) {
    return '';
  }
  return JSON.stringify(
    entries
      .map(([name, value]): [string, string] => [name.toLowerCase(), value])
      .sort(([a], [b]) => a.localeCompare(b)),
  );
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
 * Builds the options for an SSE transport, with `extraHeaders` and the ADK
 * tracking headers merged into `requestInit.headers`.
 */
function buildSseTransportOptions(
  params: SseConnectionParams,
  extraHeaders?: Record<string, string>,
): SSEClientTransportOptions {
  const {transportOptions, header, headers} = params;
  const callerHeaders =
    transportOptions?.requestInit === undefined
      ? ((header ?? headers) as Record<string, string> | undefined)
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

const CONNECTION_CLOSED_ERROR_CODE = -32000;
const INVALID_REQUEST_ERROR_CODE = -32600;
const LEGACY_SESSION_TERMINATED_ERROR_CODE = 32600;
const HTTP_NOT_FOUND_STATUS = 404;

/**
 * Returns whether an MCP call error indicates that the server rejected the
 * request because the session was already terminated or expired (such as HTTP
 * 404 on Streamable HTTP or JSON-RPC session-terminated codes), meaning the
 * operation can be safely retried once on a fresh session.
 *
 * @internal
 */
export function isSessionTerminatedError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as {code?: unknown}).code;
  const message = (err as {message?: unknown}).message;
  if (
    code === HTTP_NOT_FOUND_STATUS ||
    code === LEGACY_SESSION_TERMINATED_ERROR_CODE
  ) {
    return true;
  }
  return (
    code === INVALID_REQUEST_ERROR_CODE &&
    typeof message === 'string' &&
    message.includes('Session terminated')
  );
}

/**
 * Returns whether an MCP call error indicates that the underlying transport
 * disconnected or that a Streamable HTTP server no longer recognizes the
 * session ID, meaning the cached client should be discarded so the next call
 * reconnects cleanly.
 *
 * @internal
 */
export function isDisconnectedSessionError(err: unknown): boolean {
  if (isSessionTerminatedError(err)) {
    return true;
  }
  if (typeof err !== 'object' || err === null) {
    return false;
  }
  const code = (err as {code?: unknown}).code;
  const message = (err as {message?: unknown}).message;
  return code === CONNECTION_CLOSED_ERROR_CODE || message === 'Not connected';
}

interface PendingSessionEntry {
  promise: Promise<Client>;
  retainCount: number;
}

/**
 * Manages Model Context Protocol (MCP) client sessions.
 *
 * This class establishes and manages connections to MCP servers across stdio,
 * Streamable HTTP, and HTTP+SSE transports. Call {@link getSession} to reuse a
 * shared session across tool discovery, resource reads, and tool calls until
 * {@link close} shuts it down (scoped by normalized per-call HTTP headers so
 * different credentials never share a session), or {@link createSession} when
 * an isolated client instance is explicitly needed.
 */
export class MCPSessionManager {
  private readonly connectionParams: MCPConnectionParams;
  private readonly activeSessions = new Set<Client>();
  private readonly sessionRefCounts = new Map<Client, number>();
  private readonly closingSessions = new Set<Client>();
  private readonly sharedSessions = new Map<string, Client>();
  private readonly pendingSessions = new Map<string, PendingSessionEntry>();
  private readonly sessionKeys = new WeakMap<Client, string>();
  private closeGeneration = 0;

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

  private getSessionKey(headers?: Record<string, string>): string {
    if (this.connectionParams.type === 'StdioConnectionParams') {
      return '';
    }
    return serializeSessionHeaders(headers);
  }

  private incrementRefCount(client: Client, delta = 1): void {
    if (delta <= 0 || !this.activeSessions.has(client)) {
      return;
    }
    this.sessionRefCounts.set(
      client,
      (this.sessionRefCounts.get(client) ?? 0) + delta,
    );
  }

  private detachSharedSession(client: Client): void {
    const key = this.sessionKeys.get(client);
    if (key !== undefined && this.sharedSessions.get(key) === client) {
      this.sharedSessions.delete(key);
    }
  }

  private getOrAcquireSession(
    headers: Record<string, string> | undefined,
    retain: boolean,
  ): Promise<Client> {
    const key = this.getSessionKey(headers);
    const existing = this.sharedSessions.get(key);
    if (existing && this.activeSessions.has(existing)) {
      if (retain) {
        this.incrementRefCount(existing);
      }
      return Promise.resolve(existing);
    }
    if (existing) {
      this.sharedSessions.delete(key);
    }

    const pending = this.pendingSessions.get(key);
    if (pending) {
      if (retain) {
        pending.retainCount += 1;
      }
      return pending.promise;
    }

    const generation = this.closeGeneration;
    const entry: PendingSessionEntry = {
      promise: undefined as unknown as Promise<Client>,
      retainCount: retain ? 1 : 0,
    };

    const connectPromise: Promise<Client> = this.createSession(headers)
      .then(async (client) => {
        if (this.closeGeneration !== generation) {
          await this.closeSession(client).catch((err) => {
            logger.warn(
              'Failed to close canceled MCP session: ' + formatError(err),
            );
          });
          throw new Error('MCP session manager was closed while connecting.');
        }
        if (this.pendingSessions.get(key) === entry) {
          this.pendingSessions.delete(key);
        }
        this.sharedSessions.set(key, client);
        this.sessionKeys.set(client, key);
        if (entry.retainCount > 0) {
          this.incrementRefCount(client, entry.retainCount);
        }
        return client;
      })
      .finally(() => {
        if (this.pendingSessions.get(key) === entry) {
          this.pendingSessions.delete(key);
        }
      });

    entry.promise = connectPromise;
    this.pendingSessions.set(key, entry);
    return connectPromise;
  }

  /**
   * Returns a shared MCP client session for the given normalized HTTP headers,
   * connecting lazily on first use, de-duplicating concurrent connection
   * attempts, and reconnecting if the previous session closed.
   *
   * @param headers Optional extra HTTP headers that scope the shared session.
   *     Stdio connections ignore headers and share a single session.
   * @return The connected MCP client.
   */
  async getSession(headers?: Record<string, string>): Promise<Client> {
    return this.getOrAcquireSession(headers, false);
  }

  /**
   * Atomically acquires a shared MCP client session and increments its in-use
   * reference count before resolving so a concurrent {@link close} or
   * {@link evictSession} defers teardown until {@link releaseSession} runs.
   *
   * @internal
   */
  async acquireSession(headers?: Record<string, string>): Promise<Client> {
    return this.getOrAcquireSession(headers, true);
  }

  /**
   * Marks an active session as currently in use by an operation so {@link close}
   * and {@link evictSession} defer closing it until all in-flight operations on
   * it finish.
   *
   * @internal
   */
  retainSession(client: Client): void {
    this.incrementRefCount(client);
  }

  /**
   * Releases a session previously acquired with {@link acquireSession} or
   * retained with {@link retainSession}, closing it if {@link close} or
   * {@link evictSession} was called while the session was in use.
   *
   * @internal
   */
  async releaseSession(client: Client): Promise<void> {
    const count = this.sessionRefCounts.get(client) ?? 0;
    if (count <= 1) {
      this.sessionRefCounts.delete(client);
      if (this.closingSessions.delete(client)) {
        await this.closeSession(client).catch((err) => {
          logger.warn(
            'Failed to close deferred MCP session: ' + formatError(err),
          );
        });
      }
      return;
    }
    this.sessionRefCounts.set(client, count - 1);
  }

  /**
   * Evicts a cached shared session (or all cached shared sessions when omitted)
   * so subsequent calls establish a fresh connection. If the evicted session is
   * currently retained by one or more in-flight operations, closing the
   * underlying `Client` is deferred until the last holder calls
   * {@link releaseSession}.
   */
  async evictSession(client?: Client): Promise<void> {
    if (client !== undefined) {
      this.detachSharedSession(client);
      if ((this.sessionRefCounts.get(client) ?? 0) > 0) {
        this.closingSessions.add(client);
        return;
      }
      await this.closeSession(client);
      return;
    }

    const sessions = Array.from(this.sharedSessions.values());
    this.sharedSessions.clear();
    const idleSessions: Client[] = [];
    for (const session of sessions) {
      if ((this.sessionRefCounts.get(session) ?? 0) > 0) {
        this.closingSessions.add(session);
      } else {
        idleSessions.push(session);
      }
    }
    await Promise.allSettled(
      idleSessions.map((session) => this.closeSession(session)),
    );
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
    const {Client} = await loadMcpSdkModule(
      '@modelcontextprotocol/sdk/client/index.js',
      () => import('@modelcontextprotocol/sdk/client/index.js'),
    );
    const client = new Client({name: 'MCPClient', version: '1.0.0'});
    const onDisconnect = () => {
      this.activeSessions.delete(client);
      this.sessionRefCounts.delete(client);
      this.closingSessions.delete(client);
      this.detachSharedSession(client);
    };
    client.onclose = onDisconnect;

    try {
      switch (this.connectionParams.type) {
        case 'StdioConnectionParams': {
          const {StdioClientTransport} = await loadMcpSdkModule(
            '@modelcontextprotocol/sdk/client/stdio.js',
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
          const {StreamableHTTPClientTransport} = await loadMcpSdkModule(
            '@modelcontextprotocol/sdk/client/streamableHttp.js',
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
          const {SSEClientTransport} = await loadMcpSdkModule(
            '@modelcontextprotocol/sdk/client/sse.js',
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
    const wasActive = this.activeSessions.delete(client);
    this.sessionRefCounts.delete(client);
    this.closingSessions.delete(client);
    this.detachSharedSession(client);
    if (wasActive) {
      await client.close();
    }
  }

  /**
   * Closes all idle active and in-flight MCP sessions managed by this instance,
   * and defers closing any session currently held by an in-flight operation
   * until that operation releases it.
   */
  async close(): Promise<void> {
    this.closeGeneration++;
    this.sharedSessions.clear();
    const inFlight = Array.from(this.pendingSessions.values()).map(
      (entry) => entry.promise,
    );
    this.pendingSessions.clear();
    const idleSessions: Client[] = [];
    for (const session of this.activeSessions) {
      if ((this.sessionRefCounts.get(session) ?? 0) > 0) {
        this.closingSessions.add(session);
      } else {
        idleSessions.push(session);
      }
    }
    await Promise.allSettled([
      ...idleSessions.map((session) => this.closeSession(session)),
      ...inFlight,
    ]);
  }

  getActiveSessions(): Client[] {
    return Array.from(this.activeSessions);
  }
}
