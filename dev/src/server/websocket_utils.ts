/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LiveRequest} from '@google/adk';
import type {Modality} from '@google/genai';
import type * as http from 'node:http';
import type {Duplex} from 'node:stream';
import {type RawData, WebSocket} from 'ws';

/** Maximum payload size accepted for a single or reassembled WebSocket message (16 MiB). */
export const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Maximum queued outbound bytes on a WebSocket socket before rejecting on backpressure (16 MiB). */
export const MAX_WS_OUTBOUND_BUFFER_BYTES = 16 * 1024 * 1024;

/** Maximum queued inbound LiveRequest payload bytes per connection before closing with `1009` (16 MiB). */
export const MAX_WS_INBOUND_QUEUE_BYTES = MAX_WS_PAYLOAD_BYTES;

/** Maximum queued inbound LiveRequest messages per connection before closing with `1009`. */
export const MAX_WS_INBOUND_QUEUE_MESSAGES = 256;

/** Queued inbound byte high-water mark at which socket reads pause for backpressure (4 MiB). */
export const WS_INBOUND_QUEUE_HIGH_WATER_BYTES = 4 * 1024 * 1024;

/** Queued inbound message high-water mark at which socket reads pause for backpressure. */
export const WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES = 64;

/** Maximum milliseconds to wait for an ending WebSocket or upgrade rejection socket to flush before force-destroying it. */
export const WS_CLOSE_FLUSH_TIMEOUT_MS = 2_000;

/** Maximum UTF-8 byte length of a WebSocket Close frame reason (125 minus 2-byte status code). */
export const MAX_WS_CLOSE_REASON_BYTES = 123;

const ALLOWED_LIVE_MODALITIES: ReadonlySet<string> = new Set<`${Modality}`>([
  'TEXT',
  'AUDIO',
  'IMAGE',
  'VIDEO',
]);

