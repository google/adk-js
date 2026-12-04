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

import {
  AdkApiServer,
  type ServerOptions,
} from '../../src/server/adk_api_server.js';
import {WWW_AUTHENTICATE_BEARER_HEADER} from '../../src/server/server_auth_middleware.js';
import {
  BoundedLiveRequestQueue,
  MAX_WS_CLOSE_REASON_BYTES,
  MAX_WS_INBOUND_QUEUE_MESSAGES,
  MAX_WS_PAYLOAD_BYTES,
  WS_INBOUND_QUEUE_HIGH_WATER_MESSAGES,
  WebSocketFrameParser,
  encodeWsCloseFrame,
  encodeWsPongFrame,
  endSocketWithTimeout,
  isLiveRequestObject,
  parseUpgradeRequestUrl,
  rejectUpgrade,
  truncateUtf8Bytes,
  tryWriteWsPong,
  tryWriteWsText,
  validateWebSocketHandshakeHeaders,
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

  constructor(options: {name?: string; throwMessage?: string} = {}) {
    super({name: options.name ?? 'liveEchoAgent'});
    this.throwMessage = options.throwMessage;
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

  constructor(
    private readonly options: {
      readonly yieldAfterAbort?: boolean;
      readonly throwAfterAbort?: boolean;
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
  await server.start();
  return {server, agent, agentLoader, sessionService};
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

      const closeFrame = encodeWsCloseFrame(1011, input);
      expect(closeFrame[0]).toBe(0x88);
      expect(closeFrame[1]).toBe(2 + expectedBytes);
      expect(closeFrame.readUInt16BE(2)).toBe(1011);
      expect(() =>
        STRICT_UTF8_DECODER.decode(closeFrame.subarray(4)),
      ).not.toThrow();
    }
  });

  it('rejects Pong payloads larger than 125 bytes', () => {
    expect(() => encodeWsPongFrame(Buffer.alloc(126))).toThrow(RangeError);
    const validPong = encodeWsPongFrame(Buffer.from('ping-ok'));
    expect(validPong[0]).toBe(0x8a);
    expect(validPong[1]).toBe(7);
    expect(validPong.subarray(2).toString('utf-8')).toBe('ping-ok');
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

  it('validates WebSocketFrameParser numeric options', () => {
    expect(() => new WebSocketFrameParser({maxPayloadBytes: 0})).toThrow(
      RangeError,
    );
    expect(() => new WebSocketFrameParser({maxPayloadBytes: -1})).toThrow(
      RangeError,
    );
    expect(() => new WebSocketFrameParser({maxPayloadBytes: 1.5})).toThrow(
      RangeError,
    );
    expect(
      () => new WebSocketFrameParser({maxBufferBytes: Number.NaN}),
    ).toThrow(RangeError);
  });

  it('rejects unmasked, RSV-set, unknown-opcode, 1-byte close, and invalid control frames with 1002', () => {
    const invalidFrames = [
      buildClientFrame({
        opcode: 0x01,
        masked: false,
        payload: Buffer.from('a'),
      }),
      buildClientFrame({opcode: 0x01, rsv: 0x40, payload: Buffer.from('a')}),
      buildClientFrame({opcode: 0x03, payload: Buffer.from('a')}),
      buildClientFrame({opcode: 0x08, payload: Buffer.from([0x03])}),
      buildClientFrame({
        opcode: 0x09,
        fin: false,
        payload: Buffer.from('hi'),
      }),
      buildClientFrame({
        opcode: 0x09,
        payload: Buffer.alloc(126, 0x61),
        forceExtendedLength: 126,
      }),
      buildOversized64BitHeader(1n << 63n),
    ];

    for (const frame of invalidFrames) {
      const parser = new WebSocketFrameParser();
      const events = parser.push(frame);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({type: 'error', code: 1002});
      expect(
        parser.push(
          buildClientFrame({opcode: 0x01, payload: Buffer.from('x')}),
        ),
      ).toEqual([]);
    }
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

  it('bounds outbound Pong and text writes when the socket is backpressured', () => {
    const stream = new PassThrough({highWaterMark: 32});
    // Fill past highWaterMark without draining so writableNeedDrain is true.
    expect(stream.write(Buffer.alloc(40, 0x78))).toBe(false);
    expect(stream.writableNeedDrain).toBe(true);
    const bufferedBefore = stream.writableLength;

    expect(
      tryWriteWsPong({socket: stream, payload: Buffer.from('ping-flood')}),
    ).toBe(false);
    expect(stream.writableLength).toBe(bufferedBefore);

    expect(
      tryWriteWsText({
        socket: stream,
        text: 'too-large-while-stalled',
        maxOutboundBytes: 48,
      }),
    ).toBe(false);

    // Drain the stream and confirm writes resume normally.
    stream.read();
    expect(stream.writableNeedDrain).toBe(false);
    expect(stream.writableLength).toBe(0);

    // An idle socket (writableLength === 0) permits one frame larger than
    // maxOutboundBytes, then rejects subsequent writes while queued.
    expect(
      tryWriteWsText({
        socket: stream,
        text: 'x'.repeat(64),
        maxOutboundBytes: 48,
      }),
    ).toBe(true);
    const queuedAfterLarge = stream.writableLength;
    expect(queuedAfterLarge).toBeGreaterThan(48);
    expect(
      tryWriteWsText({
        socket: stream,
        text: 'follow-up-while-queued',
        maxOutboundBytes: 48,
      }),
    ).toBe(false);
    expect(stream.writableLength).toBe(queuedAfterLarge);
    stream.read();
    expect(stream.writableLength).toBe(0);

    expect(
      tryWriteWsPong({socket: stream, payload: Buffer.from('pong-ok')}),
    ).toBe(true);
    expect(
      tryWriteWsText({socket: stream, text: 'hello', maxOutboundBytes: 128}),
    ).toBe(true);
    const out: unknown = stream.read();
    expect(Buffer.isBuffer(out)).toBe(true);
    if (Buffer.isBuffer(out)) {
      const {frames} = parseServerFrames(out);
      expect(frames).toHaveLength(2);
      expect(frames[0]).toMatchObject({
        opcode: 0x0a,
        payload: Buffer.from('pong-ok'),
      });
      expect(frames[1]).toMatchObject({
        opcode: 0x01,
        payload: Buffer.from('hello'),
      });
    }
    stream.destroy();
  });

  it('validates client Close status codes and UTF-8 close reasons per RFC 6455', () => {
    for (const invalidCode of [999, 1004, 1005, 1006, 1015, 2999, 5000]) {
      const payload = Buffer.alloc(2);
      payload.writeUInt16BE(invalidCode, 0);
      const parser = new WebSocketFrameParser();
      expect(
        parser.push(buildClientFrame({opcode: 0x08, payload})),
      ).toMatchObject([{type: 'error', code: 1002}]);
    }

    const badUtf8Parser = new WebSocketFrameParser();
    expect(
      badUtf8Parser.push(
        buildClientFrame({
          opcode: 0x08,
          payload: Buffer.from([0x03, 0xe8, 0xff, 0xfe]),
        }),
      ),
    ).toMatchObject([{type: 'error', code: 1007}]);

    const emptyCloseParser = new WebSocketFrameParser();
    expect(
      emptyCloseParser.push(
        buildClientFrame({opcode: 0x08, payload: Buffer.alloc(0)}),
      ),
    ).toEqual([{type: 'close', code: undefined, reason: ''}]);

    for (const validCode of [1000, 1001, 3000, 4000]) {
      const reason = Buffer.from('bye', 'utf-8');
      const payload = Buffer.alloc(2 + reason.length);
      payload.writeUInt16BE(validCode, 0);
      reason.copy(payload, 2);
      const parser = new WebSocketFrameParser();
      expect(parser.push(buildClientFrame({opcode: 0x08, payload}))).toEqual([
        {type: 'close', code: validCode, reason: 'bye'},
      ]);
    }
  });

  it('rejects oversized 64-bit payloadLength and buffer overflow with 1009 while draining valid pipelined frames', () => {
    const payloadParser = new WebSocketFrameParser();
    const oversizedHeader = buildOversized64BitHeader(
      BigInt(MAX_WS_PAYLOAD_BYTES) + 1n,
    );
    expect(payloadParser.push(oversizedHeader)).toEqual([
      {type: 'error', code: 1009, reason: 'WebSocket frame payload too large'},
    ]);

    // A frame whose total size (2 + 4 + 124 = 130) exceeds maxBufferBytes (128).
    const oversizeFrameParser = new WebSocketFrameParser({
      maxPayloadBytes: 200,
      maxBufferBytes: 128,
    });
    const tooWideFrame = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.alloc(124, 0x61),
    });
    expect(oversizeFrameParser.push(tooWideFrame.subarray(0, 10))).toEqual([
      {
        type: 'error',
        code: 1009,
        reason: 'WebSocket frame exceeds buffer limit',
      },
    ]);

    // A header that fills maxBufferBytes (6) before 10 bytes are available to parse length.
    const stalledHeaderParser = new WebSocketFrameParser({
      maxPayloadBytes: 4,
      maxBufferBytes: 6,
    });
    expect(stalledHeaderParser.push(buildOversized64BitHeader(4n))).toEqual([
      {type: 'error', code: 1009, reason: 'WebSocket buffer limit exceeded'},
    ]);

    // Two valid 80-byte frames pushed together in one 160-byte chunk with maxBufferBytes 128.
    const pipelinedParser = new WebSocketFrameParser({
      maxPayloadBytes: 120,
      maxBufferBytes: 128,
    });
    const frameA = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.alloc(74, 0x41),
    });
    const frameB = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.alloc(74, 0x42),
    });
    expect(frameA.length).toBe(80);
    expect(frameB.length).toBe(80);
    expect(pipelinedParser.push(Buffer.concat([frameA, frameB]))).toEqual([
      {type: 'message', opcode: 0x01, payload: Buffer.alloc(74, 0x41)},
      {type: 'message', opcode: 0x01, payload: Buffer.alloc(74, 0x42)},
    ]);

    // A near-max 126-byte frame whose last bytes arrive alongside the next frame.
    const straddleParser = new WebSocketFrameParser({
      maxPayloadBytes: 120,
      maxBufferBytes: 128,
    });
    const nearMaxFrame = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.alloc(120, 0x61),
    });
    expect(nearMaxFrame.length).toBe(126);
    expect(straddleParser.push(nearMaxFrame.subarray(0, 119))).toEqual([]);
    expect(
      straddleParser.push(Buffer.concat([nearMaxFrame.subarray(119), frameB])),
    ).toEqual([
      {type: 'message', opcode: 0x01, payload: Buffer.alloc(120, 0x61)},
      {type: 'message', opcode: 0x01, payload: Buffer.alloc(74, 0x42)},
    ]);
  });

  it('reassembles fragmented messages with interleaved Ping and enforces fragmentation invariants', () => {
    const parser = new WebSocketFrameParser({maxPayloadBytes: 32});
    const part1 = buildClientFrame({
      fin: false,
      opcode: 0x01,
      payload: Buffer.from('hello '),
    });
    const ping = buildClientFrame({
      fin: true,
      opcode: 0x09,
      payload: Buffer.from('keepalive'),
    });
    const part2 = buildClientFrame({
      fin: true,
      opcode: 0x00,
      payload: Buffer.from('world'),
    });

    // Feed trickled bytes across chunk boundaries to exercise multi-chunk peeking and consumption.
    const combined = Buffer.concat([part1, ping, part2]);
    const events = [];
    for (let i = 0; i < combined.length; i += 3) {
      events.push(...parser.push(combined.subarray(i, i + 3)));
    }
    expect(events).toEqual([
      {type: 'ping', payload: Buffer.from('keepalive')},
      {type: 'message', opcode: 0x01, payload: Buffer.from('hello world')},
    ]);

    const strayContParser = new WebSocketFrameParser();
    expect(
      strayContParser.push(
        buildClientFrame({opcode: 0x00, payload: Buffer.from('stray')}),
      ),
    ).toMatchObject([{type: 'error', code: 1002}]);

    const nestedDataParser = new WebSocketFrameParser();
    expect(
      nestedDataParser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x01,
          payload: Buffer.from('start'),
        }),
      ),
    ).toEqual([]);
    expect(
      nestedDataParser.push(
        buildClientFrame({
          fin: true,
          opcode: 0x01,
          payload: Buffer.from('nested'),
        }),
      ),
    ).toMatchObject([{type: 'error', code: 1002}]);

    const overflowFragParser = new WebSocketFrameParser({maxPayloadBytes: 10});
    expect(
      overflowFragParser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x02,
          payload: Buffer.alloc(6, 0x01),
        }),
      ),
    ).toEqual([]);
    expect(
      overflowFragParser.push(
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.alloc(5, 0x02),
        }),
      ),
    ).toMatchObject([{type: 'error', code: 1009}]);
  });

  it('compacts remaining bytes and detaches from the larger backing buffer', () => {
    const parser = new WebSocketFrameParser();
    const firstFrame = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.alloc(70 * 1024, 0x61),
    });
    const secondFrame = buildClientFrame({
      opcode: 0x01,
      payload: Buffer.from('tail-message'),
    });
    const combined = Buffer.concat([firstFrame, secondFrame.subarray(0, 4)]);
    const firstEvents = parser.push(combined);
    expect(firstEvents).toHaveLength(1);
    expect(firstEvents[0]).toMatchObject({type: 'message', opcode: 0x01});

    // Mutate the original slab in place; if the parser retained a subarray
    // referencing the 70 KiB backing ArrayBuffer instead of copying the 4-byte
    // remainder, decoding the next frame would fail with protocol error 1002.
    combined.fill(0, firstFrame.length);

    const secondEvents = parser.push(secondFrame.subarray(4));
    expect(secondEvents).toEqual([
      {type: 'message', opcode: 0x01, payload: Buffer.from('tail-message')},
    ]);

    // Also verify the push() tail-compaction path detaches a >= 4 KiB slice
    // whose byteOffset exceeds the compaction threshold.
    const tailParser = new WebSocketFrameParser();
    const payload = Buffer.alloc(6000, 0x63);
    const frame = buildClientFrame({opcode: 0x01, payload});
    const slab = Buffer.alloc(80 * 1024, 0x55);
    const sliceStart = 70 * 1024;
    frame.subarray(0, 5000).copy(slab, sliceStart);
    expect(
      tailParser.push(slab.subarray(sliceStart, sliceStart + 5000)),
    ).toEqual([]);
    slab.fill(0, sliceStart, sliceStart + 5000);
    expect(tailParser.push(frame.subarray(5000))).toEqual([
      {type: 'message', opcode: 0x01, payload},
    ]);
  });

  it('rejects non-minimal 16-bit and 64-bit extended lengths with 1002 and accepts minimal encodings', () => {
    const nonMinimal16Parser = new WebSocketFrameParser();
    expect(
      nonMinimal16Parser.push(
        buildClientFrame({
          opcode: 0x01,
          payload: Buffer.alloc(125, 0x61),
          forceExtendedLength: 126,
        }),
      ),
    ).toEqual([
      {
        type: 'error',
        code: 1002,
        reason: 'Non-minimal 16-bit WebSocket payload length',
      },
    ]);

    const nonMinimal64Parser = new WebSocketFrameParser();
    expect(
      nonMinimal64Parser.push(
        buildClientFrame({
          opcode: 0x01,
          payload: Buffer.alloc(65535, 0x62),
          forceExtendedLength: 127,
        }),
      ),
    ).toEqual([
      {
        type: 'error',
        code: 1002,
        reason: 'Non-minimal 64-bit WebSocket payload length',
      },
    ]);

    const minimal16Payload = Buffer.alloc(126, 0x63);
    const minimal16Parser = new WebSocketFrameParser();
    expect(
      minimal16Parser.push(
        buildClientFrame({opcode: 0x01, payload: minimal16Payload}),
      ),
    ).toEqual([{type: 'message', opcode: 0x01, payload: minimal16Payload}]);

    const minimal64Payload = Buffer.alloc(65536, 0x64);
    const minimal64Parser = new WebSocketFrameParser();
    expect(
      minimal64Parser.push(
        buildClientFrame({opcode: 0x01, payload: minimal64Payload}),
      ),
    ).toEqual([{type: 'message', opcode: 0x01, payload: minimal64Payload}]);
  });

  it('bounds BoundedLiveRequestQueue with pause/resume backpressure and hard byte/message caps', async () => {
    expect(() => new BoundedLiveRequestQueue({maxBytes: 0})).toThrow(
      RangeError,
    );
    expect(() => new BoundedLiveRequestQueue({maxMessages: -1})).toThrow(
      RangeError,
    );
    expect(
      () => new BoundedLiveRequestQueue({maxBytes: 100, highWaterBytes: 101}),
    ).toThrow(RangeError);
    expect(
      () => new BoundedLiveRequestQueue({maxMessages: 4, highWaterMessages: 5}),
    ).toThrow(RangeError);

    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new BoundedLiveRequestQueue({
      maxBytes: 100,
      maxMessages: 4,
      highWaterBytes: 60,
      highWaterMessages: 3,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    // A parked get() waiter receives the request directly without buffering.
    const directPromise = queue.get();
    expect(
      queue.tryEnqueue(
        {content: {role: 'user', parts: [{text: 'direct'}]}},
        90,
      ),
    ).toBe('enqueued');
    await expect(directPromise).resolves.toEqual({
      content: {role: 'user', parts: [{text: 'direct'}]},
    });
    expect(pauseCount).toBe(0);

    // Enqueue up to highWaterBytes -> pauses once; exceeding maxBytes -> overflow.
    expect(
      queue.tryEnqueue({content: {role: 'user', parts: [{text: 'm1'}]}}, 35),
    ).toBe('enqueued');
    expect(pauseCount).toBe(0);
    expect(
      queue.tryEnqueue({content: {role: 'user', parts: [{text: 'm2'}]}}, 35),
    ).toBe('enqueued');
    expect(pauseCount).toBe(1);
    expect(
      queue.tryEnqueue({content: {role: 'user', parts: [{text: 'm3'}]}}, 35),
    ).toBe('overflow');
    expect(pauseCount).toBe(1);

    // Draining one entry brings queuedBytes to 35 (> lowWaterBytes 30): still paused.
    await expect(queue.get()).resolves.toEqual({
      content: {role: 'user', parts: [{text: 'm1'}]},
    });
    expect(resumeCount).toBe(0);

    // Draining the second entry brings queuedBytes to 0 (<= 30): resumes.
    await expect(queue.get()).resolves.toEqual({
      content: {role: 'user', parts: [{text: 'm2'}]},
    });
    expect(resumeCount).toBe(1);

    // Invalid byteLength values throw RangeError and do not corrupt byte tracking.
    for (const invalidBytes of [
      Number.NaN,
      -1,
      Number.POSITIVE_INFINITY,
      1.5,
    ]) {
      expect(() => queue.tryEnqueue({}, invalidBytes)).toThrow(RangeError);
    }

    // Hard message cap rejects the 5th queued message even when bytes fit.
    for (let i = 0; i < 4; i++) {
      expect(
        queue.tryEnqueue(
          {content: {role: 'user', parts: [{text: `c${i}`}]}},
          1,
        ),
      ).toBe('enqueued');
    }
    expect(
      queue.tryEnqueue({content: {role: 'user', parts: [{text: 'c4'}]}}, 1),
    ).toBe('overflow');

    // Internal send() / sendContent() bypasses hard caps to preserve base
    // LiveRequestQueue.send semantics for streaming tools even at capacity.
    expect(() =>
      queue.sendContent({role: 'user', parts: [{text: 'internal-tool'}]}),
    ).not.toThrow();
    const drained: LiveRequest[] = [];
    for (let i = 0; i < 5; i++) {
      drained.push(await queue.get());
    }
    expect(drained[4]).toEqual({
      content: {role: 'user', parts: [{text: 'internal-tool'}]},
    });

    // clearAndClose discards queued entries immediately and rejects new writes.
    queue.clearAndClose();
    expect(queue.tryEnqueue({}, 1)).toBe('closed');
    expect(() => queue.send({})).toThrow('Cannot send to a closed queue.');
    await expect(queue.get()).resolves.toEqual({close: true});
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
        payload: encodeWsCloseFrame(1000),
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
        payload: encodeWsCloseFrame(1000),
        timeoutMs: 500,
      });
      await healthyClosed;
      expect(healthySocket.destroyed).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles many single-byte trickled chunks across consecutive frames', () => {
    const parser = new WebSocketFrameParser();
    const firstPayload = Buffer.alloc(512, 0x41);
    const secondPayload = Buffer.from('after-trickle');
    const stream = Buffer.concat([
      buildClientFrame({opcode: 0x01, payload: firstPayload}),
      buildClientFrame({opcode: 0x01, payload: secondPayload}),
    ]);

    const events = [];
    for (let i = 0; i < stream.length; i++) {
      events.push(...parser.push(stream.subarray(i, i + 1)));
    }
    expect(events).toEqual([
      {type: 'message', opcode: 0x01, payload: firstPayload},
      {type: 'message', opcode: 0x01, payload: secondPayload},
    ]);
  });

  it('coalesces trickled 1-byte chunks and mixed small/large chunks across 4 KiB blocks', () => {
    const parser = new WebSocketFrameParser();
    const largePayload = Buffer.alloc(20_000, 0x61);
    const largeFrame = buildClientFrame({opcode: 0x01, payload: largePayload});

    const events = [];
    for (let i = 0; i < largeFrame.length; i++) {
      events.push(...parser.push(largeFrame.subarray(i, i + 1)));
    }
    expect(events).toEqual([
      {type: 'message', opcode: 0x01, payload: largePayload},
    ]);

    // Exercise partial tail + boundary-straddling small chunk + large (>= 4 KiB) chunk.
    const mixedPayload = Buffer.alloc(12_000, 0x62);
    const mixedFrame = buildClientFrame({opcode: 0x01, payload: mixedPayload});
    const mixedEvents = [
      ...parser.push(mixedFrame.subarray(0, 3000)),
      ...parser.push(mixedFrame.subarray(3000, 5000)),
      ...parser.push(mixedFrame.subarray(5000, 10_000)),
      ...parser.push(mixedFrame.subarray(10_000)),
    ];
    expect(mixedEvents).toEqual([
      {type: 'message', opcode: 0x01, payload: mixedPayload},
    ]);
  });

  it('coalesces thousands of 1-byte continuation frames into a reassembled message', () => {
    const totalBytes = 20_000;
    const parser = new WebSocketFrameParser({maxPayloadBytes: totalBytes});
    const expected = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      expected[i] = 0x41 + (i % 26);
    }

    const events = [];
    // Start with a 0-byte initial fragment, then 1-byte continuations across resizes.
    events.push(
      ...parser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x01,
          payload: Buffer.alloc(0),
        }),
      ),
    );
    for (let i = 0; i < totalBytes; i++) {
      events.push(
        ...parser.push(
          buildClientFrame({
            fin: i === totalBytes - 1,
            opcode: 0x00,
            payload: expected.subarray(i, i + 1),
          }),
        ),
      );
    }

    expect(events).toEqual([
      {type: 'message', opcode: 0x01, payload: expected},
    ]);

    // Verify overflow at maxPayloadBytes + 1 still closes with 1009.
    const overflowParser = new WebSocketFrameParser({maxPayloadBytes: 5000});
    expect(
      overflowParser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x02,
          payload: Buffer.alloc(1, 0x01),
        }),
      ),
    ).toEqual([]);
    for (let i = 1; i < 5000; i++) {
      expect(
        overflowParser.push(
          buildClientFrame({
            fin: false,
            opcode: 0x00,
            payload: Buffer.alloc(1, 0x01),
          }),
        ),
      ).toEqual([]);
    }
    expect(
      overflowParser.push(
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.alloc(1, 0x01),
        }),
      ),
    ).toMatchObject([{type: 'error', code: 1009}]);
  });

  it('rejects invalid UTF-8 in text frames with 1007 while allowing split UTF-8 and binary frames', () => {
    const singleParser = new WebSocketFrameParser();
    expect(
      singleParser.push(
        buildClientFrame({
          opcode: 0x01,
          payload: Buffer.from([0xff, 0xfe]),
        }),
      ),
    ).toEqual([
      {type: 'error', code: 1007, reason: 'Invalid UTF-8 in text message'},
    ]);

    const fragmentedInvalidParser = new WebSocketFrameParser();
    expect(
      fragmentedInvalidParser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x01,
          payload: Buffer.from([0xff]),
        }),
      ),
    ).toEqual([]);
    expect(
      fragmentedInvalidParser.push(
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.from([0xfe]),
        }),
      ),
    ).toEqual([
      {type: 'error', code: 1007, reason: 'Invalid UTF-8 in text message'},
    ]);

    // Multi-byte UTF-8 sequence ('é' = 0xc3 0xa9) split across fragments is valid.
    const splitUtf8Parser = new WebSocketFrameParser();
    expect(
      splitUtf8Parser.push(
        buildClientFrame({
          fin: false,
          opcode: 0x01,
          payload: Buffer.from([0xc3]),
        }),
      ),
    ).toEqual([]);
    expect(
      splitUtf8Parser.push(
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.from([0xa9]),
        }),
      ),
    ).toEqual([
      {type: 'message', opcode: 0x01, payload: Buffer.from('é', 'utf-8')},
    ]);

    // Binary frames (0x02) may contain arbitrary non-UTF-8 bytes.
    const binaryParser = new WebSocketFrameParser();
    expect(
      binaryParser.push(
        buildClientFrame({
          opcode: 0x02,
          payload: Buffer.from([0xff, 0xfe]),
        }),
      ),
    ).toEqual([
      {type: 'message', opcode: 0x02, payload: Buffer.from([0xff, 0xfe])},
    ]);
  });

  it('requires Connection: Upgrade and a canonical 16-byte base64 Sec-WebSocket-Key in validateWebSocketHandshakeHeaders', () => {
    const baseHeaders = {
      connection: 'Upgrade',
      upgrade: 'websocket',
      'sec-websocket-version': '13',
    };
    expect(
      validateWebSocketHandshakeHeaders({
        ...baseHeaders,
        'sec-websocket-key': `  ${DEFAULT_WS_KEY}  `,
      }),
    ).toBe(DEFAULT_WS_KEY);
    expect(
      validateWebSocketHandshakeHeaders({
        ...baseHeaders,
        connection: 'keep-alive, Upgrade',
        'sec-websocket-key': DEFAULT_WS_KEY,
      }),
    ).toBe(DEFAULT_WS_KEY);

    for (const badConnection of [undefined, '', 'keep-alive', 'close']) {
      expect(
        validateWebSocketHandshakeHeaders({
          ...baseHeaders,
          connection: badConnection,
          'sec-websocket-key': DEFAULT_WS_KEY,
        }),
      ).toBeNull();
    }

    for (const badKey of [
      '',
      '   ',
      'not-base64',
      Buffer.from('short').toString('base64'),
      'MTIzNDU2Nzg5MDEyMzQ1Nh==',
      `${DEFAULT_WS_KEY}, ${DEFAULT_WS_KEY}`,
      `${DEFAULT_WS_KEY}\r\nX-Injected: 1`,
    ]) {
      expect(
        validateWebSocketHandshakeHeaders({
          ...baseHeaders,
          'sec-websocket-key': badKey,
        }),
      ).toBeNull();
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
      ['missing Sec-WebSocket-Version', {'Sec-WebSocket-Version': undefined}],
      ['empty Sec-WebSocket-Key', {'Sec-WebSocket-Key': '   '}],
      ['non-base64 Sec-WebSocket-Key', {'Sec-WebSocket-Key': 'not-a-ws-key'}],
      [
        'duplicate Sec-WebSocket-Key',
        {'Sec-WebSocket-Key': `${DEFAULT_WS_KEY}, ${DEFAULT_WS_KEY}`},
      ],
      ['missing Sec-WebSocket-Key', {'Sec-WebSocket-Key': undefined}],
    ])('returns 400 before 101 for %s', async (_label, headerOverrides) => {
      const {server} = await startTrackedServer();
      const result = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
        headers: headerOverrides,
      });

      expect(result.upgraded).toBe(false);
      if (!result.upgraded) {
        expect(result.status).toBe(400);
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

  describe('RFC 6455 framing, DoS, and LiveRequest validation post-101', () => {
    it('closes with 1002 on unmasked client frame', async () => {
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
        buildClientFrame({
          opcode: 0x01,
          masked: false,
          payload: Buffer.from('{}'),
        }),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame).toBeDefined();
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1002);
    });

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

    it('aborts before loading the agent when a pipelined head frame fails validation', async () => {
      const {server, agentLoader} = await startTrackedServer();
      const target = new URL(server.url);
      const badHead = buildClientFrame({
        opcode: 0x01,
        masked: false,
        payload: Buffer.from('{}'),
      });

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
      const {frames} = parseServerFrames(responseBytes.subarray(headerEnd + 4));
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1002);
      expect(agentLoader.getAgentFileSpy).not.toHaveBeenCalled();
    });

    it('closes with 1002 on >125-byte Ping or fragmented Ping without sending Pong, and echoes valid Ping', async () => {
      const {server} = await startTrackedServer();

      const oversizedPingUpgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(oversizedPingUpgrade.upgraded).toBe(true);
      if (!oversizedPingUpgrade.upgraded) {
        return;
      }
      const oversizedFramesPromise = readServerFramesUntilClose({
        socket: oversizedPingUpgrade.socket,
        head: oversizedPingUpgrade.head,
      });
      oversizedPingUpgrade.socket.write(
        buildClientFrame({
          opcode: 0x09,
          payload: Buffer.alloc(126, 0x70),
          forceExtendedLength: 126,
        }),
      );
      const oversizedFrames = await oversizedFramesPromise;
      expect(oversizedFrames.some((f) => f.opcode === 0x0a)).toBe(false);
      expect(
        oversizedFrames.find((f) => f.opcode === 0x08)?.payload.readUInt16BE(0),
      ).toBe(1002);

      const fragPingUpgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(fragPingUpgrade.upgraded).toBe(true);
      if (!fragPingUpgrade.upgraded) {
        return;
      }
      const fragFramesPromise = readServerFramesUntilClose({
        socket: fragPingUpgrade.socket,
        head: fragPingUpgrade.head,
      });
      fragPingUpgrade.socket.write(
        buildClientFrame({
          fin: false,
          opcode: 0x09,
          payload: Buffer.from('frag'),
        }),
      );
      const fragFrames = await fragFramesPromise;
      expect(fragFrames.some((f) => f.opcode === 0x0a)).toBe(false);
      expect(
        fragFrames.find((f) => f.opcode === 0x08)?.payload.readUInt16BE(0),
      ).toBe(1002);

      const validPingUpgrade = await sendUpgradeRequest({
        baseUrl: server.url,
        path: '/run_live?app_name=testApp&user_id=alice&session_id=session-1',
      });
      expect(validPingUpgrade.upgraded).toBe(true);
      if (!validPingUpgrade.upgraded) {
        return;
      }
      const pongPromise = waitForServerFrame({
        socket: validPingUpgrade.socket,
        head: validPingUpgrade.head,
        predicate: (f) => f.opcode === 0x0a,
      });
      validPingUpgrade.socket.write(
        buildClientFrame({opcode: 0x09, payload: Buffer.from('ping-payload')}),
      );
      const pong = await pongPromise;
      expect(pong.fin).toBe(true);
      expect(pong.masked).toBe(false);
      expect(pong.payload.toString('utf-8')).toBe('ping-payload');
      validPingUpgrade.socket.destroy();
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

    it('closes with 1002 on stray continuation frame', async () => {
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
        buildClientFrame({
          fin: true,
          opcode: 0x00,
          payload: Buffer.from('unexpected'),
        }),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1002);
    });

    it('closes with 1007 when client Close frame contains invalid UTF-8 reason', async () => {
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
        buildClientFrame({
          opcode: 0x08,
          payload: Buffer.from([0x03, 0xe8, 0xff, 0xfe]),
        }),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1007);
    });

    it('closes with 1007 when client text frame contains invalid UTF-8', async () => {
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
        buildClientFrame({
          opcode: 0x01,
          payload: Buffer.from([0xff, 0xfe]),
        }),
      );

      const frames = await framesPromise;
      const closeFrame = frames.find((f) => f.opcode === 0x08);
      expect(closeFrame?.payload.readUInt16BE(0)).toBe(1007);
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
  });
});
