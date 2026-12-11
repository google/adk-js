/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adk from '@google/adk';
import {
  type AdkRequestAuthenticator,
  type App,
  BaseAgent,
  type Event,
  type FileUriPolicy,
  type FileUriPolicyContext,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  type InvocationContext,
  type LiveRequest,
  createEvent,
} from '@google/adk';
import {emptyResource} from '@opentelemetry/resources';
import type {SpanProcessor} from '@opentelemetry/sdk-trace-base';
import * as http from 'node:http';
import * as net from 'node:net';
import {Duplex, PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {WebSocket, WebSocketServer} from 'ws';

import {
  ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
  AdkApiServer,
  type ServerOptions,
} from '../../src/server/adk_api_server.js';
import {WWW_AUTHENTICATE_BEARER_HEADER} from '../../src/server/server_auth_middleware.js';
import {
  DeferredCloseWebSocket,
  MAX_WS_CLOSE_REASON_BYTES,
  MAX_WS_INBOUND_QUEUE_BYTES,
  MAX_WS_INBOUND_QUEUE_MESSAGES,
  MAX_WS_OUTBOUND_BUFFER_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  WS_CLOSE_FLUSH_TIMEOUT_MS,
  WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES,
  closeWebSocketWithTimeout,
  endSocketWithTimeout,
  isLiveRequestObject,
  parseUpgradeRequestUrl,
  rawDataToBuffer,
  rejectUpgrade,
  sendWebSocketPong,
  sendWebSocketText,
  truncateUtf8Bytes,
} from '../../src/server/websocket_utils.js';
import {
  type AgentFileHandle,
  BaseAgentLoader,
} from '../../src/utils/base_agent_loader.js';

const DEFAULT_WS_KEY = Buffer.from('1234567890123456').toString('base64');
const MASK_KEY = Buffer.from([0x12, 0x34, 0x56, 0x78]);
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', {fatal: true});

interface DecodedServerFrame {
  readonly fin: boolean;
  readonly opcode: number;
  readonly masked: boolean;
  readonly payload: Buffer;
}

class LiveEchoAgent extends BaseAgent {
  readonly receivedRequests: LiveRequest[] = [];
  private readonly throwMessage?: string;
  private readonly completeAfterText?: string;

  constructor(
    options: {
      name?: string;
      throwMessage?: string;
      completeAfterText?: string;
    } = {},
  ) {
    super({name: options.name ?? 'liveEchoAgent'});
    this.throwMessage = options.throwMessage;
    this.completeAfterText = options.completeAfterText;
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'async-ok'}]},
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (this.throwMessage !== undefined) {
      throw new Error(this.throwMessage);
    }
    if (this.completeAfterText !== undefined) {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {role: 'model', parts: [{text: this.completeAfterText}]},
      });
      return;
    }
    const queue = ctx.liveRequestQueue;
    if (!queue) {
      return;
    }
    while (!ctx.abortSignal?.aborted) {
      let req: LiveRequest;
      try {
        req = await queue.get(ctx.abortSignal);
      } catch {
        break;
      }
      if (req.close) {
        break;
      }
      this.receivedRequests.push(req);
      const text = req.content?.parts?.[0]?.text ?? 'live-ack';
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {role: 'model', parts: [{text: `echo:${text}`}]},
      });
    }
  }
}

class AbortOnlyLiveAgent extends BaseAgent {
  abortObserved = false;
  runLiveExited = false;

  constructor(
    private readonly options: {
      readonly yieldAfterAbort?: boolean;
      readonly throwAfterAbort?: boolean;
      readonly onWaitingForAbort?: () => void;
      readonly onExit?: () => void;
    } = {},
  ) {
    super({name: 'abortOnlyLiveAgent'});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'async-ok'}]},
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    try {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {role: 'model', parts: [{text: 'live-ready'}]},
      });
      if (!ctx.abortSignal?.aborted) {
        await new Promise<void>((resolve) => {
          ctx.abortSignal?.addEventListener('abort', () => resolve(), {
            once: true,
          });
          this.options.onWaitingForAbort?.();
        });
      }
      this.abortObserved = true;
      if (this.options.throwAfterAbort) {
        throw new Error('aborted live stream');
      }
      if (this.options.yieldAfterAbort) {
        yield createEvent({
          invocationId: ctx.invocationId,
          author: this.name,
          content: {role: 'model', parts: [{text: 'should-not-be-sent'}]},
        });
      }
    } finally {
      this.runLiveExited = true;
      this.options.onExit?.();
    }
  }
}

class MapAgentLoader extends BaseAgentLoader {
  readonly getAgentFileSpy = vi.fn<(agentName: string) => void>();

  constructor(private readonly entries: Map<string, adk.RunnableRoot | App>) {
    super();
  }

  override async listAgents(): Promise<string[]> {
    return [...this.entries.keys()].sort();
  }

  override async getAgentFile(agentName: string): Promise<AgentFileHandle> {
    this.getAgentFileSpy(agentName);
    const entry = this.entries.get(agentName);
    if (!entry) {
      throw new Error(`Agent '${agentName}' not found.`);
    }
    return {
      load: async () => entry,
      retain: () => ({
        async [Symbol.asyncDispose](): Promise<void> {},
      }),
      async [Symbol.asyncDispose](): Promise<void> {},
    };
  }
}

function buildClientFrame(options: {
  fin?: boolean;
  rsv?: number;
  opcode: number;
  masked?: boolean;
  payload?: Buffer;
  forceExtendedLength?: 126 | 127;
}): Buffer {
  const fin = options.fin ?? true;
  const rsv = options.rsv ?? 0;
  const masked = options.masked ?? true;
  const payload = options.payload ?? Buffer.alloc(0);
  const firstByte = (fin ? 0x80 : 0) | (rsv & 0x70) | (options.opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0;

  let header: Buffer;
  if (
    options.forceExtendedLength === 127 ||
    (options.forceExtendedLength === undefined && payload.length >= 65536)
  ) {
    header = Buffer.alloc(10);
    header[0] = firstByte;
    header[1] = maskBit | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  } else if (
    options.forceExtendedLength === 126 ||
    (options.forceExtendedLength === undefined && payload.length >= 126)
  ) {
    header = Buffer.alloc(4);
    header[0] = firstByte;
    header[1] = maskBit | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.from([firstByte, maskBit | payload.length]);
  }

  if (!masked) {
    return Buffer.concat([header, payload]);
  }
  const maskedPayload = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    maskedPayload[i] = payload[i] ^ MASK_KEY[i & 3];
  }
  return Buffer.concat([header, MASK_KEY, maskedPayload]);
}

function buildOversized64BitHeader(payloadLength: bigint): Buffer {
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(payloadLength, 2);
  return header;
}

function parseServerFrames(buf: Buffer): {
  frames: DecodedServerFrame[];
  remainder: Buffer;
} {
  const frames: DecodedServerFrame[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const firstByte = buf[offset];
    const secondByte = buf[offset + 1];
    const fin = (firstByte & 0x80) !== 0;
    const opcode = firstByte & 0x0f;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLen = secondByte & 0x7f;
    let headerLen = 2;
    if (payloadLen === 126) {
      if (offset + 4 > buf.length) {
        break;
      }
      payloadLen = buf.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (payloadLen === 127) {
      if (offset + 10 > buf.length) {
        break;
      }
      payloadLen = Number(buf.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }
    const maskLen = masked ? 4 : 0;
    if (offset + headerLen + maskLen + payloadLen > buf.length) {
      break;
    }
    const payload = Buffer.from(
      buf.subarray(
        offset + headerLen + maskLen,
        offset + headerLen + maskLen + payloadLen,
      ),
    );
    frames.push({fin, opcode, masked, payload});
    offset += headerLen + maskLen + payloadLen;
  }
  return {frames, remainder: buf.subarray(offset)};
}

function sendUpgradeRequest(options: {
  baseUrl: string;
  path: string;
  method?: string;
  headers?: http.OutgoingHttpHeaders;
}): Promise<
  | {
      readonly upgraded: false;
      readonly status: number;
      readonly headers: http.IncomingHttpHeaders;
    }
  | {
      readonly upgraded: true;
      readonly res: http.IncomingMessage;
      readonly socket: Duplex;
      readonly head: Buffer;
    }
> {
  const target = new URL(options.baseUrl);
  const headers: http.OutgoingHttpHeaders = {
    Connection: 'Upgrade',
    Upgrade: 'websocket',
    'Sec-WebSocket-Key': DEFAULT_WS_KEY,
    'Sec-WebSocket-Version': '13',
    ...options.headers,
  };
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) {
      delete headers[key];
    }
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: options.path,
      method: options.method ?? 'GET',
      headers,
    });
    req.on('upgrade', (res, socket, head) => {
      resolve({upgraded: true, res, socket, head});
    });
    req.on('response', (res) => {
      res.resume();
      res.on('end', () => {
        resolve({
          upgraded: false,
          status: res.statusCode ?? 0,
          headers: res.headers,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function sendRawTcpUpgrade(options: {
  baseUrl: string;
  rawRequest: string;
}): Promise<string> {
  const target = new URL(options.baseUrl);
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({
      host: target.hostname,
      port: Number(target.port),
    });
    let response = '';
    socket.on('connect', () => {
      socket.write(options.rawRequest);
    });
    socket.on('data', (chunk: Buffer) => {
      response += chunk.toString('utf-8');
      if (
        response.includes('\r\n\r\n') &&
        response.startsWith('HTTP/1.1 101 ')
      ) {
        socket.destroy();
        resolve(response);
      }
    });
    socket.on('end', () => resolve(response));
    socket.on('close', () => resolve(response));
    socket.on('error', reject);
  });
}

function readServerFramesUntilClose(options: {
  socket: Duplex;
  head: Buffer;
}): Promise<DecodedServerFrame[]> {
  return new Promise((resolve, reject) => {
    let buf: Buffer =
      options.head.length > 0 ? Buffer.from(options.head) : Buffer.alloc(0);
    const allFrames: DecodedServerFrame[] = [];
    const drain = () => {
      const parsed = parseServerFrames(buf);
      allFrames.push(...parsed.frames);
      buf = parsed.remainder;
    };
    drain();
    options.socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      drain();
    });
    options.socket.on('close', () => {
      drain();
      resolve(allFrames);
    });
    options.socket.on('error', reject);
  });
}

function waitForServerFrame(options: {
  socket: Duplex;
  head: Buffer;
  predicate: (frame: DecodedServerFrame) => boolean;
}): Promise<DecodedServerFrame> {
  return new Promise((resolve, reject) => {
    let buf: Buffer =
      options.head.length > 0 ? Buffer.from(options.head) : Buffer.alloc(0);
    const cleanup = () => {
      options.socket.off('data', onData);
      options.socket.off('close', onClose);
      options.socket.off('error', onError);
    };
    const drain = () => {
      const parsed = parseServerFrames(buf);
      buf = parsed.remainder;
      for (const frame of parsed.frames) {
        if (options.predicate(frame)) {
          cleanup();
          resolve(frame);
          return;
        }
      }
    };
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, Buffer.from(chunk)]);
      drain();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Socket closed before matching server frame arrived.'));
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    options.socket.on('data', onData);
    options.socket.on('close', onClose);
    options.socket.on('error', onError);
    drain();
  });
}

async function createRunningServer(
  options: {
    serverOptions?: Partial<ServerOptions>;
    agent?: LiveEchoAgent;
    customAgent?: BaseAgent;
    sessions?: Array<{appName: string; userId: string; sessionId: string}>;
  } = {},
): Promise<{
  server: AdkApiServer;
  httpServer: http.Server;
  agent: LiveEchoAgent;
  agentLoader: MapAgentLoader;
  sessionService: InMemorySessionService;
}> {
  const agent = options.agent ?? new LiveEchoAgent();
  const rootAgent: BaseAgent = options.customAgent ?? agent;
  const agentLoader = new MapAgentLoader(new Map([['testApp', rootAgent]]));
  const sessionService = new InMemorySessionService();
  for (const session of options.sessions ?? [
    {appName: 'testApp', userId: 'alice', sessionId: 'session-1'},
  ]) {
    await sessionService.createSession(session);
  }
  const server = new AdkApiServer({
    host: 'localhost',
    port: 0,
    agentLoader,
    sessionService,
    memoryService: new InMemoryMemoryService(),
    artifactService: new InMemoryArtifactService(),
    ...options.serverOptions,
  });
  const listenSpy = vi.spyOn(server.app, 'listen');
  let httpServer: http.Server;
  try {
    await server.start();
    const listenResult = listenSpy.mock.results[0];
    if (listenResult?.type !== 'return') {
      throw new Error(
        'Expected AdkApiServer.start() to create an http.Server.',
      );
    }
    httpServer = listenResult.value;
  } finally {
    listenSpy.mockRestore();
  }
  return {server, httpServer, agent, agentLoader, sessionService};
}

async function createTestDeferredWebSocket(
  options: {
    readonly writableHighWaterMark?: number;
    readonly holdFinal?: boolean;
    readonly onWrite?: (
      chunk: Buffer,
      callback: (error?: Error | null) => void,
    ) => void;
  } = {},
): Promise<{ws: DeferredCloseWebSocket; socket: Duplex; written: Buffer[]}> {
  const written: Buffer[] = [];
  let skipHandshakeWrite = true;
  const socket = new Duplex({
    writableHighWaterMark: options.writableHighWaterMark,
    read() {},
    final: options.holdFinal ? () => {} : undefined,
    write(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (
        skipHandshakeWrite &&
        buf.toString('utf-8').startsWith('HTTP/1.1 101 ')
      ) {
        skipHandshakeWrite = false;
        callback();
        return;
      }
      written.push(buf);
      if (options.onWrite) {
        options.onWrite(buf, callback);
      } else {
        callback();
      }
    },
    writev(chunks, callback) {
      const combined = Buffer.concat(
        chunks.map(({chunk}) =>
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
        ),
      );
      if (
        skipHandshakeWrite &&
        combined.toString('utf-8').startsWith('HTTP/1.1 101 ')
      ) {
        skipHandshakeWrite = false;
        callback();
        return;
      }
      written.push(combined);
      if (options.onWrite) {
        options.onWrite(combined, callback);
      } else {
        callback();
      }
    },
  });
  const req = new http.IncomingMessage(new net.Socket());
  req.method = 'GET';
  req.url = '/run_live';
  req.headers = {
    upgrade: 'websocket',
    connection: 'Upgrade',
    'sec-websocket-key': DEFAULT_WS_KEY,
    'sec-websocket-version': '13',
  };
  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    clientTracking: false,
    WebSocket: DeferredCloseWebSocket,
  });
  const ws = await new Promise<DeferredCloseWebSocket>((resolve) => {
    wss.handleUpgrade(req, socket, Buffer.alloc(0), (upgraded) => {
      resolve(upgraded);
    });
  });
  return {ws, socket, written};
}

