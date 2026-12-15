/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createSession,
  type Event,
  InputValidationError,
  type Session,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  AdkWebServerClient,
  type RunAgentConformanceOptions,
} from '../../src/conformance/adk_web_server_client.js';

function createSseStream(chunks: ReadonlyArray<string | Uint8Array>): {
  stream: ReadableStream<Uint8Array>;
  isCancelled: () => boolean;
} {
  const encoder = new TextEncoder();
  let index = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        const chunk = chunks[index++];
        controller.enqueue(
          typeof chunk === 'string' ? encoder.encode(chunk) : chunk,
        );
        return;
      }
      controller.close();
    },
    cancel() {
      cancelled = true;
    },
  });
  return {stream, isCancelled: () => cancelled};
}

function createControllableSseStream(): {
  stream: ReadableStream<Uint8Array>;
  enqueueText: (text: string) => void;
  close: () => void;
  isCancelled: () => boolean;
} {
  const encoder = new TextEncoder();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    stream,
    enqueueText: (text: string) => {
      streamController?.enqueue(encoder.encode(text));
    },
    close: () => {
      streamController?.close();
    },
    isCancelled: () => cancelled,
  };
}

describe('AdkWebServerClient', () => {
  let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

  beforeEach(() => {
    fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('constructor and configuration validation', () => {
    it('initializes with default baseUrl and timeoutMs', () => {
      const client = new AdkWebServerClient();
      expect(client.baseUrl).toBe('http://127.0.0.1:8000');
      expect(client.timeoutMs).toBe(30_000);
    });

    it('accepts custom baseUrl and timeoutMs and strips trailing slashes', () => {
      const client = new AdkWebServerClient({
        baseUrl: 'https://custom.example.com/',
        timeoutMs: 60_000,
      });
      expect(client.baseUrl).toBe('https://custom.example.com');
      expect(client.timeoutMs).toBe(60_000);
    });

    it('strips trailing slash from bare origin baseUrl', () => {
      const client = new AdkWebServerClient({baseUrl: 'http://test.com/'});
      expect(client.baseUrl).toBe('http://test.com');
    });

    it.each([
      '',
      '   ',
      'localhost:8000',
      'ftp://example.com',
      'https://example.com/api?q=1',
      'https://example.com/api#frag',
      'https://example.com\\path',
      'https://example.com\n',
    ])('rejects invalid baseUrl %j', (baseUrl) => {
      expect(() => new AdkWebServerClient({baseUrl})).toThrow(
        InputValidationError,
      );
    });

    it('rejects baseUrl with embedded credentials without echoing secrets', () => {
      const secret = 's3cr3t-pass';
      let caught: unknown;
      try {
        new AdkWebServerClient({
          baseUrl: `https://admin:${secret}` + '@example.com',
        });
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      const message = caught instanceof Error ? caught.message : '';
      expect(message).not.toContain(secret);
      expect(message).not.toContain('admin');
    });

    it.each([0, -100, Number.NaN, Number.POSITIVE_INFINITY])(
      'rejects non-positive or non-finite timeoutMs %j',
      (timeoutMs) => {
        expect(() => new AdkWebServerClient({timeoutMs})).toThrow(RangeError);
      },
    );

    it.each(['', '   ', 'has space', 'bad\ntoken', 'café-token'])(
      'rejects invalid authToken %j without echoing it',
      (badToken) => {
        let caught: unknown;
        try {
          new AdkWebServerClient({authToken: badToken});
        } catch (err: unknown) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(InputValidationError);
        const message = caught instanceof Error ? caught.message : '';
        if (badToken.trim().length > 0) {
          expect(message).not.toContain(badToken.trim());
        }
      },
    );

    it('rejects non-string authToken values', () => {
      expect(() =>
        Reflect.construct(AdkWebServerClient, [{authToken: 123}]),
      ).toThrow(InputValidationError);
    });
  });

  describe('authentication headers', () => {
    it('attaches trimmed bearer token across session requests and runAgent', async () => {
      const authedClient = new AdkWebServerClient({
        authToken: '  client-secret-token  ',
      });
      const expectedSession = createSession({
        id: 'testSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(expectedSession), {status: 200}),
      );
      await authedClient.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'GET',
          headers: {Authorization: 'Bearer client-secret-token'},
        }),
      );

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(expectedSession), {status: 200}),
      );
      await authedClient.createSession({
        appName: 'testApp',
        userId: 'testUser',
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer client-secret-token',
          },
        }),
      );

      fetchMock.mockResolvedValueOnce(new Response(null, {status: 204}));
      await authedClient.deleteSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'DELETE',
          headers: {Authorization: 'Bearer client-secret-token'},
        }),
      );

      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify(expectedSession), {status: 200}),
      );
      await authedClient.updateSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        stateDelta: {step: 1},
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer client-secret-token',
          },
        }),
      );

      const {stream} = createSseStream([]);
      fetchMock.mockResolvedValueOnce(new Response(stream, {status: 200}));
      await authedClient
        .runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: 'Hi',
        })
        .next();
      expect(fetchMock).toHaveBeenLastCalledWith(
        'http://127.0.0.1:8000/run_sse',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer client-secret-token',
          },
        }),
      );
    });
  });

  describe('session operations', () => {
    it('retrieves a session via GET', async () => {
      const client = new AdkWebServerClient();
      const expectedSession = createSession({
        id: 'testSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(expectedSession), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      const session = await client.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
      });

      expect(session.id).toBe('testSession');
      expect(session.appName).toBe('testApp');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'GET',
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('creates a session with state via POST', async () => {
      const client = new AdkWebServerClient();
      const expectedSession = createSession({
        id: 'newSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {key: 'value'},
      });
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(expectedSession), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      const session = await client.createSession({
        appName: 'testApp',
        userId: 'testUser',
        state: {key: 'value'},
      });

      expect(session.id).toBe('newSession');
      expect(session.state).toEqual({key: 'value'});
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions',
        expect.objectContaining({
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({state: {key: 'value'}}),
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('creates a session with an empty JSON body when state is omitted', async () => {
      const client = new AdkWebServerClient();
      const expectedSession = createSession({
        id: 'newSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(expectedSession), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      const session = await client.createSession({
        appName: 'testApp',
        userId: 'testUser',
      });

      expect(session.id).toBe('newSession');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({}),
        }),
      );
    });

    it('deletes a session via DELETE and accepts 204 No Content', async () => {
      const client = new AdkWebServerClient();
      fetchMock.mockResolvedValue(new Response(null, {status: 204}));

      await expect(
        client.deleteSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
        }),
      ).resolves.toBeUndefined();

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'DELETE',
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('cancels the response body on deleteSession when the server returns 200 OK', async () => {
      const client = new AdkWebServerClient();
      const {stream, isCancelled} = createSseStream(['null']);
      fetchMock.mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      await expect(
        client.deleteSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
        }),
      ).resolves.toBeUndefined();
      expect(isCancelled()).toBe(true);
    });

    it('updates session state via PATCH and returns the updated session', async () => {
      const client = new AdkWebServerClient();
      const updatedSession = createSession({
        id: 'testSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {existingKey: 'kept', newKey: 'newValue', counter: 2},
      });
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(updatedSession), {
          status: 200,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      const session = await client.updateSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        stateDelta: {newKey: 'newValue', counter: 2},
      });

      expect(session.id).toBe('testSession');
      expect(session.state).toEqual({
        existingKey: 'kept',
        newKey: 'newValue',
        counter: 2,
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/testApp/users/testUser/sessions/testSession',
        expect.objectContaining({
          method: 'PATCH',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({stateDelta: {newKey: 'newValue', counter: 2}}),
          signal: expect.any(AbortSignal),
        }),
      );
    });

    it('rejects invalid path segments on updateSession before calling fetch', async () => {
      const client = new AdkWebServerClient();

      await expect(
        client.updateSession({
          appName: '../evil',
          userId: 'testUser',
          sessionId: 'testSession',
          stateDelta: {key: 'val'},
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        client.updateSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: '..',
          stateDelta: {key: 'val'},
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('throws descriptive errors when updateSession receives a non-OK response', async () => {
      const client = new AdkWebServerClient();
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({error: 'Session not found: missing'}), {
          status: 404,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      await expect(
        client.updateSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'missing',
          stateDelta: {key: 'val'},
        }),
      ).rejects.toThrow(
        'Request failed with status 404: Session not found: missing',
      );
    });

    it('rejects invalid path segments before calling fetch and encodes safe segments', async () => {
      const client = new AdkWebServerClient();

      await expect(
        client.getSession({
          appName: '../evil',
          userId: 'testUser',
          sessionId: 'testSession',
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        client.createSession({appName: 'testApp', userId: 'a/b'}),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        client.deleteSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: '..',
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      expect(fetchMock).not.toHaveBeenCalled();

      const expectedSession: Session = createSession({
        id: 'sess:1',
        appName: 'app:1',
        userId: 'user:1',
        state: {},
      });
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify(expectedSession), {status: 200}),
      );

      await client.getSession({
        appName: 'app:1',
        userId: 'user:1',
        sessionId: 'sess:1',
      });
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/apps/app%3A1/users/user%3A1/sessions/sess%3A1',
        expect.any(Object),
      );
    });

    it('throws descriptive errors on non-OK HTTP responses', async () => {
      const client = new AdkWebServerClient();
      fetchMock.mockResolvedValueOnce(
        new Response(JSON.stringify({error: 'Session not found'}), {
          status: 404,
          headers: {'Content-Type': 'application/json'},
        }),
      );
      await expect(
        client.getSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'missing',
        }),
      ).rejects.toThrow('Request failed with status 404: Session not found');

      fetchMock.mockResolvedValueOnce(new Response(null, {status: 500}));
      await expect(
        client.deleteSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'missing',
        }),
      ).rejects.toThrow('Request failed with status 500');
    });
  });

  describe('runAgent', () => {
    it('streams parsed SSE events, handles spacing/CRLF/EOF buffering, and ignores empty data lines', async () => {
      const client = new AdkWebServerClient();
      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
        content: {role: 'model', parts: [{text: 'Hello'}]},
      });
      const event2 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-2',
        content: {role: 'model', parts: [{text: 'World 🚀'}]},
      });

      const event2Bytes = new TextEncoder().encode(
        `data: ${JSON.stringify(event2)}`,
      );
      const rocketLeadIndex = event2Bytes.indexOf(0xf0);
      expect(rocketLeadIndex).toBeGreaterThan(-1);

      // Split a multi-byte UTF-8 sequence across chunks and omit the trailing newline at EOF.
      const {stream} = createSseStream([
        `event: message\r\ndata:${JSON.stringify(event1)}\r\n`,
        'data:\r\ndata:   \n: keepalive\n',
        event2Bytes.subarray(0, rocketLeadIndex + 2),
        event2Bytes.subarray(rocketLeadIndex + 2),
      ]);
      fetchMock.mockResolvedValue(
        new Response(stream, {
          status: 200,
          headers: {'Content-Type': 'text/event-stream'},
        }),
      );

      const events: Event[] = [];
      for await (const event of client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: {role: 'user', parts: [{text: 'Hello'}]},
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(2);
      expect(events[0]?.invocationId).toBe('inv-1');
      expect(events[1]?.invocationId).toBe('inv-2');
      expect(events[1]?.content?.parts?.[0]?.text).toBe('World 🚀');
    });

    it('normalizes string newMessage via createUserContent and forwards optional request fields', async () => {
      const client = new AdkWebServerClient();
      const {stream} = createSseStream([]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hello text',
        streaming: true,
        stateDelta: {step: 1},
      });
      expect(await iterator.next()).toEqual({value: undefined, done: true});

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/run_sse',
        expect.objectContaining({
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'testSession',
            streaming: true,
            stateDelta: {step: 1},
            newMessage: {role: 'user', parts: [{text: 'Hello text'}]},
          }),
        }),
      );
    });

    it('forwards invocationId and omits newMessage when resuming a paused invocation', async () => {
      const client = new AdkWebServerClient();
      const resumedEvent = createEvent({
        author: 'testAgent',
        invocationId: 'inv-resume-1',
        content: {role: 'model', parts: [{text: 'Resumed reply'}]},
      });
      const {stream} = createSseStream([
        `data: ${JSON.stringify(resumedEvent)}\n\n`,
      ]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const events: Event[] = [];
      for await (const event of client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        invocationId: 'inv-resume-1',
      })) {
        events.push(event);
      }

      expect(events).toHaveLength(1);
      expect(events[0]?.invocationId).toBe('inv-resume-1');
      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/run_sse',
        expect.objectContaining({
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'testSession',
            invocationId: 'inv-resume-1',
          }),
        }),
      );
    });

    it('forwards invocationId alongside newMessage when both are supplied', async () => {
      const client = new AdkWebServerClient();
      const {stream} = createSseStream([]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        invocationId: 'inv-resume-2',
        newMessage: 'Continue work',
      });
      expect(await iterator.next()).toEqual({value: undefined, done: true});

      expect(fetchMock).toHaveBeenCalledWith(
        'http://127.0.0.1:8000/run_sse',
        expect.objectContaining({
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'testSession',
            invocationId: 'inv-resume-2',
            newMessage: {role: 'user', parts: [{text: 'Continue work'}]},
          }),
        }),
      );
    });

    it('throws when an SSE event payload contains an error property', async () => {
      const client = new AdkWebServerClient();
      const {stream, isCancelled} = createSseStream([
        'data: {"error": "boom"}\n\n',
        'data: {"author": "afterError"}\n\n',
      ]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      await expect(async () => {
        for await (const _event of client.runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: {role: 'user', parts: [{text: 'Hi'}]},
        })) {
          // Consume stream.
        }
      }).rejects.toThrow('boom');
      expect(isCancelled()).toBe(true);
    });

    it('propagates JSON parse errors for malformed SSE data lines and cancels the reader', async () => {
      const client = new AdkWebServerClient();
      const {stream, isCancelled} = createSseStream([
        'data: {not-valid-json}\n\n',
        'data: {"author": "afterInvalidJson"}\n\n',
      ]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      await expect(async () => {
        for await (const _event of client.runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: 'Hi',
        })) {
          // Consume stream.
        }
      }).rejects.toThrow(SyntaxError);
      expect(isCancelled()).toBe(true);
    });

    it('cancels the stream reader when the caller stops iterating early', async () => {
      const client = new AdkWebServerClient();
      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
      });
      const event2 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-2',
      });
      const {stream, isCancelled} = createSseStream([
        `data: ${JSON.stringify(event1)}\n\n`,
        `data: ${JSON.stringify(event2)}\n\n`,
      ]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const seen: Event[] = [];
      for await (const event of client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hi',
      })) {
        seen.push(event);
        break;
      }

      expect(seen).toHaveLength(1);
      expect(isCancelled()).toBe(true);
    });

    it('throws on HTTP non-OK responses from /run_sse', async () => {
      const client = new AdkWebServerClient();
      fetchMock.mockResolvedValue(
        new Response(JSON.stringify({detail: 'Session missing'}), {
          status: 404,
          headers: {'Content-Type': 'application/json'},
        }),
      );

      await expect(
        client
          .runAgent({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'missing',
            newMessage: 'Hi',
          })
          .next(),
      ).rejects.toThrow('Request failed with status 404: Session missing');
    });

    it('injects _adk_recordings_config in record mode without mutating request', async () => {
      const client = new AdkWebServerClient();
      const {stream} = createSseStream([]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const callerStateDelta = {customKey: 'kept'};
      const request = {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hello',
        streaming: false,
        stateDelta: callerStateDelta,
      };

      const result = await client
        .runAgent(request, {
          mode: 'record',
          testCaseDir: '/cases/core/sample01',
          userMessageIndex: 0,
        })
        .next();
      expect(result.done).toBe(true);
      expect(callerStateDelta).toEqual({customKey: 'kept'});
      expect(request.stateDelta).toBe(callerStateDelta);

      const sentInit = fetchMock.mock.calls[0]?.[1];
      const sentBody = JSON.parse(String(sentInit?.body)) as {
        stateDelta?: Record<string, unknown>;
      };
      expect(sentBody.stateDelta).toEqual({
        customKey: 'kept',
        _adk_recordings_config: {
          dir: '/cases/core/sample01',
          user_message_index: 0,
          streaming_mode: 'none',
        },
      });
    });

    it('injects _adk_replay_config with sse streaming_mode in replay mode', async () => {
      const client = new AdkWebServerClient();
      const {stream} = createSseStream([]);
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const request = {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hello',
        streaming: true,
      };

      const result = await client
        .runAgent(request, {
          mode: 'replay',
          testCaseDir: '/cases/core/sample02',
          userMessageIndex: 2,
        })
        .next();
      expect(result.done).toBe(true);
      expect(request).not.toHaveProperty('stateDelta');

      const sentInit = fetchMock.mock.calls[0]?.[1];
      const sentBody = JSON.parse(String(sentInit?.body)) as {
        stateDelta?: Record<string, unknown>;
      };
      expect(sentBody.stateDelta).toEqual({
        _adk_replay_config: {
          dir: '/cases/core/sample02',
          user_message_index: 2,
          streaming_mode: 'sse',
        },
      });
    });

    it.each<{label: string; options: RunAgentConformanceOptions}>([
      {
        label: 'missing testCaseDir',
        options: {mode: 'record', userMessageIndex: 0},
      },
      {
        label: 'whitespace testCaseDir',
        options: {mode: 'record', testCaseDir: '   ', userMessageIndex: 0},
      },
      {
        label: 'missing userMessageIndex',
        options: {mode: 'replay', testCaseDir: '/cases/a'},
      },
      {
        label: 'negative userMessageIndex',
        options: {
          mode: 'replay',
          testCaseDir: '/cases/a',
          userMessageIndex: -1,
        },
      },
      {
        label: 'non-integer userMessageIndex',
        options: {
          mode: 'replay',
          testCaseDir: '/cases/a',
          userMessageIndex: 1.5,
        },
      },
      {
        label: 'NaN userMessageIndex',
        options: {
          mode: 'replay',
          testCaseDir: '/cases/a',
          userMessageIndex: Number.NaN,
        },
      },
    ])(
      'rejects conformance options with $label before calling fetch',
      async ({options}) => {
        const client = new AdkWebServerClient();
        await expect(
          client
            .runAgent(
              {
                appName: 'testApp',
                userId: 'testUser',
                sessionId: 'testSession',
                newMessage: 'Hi',
              },
              options,
            )
            .next(),
        ).rejects.toBeInstanceOf(InputValidationError);
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('rejects unsupported conformance mode before calling fetch', async () => {
      const client = new AdkWebServerClient();
      const invalidOptions = {
        mode: 'invalid',
        testCaseDir: '/cases/a',
        userMessageIndex: 0,
      };
      await expect(
        Reflect.apply(client.runAgent, client, [
          {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'testSession',
            newMessage: 'Hi',
          },
          invalidOptions,
        ]).next(),
      ).rejects.toThrow(/Unsupported conformance mode/);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('lifecycle, close, async disposal, and timeouts', () => {
    it('aborts in-flight fetch requests on close and stays idempotent', async () => {
      const client = new AdkWebServerClient();
      let capturedSignal: AbortSignal | undefined;

      fetchMock.mockImplementation((_input, init) => {
        capturedSignal = init?.signal ?? undefined;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            {once: true},
          );
        });
      });

      const pending = client.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
      });
      expect(capturedSignal?.aborted).toBe(false);

      await client.close();
      expect(capturedSignal?.aborted).toBe(true);
      await expect(pending).rejects.toThrow('AdkWebServerClient is closed.');

      await expect(client.close()).resolves.toBeUndefined();
      await expect(
        client.getSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
        }),
      ).rejects.toThrow('AdkWebServerClient is closed.');
    });

    it('aborts an active runAgent stream and cancels its reader on close', async () => {
      const client = new AdkWebServerClient();
      let streamCancelled = false;
      const hangingStream = new ReadableStream<Uint8Array>({
        cancel() {
          streamCancelled = true;
        },
      });
      fetchMock.mockResolvedValue(new Response(hangingStream, {status: 200}));

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hi',
      });
      const nextPromise = iterator.next();
      await Promise.resolve();

      await client.close();

      await expect(nextPromise).rejects.toThrow(
        'AdkWebServerClient is closed.',
      );
      expect(streamCancelled).toBe(true);
    });

    it('stops yielding buffered events from the current chunk immediately after close', async () => {
      const client = new AdkWebServerClient();
      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
      });
      const event2 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-2',
      });
      const {stream, enqueueText, isCancelled} = createControllableSseStream();
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hi',
      });

      const firstNext = iterator.next();
      enqueueText(
        `data: ${JSON.stringify(event1)}\ndata: ${JSON.stringify(event2)}\n`,
      );
      const firstResult = await firstNext;
      expect(firstResult.done).toBe(false);
      expect(firstResult.value?.invocationId).toBe('inv-1');

      await client.close();

      await expect(iterator.next()).rejects.toThrow(
        'AdkWebServerClient is closed.',
      );
      expect(isCancelled()).toBe(true);
    });

    it('supports await using async disposal', async () => {
      let closeSpy: ReturnType<typeof vi.spyOn> | undefined;
      let leakedClient: AdkWebServerClient | undefined;
      {
        await using client = new AdkWebServerClient();
        leakedClient = client;
        closeSpy = vi.spyOn(client, 'close');
      }

      expect(closeSpy).toHaveBeenCalledTimes(1);
      await expect(
        leakedClient.deleteSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
        }),
      ).rejects.toThrow('AdkWebServerClient is closed.');
    });

    it('aborts requests when timeoutMs elapses', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({timeoutMs: 250});

      fetchMock.mockImplementation((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            {once: true},
          );
        });
      });

      const pending = client.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
      });
      const rejection = expect(pending).rejects.toThrow(
        'Request timed out after 250ms.',
      );
      await vi.advanceTimersByTimeAsync(250);
      await rejection;
    });

    it('aborts runAgent when response headers stall past timeoutMs', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({timeoutMs: 250});

      fetchMock.mockImplementation((_input, init) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(init.signal?.reason ?? new Error('aborted')),
            {once: true},
          );
        });
      });

      const pending = client
        .runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: 'Hi',
        })
        .next();
      const rejection = expect(pending).rejects.toThrow(
        'Request timed out after 250ms.',
      );
      await vi.advanceTimersByTimeAsync(250);
      await rejection;
    });

    it('keeps runAgent alive when stream chunks keep arriving past timeoutMs', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({timeoutMs: 250});
      const {stream, enqueueText, close} = createControllableSseStream();

      fetchMock.mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            setTimeout(() => {
              resolve(
                new Response(stream, {
                  status: 200,
                  headers: {'Content-Type': 'text/event-stream'},
                }),
              );
            }, 150);
          }),
      );

      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
        content: {role: 'model', parts: [{text: 'First'}]},
      });
      const event2 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-2',
        content: {role: 'model', parts: [{text: 'Second'}]},
      });

      const eventsPromise = (async () => {
        const collected: Event[] = [];
        for await (const event of client.runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: 'Hi',
        })) {
          collected.push(event);
        }
        return collected;
      })();

      await vi.advanceTimersByTimeAsync(150);
      await vi.advanceTimersByTimeAsync(200);
      enqueueText(`data: ${JSON.stringify(event1)}\n\n`);
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(200);
      enqueueText(`data: ${JSON.stringify(event2)}\n\n`);
      await vi.advanceTimersByTimeAsync(0);

      await vi.advanceTimersByTimeAsync(150);
      close();

      const collected = await eventsPromise;
      expect(collected).toHaveLength(2);
      expect(collected[0]?.invocationId).toBe('inv-1');
      expect(collected[1]?.invocationId).toBe('inv-2');
    });

    it('does not time out runAgent while the caller pauses between yielded events', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({timeoutMs: 250});
      const {stream, enqueueText, close} = createControllableSseStream();
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
      });
      const event2 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-2',
      });

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hi',
      });

      const firstNext = iterator.next();
      await vi.advanceTimersByTimeAsync(0);
      enqueueText(`data: ${JSON.stringify(event1)}\n\n`);
      const firstResult = await firstNext;
      expect(firstResult.done).toBe(false);
      expect(firstResult.value?.invocationId).toBe('inv-1');

      await vi.advanceTimersByTimeAsync(500);

      const secondNext = iterator.next();
      await vi.advanceTimersByTimeAsync(100);
      enqueueText(`data: ${JSON.stringify(event2)}\n\n`);
      close();

      const secondResult = await secondNext;
      expect(secondResult.done).toBe(false);
      expect(secondResult.value?.invocationId).toBe('inv-2');
      await expect(iterator.next()).resolves.toEqual({
        value: undefined,
        done: true,
      });
    });

    it('aborts runAgent and cancels the reader when a single chunk read stalls past timeoutMs', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({timeoutMs: 250});
      const {stream, enqueueText, isCancelled} = createControllableSseStream();
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const event1 = createEvent({
        author: 'testAgent',
        invocationId: 'inv-1',
      });
      const seen: Event[] = [];
      const streamPromise = (async () => {
        for await (const event of client.runAgent({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
          newMessage: 'Hi',
        })) {
          seen.push(event);
        }
      })();
      const rejection = expect(streamPromise).rejects.toThrow(
        'Request timed out after 250ms.',
      );

      await vi.advanceTimersByTimeAsync(150);
      enqueueText(`data: ${JSON.stringify(event1)}\n\n`);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(249);
      expect(isCancelled()).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(isCancelled()).toBe(true);
    });

    it('clamps setTimeout delays above 2_147_483_647 ms without overflowing real timers', async () => {
      const client = new AdkWebServerClient({timeoutMs: 3e9});
      const expectedSession = createSession({
        id: 'testSession',
        appName: 'testApp',
        userId: 'testUser',
        state: {},
      });
      const warnings: Error[] = [];
      const onWarning = (warning: Error) => {
        warnings.push(warning);
      };
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
      process.on('warning', onWarning);

      try {
        fetchMock.mockImplementation(
          (_input, init) =>
            new Promise<Response>((resolve, reject) => {
              const abortHandler = () => {
                clearTimeout(timer);
                reject(init?.signal?.reason ?? new Error('aborted'));
              };
              const timer = setTimeout(() => {
                init?.signal?.removeEventListener('abort', abortHandler);
                resolve(
                  new Response(JSON.stringify(expectedSession), {status: 200}),
                );
              }, 15);
              init?.signal?.addEventListener('abort', abortHandler, {
                once: true,
              });
            }),
        );

        const session = await client.getSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'testSession',
        });

        expect(session.id).toBe('testSession');
        expect(warnings).toEqual([]);
        const delays = setTimeoutSpy.mock.calls.map((call) => call[1]);
        expect(delays).toContain(2_147_483_647);
        expect(delays).not.toContain(3e9);
      } finally {
        process.off('warning', onWarning);
        setTimeoutSpy.mockRestore();
      }
    });

    it('does not fire runAgent immediately for timeoutMs above the 32-bit timer limit', async () => {
      vi.useFakeTimers();
      const client = new AdkWebServerClient({
        timeoutMs: Number.MAX_SAFE_INTEGER,
      });
      const {stream, isCancelled} = createControllableSseStream();
      fetchMock.mockResolvedValue(new Response(stream, {status: 200}));

      const iterator = client.runAgent({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'testSession',
        newMessage: 'Hi',
      });
      const pending = iterator.next();

      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.getTimerCount()).toBe(1);
      expect(isCancelled()).toBe(false);

      await client.close();
      await expect(pending).rejects.toThrow('AdkWebServerClient is closed.');
      expect(isCancelled()).toBe(true);
    });
  });
});