function assertPositiveIntegerOption(
  value: number,
  optionName: string,
): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${optionName} must be a positive integer.`);
  }
  return value;
}

function assertPositiveTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number.');
  }
  return timeoutMs;
}

function armWebSocketCloseTimeout(
  ws: WebSocket,
  timeoutMs: number,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    ws.off('close', cleanup);
  };
  ws.once('close', cleanup);
  timer = setTimeout(() => {
    timer = undefined;
    ws.off('close', cleanup);
    if (ws.readyState !== WebSocket.CLOSED) {
      ws.terminate();
    }
  }, timeoutMs);
  timer.unref?.();
  return cleanup;
}

/** Options for gracefully ending a socket with a bounded flush timeout. */
export interface EndSocketWithTimeoutOptions {
  /** Underlying connection socket to flush and close. */
  readonly socket: Duplex;
  /** Optional final HTTP rejection response or Close frame to write before ending. */
  readonly payload?: Buffer | string;
  /**
   * Additional hard ceiling on `socket.writableLength` before destroying
   * immediately; sockets already backpressured (`socket.writableNeedDrain`)
   * are destroyed immediately regardless of this value.
   */
  readonly maxBufferedBytes?: number;
  /** Maximum milliseconds to wait for `'finish'` before force-destroying the socket. */
  readonly timeoutMs?: number;
}

/**
 * Ends a socket after writing an optional final payload, destroying it
 * immediately if already backpressured or after a short `.unref()`'d timeout
 * if the peer stops reading.
 */
export function endSocketWithTimeout(
  options: EndSocketWithTimeoutOptions,
): void {
  const {
    socket,
    payload,
    maxBufferedBytes = MAX_WS_OUTBOUND_BUFFER_BYTES,
    timeoutMs = WS_CLOSE_FLUSH_TIMEOUT_MS,
  } = options;
  assertPositiveIntegerOption(maxBufferedBytes, 'maxBufferedBytes');
  assertPositiveTimeout(timeoutMs);
  if (socket.destroyed) {
    return;
  }
  if (
    !socket.writable ||
    socket.writableNeedDrain ||
    socket.writableLength >= maxBufferedBytes
  ) {
    socket.destroy();
    return;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    socket.off('finish', onFinish);
    socket.off('close', cleanup);
    socket.off('error', cleanup);
  };
  const onFinish = () => {
    cleanup();
    if (!socket.destroyed) {
      socket.destroy();
    }
  };
  socket.once('finish', onFinish);
  socket.once('close', cleanup);
  socket.once('error', cleanup);
  timer = setTimeout(() => {
    timer = undefined;
    cleanup();
    if (!socket.destroyed) {
      socket.destroy();
    }
  }, timeoutMs);
  timer.unref?.();

  if (payload !== undefined) {
    socket.end(payload);
  } else {
    socket.end();
  }
}

/** Options for rejecting an HTTP upgrade request before sending `101 Switching Protocols`. */
export interface RejectUpgradeOptions {
  /** Underlying connection socket to write the HTTP rejection response to. */
  readonly socket: Duplex;
  /** HTTP status line without the leading `HTTP/1.1 `, e.g. `403 Forbidden`. */
  readonly statusLine: string;
  /** Optional additional response headers to include before the blank terminator line. */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Async hook that flushes request-scoped telemetry before closing the response. */
  readonly endRequest: () => Promise<void>;
  /** Optional maximum milliseconds to wait for the rejection response to flush before force-destroying the socket. */
  readonly flushTimeoutMs?: number;
}

/**
 * Rejects an HTTP upgrade request before switching protocols, flushing
 * request telemetry before writing the HTTP response and closing the socket.
 */
export async function rejectUpgrade(
  options: RejectUpgradeOptions,
): Promise<void> {
  const {socket, statusLine, extraHeaders, endRequest, flushTimeoutMs} =
    options;
  await endRequest();
  if (socket.destroyed || !socket.writable) {
    if (!socket.destroyed) {
      socket.destroy();
    }
    return;
  }

  let response =
    `HTTP/1.1 ${statusLine}\r\n` +
    'Content-Length: 0\r\n' +
    'Connection: close\r\n';
  if (extraHeaders) {
    for (const [name, value] of Object.entries(extraHeaders)) {
      response += `${name}: ${value}\r\n`;
    }
  }
  response += '\r\n';
  endSocketWithTimeout({
    socket,
    payload: response,
    timeoutMs: flushTimeoutMs,
  });
}

/**
 * Safely parses an upgrade request's `Host` header and origin-form request
 * target without throwing.
 *
 * Returns `null` if the `Host` header is missing or contains invalid syntax,
 * credentials, path, query, or fragment components, or if `req.url` is not an
 * origin-form path (starting with `/` and not `//` or `/\`), contains ASCII
 * tabs or line breaks, or resolves to a different host than the `Host` header.
 */
export function parseUpgradeRequestUrl(
  req: Pick<http.IncomingMessage, 'headers' | 'url'>,
): URL | null {
  const rawHost = req.headers.host;
  if (
    typeof rawHost !== 'string' ||
    rawHost.length === 0 ||
    /[\s@/?#\\]/.test(rawHost)
  ) {
    return null;
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(`http://${rawHost}`);
  } catch {
    return null;
  }
  if (
    baseUrl.hostname.length === 0 ||
    baseUrl.username.length > 0 ||
    baseUrl.password.length > 0 ||
    baseUrl.pathname !== '/' ||
    baseUrl.search.length > 0 ||
    baseUrl.hash.length > 0
  ) {
    return null;
  }
  const rawUrl = req.url;
  if (
    typeof rawUrl !== 'string' ||
    !rawUrl.startsWith('/') ||
    rawUrl.startsWith('//') ||
    rawUrl.startsWith('/\\') ||
    /[\t\r\n]/.test(rawUrl)
  ) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl, baseUrl);
    if (parsed.host !== baseUrl.host) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Returns `true` when `value` is a supported live response `Modality` enum
 * member (excluding `MODALITY_UNSPECIFIED`).
 */
export function isAllowedLiveModality(value: string): value is Modality {
  return ALLOWED_LIVE_MODALITIES.has(value);
}

/**
 * Encodes `text` as UTF-8 truncated to at most `maxBytes` bytes without
 * splitting multi-byte code points or UTF-16 surrogate pairs.
 */
export function truncateUtf8Bytes(text: string, maxBytes: number): Buffer {
  if (maxBytes <= 0 || text.length === 0) {
    return Buffer.alloc(0);
  }
  const full = Buffer.from(text, 'utf-8');
  if (full.length <= maxBytes) {
    return full;
  }
  let byteCount = 0;
  let truncated = '';
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf-8');
    if (byteCount + charBytes > maxBytes) {
      break;
    }
    truncated += char;
    byteCount += charBytes;
  }
  return Buffer.from(truncated, 'utf-8');
}