describe('websocket_utils', () => {
  it('truncates multi-byte UTF-8 close reasons at code-point boundaries within 123 bytes', () => {
    const cases = [
      {input: 'a'.repeat(122) + 'é', expectedBytes: 122},
      {input: 'a'.repeat(121) + '😀', expectedBytes: 121},
      {input: '🚀'.repeat(40), expectedBytes: 120},
      {input: 'a'.repeat(123), expectedBytes: 123},
      {input: '', expectedBytes: 0},
    ];

    for (const {input, expectedBytes} of cases) {
      const truncated = truncateUtf8Bytes(input, MAX_WS_CLOSE_REASON_BYTES);
      expect(truncated.length).toBeLessThanOrEqual(MAX_WS_CLOSE_REASON_BYTES);
      expect(truncated.length).toBe(expectedBytes);
      expect(() => STRICT_UTF8_DECODER.decode(truncated)).not.toThrow();
    }
  });

  it('accepts only plain non-null objects as LiveRequest payloads', () => {
    expect(isLiveRequestObject({})).toBe(true);
    expect(isLiveRequestObject({content: {role: 'user', parts: []}})).toBe(
      true,
    );
    expect(isLiveRequestObject(Object.create(null))).toBe(true);

    expect(isLiveRequestObject(null)).toBe(false);
    expect(isLiveRequestObject(undefined)).toBe(false);
    expect(isLiveRequestObject(123)).toBe(false);
    expect(isLiveRequestObject('text')).toBe(false);
    expect(isLiveRequestObject(true)).toBe(false);
    expect(isLiveRequestObject([])).toBe(false);
    expect(isLiveRequestObject(new Date())).toBe(false);
  });

  it('rejects missing or malformed Host headers in parseUpgradeRequestUrl', () => {
    const makeReq = (
      host: string | undefined,
    ): Pick<http.IncomingMessage, 'headers' | 'url'> => ({
      headers: host === undefined ? {} : {host},
      url: '/run_live',
    });

    for (const badHost of [
      undefined,
      '',
      'localhost/',
      'localhost\\',
      'localhost?',
      'localhost#',
      'user@localhost',
      'local host',
      'invalid:port',
      '[bad',
    ]) {
      expect(parseUpgradeRequestUrl(makeReq(badHost))).toBeNull();
    }

    for (const validHost of [
      'localhost',
      'localhost:8000',
      '127.0.0.1:8000',
      '[::1]:8000',
    ]) {
      const parsed = parseUpgradeRequestUrl(makeReq(validHost));
      expect(parsed).not.toBeNull();
      expect(parsed?.pathname).toBe('/run_live');
    }
  });

  it('rejects non-origin-form and authority-overriding request targets in parseUpgradeRequestUrl', () => {
    for (const badTarget of [
      undefined,
      '',
      'run_live',
      '*',
      '//anything/run_live',
      '//localhost:8000/run_live',
      '/\\anything/run_live',
      '/\\localhost:8000/run_live',
      'http://other.example/run_live',
      'http://localhost:8000/run_live',
      '/\t/anything/run_live',
      '/\t/localhost:8000/run_live',
    ]) {
      expect(
        parseUpgradeRequestUrl({
          headers: {host: 'localhost:8000'},
          url: badTarget,
        }),
      ).toBeNull();
    }

    const valid = parseUpgradeRequestUrl({
      headers: {host: 'localhost:8000'},
      url: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
    });
    expect(valid).not.toBeNull();
    expect(valid?.host).toBe('localhost:8000');
    expect(valid?.pathname).toBe('/run_live');
    expect(valid?.searchParams.get('app_name')).toBe('testApp');
  });

  it('normalizes RawData payloads via rawDataToBuffer and bounds sendWebSocketText writes', async () => {
    const singleBuf = Buffer.from('hello');
    expect(rawDataToBuffer(singleBuf)).toBe(singleBuf);
    expect(
      rawDataToBuffer([Buffer.from('hel'), Buffer.from('lo')]).toString(
        'utf-8',
      ),
    ).toBe('hello');
    expect(
      rawDataToBuffer(new Uint8Array(Buffer.from('array-buf')).buffer).toString(
        'utf-8',
      ),
    ).toBe('array-buf');

    const pendingCallbacks: Array<() => void> = [];
    const {ws, written} = await createTestDeferredWebSocket({
      writableHighWaterMark: 16,
      onWrite: (_chunk, callback) => {
        pendingCallbacks.push(callback);
      },
    });

    expect(() =>
      sendWebSocketText({ws, text: 'hi', maxOutboundBytes: 0}),
    ).toThrow(RangeError);
    expect(() =>
      sendWebSocketText({ws, text: 'hi', maxOutboundBytes: 1.5}),
    ).toThrow(RangeError);

    // An idle socket permits one message larger than maxOutboundBytes, then
    // rejects follow-ups while buffered bytes remain above the ceiling.
    expect(
      sendWebSocketText({ws, text: 'x'.repeat(64), maxOutboundBytes: 48}),
    ).toBe(true);
    expect(ws.bufferedAmount).toBeGreaterThan(48);
    expect(sendWebSocketText({ws, text: 'blocked', maxOutboundBytes: 48})).toBe(
      false,
    );

    while (pendingCallbacks.length > 0) {
      pendingCallbacks.shift()?.();
    }
    expect(ws.bufferedAmount).toBe(0);

    expect(sendWebSocketText({ws, text: 'resumed', maxOutboundBytes: 48})).toBe(
      true,
    );
    while (pendingCallbacks.length > 0) {
      pendingCallbacks.shift()?.();
    }
    const {frames} = parseServerFrames(Buffer.concat(written));
    expect(frames.map((f) => f.payload.toString('utf-8'))).toEqual([
      'x'.repeat(64),
      'resumed',
    ]);

    ws.terminate();
    expect(sendWebSocketText({ws, text: 'after-close'})).toBe(false);

    // Frame-header boundary check: 10-byte text + 2-byte header = 12 buffered bytes;
    // a follow-up 11-byte text (12 + 11 + 2 = 25 > 24) is rejected while 10-byte succeeds.
    const headerCallbacks: Array<() => void> = [];
    const {ws: headerWs} = await createTestDeferredWebSocket({
      writableHighWaterMark: 16,
      onWrite: (_chunk, callback) => {
        headerCallbacks.push(callback);
      },
    });
    expect(
      sendWebSocketText({
        ws: headerWs,
        text: 'a'.repeat(10),
        maxOutboundBytes: 24,
      }),
    ).toBe(true);
    expect(headerWs.bufferedAmount).toBe(12);
    expect(
      sendWebSocketText({
        ws: headerWs,
        text: 'b'.repeat(11),
        maxOutboundBytes: 24,
      }),
    ).toBe(false);
    expect(
      sendWebSocketText({
        ws: headerWs,
        text: 'b'.repeat(10),
        maxOutboundBytes: 24,
      }),
    ).toBe(true);
    expect(headerWs.bufferedAmount).toBe(24);
    while (headerCallbacks.length > 0) {
      headerCallbacks.shift()?.();
    }
    headerWs.terminate();
  });

  it('bounds sendWebSocketPong writes when outbound buffered bytes exceed maxOutboundBytes', async () => {
    const pendingCallbacks: Array<() => void> = [];
    const {ws, written} = await createTestDeferredWebSocket({
      writableHighWaterMark: 16,
      onWrite: (_chunk, callback) => {
        pendingCallbacks.push(callback);
      },
    });

    expect(() =>
      sendWebSocketPong({
        ws,
        data: Buffer.from('ping'),
        maxOutboundBytes: 0,
      }),
    ).toThrow(RangeError);

    expect(
      sendWebSocketPong({
        ws,
        data: Buffer.from('ping-ok'),
        maxOutboundBytes: 12,
      }),
    ).toBe(true);
    expect(ws.bufferedAmount).toBe(9);
    expect(
      sendWebSocketPong({
        ws,
        data: Buffer.from('drop'),
        maxOutboundBytes: 12,
      }),
    ).toBe(false);

    while (pendingCallbacks.length > 0) {
      pendingCallbacks.shift()?.();
    }
    expect(ws.bufferedAmount).toBe(0);

    expect(
      sendWebSocketPong({
        ws,
        data: Buffer.from('resumed'),
        maxOutboundBytes: 12,
      }),
    ).toBe(true);
    while (pendingCallbacks.length > 0) {
      pendingCallbacks.shift()?.();
    }

    const {frames} = parseServerFrames(Buffer.concat(written));
    expect(frames.map((f) => [f.opcode, f.payload.toString('utf-8')])).toEqual([
      [0x0a, 'ping-ok'],
      [0x0a, 'resumed'],
    ]);

    ws.terminate();
    expect(sendWebSocketPong({ws, data: Buffer.from('after-close')})).toBe(
      false,
    );
  });

  it('truncates UTF-8 close reasons and enforces a bounded terminate timeout in closeWebSocketWithTimeout', async () => {
    const {ws: validationWs} = await createTestDeferredWebSocket();
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        closeWebSocketWithTimeout({
          ws: validationWs,
          code: 1000,
          timeoutMs: badTimeout,
        }),
      ).toThrow(RangeError);
    }
    validationWs.terminate();

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      // Unresponsive peer never sends a Close reply -> terminated at timeoutMs.
      const {
        ws: stalledWs,
        socket: stalledSocket,
        written: stalledWritten,
      } = await createTestDeferredWebSocket();
      const stalledClosed = new Promise<void>((resolve) => {
        stalledWs.once('close', () => resolve());
      });
      closeWebSocketWithTimeout({
        ws: stalledWs,
        code: 1011,
        reason: 'a'.repeat(121) + '😀',
        timeoutMs: 500,
      });
      const {frames} = parseServerFrames(Buffer.concat(stalledWritten));
      expect(frames).toHaveLength(1);
      expect(frames[0].opcode).toBe(0x08);
      expect(frames[0].payload.readUInt16BE(0)).toBe(1011);
      expect(frames[0].payload.subarray(2).toString('utf-8')).toBe(
        'a'.repeat(121),
      );
      expect(stalledWs.readyState).toBe(WebSocket.CLOSING);
      expect(stalledSocket.destroyed).toBe(false);

      vi.advanceTimersByTime(499);
      expect(stalledSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(stalledSocket.destroyed).toBe(true);
      await stalledClosed;
      expect(vi.getTimerCount()).toBe(0);

      // Responsive peer closes before timeout -> timer clears immediately.
      const {ws: responsiveWs, socket: responsiveSocket} =
        await createTestDeferredWebSocket();
      const closedPromise = new Promise<void>((resolve) => {
        responsiveWs.once('close', () => resolve());
      });
      closeWebSocketWithTimeout({
        ws: responsiveWs,
        code: 1000,
        timeoutMs: 500,
      });
      responsiveSocket.destroy();
      await closedPromise;
      expect(vi.getTimerCount()).toBe(0);

      // Already-closed socket is a no-op with zero armed timers.
      closeWebSocketWithTimeout({ws: responsiveWs, code: 1000, timeoutMs: 500});
      expect(vi.getTimerCount()).toBe(0);

      // Paused OPEN socket is resumed so the closing handshake can read the reply.
      const {ws: pausedOpenWs, socket: pausedOpenSocket} =
        await createTestDeferredWebSocket({holdFinal: true});
      const pausedOpenClosed = new Promise<void>((resolve) => {
        pausedOpenWs.once('close', () => resolve());
      });
      pausedOpenWs.pause();
      expect(pausedOpenWs.isPaused).toBe(true);
      closeWebSocketWithTimeout({ws: pausedOpenWs, code: 1007, timeoutMs: 500});
      expect(pausedOpenWs.isPaused).toBe(false);
      expect(pausedOpenWs.readyState).toBe(WebSocket.CLOSING);
      pausedOpenSocket.destroy();
      await pausedOpenClosed;
      expect(vi.getTimerCount()).toBe(0);

      // Paused CLOSING socket is also resumed and terminated at timeoutMs.
      const {ws: pausedClosingWs, socket: pausedClosingSocket} =
        await createTestDeferredWebSocket({holdFinal: true});
      const pausedClosingClosed = new Promise<void>((resolve) => {
        pausedClosingWs.once('close', () => resolve());
      });
      pausedClosingWs.pause();
      pausedClosingSocket.emit('end');
      expect(pausedClosingWs.readyState).toBe(WebSocket.CLOSING);
      expect(pausedClosingWs.isPaused).toBe(true);
      closeWebSocketWithTimeout({
        ws: pausedClosingWs,
        code: 1000,
        timeoutMs: 500,
      });
      expect(pausedClosingWs.isPaused).toBe(false);
      expect(pausedClosingSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(500);
      expect(pausedClosingSocket.destroyed).toBe(true);
      await pausedClosingClosed;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('defers ws close replies until flushDeferredClose in DeferredCloseWebSocket', async () => {
    const {ws, written} = await createTestDeferredWebSocket();
    let initiatedCount = 0;
    ws.setCloseHooks(() => {
      initiatedCount++;
    });

    expect(ws.hasDeferredClose).toBe(false);
    expect(ws.flushDeferredClose()).toBe(false);

    ws.setCloseHooks(() => {
      initiatedCount++;
    });
    ws.close(1000, 'bye');
    ws.close(1002, 'ignored');
    expect(initiatedCount).toBe(1);
    expect(ws.hasDeferredClose).toBe(true);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(written).toHaveLength(0);

    expect(ws.flushDeferredClose()).toBe(true);
    expect(ws.hasDeferredClose).toBe(false);
    expect(ws.readyState).toBe(WebSocket.CLOSING);
    const {frames} = parseServerFrames(Buffer.concat(written));
    expect(frames).toHaveLength(1);
    expect(frames[0].opcode).toBe(0x08);
    expect(frames[0].payload.readUInt16BE(0)).toBe(1000);
    expect(frames[0].payload.subarray(2).toString('utf-8')).toBe('bye');
    ws.terminate();

    const {ws: releasedWs} = await createTestDeferredWebSocket();
    let rearmedCount = 0;
    releasedWs.setCloseHooks(() => {
      rearmedCount++;
    });
    releasedWs.close(1000, 'discard');
    expect(rearmedCount).toBe(1);
    expect(releasedWs.hasDeferredClose).toBe(true);
    releasedWs.releaseCloseGate();
    expect(releasedWs.hasDeferredClose).toBe(false);
    expect(releasedWs.flushDeferredClose()).toBe(false);

    releasedWs.setCloseHooks(() => {
      rearmedCount++;
    });
    releasedWs.close(1000, 'second');
    expect(rearmedCount).toBe(2);
    expect(releasedWs.hasDeferredClose).toBe(true);
    releasedWs.terminate();

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      const {ws: closingDeferredWs, socket: closingDeferredSocket} =
        await createTestDeferredWebSocket({holdFinal: true});
      closingDeferredWs.setCloseHooks(() => {});
      closingDeferredWs.close(1002, 'deferred');
      closingDeferredWs.pause();
      closingDeferredSocket.emit('end');
      expect(closingDeferredWs.readyState).toBe(WebSocket.CLOSING);
      expect(closingDeferredWs.isPaused).toBe(true);
      expect(closingDeferredWs.flushDeferredClose(500)).toBe(true);
      expect(closingDeferredWs.isPaused).toBe(false);
      expect(closingDeferredSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(499);
      expect(closingDeferredSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(closingDeferredSocket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('destroys backpressured or stalled sockets via endSocketWithTimeout and rejectUpgrade', async () => {
    const backpressured = new PassThrough({highWaterMark: 16});
    expect(backpressured.write(Buffer.alloc(24, 0x78))).toBe(false);
    expect(backpressured.writableNeedDrain).toBe(true);
    endSocketWithTimeout({socket: backpressured, payload: 'final'});
    expect(backpressured.destroyed).toBe(true);

    // Also destroys immediately when writableLength >= maxBufferedBytes even if
    // writableNeedDrain is still false.
    const aboveCustomCap = new Duplex({
      writableHighWaterMark: 1024,
      read() {},
      write(_chunk, _encoding, _callback) {},
    });
    expect(aboveCustomCap.write(Buffer.alloc(100, 0x79))).toBe(true);
    expect(aboveCustomCap.writableNeedDrain).toBe(false);
    expect(aboveCustomCap.writableLength).toBe(100);
    endSocketWithTimeout({
      socket: aboveCustomCap,
      payload: 'final',
      maxBufferedBytes: 50,
    });
    expect(aboveCustomCap.destroyed).toBe(true);

    expect(() =>
      endSocketWithTimeout({socket: new PassThrough(), timeoutMs: 0}),
    ).toThrow(RangeError);
    expect(() =>
      endSocketWithTimeout({socket: new PassThrough(), maxBufferedBytes: -1}),
    ).toThrow(RangeError);

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
    try {
      // Simulate TCP zero-window: _write never invokes callback so 'finish' never fires.
      const stalledCloseSocket = new Duplex({
        read() {},
        write(_chunk, _encoding, _callback) {
          // Intentionally hold the write callback to simulate a stalled peer.
        },
      });
      endSocketWithTimeout({
        socket: stalledCloseSocket,
        payload: 'close-payload',
        timeoutMs: 500,
      });
      expect(stalledCloseSocket.writableEnded).toBe(true);
      expect(stalledCloseSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(499);
      expect(stalledCloseSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(1);
      expect(stalledCloseSocket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Same zero-window timeout guard for rejectUpgrade.
      const stalledRejectSocket = new Duplex({
        read() {},
        write(_chunk, _encoding, _callback) {},
      });
      await rejectUpgrade({
        socket: stalledRejectSocket,
        statusLine: '403 Forbidden',
        endRequest: async () => {},
        flushTimeoutMs: 250,
      });
      expect(stalledRejectSocket.destroyed).toBe(false);
      vi.advanceTimersByTime(250);
      expect(stalledRejectSocket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      // Healthy socket clears its flush timer immediately upon 'finish'
      // without waiting for the 500ms fallback timeout.
      const healthySocket = new Duplex({
        read() {},
        write(_chunk, _encoding, callback) {
          callback();
        },
      });
      const healthyClosed = new Promise<void>((resolve) => {
        healthySocket.once('close', () => resolve());
      });
      endSocketWithTimeout({
        socket: healthySocket,
        payload: 'close-payload',
        timeoutMs: 500,
      });
      await healthyClosed;
      expect(healthySocket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('AdkApiServer /run_live WebSocket security', () => {
  const serversToStop: AdkApiServer[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    while (serversToStop.length > 0) {
      const server = serversToStop.pop();
      if (server) {
        await server.stop();
      }
    }
  });

  async function startTrackedServer(
    options: Parameters<typeof createRunningServer>[0] = {},
  ) {
    const created = await createRunningServer(options);
    serversToStop.push(created.server);
    return created;
  }

  describe('DNS-rebinding and CSWSH guards on unauthenticated loopback', () => {
    it('rejects DNS-rebinding Host headers with 403 before 101', async () => {
      const {server} = await startTrackedServer();
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {Host: 'evil.example'},
      });

      expect(result.upgraded).toBe(false);
      if (!result.upgraded) {
        expect(result.status).toBe(403);
      }
    });

    it('allows a Host explicitly configured in allowedHosts', async () => {
      const {server} = await startTrackedServer({
        serverOptions: {allowedHosts: ['proxy.example']},
      });
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {Host: 'proxy.example'},
      });

      expect(result.upgraded).toBe(true);
      if (result.upgraded) {
        result.socket.destroy();
      }
    });

    it.each(['https://evil.example', 'null'])(
      'rejects disallowed Origin %s with 403 before 101 on unauthenticated loopback',
      async (origin) => {
        const {server} = await startTrackedServer();
        const result = await sendUpgradeRequest({
          baseUrl: server.url,
          path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
          headers: {Origin: origin},
        });

        expect(result.upgraded).toBe(false);
        if (!result.upgraded) {
          expect(result.status).toBe(403);
        }
      },
    );

    it('allows same-origin, missing Origin, and configured allowOrigins', async () => {
      const {server} = await startTrackedServer({
        serverOptions: {allowOrigins: 'https://app.example'},
      });

      const sameOrigin = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {Origin: server.url},
      });
      expect(sameOrigin.upgraded).toBe(true);
      if (sameOrigin.upgraded) {
        sameOrigin.socket.destroy();
      }

      const missingOrigin = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(missingOrigin.upgraded).toBe(true);
      if (missingOrigin.upgraded) {
        missingOrigin.socket.destroy();
      }

      const configuredOrigin = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {Origin: 'https://app.example'},
      });
      expect(configuredOrigin.upgraded).toBe(true);
      if (configuredOrigin.upgraded) {
        configuredOrigin.socket.destroy();
      }
    });
  });

  describe('authentication and userId authorization', () => {
    it('rejects unauthenticated requests and query-string ?token= with 401 before 101 and allows valid Bearer authToken', async () => {
      const secret = 'ws-bearer-secret-token';
      const {server} = await startTrackedServer({
        serverOptions: {authToken: secret},
      });

      const unauth = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(unauth.upgraded).toBe(false);
      if (!unauth.upgraded) {
        expect(unauth.status).toBe(401);
        expect(unauth.headers['www-authenticate']).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
      }

      const queryToken = await sendUpgradeRequest({
        baseUrl: server.url,
        path: `/run_live?app_name=testApp&user_id=alice&session_id=session-1&token=${secret}`,
      });
      expect(queryToken.upgraded).toBe(false);
      if (!queryToken.upgraded) {
        expect(queryToken.status).toBe(401);
        expect(queryToken.headers['www-authenticate']).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
      }

      const authorized = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {Authorization: `Bearer ${secret}`},
      });
      expect(authorized.upgraded).toBe(true);
      if (authorized.upgraded) {
        authorized.socket.destroy();
      }
    });

    it('returns 401 before 101 with zero unhandled rejections when authenticator throws', async () => {
      const throwingAuth: AdkRequestAuthenticator = async () => {
        throw new Error('authenticator failed');
      };
      const {server} = await startTrackedServer({
        serverOptions: {authentication: throwingAuth},
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const result = await sendUpgradeRequest({
          baseUrl: server.url,
          path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        });
        expect(result.upgraded).toBe(false);
        if (!result.upgraded) {
          expect(result.status).toBe(401);
          expect(result.headers['www-authenticate']).toBe(
            WWW_AUTHENTICATE_BEARER_HEADER,
          );
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(unhandled).toEqual([]);
    });

    it('rejects cross-user userId targeting with 403 before 101 even when target session is absent', async () => {
      const customAuth: AdkRequestAuthenticator = async (req) => {
        if (req.headers.authorization === 'Bearer alice-token') {
          return {authenticated: true, kind: 'user', userId: 'alice'};
        }
        if (req.headers.authorization === 'Bearer service-token') {
          return {authenticated: true, kind: 'service', userId: 'svc-caller'};
        }
        return null;
      };
      const {server} = await startTrackedServer({
        serverOptions: {authentication: customAuth},
        sessions: [
          {appName: 'testApp', userId: 'alice', sessionId: 'alice-session'},
          {appName: 'testApp', userId: 'bob', sessionId: 'bob-session'},
        ],
      });

      const crossUserExisting = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=bob&session_id=bob-session',
        headers: {Authorization: 'Bearer alice-token'},
      });
      expect(crossUserExisting.upgraded).toBe(false);
      if (!crossUserExisting.upgraded) {
        expect(crossUserExisting.status).toBe(403);
      }

      const crossUserMissing = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=bob&session_id=does-not-exist',
        headers: {Authorization: 'Bearer alice-token'},
      });
      expect(crossUserMissing.upgraded).toBe(false);
      if (!crossUserMissing.upgraded) {
        expect(crossUserMissing.status).toBe(403);
      }

      const selfUpgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=alice-session',
        headers: {Authorization: 'Bearer alice-token'},
      });
      expect(selfUpgrade.upgraded).toBe(true);
      if (selfUpgrade.upgraded) {
        selfUpgrade.socket.destroy();
      }

      const serviceUpgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=bob&session_id=bob-session',
        headers: {Authorization: 'Bearer service-token'},
      });
      expect(serviceUpgrade.upgraded).toBe(true);
      if (serviceUpgrade.upgraded) {
        serviceUpgrade.socket.destroy();
      }
    });
  });

  describe('URL, path, handshake, query, modalities, and session validation', () => {
    it.each([
      'invalid:port',
      '[bad',
      '@localhost',
      'localhost/',
      'localhost?',
      'localhost#',
    ])(
      'returns 400 Bad Request with zero unhandled rejections for malformed Host %s',
      async (badHost) => {
        const {server} = await startTrackedServer();
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
          const rawResponse = await sendRawTcpUpgrade({
            baseUrl: server.url,
            rawRequest:
              'GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n' +
              `Host: ${badHost}\r\n` +
              'Connection: Upgrade\r\n' +
              'Upgrade: websocket\r\n' +
              `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
              'Sec-WebSocket-Version: 13\r\n\r\n',
          });
          expect(rawResponse).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
          await new Promise<void>((resolve) => setImmediate(resolve));
        } finally {
          process.off('unhandledRejection', onUnhandled);
        }
        expect(unhandled).toEqual([]);
      },
    );

    it.each([
      '//anything/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      '/\\anything/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      'http://other.example/run_live?app_name=testApp&user_id=alice&session_id=session-1',
    ])(
      'returns 400 Bad Request before 101 for authority-overriding request target %s',
      async (rawTarget) => {
        const {server, agentLoader} = await startTrackedServer();
        const target = new URL(server.url);
        const rawResponse = await sendRawTcpUpgrade({
          baseUrl: server.url,
          rawRequest:
            `GET ${rawTarget} HTTP/1.1\r\n` +
            `Host: ${target.host}\r\n` +
            'Connection: Upgrade\r\n' +
            'Upgrade: websocket\r\n' +
            `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
            'Sec-WebSocket-Version: 13\r\n\r\n',
        });

        expect(rawResponse).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
      },
    );

    it('returns 404 before 101 for non-/run_live paths and missing sessions', async () => {
      const {server} = await startTrackedServer();

      const wrongPath = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/other_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(wrongPath.upgraded).toBe(false);
      if (!wrongPath.upgraded) {
        expect(wrongPath.status).toBe(404);
      }

      const missingSession = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=missing-session',
      });
      expect(missingSession.upgraded).toBe(false);
      if (!missingSession.upgraded) {
        expect(missingSession.status).toBe(404);
      }
    });

    it('returns 405 Method Not Allowed with Allow: GET for non-GET upgrade requests', async () => {
      const {server} = await startTrackedServer();
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        method: 'POST',
      });

      expect(result.upgraded).toBe(false);
      if (!result.upgraded) {
        expect(result.status).toBe(405);
        expect(result.headers.allow).toBe('GET');
      }
    });

    it.each([
      ['wrong Upgrade value', {Upgrade: 'h2c'}],
      ['wrong Sec-WebSocket-Version', {'Sec-WebSocket-Version': '8'}],
      ['unsupported Sec-WebSocket-Version 12', {'Sec-WebSocket-Version': '12'}],
      ['missing Sec-WebSocket-Version', {'Sec-WebSocket-Version': undefined}],
      ['empty Sec-WebSocket-Key', {'Sec-WebSocket-Key': '   '}],
      ['non-base64 Sec-WebSocket-Key', {'Sec-WebSocket-Key': 'not-a-ws-key'}],
      [
        'duplicate Sec-WebSocket-Key',
        {'Sec-WebSocket-Key': `${DEFAULT_WS_KEY}, ${DEFAULT_WS_KEY}`},
      ],
      ['missing Sec-WebSocket-Key', {'Sec-WebSocket-Key': undefined}],
    ])(
      'returns 400 before 101 and before getSession for %s',
      async (_label, headerOverrides) => {
        const {server, sessionService} = await startTrackedServer();
        const getSessionSpy = vi.spyOn(sessionService, 'getSession');
        const result = await sendUpgradeRequest({
          baseUrl: server.url,
          path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
          headers: headerOverrides,
        });

        expect(result.upgraded).toBe(false);
        if (!result.upgraded) {
          expect(result.status).toBe(400);
        }
        expect(getSessionSpy).not.toHaveBeenCalled();
      },
    );

    it('flushes telemetry before sending 400 when ws handshake header validation fails', async () => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-ws-client-err');
      const order: string[] = [];
      const forceFlush = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push('flushed');
      });
      const spanProcessor: SpanProcessor = {
        forceFlush,
        onStart: () => {},
        onEnd: () => {},
        shutdown: async () => {},
      };
      vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
      vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
        spanProcessors: [spanProcessor],
      });
      vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
      vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);

      const {server} = await startTrackedServer({
        serverOptions: {otelToCloud: true},
      });
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {'Sec-WebSocket-Protocol': 'chat, chat'},
      });
      order.push('response');

      expect(result.upgraded).toBe(false);
      if (!result.upgraded) {
        expect(result.status).toBe(400);
      }
      expect(order).toEqual(['flushed', 'response']);
      expect(forceFlush).toHaveBeenCalledTimes(1);
    });

    it('omits Sec-WebSocket-Protocol from the 101 response when a client offers subprotocols', async () => {
      const {server} = await startTrackedServer();
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: {'Sec-WebSocket-Protocol': 'custom-proto, fallback-proto'},
      });

      expect(result.upgraded).toBe(true);
      if (result.upgraded) {
        try {
          expect(result.res.headers['sec-websocket-protocol']).toBeUndefined();
        } finally {
          result.socket.destroy();
        }
      }
    });

    it('returns 400 before 101 for HTTP/1.0 upgrade requests without a Host header', async () => {
      const {server} = await startTrackedServer();

      const noHostResponse = await sendRawTcpUpgrade({
        baseUrl: server.url,
        rawRequest:
          'GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.0\r\n' +
          'Connection: Upgrade\r\n' +
          'Upgrade: websocket\r\n' +
          `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
          'Sec-WebSocket-Version: 13\r\n\r\n',
      });
      expect(noHostResponse).toMatch(/^HTTP\/1\.1 400 Bad Request\r\n/);
    });

    it.each([
      [
        'traversal app_name',
        'app_name=../secret&user_id=alice&session_id=session-1',
      ],
      [
        'traversal user_id',
        'app_name=testApp&user_id=../alice&session_id=session-1',
      ],
      [
        'traversal session_id',
        'app_name=testApp&user_id=alice&session_id=../session-1',
      ],
      ['missing app_name', 'user_id=alice&session_id=session-1'],
    ])(
      'returns 400 before 101 and flushes telemetry for %s',
      async (_label, query) => {
        vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-ws-test');
        const forceFlush = vi.fn().mockResolvedValue(undefined);
        const spanProcessor: SpanProcessor = {
          forceFlush,
          onStart: () => {},
          onEnd: () => {},
          shutdown: async () => {},
        };
        vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
        vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
          spanProcessors: [spanProcessor],
        });
        vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
        vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);

        const {server} = await startTrackedServer({
          serverOptions: {otelToCloud: true},
        });
        const result = await sendUpgradeRequest({
          baseUrl: server.url,
          path: `/run_live?${query}`,
        });

        expect(result.upgraded).toBe(false);
        if (!result.upgraded) {
          expect(result.status).toBe(400);
        }
        expect(forceFlush).toHaveBeenCalledTimes(1);
      },
    );

    it('rejects invalid modalities with 400 before 101 and accepts TEXT and AUDIO', async () => {
      const {server} = await startTrackedServer();

      for (const badModality of ['INVALID', 'MODALITY_UNSPECIFIED', '']) {
        const rejected = await sendUpgradeRequest({
          baseUrl: server.url,
          path: `/run_live?app_name=testApp&user_id=alice&session_id=session-1&modalities=${badModality}`,
        });
        expect(rejected.upgraded).toBe(false);
        if (!rejected.upgraded) {
          expect(rejected.status).toBe(400);
        }
      }

      const valid = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1&modalities=TEXT&modalities=AUDIO',
      });
      expect(valid.upgraded).toBe(true);
      if (valid.upgraded) {
        valid.socket.destroy();
      }
    });

    it('maps InputValidationError from sessionService.getSession to 400 and other errors to 500 before 101', async () => {
      const {server, sessionService} = await startTrackedServer();

      vi.spyOn(sessionService, 'getSession').mockRejectedValueOnce(
        new InputValidationError('invalid session identifier'),
      );
      const validationRejected = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(validationRejected.upgraded).toBe(false);
      if (!validationRejected.upgraded) {
        expect(validationRejected.status).toBe(400);
      }

      vi.spyOn(sessionService, 'getSession').mockRejectedValueOnce(
        new Error('session backend unavailable'),
      );
      const serverRejected = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(serverRejected.upgraded).toBe(false);
      if (!serverRejected.upgraded) {
        expect(serverRejected.status).toBe(500);
      }
    });

    it.each(['authenticator', 'getSession'] as const)(
      'closes the socket without sending 101 or loading the agent when the client half-closes during a slow %s',
      async (phase) => {
        let resolveEntered: () => void = () => {};
        const enteredPromise = new Promise<void>((resolve) => {
          resolveEntered = resolve;
        });
        let resolveRelease: () => void = () => {};
        const releasePromise = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });

        const authenticator: AdkRequestAuthenticator = async () => {
          if (phase === 'authenticator') {
            resolveEntered();
            await releasePromise;
          }
          return {authenticated: true, kind: 'user', userId: 'alice'};
        };

        const {server, agentLoader, sessionService} = await startTrackedServer({
          serverOptions: {authentication: authenticator},
        });

        if (phase === 'getSession') {
          const originalGetSession =
            sessionService.getSession.bind(sessionService);
          vi.spyOn(sessionService, 'getSession').mockImplementation(
            async (req) => {
              resolveEntered();
              await releasePromise;
              return originalGetSession(req);
            },
          );
        }

        const target = new URL(server.url);
        const receivedBytes = await new Promise<Buffer>((resolve, reject) => {
          const client = net.createConnection({
            host: target.hostname,
            port: Number(target.port),
          });
          const chunks: Buffer[] = [];
          client.on('connect', () => {
            client.write(
              'GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n' +
                `Host: ${target.host}\r\n` +
                'Connection: Upgrade\r\n' +
                'Upgrade: websocket\r\n' +
                `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
                'Sec-WebSocket-Version: 13\r\n\r\n',
            );
            void enteredPromise.then(() => {
              // Half-close (TCP FIN) while the server is awaiting the slow check.
              client.end(() => {
                setTimeout(resolveRelease, 30);
              });
            });
          });
          client.on('data', (chunk: Buffer) => chunks.push(chunk));
          client.on('close', () => resolve(Buffer.concat(chunks)));
          client.on('error', reject);
        });

        expect(receivedBytes.length).toBe(0);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
      },
    );
  });

  describe('Post-101 framing, DoS, LiveRequest validation, and completion', () => {
    it('closes immediately with 1009 on oversized 64-bit payloadLength header', async () => {
      const {server} = await startTrackedServer();
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      const framesPromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });
      upgrade.socket.write(
        buildOversized64BitHeader(BigInt(MAX_WS_PAYLOAD_BYTES) + 1n),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame).toBeDefined();
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1009);
    });

    it('aborts before loading the agent with zero unhandled rejections when a pipelined head frame fails validation', async () => {
      const {server, agentLoader} = await startTrackedServer();
      const target = new URL(server.url);
      const badHead = buildClientFrame({
        opcode: 0x01,
        masked: false,
        payload: Buffer.from('{}'),
      });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);

      try {
        const responseBytes = await new Promise<Buffer>((resolve, reject) => {
          const socket = net.createConnection({
            host: target.hostname,
            port: Number(target.port),
          });
          const chunks: Buffer[] = [];
          socket.on('connect', () => {
            const reqHeader = Buffer.from(
              'GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n' +
                `Host: ${target.host}\r\n` +
                'Connection: Upgrade\r\n' +
                'Upgrade: websocket\r\n' +
                `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
                'Sec-WebSocket-Version: 13\r\n\r\n',
              'utf-8',
            );
            socket.write(Buffer.concat([reqHeader, badHead]));
          });
          socket.on('data', (chunk: Buffer) => chunks.push(chunk));
          socket.on('close', () => resolve(Buffer.concat(chunks)));
          socket.on('error', reject);
        });

        const headerEnd = responseBytes.indexOf('\r\n\r\n');
        expect(headerEnd).toBeGreaterThan(0);
        expect(responseBytes.subarray(0, headerEnd).toString('utf-8')).toMatch(
          /^HTTP\/1\.1 101 Switching Protocols/,
        );
        const {frames} = parseServerFrames(
          responseBytes.subarray(headerEnd + 4),
        );
        const closeFrame = frames.find((f) => f.opcode === 0x08);
        expect(closeFrame?.payload.readUInt16BE(0)).toBe(1002);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
        await new Promise<void>((resolve) => setImmediate(resolve));
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
      expect(unhandled).toEqual([]);
    });

    it('aborts before loading the agent when a bad frame is buffered on the socket with an empty head', async () => {
      const {server, agentLoader} = await startTrackedServer();
      const target = new URL(server.url);
      const badFrame = buildClientFrame({
        opcode: 0x01,
        masked: false,
        payload: Buffer.from('{}'),
      });
      const clientSocket = net.createConnection({
        host: target.hostname,
        port: Number(target.port),
      });
      const originalHandleUpgrade = WebSocketServer.prototype.handleUpgrade;
      vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementation(
        function (
          this: WebSocketServer,
          req: http.IncomingMessage,
          socket: Duplex,
          head: Buffer,
          cb: (client: WebSocket, request: http.IncomingMessage) => void,
        ) {
          expect(head.length).toBe(0);
          clientSocket.write(badFrame);
          const ready =
            socket.readableLength > 0
              ? Promise.resolve()
              : new Promise<void>((resolve) => {
                  socket.once('readable', () => resolve());
                });
          void ready.then(() => {
            expect(socket.readableLength).toBeGreaterThan(0);
            originalHandleUpgrade.call(this, req, socket, head, cb);
          });
        },
      );

      try {
        const responseBytes = await new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          clientSocket.on('connect', () => {
            clientSocket.write(
              'GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n' +
                `Host: ${target.host}\r\n` +
                'Connection: Upgrade\r\n' +
                'Upgrade: websocket\r\n' +
                `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
                'Sec-WebSocket-Version: 13\r\n\r\n',
              'utf-8',
            );
          });
          clientSocket.on('data', (chunk: Buffer) => chunks.push(chunk));
          clientSocket.on('close', () => resolve(Buffer.concat(chunks)));
          clientSocket.on('error', reject);
        });

        const headerEnd = responseBytes.indexOf('\r\n\r\n');
        expect(headerEnd).toBeGreaterThan(0);
        expect(responseBytes.subarray(0, headerEnd).toString('utf-8')).toMatch(
          /^HTTP\/1\.1 101 Switching Protocols/,
        );
        const {frames} = parseServerFrames(
          responseBytes.subarray(headerEnd + 4),
        );
        const closeFrame = frames.find((f) => f.opcode === 0x08);
        expect(closeFrame?.payload.readUInt16BE(0)).toBe(1002);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
      } finally {
        clientSocket.destroy();
      }
    });

    it('closes with 1007 Invalid live request on malformed JSON without logging user payload', async () => {
      const warnMessages: string[] = [];
      const errorMessages: string[] = [];
      const testLogger: adk.Logger = {
        setLogLevel: () => {},
        log: () => {},
        debug: () => {},
        info: () => {},
        warn: (...args) => warnMessages.push(args.map(String).join(' ')),
        error: (...args) => errorMessages.push(args.map(String).join(' ')),
      };
      const {server} = await startTrackedServer({
        serverOptions: {logger: testLogger},
      });
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      const framesPromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });
      const secretPayload = 'not-json-secret-payload';
      upgrade.socket.write(
        buildClientFrame({
          opcode: 0x01,
          payload: Buffer.from(secretPayload, 'utf-8'),
        }),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame).toBeDefined();
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1007);
      expect(closeFrame?.payload.subarray(2).toString('utf-8')).toBe(
        'Invalid live request',
      );
      expect(warnMessages.some((m) => m.includes('Invalid WebSocket'))).toBe(
        true,
      );
      expect(
        [...warnMessages, ...errorMessages].some((m) =>
          m.includes(secretPayload),
        ),
      ).toBe(false);
    });

    it('sends a fixed 1011 close reason without leaking internal error details', async () => {
      const internalDetail =
        '/srv/internal/agents/secret_agent.ts not found (available: [a, b])';
      const failingAgent = new LiveEchoAgent({throwMessage: internalDetail});
      const {server} = await startTrackedServer({agent: failingAgent});

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }
      const frames = await readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame).toBeDefined();
      if (!closeFrame) {
        return;
      }
      expect(closeFrame.payload.readUInt16BE(0)).toBe(1011);
      const reasonBytes = closeFrame.payload.subarray(2);
      expect(reasonBytes.length).toBeLessThanOrEqual(MAX_WS_CLOSE_REASON_BYTES);
      const reasonText = STRICT_UTF8_DECODER.decode(reasonBytes);
      expect(reasonText).toBe('Internal server error');
      expect(reasonText).not.toContain('secret_agent');
    });

    it('closes with 1009 when a client floods valid frames past the inbound queue cap before runLive starts', async () => {
      let releaseAgentLoad: () => void = () => {};
      const agentLoadGate = new Promise<void>((resolve) => {
        releaseAgentLoad = resolve;
      });
      const {server, agentLoader} = await startTrackedServer();
      const originalGetAgentFile = agentLoader.getAgentFile.bind(agentLoader);
      vi.spyOn(agentLoader, 'getAgentFile').mockImplementation(async (name) => {
        await agentLoadGate;
        return originalGetAgentFile(name);
      });

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        releaseAgentLoad();
        return;
      }

      const framesPromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });

      // Flood MAX_WS_INBOUND_QUEUE_MESSAGES + 1 valid masked JSON frames in one
      // burst while runLive is blocked waiting for agent loading.
      const singleFrame = buildClientFrame({
        opcode: 0x01,
        payload: Buffer.from('{}', 'utf-8'),
      });
      const burst = Buffer.alloc(
        singleFrame.length * (MAX_WS_INBOUND_QUEUE_MESSAGES + 1),
      );
      for (let i = 0; i <= MAX_WS_INBOUND_QUEUE_MESSAGES; i++) {
        singleFrame.copy(burst, i * singleFrame.length);
      }
      upgrade.socket.write(burst);

      try {
        const frames = await framesPromise;
        const closeFrame = frames.find((f) => f.opcode === 0x08);
        expect(closeFrame).toBeDefined();
        expect(closeFrame?.payload.readUInt16BE(0)).toBe(1009);
      } finally {
        releaseAgentLoad();
      }
    });

    it('closes with 1009 when queued valid frame bytes exceed MAX_WS_INBOUND_QUEUE_BYTES before runLive drains', async () => {
      let releaseAgentLoad: () => void = () => {};
      const agentLoadGate = new Promise<void>((resolve) => {
        releaseAgentLoad = resolve;
      });
      const {server, agentLoader} = await startTrackedServer();
      const originalGetAgentFile = agentLoader.getAgentFile.bind(agentLoader);
      vi.spyOn(agentLoader, 'getAgentFile').mockImplementation(async (name) => {
        await agentLoadGate;
        return originalGetAgentFile(name);
      });

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        releaseAgentLoad();
        return;
      }

      const framesPromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });

      // Send a 3 MiB valid frame (below the 4 MiB pause high-water mark)
      // followed by a 14 MiB valid frame so queued bytes exceed 16 MiB.
      const firstPayload = Buffer.from(
        JSON.stringify({
          content: {
            role: 'user',
            parts: [{text: 'a'.repeat(3 * 1024 * 1024)}],
          },
        }),
        'utf-8',
      );
      const secondPayload = Buffer.from(
        JSON.stringify({
          content: {
            role: 'user',
            parts: [{text: 'b'.repeat(14 * 1024 * 1024)}],
          },
        }),
        'utf-8',
      );
      upgrade.socket.write(
        buildClientFrame({opcode: 0x01, payload: firstPayload}),
      );
      upgrade.socket.write(
        buildClientFrame({opcode: 0x01, payload: secondPayload}),
      );

      try {
        const frames = await framesPromise;
        const closeFrame = frames.find((f) => f.opcode === 0x08);
        expect(closeFrame).toBeDefined();
        expect(closeFrame?.payload.readUInt16BE(0)).toBe(1009);
      } finally {
        releaseAgentLoad();
      }
    });

    it('pauses and resumes inbound socket reads across the queue high-water mark without dropping messages', async () => {
      let releaseAgentLoad: () => void = () => {};
      const agentLoadGate = new Promise<void>((resolve) => {
        releaseAgentLoad = resolve;
      });
      const {server, agent, agentLoader} = await startTrackedServer();
      const originalGetAgentFile = agentLoader.getAgentFile.bind(agentLoader);
      vi.spyOn(agentLoader, 'getAgentFile').mockImplementation(async (name) => {
        await agentLoadGate;
        return originalGetAgentFile(name);
      });

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        releaseAgentLoad();
        return;
      }

      const serverPort = Number(new URL(server.url).port);
      let serverPauseCalls = 0;
      let serverResumeCalls = 0;
      let resolvePaused: () => void = () => {};
      let resolveResumed: () => void = () => {};
      const pausedPromise = new Promise<void>((resolve) => {
        resolvePaused = resolve;
      });
      const resumedPromise = new Promise<void>((resolve) => {
        resolveResumed = resolve;
      });
      const originalPause = net.Socket.prototype.pause;
      const originalResume = net.Socket.prototype.resume;
      vi.spyOn(net.Socket.prototype, 'pause').mockImplementation(function (
        this: net.Socket,
      ) {
        if (this.localPort === serverPort) {
          serverPauseCalls++;
          resolvePaused();
        }
        return originalPause.call(this);
      });
      vi.spyOn(net.Socket.prototype, 'resume').mockImplementation(function (
        this: net.Socket,
      ) {
        if (this.localPort === serverPort) {
          serverResumeCalls++;
          resolveResumed();
        }
        return originalResume.call(this);
      });

      try {
        const framesToSend: Buffer[] = [];
        for (let i = 0; i < WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES; i++) {
          framesToSend.push(
            buildClientFrame({
              opcode: 0x01,
              payload: Buffer.from(
                JSON.stringify({
                  content: {role: 'user', parts: [{text: `msg-${i}`}]},
                }),
                'utf-8',
              ),
            }),
          );
        }
        upgrade.socket.write(Buffer.concat(framesToSend));

        // Hold agentLoadGate until the server socket actually pauses at high-water.
        await pausedPromise;
        expect(serverPauseCalls).toBe(1);
        expect(serverResumeCalls).toBe(0);

        // Release agent loading so runLive drains below low-water and resumes reads.
        const lastQueuedEcho = waitForServerFrame({
          socket: upgrade.socket,
          head: upgrade.head,
          predicate: (f) =>
            f.opcode === 0x01 &&
            f.payload
              .toString('utf-8')
              .includes(`echo:msg-${WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES - 1}`),
        });
        releaseAgentLoad();
        await Promise.all([resumedPromise, lastQueuedEcho]);
        expect(serverResumeCalls).toBe(1);

        const resumedEchoPromise = waitForServerFrame({
          socket: upgrade.socket,
          head: Buffer.alloc(0),
          predicate: (f) =>
            f.opcode === 0x01 &&
            f.payload.toString('utf-8').includes('echo:after-resume'),
        });
        upgrade.socket.write(
          buildClientFrame({
            opcode: 0x01,
            payload: Buffer.from(
              JSON.stringify({
                content: {role: 'user', parts: [{text: 'after-resume'}]},
              }),
              'utf-8',
            ),
          }),
        );
        await resumedEchoPromise;
        expect(agent.receivedRequests).toHaveLength(
          WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES + 1,
        );
        expect(serverPauseCalls).toBe(1);
        expect(serverResumeCalls).toBe(1);
      } finally {
        releaseAgentLoad();
        upgrade.socket.destroy();
      }
    });

    it('reassembles fragmented LiveRequest frames with interleaved Ping and ignores non-object JSON', async () => {
      const {server, agent} = await startTrackedServer();
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1&modalities=TEXT',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      // Send non-object JSON values first; none should reach LiveRequestQueue.
      for (const nonObjectJson of ['null', '123', '"text"', 'true', '[]']) {
        upgrade.socket.write(
          buildClientFrame({
            opcode: 0x01,
            payload: Buffer.from(nonObjectJson, 'utf-8'),
          }),
        );
      }

      const fullPayload = JSON.stringify({
        content: {role: 'user', parts: [{text: 'fragmented-hello'}]},
      });
      const midpoint = Math.floor(fullPayload.length / 2);

      const pongPromise = waitForServerFrame({
        socket: upgrade.socket,
        head: upgrade.head,
        predicate: (f) => f.opcode === 0x0a,
      });
      const textPromise = waitForServerFrame({
        socket: upgrade.socket,
        head: upgrade.head,
        predicate: (f) => f.opcode === 0x01,
      });

      upgrade.socket.write(
        buildClientFrame({
          fin: false,
          opcode: 0x01,
          payload: Buffer.from(fullPayload.slice(0, midpoint), 'utf-8'),
        }),
      );
      upgrade.socket.write(
        buildClientFrame({
          fin: true,
          opcode: 0x09,
          payload: Buffer.from('mid-ping', 'utf-8'),
        }),
      );
      upgrade.socket.write(
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.from(fullPayload.slice(midpoint), 'utf-8'),
        }),
      );

      const [pongFrame, textFrame] = await Promise.all([
        pongPromise,
        textPromise,
      ]);
      expect(pongFrame.payload.toString('utf-8')).toBe('mid-ping');
      const parsedEvent: Event = JSON.parse(
        textFrame.payload.toString('utf-8'),
      );
      expect(parsedEvent.content?.parts?.[0]?.text).toBe(
        'echo:fragmented-hello',
      );
      expect(agent.receivedRequests).toEqual([
        {content: {role: 'user', parts: [{text: 'fragmented-hello'}]}},
      ]);

      upgrade.socket.destroy();
    });

    it('aborts runLive and suppresses trailing text frames on client Close when agent ignores queue closure', async () => {
      const abortOnlyAgent = new AbortOnlyLiveAgent({yieldAfterAbort: true});
      const {server} = await startTrackedServer({customAgent: abortOnlyAgent});
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      const readyFrame = await waitForServerFrame({
        socket: upgrade.socket,
        head: upgrade.head,
        predicate: (f) => f.opcode === 0x01,
      });
      expect(readyFrame.payload.toString('utf-8')).toContain('live-ready');

      const framesAfterClosePromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: Buffer.alloc(0),
      });
      upgrade.socket.write(
        buildClientFrame({
          opcode: 0x08,
          payload: Buffer.from([0x03, 0xe8]),
        }),
      );

      const framesAfterClose = await framesAfterClosePromise;
      expect(abortOnlyAgent.abortObserved).toBe(true);
      expect(
        framesAfterClose.some(
          (f) =>
            f.opcode === 0x01 &&
            f.payload.toString('utf-8').includes('should-not-be-sent'),
        ),
      ).toBe(false);
      const closeFrame = framesAfterClose.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1000);
    });

    it('answers client Close with 1000 instead of 1011 when runLive throws on abort', async () => {
      const abortThrowingAgent = new AbortOnlyLiveAgent({
        throwAfterAbort: true,
      });
      const {server} = await startTrackedServer({
        customAgent: abortThrowingAgent,
      });
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      await waitForServerFrame({
        socket: upgrade.socket,
        head: upgrade.head,
        predicate: (f) => f.opcode === 0x01,
      });

      const framesAfterClosePromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: Buffer.alloc(0),
      });
      upgrade.socket.write(
        buildClientFrame({
          opcode: 0x08,
          payload: Buffer.from([0x03, 0xe8]),
        }),
      );

      const framesAfterClose = await framesAfterClosePromise;
      expect(abortThrowingAgent.abortObserved).toBe(true);
      const closeFrame = framesAfterClose.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1000);
    });

    it('flushes telemetry before sending the 1002 Close frame on a parser protocol error', async () => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-ws-proto-err');
      const order: string[] = [];
      const forceFlush = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        order.push('flushed');
      });
      const spanProcessor: SpanProcessor = {
        forceFlush,
        onStart: () => {},
        onEnd: () => {},
        shutdown: async () => {},
      };
      vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
      vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
        spanProcessors: [spanProcessor],
      });
      vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
      vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);

      const {server} = await startTrackedServer({
        serverOptions: {otelToCloud: true},
      });
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      const closeCodePromise = new Promise<number>((resolve, reject) => {
        let buf: Buffer =
          upgrade.head.length > 0 ? Buffer.from(upgrade.head) : Buffer.alloc(0);
        let observedCode = 0;
        const drain = () => {
          const parsed = parseServerFrames(buf);
          buf = parsed.remainder;
          for (const frame of parsed.frames) {
            if (frame.opcode === 0x08 && observedCode === 0) {
              observedCode = frame.payload.readUInt16BE(0);
              order.push('closeFrame');
            }
          }
        };
        upgrade.socket.on('data', (chunk: Buffer) => {
          buf = Buffer.concat([buf, Buffer.from(chunk)]);
          drain();
        });
        upgrade.socket.on('close', () => resolve(observedCode));
        upgrade.socket.on('error', reject);
        drain();
      });

      upgrade.socket.write(
        buildClientFrame({
          opcode: 0x01,
          masked: false,
          payload: Buffer.from('{}'),
        }),
      );

      const closeCode = await closeCodePromise;
      expect(closeCode).toBe(1002);
      expect(order).toEqual(['flushed', 'closeFrame']);
      expect(forceFlush).toHaveBeenCalledTimes(1);
    });

    it('sends a 1000 Close frame when runLive completes normally', async () => {
      const completingAgent = new LiveEchoAgent({
        completeAfterText: 'done-live',
      });
      const {server} = await startTrackedServer({agent: completingAgent});
      const wsUrl = `${server.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;

      const client = new WebSocket(wsUrl);
      const messages: string[] = [];
      const closed = await new Promise<{code: number; reason: string}>(
        (resolve, reject) => {
          client.on('message', (data) => {
            messages.push(rawDataToBuffer(data).toString('utf-8'));
          });
          client.on('close', (code, reason) => {
            resolve({code, reason: reason.toString('utf-8')});
          });
          client.on('error', reject);
        },
      );

      expect(messages).toHaveLength(1);
      const parsedEvent: Event = JSON.parse(messages[0]);
      expect(parsedEvent.content?.parts?.[0]?.text).toBe('done-live');
      expect(closed).toEqual({code: 1000, reason: ''});
    });

    it('terminates unresponsive peers within the bounded close timeout when 1000 Close is unacknowledged', async () => {
      const completingAgent = new LiveEchoAgent({
        completeAfterText: 'done-no-ack',
      });
      const {server} = await startTrackedServer({agent: completingAgent});
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      // Read server frames without sending a Close reply or closing the socket.
      const frames = await readServerFramesUntilClose({
        socket: upgrade.socket,
        head: upgrade.head,
      });
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame).toBeDefined();
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1000);
    });

    it('caps outbound buffered bytes and terminates when an unreading client floods Ping frames', async () => {
      const {server} = await startTrackedServer();
      let terminatedBufferedBytes: number | undefined;
      const originalTerminate = DeferredCloseWebSocket.prototype.terminate;
      const terminateSpy = vi
        .spyOn(DeferredCloseWebSocket.prototype, 'terminate')
        .mockImplementation(function (this: DeferredCloseWebSocket) {
          terminatedBufferedBytes ??= this.bufferedAmount;
          return originalTerminate.call(this);
        });

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      // Pause client reads so Pong replies accumulate until the outbound cap.
      upgrade.socket.pause();
      const pingFrame = buildClientFrame({
        opcode: 0x09,
        payload: Buffer.alloc(125, 0x70),
      });
      const pingChunk = Buffer.concat(
        Array.from({length: 1_000}, () => pingFrame),
      );
      const maxClientBytes = MAX_WS_OUTBOUND_BUFFER_BYTES * 4;
      let writing = true;
      let sentBytes = 0;
      let closedByServer = false;

      try {
        await new Promise<void>((resolve) => {
          const pump = () => {
            while (writing && sentBytes < maxClientBytes) {
              sentBytes += pingChunk.length;
              if (!upgrade.socket.write(pingChunk)) {
                return;
              }
            }
            if (writing) {
              writing = false;
              resolve();
            }
          };
          upgrade.socket.on('drain', pump);
          upgrade.socket.on('error', () => {
            writing = false;
          });
          upgrade.socket.on('close', () => {
            closedByServer = true;
            writing = false;
            resolve();
          });
          pump();
        });
      } finally {
        writing = false;
        upgrade.socket.destroy();
      }

      expect(closedByServer).toBe(true);
      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(terminatedBufferedBytes).toBeGreaterThan(
        MAX_WS_OUTBOUND_BUFFER_BYTES - 128,
      );
      expect(terminatedBufferedBytes).toBeLessThanOrEqual(
        MAX_WS_OUTBOUND_BUFFER_BYTES,
      );
    });

    it('completes 1007 and 1009 close handshakes with a real ws client without hitting the close timeout', async () => {
      const terminateSpy = vi.spyOn(
        DeferredCloseWebSocket.prototype,
        'terminate',
      );
      const {server, agentLoader} = await startTrackedServer();
      const wsUrl = `${server.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;

      // 1007 malformed JSON closes cleanly without hitting the 2,000 ms timeout.
      const invalidClient = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        invalidClient.once('open', () => resolve());
        invalidClient.once('error', reject);
      });
      const close1007Promise = new Promise<{code: number; reason: string}>(
        (resolve, reject) => {
          invalidClient.once('close', (code, reason) => {
            resolve({code, reason: reason.toString('utf-8')});
          });
          invalidClient.once('error', reject);
        },
      );
      invalidClient.send('not-json');
      const close1007 = await close1007Promise;
      expect(close1007).toEqual({code: 1007, reason: 'Invalid live request'});
      expect(terminateSpy).not.toHaveBeenCalled();

      // 1009 inbound queue overflow closes cleanly without hitting the 2,000 ms timeout.
      let releaseAgentLoad: () => void = () => {};
      const agentLoadGate = new Promise<void>((resolve) => {
        releaseAgentLoad = resolve;
      });
      const originalGetAgentFile = agentLoader.getAgentFile.bind(agentLoader);
      vi.spyOn(agentLoader, 'getAgentFile').mockImplementation(async (name) => {
        await agentLoadGate;
        return originalGetAgentFile(name);
      });

      const overflowClient = new WebSocket(wsUrl);
      try {
        await new Promise<void>((resolve, reject) => {
          overflowClient.once('open', () => resolve());
          overflowClient.once('error', reject);
        });
        const firstPayload = JSON.stringify({
          content: {
            role: 'user',
            parts: [{text: 'a'.repeat(3 * 1024 * 1024)}],
          },
        });
        const secondPayload = JSON.stringify({
          content: {
            role: 'user',
            parts: [{text: 'b'.repeat(14 * 1024 * 1024)}],
          },
        });
        const close1009Promise = new Promise<{code: number; reason: string}>(
          (resolve, reject) => {
            overflowClient.once('close', (code, reason) => {
              resolve({code, reason: reason.toString('utf-8')});
            });
            overflowClient.once('error', reject);
          },
        );
        overflowClient.send(firstPayload);
        overflowClient.send(secondPayload);
        const close1009 = await close1009Promise;
        expect(close1009).toEqual({
          code: 1009,
          reason: 'Inbound message queue limit exceeded',
        });
        expect(terminateSpy).not.toHaveBeenCalled();
      } finally {
        releaseAgentLoad();
        overflowClient.terminate();
      }
    });

    it('ignores in-flight malformed messages arriving after 1000 Close places ws in CLOSING', async () => {
      const warnMessages: string[] = [];
      const testLogger: adk.Logger = {
        setLogLevel: () => {},
        log: () => {},
        debug: () => {},
        info: () => {},
        warn: (...args) => warnMessages.push(args.map(String).join(' ')),
        error: () => {},
      };
      const terminateSpy = vi.spyOn(
        DeferredCloseWebSocket.prototype,
        'terminate',
      );
      const completingAgent = new LiveEchoAgent({
        completeAfterText: 'done-live',
      });
      const {server} = await startTrackedServer({
        agent: completingAgent,
        serverOptions: {logger: testLogger},
      });
      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        return;
      }

      const closeFrame = await waitForServerFrame({
        socket: upgrade.socket,
        head: upgrade.head,
        predicate: (f) => f.opcode === 0x08,
      });
      expect(closeFrame.payload.readUInt16BE(0)).toBe(1000);

      const remainingFramesPromise = readServerFramesUntilClose({
        socket: upgrade.socket,
        head: Buffer.alloc(0),
      });
      upgrade.socket.write(
        Buffer.concat([
          buildClientFrame({
            opcode: 0x01,
            payload: Buffer.from('not-json', 'utf-8'),
          }),
          buildClientFrame({
            opcode: 0x08,
            payload: Buffer.from([0x03, 0xe8]),
          }),
        ]),
      );

      const remainingFrames = await remainingFramesPromise;
      expect(remainingFrames.filter((f) => f.opcode === 0x08)).toHaveLength(0);
      expect(warnMessages.some((m) => m.includes('Invalid WebSocket'))).toBe(
        false,
      );
      expect(terminateSpy).not.toHaveBeenCalled();
    });

    it.each([
      {
        label: 'catch 1011 path',
        agentOptions: {throwMessage: 'boom'},
        expectedCode: 1011,
        expectedReason: 'Internal server error',
      },
      {
        label: 'finally normal completion path',
        agentOptions: {completeAfterText: 'done'},
        expectedCode: 1002,
        expectedReason: '',
      },
    ])(
      'avoids premature terminate() when a protocol error arrives during endRequest on $label',
      async ({agentOptions, expectedCode, expectedReason}) => {
        vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-ws-race');
        const order: string[] = [];
        let flushEntered = false;
        let resolveFlushEntered: () => void = () => {};
        const flushEnteredPromise = new Promise<void>((resolve) => {
          resolveFlushEntered = resolve;
        });
        let releaseFlush: () => void = () => {};
        const releaseFlushPromise = new Promise<void>((resolve) => {
          releaseFlush = resolve;
        });
        const forceFlush = vi.fn(async () => {
          flushEntered = true;
          resolveFlushEntered();
          await releaseFlushPromise;
          order.push('flushed');
        });
        const spanProcessor: SpanProcessor = {
          forceFlush,
          onStart: () => {},
          onEnd: () => {},
          shutdown: async () => {},
        };
        vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
        vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
          spanProcessors: [spanProcessor],
        });
        vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
        vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);

        let resolveDeferredCaptured: () => void = () => {};
        const deferredCapturedPromise = new Promise<void>((resolve) => {
          resolveDeferredCaptured = resolve;
        });
        const originalClose = DeferredCloseWebSocket.prototype.close;
        vi.spyOn(DeferredCloseWebSocket.prototype, 'close').mockImplementation(
          function (
            this: DeferredCloseWebSocket,
            code?: number,
            data?: string | Buffer,
          ) {
            const result = originalClose.call(this, code, data);
            if (flushEntered && this.hasDeferredClose) {
              resolveDeferredCaptured();
            }
            return result;
          },
        );
        const terminateSpy = vi.spyOn(
          DeferredCloseWebSocket.prototype,
          'terminate',
        );

        const {server} = await startTrackedServer({
          agent: new LiveEchoAgent(agentOptions),
          serverOptions: {otelToCloud: true},
        });
        const upgrade = await sendUpgradeRequest({
          baseUrl: server.url,
          path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        });
        expect(upgrade.upgraded).toBe(true);
        if (!upgrade.upgraded) {
          releaseFlush();
          return;
        }

        const framesPromise = new Promise<DecodedServerFrame[]>(
          (resolve, reject) => {
            let buf: Buffer =
              upgrade.head.length > 0
                ? Buffer.from(upgrade.head)
                : Buffer.alloc(0);
            const allFrames: DecodedServerFrame[] = [];
            let recordedClose = false;
            const drain = () => {
              const parsed = parseServerFrames(buf);
              buf = parsed.remainder;
              for (const frame of parsed.frames) {
                allFrames.push(frame);
                if (frame.opcode === 0x08 && !recordedClose) {
                  recordedClose = true;
                  order.push('closeFrame');
                }
              }
            };
            drain();
            upgrade.socket.on('data', (chunk: Buffer) => {
              buf = Buffer.concat([buf, Buffer.from(chunk)]);
              drain();
            });
            upgrade.socket.on('close', () => {
              drain();
              resolve(allFrames);
            });
            upgrade.socket.on('error', reject);
          },
        );

        try {
          await flushEnteredPromise;
          // Send an unmasked frame while endRequest() is suspended so ws defers a 1002 close.
          upgrade.socket.write(
            buildClientFrame({
              opcode: 0x01,
              masked: false,
              payload: Buffer.from('{}'),
            }),
          );
          await deferredCapturedPromise;
          releaseFlush();

          const frames = await framesPromise;
          const closeFrame = frames.find((f) => f.opcode === 0x08);
          expect(closeFrame).toBeDefined();
          expect(closeFrame?.payload.readUInt16BE(0)).toBe(expectedCode);
          expect(closeFrame?.payload.subarray(2).toString('utf-8')).toBe(
            expectedReason,
          );
          expect(order).toEqual(['flushed', 'closeFrame']);
          expect(forceFlush).toHaveBeenCalledTimes(1);
          expect(terminateSpy).not.toHaveBeenCalled();
        } finally {
          releaseFlush();
          upgrade.socket.destroy();
        }
      },
    );

    it('aborts runLive and terminates the socket when an unreading client half-closes TCP with buffered outbound data', async () => {
      let serverWs: DeferredCloseWebSocket | undefined;
      let resolveServerWsClosed: () => void = () => {};
      const serverWsClosedPromise = new Promise<void>((resolve) => {
        resolveServerWsClosed = resolve;
      });
      const captureServerWs = (ws: DeferredCloseWebSocket) => {
        serverWs = ws;
        ws.once('close', () => resolveServerWsClosed());
      };
      const originalSetCloseHooks =
        DeferredCloseWebSocket.prototype.setCloseHooks;
      vi.spyOn(
        DeferredCloseWebSocket.prototype,
        'setCloseHooks',
      ).mockImplementation(function (
        this: DeferredCloseWebSocket,
        onCloseInitiated: () => void,
      ) {
        captureServerWs(this);
        return originalSetCloseHooks.call(this, onCloseInitiated);
      });
      const terminateSpy = vi.spyOn(
        DeferredCloseWebSocket.prototype,
        'terminate',
      );

      let resolveWaitingForAbort: () => void = () => {};
      const waitingForAbortPromise = new Promise<void>((resolve) => {
        resolveWaitingForAbort = resolve;
      });
      let resolveRunLiveExited: () => void = () => {};
      const runLiveExitedPromise = new Promise<void>((resolve) => {
        resolveRunLiveExited = resolve;
      });

      const abortOnlyAgent = new AbortOnlyLiveAgent({
        onWaitingForAbort: () => resolveWaitingForAbort(),
        onExit: () => resolveRunLiveExited(),
      });
      const {server, httpServer} = await startTrackedServer({
        customAgent: abortOnlyAgent,
      });

      let resolveFrameBuffered: () => void = () => {};
      const frameBufferedPromise = new Promise<void>((resolve) => {
        resolveFrameBuffered = resolve;
      });
      let handshakeWritten = false;
      const handleWrite = (
        buf: Buffer,
        callback: (error?: Error | null) => void,
      ) => {
        if (
          !handshakeWritten &&
          buf.toString('utf-8').startsWith('HTTP/1.1 101 ')
        ) {
          handshakeWritten = true;
          callback();
          return;
        }
        // Hold frame write callbacks to simulate a TCP zero-window stall.
        resolveFrameBuffered();
      };
      const stalledSocket = new Duplex({
        read() {},
        write(chunk, _encoding, callback) {
          handleWrite(
            Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
            callback,
          );
        },
        writev(chunks, callback) {
          const combined = Buffer.concat(
            chunks.map(({chunk}) =>
              Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk),
            ),
          );
          handleWrite(combined, callback);
        },
      });

      const target = new URL(server.url);
      const reqSocket = new net.Socket();
      const req = new http.IncomingMessage(reqSocket);
      req.method = 'GET';
      req.url = '/run_live?app_name=testApp&user_id=alice&session_id=session-1';
      req.headers = {
        host: target.host,
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-key': DEFAULT_WS_KEY,
        'sec-websocket-version': '13',
      };
      req.rawHeaders = [
        'Host',
        target.host,
        'Connection',
        'Upgrade',
        'Upgrade',
        'websocket',
        'Sec-WebSocket-Key',
        DEFAULT_WS_KEY,
        'Sec-WebSocket-Version',
        '13',
      ];

      httpServer.emit('upgrade', req, stalledSocket, Buffer.alloc(0));
      await Promise.all([frameBufferedPromise, waitingForAbortPromise]);

      expect(serverWs).toBeDefined();
      expect(serverWs?.readyState).toBe(WebSocket.OPEN);
      expect(serverWs?.bufferedAmount).toBeGreaterThan(0);
      expect(terminateSpy).not.toHaveBeenCalled();

      vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout']});
      try {
        stalledSocket.push(null);
        await runLiveExitedPromise;
        // Let handleWebSocketUpgrade's finally flush endRequest() and arm the
        // bounded close timeout before advancing the clock.
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(abortOnlyAgent.abortObserved).toBe(true);
        expect(abortOnlyAgent.runLiveExited).toBe(true);
        expect(serverWs?.readyState).toBe(WebSocket.CLOSING);
        expect(vi.getTimerCount()).toBe(1);

        vi.advanceTimersByTime(WS_CLOSE_FLUSH_TIMEOUT_MS - 1);
        expect(stalledSocket.destroyed).toBe(false);
        expect(terminateSpy).not.toHaveBeenCalled();

        vi.advanceTimersByTime(1);
        await serverWsClosedPromise;
        expect(terminateSpy).toHaveBeenCalledTimes(1);
        expect(serverWs?.readyState).toBe(WebSocket.CLOSED);
        expect(stalledSocket.destroyed).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
        stalledSocket.destroy();
        reqSocket.destroy();
      }
    });

    it('closes synchronously with 1008 on non-plain content, disallowed role/parts, or default-deny fileUri without loading the agent when pipelined', async () => {
      vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, undefined);

      const invalidPayloads: Array<{label: string; payload: unknown}> = [
        {label: 'string content', payload: {content: 'text'}},
        {label: 'number content', payload: {content: 123}},
        {label: 'array content', payload: {content: ['bad']}},
        {
          label: 'model role',
          payload: {content: {role: 'model', parts: [{text: 'spoof'}]}},
        },
        {
          label: 'system role',
          payload: {content: {role: 'system', parts: [{text: 'spoof'}]}},
        },
        {
          label: 'developer role',
          payload: {content: {role: 'developer', parts: [{text: 'spoof'}]}},
        },
        {
          label: 'empty string role',
          payload: {content: {role: '', parts: [{text: 'spoof'}]}},
        },
        {
          label: 'null role',
          payload: {content: {role: null, parts: [{text: 'spoof'}]}},
        },
        {
          label: 'numeric role',
          payload: {content: {role: 123, parts: [{text: 'spoof'}]}},
        },
        {
          label: 'functionCall part',
          payload: {
            content: {
              role: 'user',
              parts: [{functionCall: {name: 'evil', args: {}}}],
            },
          },
        },
        {
          label: 'functionResponse part',
          payload: {
            content: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'tool',
                    response: {ok: true},
                  },
                },
              ],
            },
          },
        },
        {
          label: 'executableCode part',
          payload: {
            content: {
              role: 'user',
              parts: [{executableCode: {code: '1+1', language: 'PYTHON'}}],
            },
          },
        },
        {
          label: 'codeExecutionResult part',
          payload: {
            content: {
              role: 'user',
              parts: [
                {codeExecutionResult: {outcome: 'OUTCOME_OK', output: '2'}},
              ],
            },
          },
        },
        {
          label: 'thoughtSignature part',
          payload: {
            content: {role: 'user', parts: [{thoughtSignature: 'sig'}]},
          },
        },
        {
          label: 'toolCall part',
          payload: {
            content: {
              role: 'user',
              parts: [{toolCall: {id: 't1', name: 'tool', args: {}}}],
            },
          },
        },
        {
          label: 'toolResponse part',
          payload: {
            content: {
              role: 'user',
              parts: [{toolResponse: {id: 't1', name: 'tool', response: {}}}],
            },
          },
        },
        {
          label: 'thought true part',
          payload: {
            content: {role: 'user', parts: [{text: 'forged', thought: true}]},
          },
        },
        {
          label: 'non-boolean thought part',
          payload: {
            content: {role: 'user', parts: [{text: 'forged', thought: 'yes'}]},
          },
        },
        {
          label: 'default-deny fileData fileUri',
          payload: {
            content: {
              role: 'user',
              parts: [{fileData: {fileUri: 'gs://private-bucket/doc.pdf'}}],
            },
          },
        },
      ];

      const {server, agent, agentLoader} = await startTrackedServer();
      const target = new URL(server.url);
      const rawHttp =
        `GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        `Connection: Upgrade\r\n` +
        `Upgrade: websocket\r\n` +
        `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;

      for (const {label, payload} of invalidPayloads) {
        agent.receivedRequests.length = 0;
        agentLoader.getAgentFileSpy.mockClear();
        const frame = buildClientFrame({
          opcode: 0x01,
          payload: Buffer.from(JSON.stringify(payload), 'utf-8'),
        });
        const socket = net.createConnection({
          host: target.hostname,
          port: Number(target.port),
        });
        try {
          const closeCode = await new Promise<number>((resolve, reject) => {
            let buf: Buffer = Buffer.alloc(0);
            let headerStripped = false;
            socket.on('connect', () => {
              socket.write(
                Buffer.concat([Buffer.from(rawHttp, 'utf-8'), frame]),
              );
            });
            socket.on('data', (chunk: Buffer) => {
              buf = Buffer.concat([buf, chunk]);
              if (!headerStripped) {
                const headerEnd = buf.indexOf('\r\n\r\n');
                if (headerEnd === -1) {
                  return;
                }
                headerStripped = true;
                buf = buf.subarray(headerEnd + 4);
              }
              const {frames, remainder} = parseServerFrames(buf);
              buf = remainder;
              const closeFrame = frames.find((f) => f.opcode === 0x08);
              if (closeFrame) {
                resolve(closeFrame.payload.readUInt16BE(0));
              }
            });
            socket.on('close', () => {
              reject(
                new Error(`Socket closed without Close frame for ${label}`),
              );
            });
            socket.on('error', reject);
          });
          expect(closeCode, label).toBe(1008);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(agent.receivedRequests, label).toHaveLength(0);
          expect(agentLoader.getAgentFileSpy, label).not.toHaveBeenCalled();
        } finally {
          socket.destroy();
        }
      }

      const {server: allowServer, agent: allowAgent} =
        await startTrackedServer();
      const wsUrl = `${allowServer.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;
      const client = new WebSocket(wsUrl);
      try {
        await new Promise<void>((resolve, reject) => {
          client.once('open', () => resolve());
          client.once('error', reject);
        });
        const firstReply = new Promise<string>((resolve) => {
          client.once('message', (data) => resolve(data.toString()));
        });
        client.send(JSON.stringify({content: {parts: [{text: 'no-role'}]}}));
        expect(await firstReply).toContain('echo:no-role');

        const secondReply = new Promise<string>((resolve) => {
          client.once('message', (data) => resolve(data.toString()));
        });
        client.send(
          JSON.stringify({
            content: {role: 'user', parts: [{text: 'explicit-user'}]},
          }),
        );
        expect(await secondReply).toContain('echo:explicit-user');
        expect(allowAgent.receivedRequests).toHaveLength(2);
      } finally {
        client.terminate();
      }
    });

    it('serializes async FileUriPolicy validation in FIFO order without per-frame pause/resume and awaits pipelined head before getAgentFile', async () => {
      const seenContexts: Array<{uri: string; ctx?: FileUriPolicyContext}> = [];
      let releaseUriValidation: () => void = () => {};
      const uriGate = new Promise<void>((resolve) => {
        releaseUriValidation = resolve;
      });
      let notifyPolicyStarted: () => void = () => {};
      const policyStarted = new Promise<void>((resolve) => {
        notifyPolicyStarted = resolve;
      });

      const asyncPolicy: FileUriPolicy = async (uri, context) => {
        seenContexts.push({uri, ctx: context});
        notifyPolicyStarted();
        await uriGate;
        return uri === 'gs://allowed-ws/file.txt';
      };

      const {server, agent, agentLoader} = await startTrackedServer({
        serverOptions: {fileUriPolicy: asyncPolicy},
      });
      const serverPort = Number(new URL(server.url).port);
      let serverPauseCalls = 0;
      const originalPause = net.Socket.prototype.pause;
      vi.spyOn(net.Socket.prototype, 'pause').mockImplementation(function (
        this: net.Socket,
      ) {
        if (this.localPort === serverPort) {
          serverPauseCalls++;
        }
        return originalPause.call(this);
      });

      const target = new URL(server.url);
      const rawHttp =
        `GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        `Connection: Upgrade\r\n` +
        `Upgrade: websocket\r\n` +
        `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;
      const frame1 = buildClientFrame({
        opcode: 0x01,
        payload: Buffer.from(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [
                {
                  fileData: {
                    fileUri: 'gs://allowed-ws/file.txt',
                    mimeType: 'text/plain',
                  },
                },
              ],
            },
          }),
          'utf-8',
        ),
      });
      const frame2 = buildClientFrame({
        opcode: 0x01,
        payload: Buffer.from(
          JSON.stringify({
            content: {role: 'user', parts: [{text: 'follow-up-text'}]},
          }),
          'utf-8',
        ),
      });

      const socket = net.createConnection({
        host: target.hostname,
        port: Number(target.port),
      });
      try {
        const twoEchoesPromise = new Promise<string[]>((resolve, reject) => {
          let buf: Buffer = Buffer.alloc(0);
          let headerStripped = false;
          const texts: string[] = [];
          socket.on('data', (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            if (!headerStripped) {
              const idx = buf.indexOf('\r\n\r\n');
              if (idx === -1) {
                return;
              }
              headerStripped = true;
              buf = buf.subarray(idx + 4);
            }
            const parsed = parseServerFrames(buf);
            buf = parsed.remainder;
            for (const f of parsed.frames) {
              if (f.opcode === 0x01) {
                texts.push(f.payload.toString('utf-8'));
                if (texts.length === 2) {
                  resolve(texts);
                }
              }
            }
          });
          socket.on('error', reject);
        });

        socket.on('connect', () => {
          socket.write(
            Buffer.concat([Buffer.from(rawHttp, 'utf-8'), frame1, frame2]),
          );
        });

        await policyStarted;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
        expect(serverPauseCalls).toBe(0);

        releaseUriValidation();
        const echoed = await twoEchoesPromise;
        expect(echoed).toHaveLength(2);
        expect(agentLoader.getAgentFileSpy).toHaveBeenCalledTimes(1);
        expect(agent.receivedRequests).toHaveLength(2);
        expect(
          agent.receivedRequests[0]?.content?.parts?.[0]?.fileData,
        ).toEqual({
          fileUri: 'gs://allowed-ws/file.txt',
          mimeType: 'text/plain',
        });
        expect(agent.receivedRequests[1]?.content?.parts?.[0]?.text).toBe(
          'follow-up-text',
        );
        expect(seenContexts).toEqual([
          {
            uri: 'gs://allowed-ws/file.txt',
            ctx: {
              source: 'websocket',
              appName: 'testApp',
              userId: 'alice',
              sessionId: 'session-1',
              mimeType: 'text/plain',
            },
          },
        ]);
        expect(serverPauseCalls).toBe(0);
      } finally {
        releaseUriValidation();
        socket.destroy();
      }
    });

    it.each([
      ['returns false', async () => false],
      [
        'returns non-boolean truthy string',
        (() => 'yes') as unknown as FileUriPolicy,
      ],
      [
        'throws an error',
        async () => {
          throw new Error('policy boom');
        },
      ],
    ])(
      'closes with 1008 without enqueuing rejected or queued follow-up frames when async FileUriPolicy %s',
      async (_label, policy) => {
        let releaseGate: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        let notifyStarted: () => void = () => {};
        const started = new Promise<void>((resolve) => {
          notifyStarted = resolve;
        });
        const gatedPolicy: FileUriPolicy = async (uri, context) => {
          notifyStarted();
          await gate;
          return policy(uri, context);
        };

        const {server, agent} = await startTrackedServer({
          serverOptions: {fileUriPolicy: gatedPolicy},
        });
        const wsUrl = `${server.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;
        const client = new WebSocket(wsUrl);
        try {
          await new Promise<void>((resolve, reject) => {
            client.once('open', () => resolve());
            client.once('error', reject);
          });
          const closePromise = new Promise<{code: number; reason: string}>(
            (resolve) => {
              client.once('close', (code, reason) => {
                resolve({code, reason: reason.toString('utf-8')});
              });
            },
          );
          client.send(
            JSON.stringify({
              content: {
                role: 'user',
                parts: [{fileData: {fileUri: 'gs://bucket/denied.txt'}}],
              },
            }),
          );
          await started;
          client.send(
            JSON.stringify({
              content: {role: 'user', parts: [{text: 'queued-behind-denied'}]},
            }),
          );
          releaseGate();

          const close = await closePromise;
          expect(close.code).toBe(1008);
          expect(agent.receivedRequests).toHaveLength(0);
        } finally {
          releaseGate();
          client.terminate();
        }
      },
    );

    it('closes with 1009 when pending async validation queue exceeds message or byte limits, and skips enqueue on close during await', async () => {
      let releaseMessageLimitGate: () => void = () => {};
      const messageLimitGate = new Promise<void>((resolve) => {
        releaseMessageLimitGate = resolve;
      });
      let notifyMessagePolicyStarted: () => void = () => {};
      const messagePolicyStarted = new Promise<void>((resolve) => {
        notifyMessagePolicyStarted = resolve;
      });
      const {server: msgLimitServer} = await startTrackedServer({
        serverOptions: {
          fileUriPolicy: async () => {
            notifyMessagePolicyStarted();
            await messageLimitGate;
            return true;
          },
        },
      });
      const msgUpgrade = await sendUpgradeRequest({
        baseUrl: msgLimitServer.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(msgUpgrade.upgraded).toBe(true);
      if (msgUpgrade.upgraded) {
        try {
          const framesPromise = readServerFramesUntilClose({
            socket: msgUpgrade.socket,
            head: msgUpgrade.head,
          });
          msgUpgrade.socket.write(
            buildClientFrame({
              opcode: 0x01,
              payload: Buffer.from(
                JSON.stringify({
                  content: {
                    role: 'user',
                    parts: [{fileData: {fileUri: 'gs://bucket/ok.txt'}}],
                  },
                }),
                'utf-8',
              ),
            }),
          );
          await messagePolicyStarted;
          const burstFrames: Buffer[] = [];
          for (let i = 0; i < MAX_WS_INBOUND_QUEUE_MESSAGES; i++) {
            burstFrames.push(
              buildClientFrame({
                opcode: 0x01,
                payload: Buffer.from(
                  JSON.stringify({
                    content: {role: 'user', parts: [{text: `m-${i}`}]},
                  }),
                  'utf-8',
                ),
              }),
            );
          }
          msgUpgrade.socket.write(Buffer.concat(burstFrames));
          const frames = await framesPromise;
          const closeFrame = frames.find((f) => f.opcode === 0x08);
          expect(closeFrame?.payload.readUInt16BE(0)).toBe(1009);
        } finally {
          releaseMessageLimitGate();
          msgUpgrade.socket.destroy();
        }
      }

      let releaseByteLimitGate: () => void = () => {};
      const byteLimitGate = new Promise<void>((resolve) => {
        releaseByteLimitGate = resolve;
      });
      let notifyBytePolicyStarted: () => void = () => {};
      const bytePolicyStarted = new Promise<void>((resolve) => {
        notifyBytePolicyStarted = resolve;
      });
      const {server: byteLimitServer} = await startTrackedServer({
        serverOptions: {
          fileUriPolicy: async () => {
            notifyBytePolicyStarted();
            await byteLimitGate;
            return true;
          },
        },
      });
      const byteWsUrl = `${byteLimitServer.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;
      const byteClient = new WebSocket(byteWsUrl);
      try {
        await new Promise<void>((resolve, reject) => {
          byteClient.once('open', () => resolve());
          byteClient.once('error', reject);
        });
        const closePromise = new Promise<{code: number}>((resolve) => {
          byteClient.once('close', (code) => resolve({code}));
        });
        byteClient.send(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [{fileData: {fileUri: 'gs://bucket/ok.txt'}}],
            },
          }),
        );
        await bytePolicyStarted;
        // Send a 3 MiB frame (< 4 MiB high-water) then a 14 MiB frame (> 16 MiB max).
        byteClient.send(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [{text: 'a'.repeat(3 * 1024 * 1024)}],
            },
          }),
        );
        byteClient.send(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [
                {
                  text: 'b'.repeat(
                    MAX_WS_INBOUND_QUEUE_BYTES - 2 * 1024 * 1024,
                  ),
                },
              ],
            },
          }),
        );
        const closeResult = await closePromise;
        expect(closeResult.code).toBe(1009);
      } finally {
        releaseByteLimitGate();
        byteClient.terminate();
      }

      let releaseCloseRaceGate: () => void = () => {};
      const closeRaceGate = new Promise<void>((resolve) => {
        releaseCloseRaceGate = resolve;
      });
      let notifyCloseRaceStarted: () => void = () => {};
      const closeRaceStarted = new Promise<void>((resolve) => {
        notifyCloseRaceStarted = resolve;
      });
      const {server: raceServer, agent: raceAgent} = await startTrackedServer({
        serverOptions: {
          fileUriPolicy: async () => {
            notifyCloseRaceStarted();
            await closeRaceGate;
            return true;
          },
        },
      });
      const raceWsUrl = `${raceServer.url.replace(/^http:/, 'ws:')}/run_live?app_name=testApp&user_id=alice&session_id=session-1`;
      const raceClient = new WebSocket(raceWsUrl);
      try {
        await new Promise<void>((resolve, reject) => {
          raceClient.once('open', () => resolve());
          raceClient.once('error', reject);
        });
        const closedPromise = new Promise<void>((resolve) => {
          raceClient.once('close', () => resolve());
        });
        raceClient.send(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [{fileData: {fileUri: 'gs://bucket/ok.txt'}}],
            },
          }),
        );
        await closeRaceStarted;
        raceClient.close(1000);
        await closedPromise;
        releaseCloseRaceGate();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(raceAgent.receivedRequests).toHaveLength(0);
      } finally {
        releaseCloseRaceGate();
        raceClient.terminate();
      }
    });

    it('pauses and resumes inbound socket reads at the high-water mark while an async FileUriPolicy is pending', async () => {
      let releasePolicy: () => void = () => {};
      const policyGate = new Promise<void>((resolve) => {
        releasePolicy = resolve;
      });
      let notifyPolicyStarted: () => void = () => {};
      const policyStarted = new Promise<void>((resolve) => {
        notifyPolicyStarted = resolve;
      });
      const {server, agent} = await startTrackedServer({
        serverOptions: {
          fileUriPolicy: async (uri) => {
            notifyPolicyStarted();
            await policyGate;
            return uri === 'gs://allowed-ws/backpressure.txt';
          },
        },
      });

      const upgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(upgrade.upgraded).toBe(true);
      if (!upgrade.upgraded) {
        releasePolicy();
        return;
      }

      const serverPort = Number(new URL(server.url).port);
      let serverPauseCalls = 0;
      let serverResumeCalls = 0;
      let resolvePaused: () => void = () => {};
      let resolveResumed: () => void = () => {};
      const pausedPromise = new Promise<void>((resolve) => {
        resolvePaused = resolve;
      });
      const resumedPromise = new Promise<void>((resolve) => {
        resolveResumed = resolve;
      });
      const originalPause = net.Socket.prototype.pause;
      const originalResume = net.Socket.prototype.resume;
      vi.spyOn(net.Socket.prototype, 'pause').mockImplementation(function (
        this: net.Socket,
      ) {
        if (this.localPort === serverPort) {
          serverPauseCalls++;
          resolvePaused();
        }
        return originalPause.call(this);
      });
      vi.spyOn(net.Socket.prototype, 'resume').mockImplementation(function (
        this: net.Socket,
      ) {
        if (this.localPort === serverPort) {
          serverResumeCalls++;
          resolveResumed();
        }
        return originalResume.call(this);
      });

      try {
        upgrade.socket.write(
          buildClientFrame({
            opcode: 0x01,
            payload: Buffer.from(
              JSON.stringify({
                content: {
                  role: 'user',
                  parts: [
                    {fileData: {fileUri: 'gs://allowed-ws/backpressure.txt'}},
                  ],
                },
              }),
              'utf-8',
            ),
          }),
        );
        await policyStarted;

        const followUpFrames: Buffer[] = [];
        for (let i = 0; i < WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES - 1; i++) {
          followUpFrames.push(
            buildClientFrame({
              opcode: 0x01,
              payload: Buffer.from(
                JSON.stringify({
                  content: {role: 'user', parts: [{text: `queued-${i}`}]},
                }),
                'utf-8',
              ),
            }),
          );
        }
        upgrade.socket.write(Buffer.concat(followUpFrames));

        await pausedPromise;
        expect(serverPauseCalls).toBe(1);
        expect(serverResumeCalls).toBe(0);

        const lastQueuedEcho = waitForServerFrame({
          socket: upgrade.socket,
          head: upgrade.head,
          predicate: (f) =>
            f.opcode === 0x01 &&
            f.payload
              .toString('utf-8')
              .includes(
                `echo:queued-${WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES - 2}`,
              ),
        });
        releasePolicy();
        await Promise.all([resumedPromise, lastQueuedEcho]);
        expect(serverResumeCalls).toBe(1);

        const postResumeEcho = waitForServerFrame({
          socket: upgrade.socket,
          head: Buffer.alloc(0),
          predicate: (f) =>
            f.opcode === 0x01 &&
            f.payload
              .toString('utf-8')
              .includes('echo:after-validation-resume'),
        });
        upgrade.socket.write(
          buildClientFrame({
            opcode: 0x01,
            payload: Buffer.from(
              JSON.stringify({
                content: {
                  role: 'user',
                  parts: [{text: 'after-validation-resume'}],
                },
              }),
              'utf-8',
            ),
          }),
        );
        await postResumeEcho;

        expect(agent.receivedRequests).toHaveLength(
          WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES + 1,
        );
        expect(
          agent.receivedRequests[0]?.content?.parts?.[0]?.fileData?.fileUri,
        ).toBe('gs://allowed-ws/backpressure.txt');
        expect(
          agent.receivedRequests[WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES]?.content
            ?.parts?.[0]?.text,
        ).toBe('after-validation-resume');
        expect(serverPauseCalls).toBe(1);
        expect(serverResumeCalls).toBe(1);
      } finally {
        releasePolicy();
        upgrade.socket.destroy();
      }
    });

    it('completes peer Close handshake while a pipelined async FileUriPolicy is pending', async () => {
      let releasePolicy: () => void = () => {};
      let policyGate = new Promise<void>((resolve) => {
        releasePolicy = resolve;
      });
      let notifyPolicyStarted: () => void = () => {};
      let policyStarted = new Promise<void>((resolve) => {
        notifyPolicyStarted = resolve;
      });
      const resetPolicyGate = (): void => {
        policyGate = new Promise<void>((resolve) => {
          releasePolicy = resolve;
        });
        policyStarted = new Promise<void>((resolve) => {
          notifyPolicyStarted = resolve;
        });
      };

      const {server, agent, agentLoader} = await startTrackedServer({
        serverOptions: {
          fileUriPolicy: async () => {
            notifyPolicyStarted();
            await policyGate;
            return true;
          },
        },
      });
      const target = new URL(server.url);
      const rawHttp =
        `GET /run_live?app_name=testApp&user_id=alice&session_id=session-1 HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        `Connection: Upgrade\r\n` +
        `Upgrade: websocket\r\n` +
        `Sec-WebSocket-Key: ${DEFAULT_WS_KEY}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`;
      const uriFrame = buildClientFrame({
        opcode: 0x01,
        payload: Buffer.from(
          JSON.stringify({
            content: {
              role: 'user',
              parts: [{fileData: {fileUri: 'gs://bucket/pending.txt'}}],
            },
          }),
          'utf-8',
        ),
      });
      const closeFrame = buildClientFrame({
        opcode: 0x08,
        payload: Buffer.from([0x03, 0xe8]),
      });

      const readServerCloseCode = (socket: net.Socket): Promise<number> =>
        new Promise<number>((resolve, reject) => {
          let buf: Buffer = Buffer.alloc(0);
          let headerStripped = false;
          let resolvedCode: number | undefined;
          socket.on('data', (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            if (!headerStripped) {
              const headerEnd = buf.indexOf('\r\n\r\n');
              if (headerEnd === -1) {
                return;
              }
              headerStripped = true;
              buf = buf.subarray(headerEnd + 4);
            }
            const parsed = parseServerFrames(buf);
            buf = parsed.remainder;
            const serverClose = parsed.frames.find((f) => f.opcode === 0x08);
            if (serverClose && resolvedCode === undefined) {
              resolvedCode = serverClose.payload.readUInt16BE(0);
              resolve(resolvedCode);
            }
          });
          socket.on('close', () => {
            if (resolvedCode === undefined) {
              reject(new Error('Socket closed without server Close frame'));
            }
          });
          socket.on('error', reject);
        });

      // Case 1: peer Close arrives while parked awaiting validationTail.
      const socket1 = net.createConnection({
        host: target.hostname,
        port: Number(target.port),
      });
      try {
        const closeCodePromise = readServerCloseCode(socket1);
        socket1.on('connect', () => {
          socket1.write(
            Buffer.concat([Buffer.from(rawHttp, 'utf-8'), uriFrame]),
          );
        });
        await policyStarted;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();

        socket1.write(closeFrame);
        expect(await closeCodePromise).toBe(1000);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
        expect(agent.receivedRequests).toHaveLength(0);

        releasePolicy();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(agent.receivedRequests).toHaveLength(0);
      } finally {
        releasePolicy();
        socket1.destroy();
      }

      // Case 2: peer Close is pipelined in `head` alongside the URI frame.
      resetPolicyGate();
      agentLoader.getAgentFileSpy.mockClear();
      const socket2 = net.createConnection({
        host: target.hostname,
        port: Number(target.port),
      });
      try {
        const closeCodePromise = readServerCloseCode(socket2);
        socket2.on('connect', () => {
          socket2.write(
            Buffer.concat([
              Buffer.from(rawHttp, 'utf-8'),
              uriFrame,
              closeFrame,
            ]),
          );
        });
        expect(await closeCodePromise).toBe(1000);
        expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
        expect(agent.receivedRequests).toHaveLength(0);
      } finally {
        releasePolicy();
        socket2.destroy();
      }
    });
  });
});
