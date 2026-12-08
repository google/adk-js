/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type LiveRequest, LiveRequestQueue} from '@google/adk';
import type {Modality} from '@google/genai';
import {createHash} from 'node:crypto';
import type * as http from 'node:http';
import type {Duplex} from 'node:stream';

/** Maximum payload size accepted for a single or reassembled WebSocket message (16 MiB). */
export const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Maximum buffered bytes held by the WebSocket frame parser before rejecting with 1009. */
export const MAX_WS_BUFFER_BYTES = MAX_WS_PAYLOAD_BYTES + 64 * 1024;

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

/** Maximum payload length allowed on RFC 6455 control frames (Close, Ping, Pong). */
export const MAX_WS_CONTROL_PAYLOAD_BYTES = 125;

/** Maximum UTF-8 byte length of a WebSocket Close frame reason (125 minus 2-byte status code). */
export const MAX_WS_CLOSE_REASON_BYTES = 123;

const WS_BUFFER_COMPACT_OFFSET_BYTES = 64 * 1024;
const WS_COALESCE_CHUNK_BYTES = 4 * 1024;
const WS_ACCEPT_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_KEY_REGEX = /^[A-Za-z0-9+/]{21}[AQgw]==$/;
const WS_MAX_64BIT_MSB_MASK = 1n << 63n;
const EMPTY_BUFFER = Buffer.alloc(0);
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', {fatal: true});

const ALLOWED_LIVE_MODALITIES: ReadonlySet<string> = new Set<`${Modality}`>([
  'TEXT',
  'AUDIO',
  'IMAGE',
  'VIDEO',
]);

const KNOWN_WS_OPCODES: ReadonlySet<number> = new Set([
  0x00, 0x01, 0x02, 0x08, 0x09, 0x0a,
]);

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
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError('timeoutMs must be a positive finite number.');
  }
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
 * Validates required RFC 6455 client opening handshake headers (`Connection`,
 * `Upgrade`, `Sec-WebSocket-Version`, and a canonical 16-byte base64
 * `Sec-WebSocket-Key`) and returns the trimmed key, or `null` when any
 * required header is invalid.
 */
export function validateWebSocketHandshakeHeaders(
  headers: http.IncomingHttpHeaders,
): string | null {
  const connection = headers.connection;
  if (
    typeof connection !== 'string' ||
    !connection
      .split(',')
      .some((token) => token.trim().toLowerCase() === 'upgrade')
  ) {
    return null;
  }
  const upgrade = headers.upgrade;
  if (
    typeof upgrade !== 'string' ||
    upgrade.trim().toLowerCase() !== 'websocket'
  ) {
    return null;
  }
  const version = headers['sec-websocket-version'];
  if (typeof version !== 'string' || version.trim() !== '13') {
    return null;
  }
  const rawKey = headers['sec-websocket-key'];
  if (typeof rawKey !== 'string' || /[\r\n]/.test(rawKey)) {
    return null;
  }
  const key = rawKey.trim();
  if (!WS_KEY_REGEX.test(key)) {
    return null;
  }
  return key;
}

/**
 * Computes the RFC 6455 `Sec-WebSocket-Accept` header value for a validated
 * client `Sec-WebSocket-Key`.
 */