/**
 * Returns `true` when `value` is a plain non-null object suitable for passing
 * to `LiveRequestQueue.send`.
 */
export function isLiveRequestObject(value: unknown): value is LiveRequest {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/** Normalizes a `ws` message payload (`RawData`) into a single `Buffer`. */
export function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return Buffer.from(data);
}

/** Options for bounded outbound WebSocket text sends. */
export interface SendWebSocketTextOptions {
  /** Open WebSocket connection. */
  readonly ws: WebSocket;
  /** UTF-8 text payload to send. */
  readonly text: string;
  /** Maximum queued outbound bytes allowed before refusing the send. */
  readonly maxOutboundBytes?: number;
}

/**
 * Sends a text message when `ws` is open and has no queued outbound bytes or
 * when queued plus new message bytes remain within `maxOutboundBytes`.
 */
export function sendWebSocketText(options: SendWebSocketTextOptions): boolean {
  const {ws, text, maxOutboundBytes = MAX_WS_OUTBOUND_BUFFER_BYTES} = options;
  assertPositiveIntegerOption(maxOutboundBytes, 'maxOutboundBytes');
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  const byteLength = Buffer.byteLength(text, 'utf-8');
  const headerLength = byteLength < 126 ? 2 : byteLength < 65536 ? 4 : 10;
  if (
    ws.bufferedAmount > 0 &&
    ws.bufferedAmount + byteLength + headerLength > maxOutboundBytes
  ) {
    return false;
  }
  ws.send(text);
  return true;
}

/** Options for bounded outbound WebSocket Pong sends. */
export interface SendWebSocketPongOptions {
  /** Open WebSocket connection. */
  readonly ws: WebSocket;
  /** Ping payload to echo in the Pong frame. */
  readonly data: Buffer;
  /** Maximum queued outbound bytes allowed before refusing the send. */
  readonly maxOutboundBytes?: number;
}

/**
 * Sends a Pong frame when `ws` is open and queued plus frame bytes remain
 * within `maxOutboundBytes`; returns `false` when the write is rejected.
 */
export function sendWebSocketPong(options: SendWebSocketPongOptions): boolean {
  const {ws, data, maxOutboundBytes = MAX_WS_OUTBOUND_BUFFER_BYTES} = options;
  assertPositiveIntegerOption(maxOutboundBytes, 'maxOutboundBytes');
  if (ws.readyState !== WebSocket.OPEN) {
    return false;
  }
  if (ws.bufferedAmount + data.length + 2 > maxOutboundBytes) {
    return false;
  }
  ws.pong(data);
  return true;
}

/** Options for closing a WebSocket with a bounded teardown timeout. */
export interface CloseWebSocketWithTimeoutOptions {
  /** WebSocket connection to close. */
  readonly ws: WebSocket;
  /** RFC 6455 close status code. */
  readonly code: number;
  /** Optional UTF-8 close reason (truncated to at most 123 bytes). */
  readonly reason?: string;
  /** Maximum milliseconds to wait for the close handshake before terminating `ws`. */
  readonly timeoutMs?: number;
}