export function computeWebSocketAcceptKey(wsKey: string): string {
  return createHash('sha1')
    .update(`${wsKey}${WS_ACCEPT_GUID}`)
    .digest('base64');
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
 * Encodes an unmasked server-to-client RFC 6455 UTF-8 text frame (`0x81`).
 */
export function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf-8');
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Encodes an unmasked server-to-client RFC 6455 Pong control frame (`0x8a`).
 */
export function encodeWsPongFrame(payload: Buffer): Buffer {
  if (payload.length > MAX_WS_CONTROL_PAYLOAD_BYTES) {
    throw new RangeError(
      `WebSocket Pong payload exceeds ${MAX_WS_CONTROL_PAYLOAD_BYTES} bytes.`,
    );
  }
  return Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
}

/**
 * Encodes an unmasked server-to-client RFC 6455 Close control frame (`0x88`),
 * truncating `reason` to at most 123 valid UTF-8 bytes so the control payload
 * never exceeds 125 bytes.
 */
export function encodeWsCloseFrame(code = 1000, reason = ''): Buffer {
  const reasonBuf = truncateUtf8Bytes(reason, MAX_WS_CLOSE_REASON_BYTES);
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return Buffer.concat([Buffer.from([0x88, payload.length]), payload]);
}

/** Options for bounded outbound WebSocket Pong writes. */
export interface TryWriteWsPongOptions {
  /** Underlying connection socket. */
  readonly socket: Duplex;
  /** Ping payload to echo back in the Pong frame (at most 125 bytes). */
  readonly payload: Buffer;
  /**
   * Additional hard ceiling on queued outbound bytes before skipping Pong
   * writes; sockets already backpressured (`socket.writableNeedDrain`) also
   * skip Pong writes regardless of this value.
   */
  readonly maxOutboundBytes?: number;
}

/**
 * Writes an unmasked Pong frame only when the socket is writable and not
 * backpressured (RFC 6455 §5.5.3 permits skipping redundant Pongs).
 */
export function tryWriteWsPong(options: TryWriteWsPongOptions): boolean {
  const {
    socket,
    payload,
    maxOutboundBytes = MAX_WS_OUTBOUND_BUFFER_BYTES,
  } = options;
  if (
    socket.destroyed ||
    !socket.writable ||
    socket.writableNeedDrain ||
    socket.writableLength + payload.length + 2 > maxOutboundBytes
  ) {
    return false;
  }
  socket.write(encodeWsPongFrame(payload));
  return true;
}

/** Options for bounded outbound WebSocket text writes. */
export interface TryWriteWsTextOptions {
  /** Underlying connection socket. */
  readonly socket: Duplex;
  /** UTF-8 text payload to frame and write. */
  readonly text: string;
  /** Maximum queued outbound bytes allowed before refusing the write. */
  readonly maxOutboundBytes?: number;
}

/**
 * Writes an unmasked text frame when the socket has no queued outbound bytes
 * or when queued plus new frame bytes remain within `maxOutboundBytes`;
 * returns `false` when the write would exceed the limit on an already
 * backpressured socket so the caller can close the stalled connection.
 */
export function tryWriteWsText(options: TryWriteWsTextOptions): boolean {
  const {
    socket,
    text,
    maxOutboundBytes = MAX_WS_OUTBOUND_BUFFER_BYTES,
  } = options;
  if (socket.destroyed || !socket.writable) {
    return false;
  }
  const frame = encodeWsTextFrame(text);
  if (
    socket.writableLength > 0 &&
    socket.writableLength + frame.length > maxOutboundBytes
  ) {
    return false;
  }
  socket.write(frame);
  return true;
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

/** Configuration limits for {@link WebSocketFrameParser}. */
export interface WebSocketFrameParserOptions {
  /** Maximum accepted frame or reassembled message payload length in bytes. */
  readonly maxPayloadBytes?: number;
  /** Maximum buffered incoming bytes before rejecting with close code `1009`. */
  readonly maxBufferBytes?: number;
}

/** Discriminated union of events emitted by {@link WebSocketFrameParser.push}. */
export type WebSocketParsedEvent =
  | {
      readonly type: 'message';
      readonly opcode: 0x01 | 0x02;
      readonly payload: Buffer;
    }
  | {readonly type: 'ping'; readonly payload: Buffer}
  | {readonly type: 'pong'; readonly payload: Buffer}
  | {readonly type: 'close'; readonly code?: number; readonly reason: string}
  | {
      readonly type: 'error';
      readonly code: 1002 | 1007 | 1009;
      readonly reason: string;
    };

function isValidWsCloseCode(code: number): boolean {
  return (
    (code >= 1000 &&
      code <= 1014 &&
      code !== 1004 &&
      code !== 1005 &&
      code !== 1006) ||
    (code >= 3000 && code <= 4999)
  );
}

function isValidUtf8(bytes: Buffer): boolean {
  try {
    UTF8_FATAL_DECODER.decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function assertPositiveIntegerOption(
  value: number,
  optionName: string,
): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${optionName} must be a positive integer.`);
  }
  return value;
}

/** Configuration options for {@link BoundedLiveRequestQueue}. */
export interface BoundedLiveRequestQueueOptions {
  /** Hard cap on total queued inbound payload bytes before rejecting with `1009`. */
  readonly maxBytes?: number;
  /** Hard cap on queued inbound messages before rejecting with `1009`. */
  readonly maxMessages?: number;
  /** Queued byte threshold at which `onPause` is called for backpressure. */
  readonly highWaterBytes?: number;
  /** Queued message count threshold at which `onPause` is called for backpressure. */
  readonly highWaterMessages?: number;
  /** Callback invoked when queued bytes or messages reach the high-water mark. */
  readonly onPause?: () => void;
  /** Callback invoked when queued bytes and messages drain back to or below the low-water mark. */
  readonly onResume?: () => void;
}

/** Result returned by {@link BoundedLiveRequestQueue.tryEnqueue}. */
export type BoundedQueueEnqueueResult = 'enqueued' | 'overflow' | 'closed';

interface QueuedLiveRequestEntry {
  readonly request: LiveRequest;
  readonly bytes: number;
}

/**
 * Bounded {@link LiveRequestQueue} subclass that applies socket backpressure
 * via pause/resume callbacks and enforces hard queued byte and message caps.
 */
export class BoundedLiveRequestQueue extends LiveRequestQueue {
  private readonly maxBytes: number;
  private readonly maxMessages: number;
  private readonly highWaterBytes: number;
  private readonly highWaterMessages: number;
  private readonly lowWaterBytes: number;
  private readonly lowWaterMessages: number;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;

  private entries: Array<QueuedLiveRequestEntry | undefined> = [];
  private headIndex = 0;
  private queuedCount = 0;
  private queuedBytes = 0;
  private readonly waiters: Array<(req: LiveRequest) => void> = [];
  private closed = false;
  private paused = false;

  constructor(options: BoundedLiveRequestQueueOptions = {}) {
    super();
    this.maxBytes = assertPositiveIntegerOption(
      options.maxBytes ?? MAX_WS_INBOUND_QUEUE_BYTES,
      'maxBytes',
    );
    this.maxMessages = assertPositiveIntegerOption(
      options.maxMessages ?? MAX_WS_INBOUND_QUEUE_MESSAGES,
      'maxMessages',
    );
    this.highWaterBytes = assertPositiveIntegerOption(
      options.highWaterBytes ??
        Math.min(WS_INBOUND_QUEUE_HIGH_WATER_BYTES, this.maxBytes),
      'highWaterBytes',
    );
    this.highWaterMessages = assertPositiveIntegerOption(
      options.highWaterMessages ??
        Math.min(WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES, this.maxMessages),
      'highWaterMessages',
    );
    if (this.highWaterBytes > this.maxBytes) {
      throw new RangeError('highWaterBytes must not exceed maxBytes.');
    }
    if (this.highWaterMessages > this.maxMessages) {
      throw new RangeError('highWaterMessages must not exceed maxMessages.');
    }
    this.lowWaterBytes = Math.floor(this.highWaterBytes / 2);
    this.lowWaterMessages = Math.floor(this.highWaterMessages / 2);
    this.onPause = options.onPause;
    this.onResume = options.onResume;
  }

  /** Number of inbound messages currently buffered in the queue. */
  get bufferedMessages(): number {
    return this.queuedCount;
  }

  /** Total serialized byte cost of inbound messages currently buffered in the queue. */
  get bufferedBytes(): number {
    return this.queuedBytes;
  }

  /**
   * Attempts to enqueue an inbound request with its serialized byte cost,
   * invoking `onPause` at the high-water mark or returning `'overflow'` when
   * the hard byte or message cap would be exceeded.
   */
  tryEnqueue(req: LiveRequest, byteLength: number): BoundedQueueEnqueueResult {
    if (!Number.isInteger(byteLength) || byteLength < 0) {
      throw new RangeError('byteLength must be a non-negative integer.');
    }
    if (this.closed) {
      return 'closed';
    }
    if (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      if (resolve) {
        resolve(req);
        return 'enqueued';
      }
    }

    if (
      this.queuedCount + 1 > this.maxMessages ||
      this.queuedBytes + byteLength > this.maxBytes
    ) {
      return 'overflow';
    }

    this.entries.push({request: req, bytes: byteLength});
    this.queuedCount++;
    this.queuedBytes += byteLength;
    this.maybePause();
    return 'enqueued';
  }

  /**
   * Enqueues a server-internal request (such as streaming tool responses via
   * `sendContent`), preserving base {@link LiveRequestQueue.send} non-throwing
   * capacity semantics while still applying socket backpressure at the
   * high-water mark.
   */
  override send(req: LiveRequest): void {
    if (this.closed) {
      throw new Error('Cannot send to a closed queue.');
    }
    if (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      if (resolve) {
        resolve(req);
        return;
      }
    }

    this.entries.push({request: req, bytes: 0});
    this.queuedCount++;
    this.maybePause();
  }

  override async get(abortSignal?: AbortSignal): Promise<LiveRequest> {
    if (this.queuedCount > 0) {
      const entry = this.shiftEntry();
      if (entry !== undefined) {
        this.maybeResume();
        return entry.request;
      }
    }
    if (this.closed) {
      return {close: true};
    }
    if (abortSignal?.aborted) {
      throw new Error('LiveRequestQueue.get() was aborted.');
    }
    return new Promise<LiveRequest>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(resolveFn);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(new Error('LiveRequestQueue.get() was aborted.'));
      };
      const resolveFn = (req: LiveRequest) => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolve(req);
      };
      this.waiters.push(resolveFn);
      abortSignal?.addEventListener('abort', onAbort, {once: true});
    });
  }

  override close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;

    while (this.waiters.length > 0 && this.queuedCount > 0) {
      const resolve = this.waiters.shift();
      const entry = this.shiftEntry();
      if (resolve && entry !== undefined) {
        resolve(entry.request);
      }
    }

    const closeRequest: LiveRequest = {close: true};
    while (this.waiters.length > 0) {
      const resolve = this.waiters.shift();
      resolve?.(closeRequest);
    }
  }

  /**
   * Discards all buffered inbound requests to release memory immediately and
   * closes the queue.
   */
  clearAndClose(): void {
    this.entries = [];
    this.headIndex = 0;
    this.queuedCount = 0;
    this.queuedBytes = 0;
    this.paused = false;
    this.close();
  }

  private shiftEntry(): QueuedLiveRequestEntry | undefined {
    while (this.headIndex < this.entries.length) {
      const entry = this.entries[this.headIndex];
      this.entries[this.headIndex] = undefined;
      this.headIndex++;
      if (entry !== undefined) {
        this.queuedCount--;
        this.queuedBytes -= entry.bytes;
        if (this.queuedCount === 0) {
          this.entries = [];
          this.headIndex = 0;
        } else if (this.headIndex * 2 >= this.entries.length) {
          this.entries = this.entries.slice(this.headIndex);
          this.headIndex = 0;
        }
        return entry;
      }
    }
    return undefined;
  }

  private maybePause(): void {
    if (
      !this.paused &&
      (this.queuedBytes >= this.highWaterBytes ||
        this.queuedCount >= this.highWaterMessages)
    ) {
      this.paused = true;
      this.onPause?.();
    }
  }

  private maybeResume(): void {
    if (
      this.paused &&
      !this.closed &&
      this.queuedBytes <= this.lowWaterBytes &&
      this.queuedCount <= this.lowWaterMessages
    ) {
      this.paused = false;
      this.onResume?.();
    }
  }
}

/**
 * Stateful RFC 6455 client-to-server WebSocket frame parser with bounded
 * buffering, mandatory client masking enforcement, control-frame validation,
 * and fragmented message reassembly.
 */
export class WebSocketFrameParser {
  private readonly maxPayloadBytes: number;
  private readonly maxBufferBytes: number;
  private chunks: Buffer[] = [];
  private chunkIndex = 0;
  private bufferedBytes = 0;
  private tailBuffer: Buffer | null = null;
  private tailUsed = 0;
  private fragmentOpcode: 0x01 | 0x02 | null = null;
  private fragmentBuffer: Buffer | null = null;
  private fragmentBytes = 0;
  private halted = false;

  constructor(options: WebSocketFrameParserOptions = {}) {
    this.maxPayloadBytes = assertPositiveIntegerOption(
      options.maxPayloadBytes ?? MAX_WS_PAYLOAD_BYTES,
      'maxPayloadBytes',
    );
    this.maxBufferBytes = assertPositiveIntegerOption(
      options.maxBufferBytes ??
        Math.max(MAX_WS_BUFFER_BYTES, this.maxPayloadBytes + 64 * 1024),
      'maxBufferBytes',
    );
  }

  /** Halts frame parsing and releases any buffered chunks and fragments. */
  close(): void {
    this.halted = true;
    this.resetBuffers();
  }

  /**
   * Feeds a raw TCP chunk into the parser and returns any parsed frames or a
   * terminal protocol/size error event.
   *
   * The parser may retain `chunk` (or subarrays of it) across calls; callers
   * must not mutate `chunk` after passing it to `push()`.
   */
  push(chunk: Buffer): WebSocketParsedEvent[] {
    if (this.halted || chunk.length === 0) {
      return [];
    }

    const events: WebSocketParsedEvent[] = [];
    let offset = 0;
    while (!this.halted && offset < chunk.length) {
      const available = this.maxBufferBytes - this.bufferedBytes;
      if (available <= 0) {
        events.push(this.fail(1009, 'WebSocket buffer limit exceeded'));
        return events;
      }
      const sliceLen = Math.min(chunk.length - offset, available);
      const slice =
        offset === 0 && sliceLen === chunk.length
          ? chunk
          : chunk.subarray(offset, offset + sliceLen);
      offset += sliceLen;
      this.appendChunk(slice);

      this.drainFrames(events);
    }

    if (
      !this.halted &&
      this.bufferedBytes > 0 &&
      this.tailBuffer === null &&
      this.chunks.length > this.chunkIndex
    ) {
      const lastIdx = this.chunks.length - 1;
      const last = this.chunks[lastIdx];
      if (
        last.byteOffset > last.length ||
        last.byteOffset >= WS_BUFFER_COMPACT_OFFSET_BYTES
      ) {
        this.chunks[lastIdx] = Buffer.from(last);
      }
    }

    return events;
  }

  private appendChunk(slice: Buffer): void {
    const tailBlockSize = Math.min(
      WS_COALESCE_CHUNK_BYTES,
      this.maxBufferBytes,
    );
    if (this.tailBuffer !== null) {
      const space = this.tailBuffer.length - this.tailUsed;
      if (slice.length <= space) {
        slice.copy(this.tailBuffer, this.tailUsed);
        this.tailUsed += slice.length;
        this.chunks[this.chunks.length - 1] = this.tailBuffer.subarray(
          0,
          this.tailUsed,
        );
        this.bufferedBytes += slice.length;
        if (this.tailUsed === this.tailBuffer.length) {
          this.tailBuffer = null;
          this.tailUsed = 0;
        }
        return;
      }
      if (slice.length < tailBlockSize) {
        slice.copy(this.tailBuffer, this.tailUsed, 0, space);
        this.chunks[this.chunks.length - 1] = this.tailBuffer;
        const remainderLen = slice.length - space;
        this.tailBuffer = Buffer.allocUnsafe(tailBlockSize);
        slice.copy(this.tailBuffer, 0, space);
        this.tailUsed = remainderLen;
        this.chunks.push(this.tailBuffer.subarray(0, this.tailUsed));
        this.bufferedBytes += slice.length;
        return;
      }
      this.chunks[this.chunks.length - 1] = Buffer.from(
        this.tailBuffer.subarray(0, this.tailUsed),
      );
      this.tailBuffer = null;
      this.tailUsed = 0;
    }

    if (slice.length < tailBlockSize) {
      this.tailBuffer = Buffer.allocUnsafe(tailBlockSize);
      slice.copy(this.tailBuffer, 0);
      this.tailUsed = slice.length;
      this.chunks.push(this.tailBuffer.subarray(0, this.tailUsed));
    } else {
      this.chunks.push(slice);
    }
    this.bufferedBytes += slice.length;
  }

  private drainFrames(events: WebSocketParsedEvent[]): void {
    while (!this.halted && this.bufferedBytes >= 2) {
      const prefix = this.peekBytes(2);
      const firstByte = prefix[0];
      const secondByte = prefix[1];
      const fin = (firstByte & 0x80) !== 0;
      const rsv = firstByte & 0x70;
      const opcode = firstByte & 0x0f;
      const isMasked = (secondByte & 0x80) !== 0;
      const rawLen = secondByte & 0x7f;

      if (rsv !== 0) {
        events.push(this.fail(1002, 'Unsupported WebSocket RSV bits'));
        return;
      }
      if (!KNOWN_WS_OPCODES.has(opcode)) {
        events.push(this.fail(1002, 'Unsupported WebSocket opcode'));
        return;
      }
      if (!isMasked) {
        events.push(this.fail(1002, 'Unmasked client frame'));
        return;
      }

      const isControl = (opcode & 0x08) !== 0;
      if (isControl) {
        if (!fin) {
          events.push(this.fail(1002, 'Fragmented control frame'));
          return;
        }
        if (rawLen > MAX_WS_CONTROL_PAYLOAD_BYTES) {
          events.push(this.fail(1002, 'Control frame payload too large'));
          return;
        }
      }

      let headerLen = 2;
      let payloadLength = rawLen;
      if (rawLen === 126) {
        if (this.bufferedBytes < 4) {
          break;
        }
        payloadLength = this.peekBytes(4).readUInt16BE(2);
        if (payloadLength < 126) {
          events.push(
            this.fail(1002, 'Non-minimal 16-bit WebSocket payload length'),
          );
          return;
        }
        headerLen = 4;
      } else if (rawLen === 127) {
        if (this.bufferedBytes < 10) {
          break;
        }
        const len64 = this.peekBytes(10).readBigUInt64BE(2);
        if ((len64 & WS_MAX_64BIT_MSB_MASK) !== 0n) {
          events.push(
            this.fail(1002, 'Invalid 64-bit WebSocket payload length'),
          );
          return;
        }
        if (len64 < 65536n) {
          events.push(
            this.fail(1002, 'Non-minimal 64-bit WebSocket payload length'),
          );
          return;
        }
        if (len64 > BigInt(this.maxPayloadBytes)) {
          events.push(this.fail(1009, 'WebSocket frame payload too large'));
          return;
        }
        payloadLength = Number(len64);
        headerLen = 10;
      }

      if (payloadLength > this.maxPayloadBytes) {
        events.push(this.fail(1009, 'WebSocket frame payload too large'));
        return;
      }

      if (opcode === 0x00) {
        if (this.fragmentOpcode === null) {
          events.push(this.fail(1002, 'Unexpected continuation frame'));
          return;
        }
        if (this.fragmentBytes + payloadLength > this.maxPayloadBytes) {
          events.push(
            this.fail(1009, 'Fragmented WebSocket message too large'),
          );
          return;
        }
      } else if (opcode === 0x01 || opcode === 0x02) {
        if (this.fragmentOpcode !== null) {
          events.push(
            this.fail(1002, 'Unexpected data frame during fragmented message'),
          );
          return;
        }
      }

      const totalFrameBytes = headerLen + 4 + payloadLength;
      if (totalFrameBytes > this.maxBufferBytes) {
        events.push(this.fail(1009, 'WebSocket frame exceeds buffer limit'));
        return;
      }
      if (this.bufferedBytes < totalFrameBytes) {
        break;
      }

      this.consumeBytes(headerLen);
      const mask = this.consumeBytes(4);
      const payload = this.consumeBytes(payloadLength);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i & 3];
      }

      if (opcode === 0x08) {
        if (payload.length === 1) {
          events.push(this.fail(1002, 'Invalid close frame payload'));
          return;
        }
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : undefined;
        if (code !== undefined && !isValidWsCloseCode(code)) {
          events.push(this.fail(1002, 'Invalid close frame status code'));
          return;
        }
        let reason = '';
        if (payload.length > 2) {
          try {
            reason = UTF8_FATAL_DECODER.decode(payload.subarray(2));
          } catch {
            events.push(this.fail(1007, 'Invalid UTF-8 in close frame reason'));
            return;
          }
        }
        this.halted = true;
        this.resetBuffers();
        events.push({type: 'close', code, reason});
        return;
      }

      if (opcode === 0x09) {
        events.push({type: 'ping', payload});
        continue;
      }

      if (opcode === 0x0a) {
        events.push({type: 'pong', payload});
        continue;
      }

      if (opcode === 0x01 || opcode === 0x02) {
        if (fin) {
          if (opcode === 0x01 && !isValidUtf8(payload)) {
            events.push(this.fail(1007, 'Invalid UTF-8 in text message'));
            return;
          }
          events.push({type: 'message', opcode, payload});
        } else {
          this.fragmentOpcode = opcode;
          this.fragmentBuffer = null;
          this.fragmentBytes = 0;
          this.appendFragmentPayload(payload);
        }
        continue;
      }

      // Continuation frame (0x00) with an active fragmented message.
      this.appendFragmentPayload(payload);
      if (fin && this.fragmentOpcode !== null) {
        const messageOpcode = this.fragmentOpcode;
        const fullPayload =
          this.fragmentBuffer === null || this.fragmentBytes === 0
            ? Buffer.alloc(0)
            : this.fragmentBuffer.length === this.fragmentBytes
              ? this.fragmentBuffer
              : Buffer.from(
                  this.fragmentBuffer.subarray(0, this.fragmentBytes),
                );
        this.fragmentOpcode = null;
        this.fragmentBuffer = null;
        this.fragmentBytes = 0;
        if (messageOpcode === 0x01 && !isValidUtf8(fullPayload)) {
          events.push(this.fail(1007, 'Invalid UTF-8 in text message'));
          return;
        }
        events.push({
          type: 'message',
          opcode: messageOpcode,
          payload: fullPayload,
        });
      }
    }
  }

  private appendFragmentPayload(payload: Buffer): void {
    if (payload.length === 0) {
      return;
    }
    const needed = this.fragmentBytes + payload.length;
    if (this.fragmentBuffer === null || needed > this.fragmentBuffer.length) {
      let nextCapacity =
        this.fragmentBuffer === null
          ? WS_COALESCE_CHUNK_BYTES
          : this.fragmentBuffer.length * 2;
      while (nextCapacity < needed) {
        nextCapacity *= 2;
      }
      nextCapacity = Math.min(nextCapacity, this.maxPayloadBytes);
      const nextBuffer = Buffer.allocUnsafe(nextCapacity);
      if (this.fragmentBuffer !== null && this.fragmentBytes > 0) {
        this.fragmentBuffer.copy(nextBuffer, 0, 0, this.fragmentBytes);
      }
      this.fragmentBuffer = nextBuffer;
    }
    payload.copy(this.fragmentBuffer, this.fragmentBytes);
    this.fragmentBytes = needed;
  }

  private resetBuffers(): void {
    this.chunks = [];
    this.chunkIndex = 0;
    this.bufferedBytes = 0;
    this.tailBuffer = null;
    this.tailUsed = 0;
    this.fragmentOpcode = null;
    this.fragmentBuffer = null;
    this.fragmentBytes = 0;
  }

  private fail(code: 1002 | 1007 | 1009, reason: string): WebSocketParsedEvent {
    this.halted = true;
    this.resetBuffers();
    return {type: 'error', code, reason};
  }

  private peekBytes(count: number): Buffer {
    const first = this.chunks[this.chunkIndex];
    if (first !== undefined && first.length >= count) {
      return first.subarray(0, count);
    }
    const out = Buffer.allocUnsafe(count);
    let copied = 0;
    for (let i = this.chunkIndex; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const toCopy = Math.min(chunk.length, count - copied);
      chunk.copy(out, copied, 0, toCopy);
      copied += toCopy;
      if (copied >= count) {
        break;
      }
    }
    return out;
  }

  private consumeBytes(count: number): Buffer {
    if (count === 0) {
      return EMPTY_BUFFER;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && this.chunkIndex < this.chunks.length) {
      if (this.chunkIndex === this.chunks.length - 1) {
        this.tailBuffer = null;
        this.tailUsed = 0;
      }
      const head = this.chunks[this.chunkIndex];
      const needed = count - written;
      if (head.length <= needed) {
        head.copy(out, written, 0, head.length);
        written += head.length;
        this.chunks[this.chunkIndex] = EMPTY_BUFFER;
        this.chunkIndex++;
      } else {
        head.copy(out, written, 0, needed);
        written += needed;
        const remaining = head.subarray(needed);
        this.chunks[this.chunkIndex] =
          remaining.byteOffset > remaining.length ||
          remaining.byteOffset >= WS_BUFFER_COMPACT_OFFSET_BYTES
            ? Buffer.from(remaining)
            : remaining;
      }
    }
    this.bufferedBytes -= written;
    if (this.bufferedBytes === 0) {
      this.chunks = [];
      this.chunkIndex = 0;
    } else if (this.chunkIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkIndex);
      this.chunkIndex = 0;
    }
    return out;
  }
}