/**
 * Closes a WebSocket with a UTF-8 byte-bounded reason, resumes it if paused so
 * the peer's Close reply or FIN can complete the closing handshake, and arms an
 * `.unref()`'d timeout that calls `ws.terminate()` if the peer does not finish.
 */
export function closeWebSocketWithTimeout(
  options: CloseWebSocketWithTimeoutOptions,
): void {
  const {
    ws,
    code,
    reason = '',
    timeoutMs = WS_CLOSE_FLUSH_TIMEOUT_MS,
  } = options;
  assertPositiveTimeout(timeoutMs);
  if (ws.readyState === WebSocket.CLOSED) {
    return;
  }
  const cleanup = armWebSocketCloseTimeout(ws, timeoutMs);
  if (ws.readyState === WebSocket.OPEN) {
    const truncatedReason = truncateUtf8Bytes(
      reason,
      MAX_WS_CLOSE_REASON_BYTES,
    ).toString('utf-8');
    try {
      ws.close(code, truncatedReason);
    } catch (error: unknown) {
      cleanup();
      throw error;
    }
  }
  if (ws.isPaused) {
    ws.resume();
  }
}

/**
 * `WebSocket` subclass that defers `ws`-initiated Close frame replies until
 * request-scoped telemetry finishes flushing.
 *
 * Passed via `WebSocketServer`'s `WebSocket` option; `ws`'s `Receiver` invokes
 * the public `close()` method on peer Close or frame error, which allows the
 * server to abort `runLive()`, flush telemetry, and then emit the Close frame.
 *
 * If a non-RFC-6455 peer sends a TCP FIN immediately after its Close or
 * malformed frame before `flushDeferredClose()` runs, `ws`'s internal
 * `socketOnEnd` transitions `readyState` to `CLOSING` and ends the socket, so
 * `flushDeferredClose()` skips emitting a Close frame (standard RFC 6455
 * clients wait for the server's Close frame before closing TCP).
 */
export class DeferredCloseWebSocket extends WebSocket {
  private deferClose = false;
  private pendingClose?: {
    readonly code?: number;
    readonly data?: string | Buffer;
  };
  private onCloseInitiated?: () => void;

  /**
   * Arms the close gate so `ws`-internal closes trigger `onCloseInitiated`
   * immediately while deferring the Close frame until `flushDeferredClose`.
   */
  setCloseHooks(onCloseInitiated: () => void): void {
    this.deferClose = true;
    this.onCloseInitiated = onCloseInitiated;
  }

  /** Whether `ws` intercepted a close frame while the close gate was armed. */
  get hasDeferredClose(): boolean {
    return this.pendingClose !== undefined;
  }

  /** Disarms the close gate and discards any pending deferred close frame. */
  releaseCloseGate(): void {
    this.deferClose = false;
    this.pendingClose = undefined;
    this.onCloseInitiated = undefined;
  }

  /**
   * Disarms the close gate and writes any deferred Close frame with a bounded
   * teardown timeout; returns `true` when a deferred close was flushed.
   */
  flushDeferredClose(timeoutMs = WS_CLOSE_FLUSH_TIMEOUT_MS): boolean {
    assertPositiveTimeout(timeoutMs);
    const pending = this.pendingClose;
    this.releaseCloseGate();
    if (pending === undefined) {
      return false;
    }
    if (this.readyState !== WebSocket.CLOSED) {
      const cleanup = armWebSocketCloseTimeout(this, timeoutMs);
      if (this.readyState === WebSocket.OPEN) {
        try {
          super.close(pending.code, pending.data);
        } catch (error: unknown) {
          cleanup();
          throw error;
        }
      }
      if (this.isPaused) {
        this.resume();
      }
    }
    return true;
  }

  override close(code?: number, data?: string | Buffer): void {
    if (this.deferClose) {
      if (this.pendingClose === undefined) {
        this.pendingClose = {code, data};
        this.onCloseInitiated?.();
      }
      return;
    }
    super.close(code, data);
  }
}
