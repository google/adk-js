/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentCard,
  Message,
  MessageSendParams,
  Task,
  TaskArtifactUpdateEvent,
  TaskStatusUpdateEvent,
} from '@a2a-js/sdk';
import {Client, type Transport} from '@a2a-js/sdk/client';
import {
  DefaultRequestHandler,
  type ExecutionEventBus,
  InMemoryPushNotificationStore,
  InMemoryTaskStore,
  type PushNotificationSender,
  type PushNotificationStore,
  RequestContext,
  type TaskStore,
} from '@a2a-js/sdk/server';
import {
  A2A_METADATA_KEY,
  type A2ARequestMetaProvider,
  BaseAgent,
  BaseSessionService,
  Context,
  createEvent,
  createEventActions,
  createSession,
  Event,
  InvocationContext,
  ReadonlyContext,
  RemoteA2AAgent,
  RunConfig,
  Runner,
  Session,
} from '@google/adk';
import type {AddressInfo} from 'node:net';
import {afterEach, beforeEach, describe, expect, it, Mocked, vi} from 'vitest';
import {MessageRole} from '../../src/a2a/a2a_event.js';
import {A2AAgentExecutor} from '../../src/a2a/agent_executor.js';
import {
  AdkDefaultRequestHandler,
  getA2aRequestMetadata,
} from '../../src/a2a/request_metadata.js';
import {PluginManager} from '../../src/plugins/plugin_manager.js';
import {logger} from '../../src/utils/logger.js';

class MockAgent extends BaseAgent {
  constructor() {
    super({name: 'mock-agent'});
  }
  protected async *runAsyncImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield {
      author: this.name,
    } as Event;
  }
  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield {
      author: this.name,
    } as Event;
  }
}

describe('A2A Request Metadata Propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('getA2aRequestMetadata', () => {
    it('returns undefined when no metadata is present on RequestContext', () => {
      const ctx = {
        contextId: 'ctx-1',
        taskId: 'task-1',
        userMessage: {
          messageId: 'msg-1',
          role: MessageRole.USER,
          parts: [{kind: 'text', text: 'hi'}],
        },
      } as unknown as RequestContext;

      expect(getA2aRequestMetadata(ctx)).toBeUndefined();
    });

    it('extracts metadata from ctx.request.metadata (SDK >= 1.0.0 style)', () => {
      const expectedMetadata = {
        'https://example.com/ext': {key: 'value'},
        traceId: 'trace-123',
      };
      const ctx = {
        contextId: 'ctx-1',
        taskId: 'task-1',
        userMessage: {
          messageId: 'msg-1',
          role: MessageRole.USER,
          parts: [{kind: 'text', text: 'hi'}],
        },
        request: {
          metadata: expectedMetadata,
        },
      } as unknown as RequestContext;

      expect(getA2aRequestMetadata(ctx)).toEqual(expectedMetadata);
    });
  });

  describe('AdkDefaultRequestHandler', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function createDeferred<T = void>() {
      let resolve: (value: T | PromiseLike<T>) => void = () => {};
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return {promise, resolve};
    }

    function agentMessage(messageId: string, text = 'done'): Message {
      return {
        kind: 'message',
        messageId,
        role: MessageRole.AGENT,
        parts: [{kind: 'text', text}],
      };
    }

    function getUserText(ctx: RequestContext): string {
      const part = ctx.userMessage.parts[0];
      return part?.kind === 'text' ? part.text : '';
    }

    function buildUserParams({
      messageId,
      text = 'hello',
      metadata,
      configuration,
    }: {
      messageId: string;
      text?: string;
      metadata?: Record<string, unknown>;
      configuration?: MessageSendParams['configuration'];
    }): MessageSendParams {
      return {
        message: {
          kind: 'message',
          messageId,
          role: MessageRole.USER,
          parts: [{kind: 'text', text}],
        },
        ...(metadata !== undefined ? {metadata} : {}),
        ...(configuration !== undefined ? {configuration} : {}),
      };
    }

    function buildTestHandler({
      streaming = false,
      capabilities,
      taskStore = new InMemoryTaskStore(),
      pushNotificationStore,
      pushNotificationSender,
      execute,
    }: {
      streaming?: boolean;
      capabilities?: Record<string, unknown>;
      taskStore?: TaskStore;
      pushNotificationStore?: PushNotificationStore;
      pushNotificationSender?: PushNotificationSender;
      execute?: (
        ctx: RequestContext,
        eventBus: ExecutionEventBus,
      ) => Promise<void>;
    } = {}): AdkDefaultRequestHandler {
      const agentCard = {
        name: 'test-card',
        description: 'test-desc',
        defaultInputModes: ['text'],
        defaultOutputModes: ['text'],
        capabilities: capabilities ?? (streaming ? {streaming: true} : {}),
      } as unknown as AgentCard;
      return new AdkDefaultRequestHandler(
        agentCard,
        taskStore,
        {
          execute: vi.fn(
            execute ??
              (async (ctx, eventBus) => {
                eventBus.publish({
                  kind: 'task',
                  id: ctx.taskId,
                  contextId: ctx.contextId,
                  status: {state: 'completed'},
                });
                eventBus.finished();
              }),
          ),
          cancelTask: vi.fn(),
        },
        undefined,
        pushNotificationStore,
        pushNotificationSender,
      );
    }

    it('propagates params.metadata via AsyncLocalStorage during sendMessage and clears it after settlement', async () => {
      const captured: Array<Record<string, unknown> | undefined> = [];
      const handler = buildTestHandler({
        execute: async (ctx, eventBus) => {
          captured.push(getA2aRequestMetadata(ctx));
          eventBus.publish(agentMessage('res-msg-1'));
        },
      });

      const expected = {'https://test.extension': {auth: 'token-abc'}};
      const result = await handler.sendMessage(
        buildUserParams({messageId: 'msg-unique-1', metadata: expected}),
      );
      await handler.sendMessage(buildUserParams({messageId: 'msg-unique-1'}));

      expect(result).toBeDefined();
      expect(captured).toEqual([expected, undefined]);
    });

    it('propagates params.metadata via AsyncLocalStorage during sendMessageStream and clears it after settlement', async () => {
      const captured: Array<Record<string, unknown> | undefined> = [];
      const handler = buildTestHandler({
        streaming: true,
        execute: async (ctx, eventBus) => {
          captured.push(getA2aRequestMetadata(ctx));
          eventBus.publish(agentMessage('res-1', 'streamed response'));
        },
      });

      const expected = {'https://stream.extension': {mode: 'realtime'}};
      const events: (
        Message | Task | TaskStatusUpdateEvent | TaskArtifactUpdateEvent
      )[] = [];
      for await (const event of handler.sendMessageStream(
        buildUserParams({
          messageId: 'msg-stream-1',
          text: 'hello stream',
          metadata: expected,
        }),
      )) {
        events.push(event);
      }
      for await (const _ of handler.sendMessageStream(
        buildUserParams({
          messageId: 'msg-stream-1',
          text: 'hello stream again',
        }),
      )) {
        // drain
      }

      expect(events.length).toBeGreaterThan(0);
      expect(captured).toEqual([expected, undefined]);
    });

    it('works normally when params.metadata is omitted', async () => {
      let captured: Record<string, unknown> | undefined = {initial: true};
      const handler = buildTestHandler({
        execute: async (ctx, eventBus) => {
          captured = getA2aRequestMetadata(ctx);
          eventBus.publish(agentMessage('res-msg-2'));
        },
      });

      await handler.sendMessage(buildUserParams({messageId: 'msg-no-meta'}));

      expect(captured).toBeUndefined();
    });

    it('isolates concurrent sendMessage calls sharing the same messageId', async () => {
      const firstStarted = createDeferred();
      const secondStarted = createDeferred();
      const gate = createDeferred();
      const seen: Array<{
        text: string;
        metadata: Record<string, unknown> | undefined;
      }> = [];

      const handler = buildTestHandler({
        execute: async (ctx, eventBus) => {
          const text = getUserText(ctx);
          (text === 'first' ? firstStarted : secondStarted).resolve();
          await gate.promise;
          seen.push({text, metadata: getA2aRequestMetadata(ctx)});
          eventBus.publish(agentMessage(`res-${text}`, 'ok'));
        },
      });

      const firstPromise = handler.sendMessage(
        buildUserParams({
          messageId: 'shared-msg-id',
          text: 'first',
          metadata: {tenant: 'alpha'},
        }),
      );
      await firstStarted.promise;
      const secondPromise = handler.sendMessage(
        buildUserParams({
          messageId: 'shared-msg-id',
          text: 'second',
          metadata: {tenant: 'beta'},
        }),
      );
      await secondStarted.promise;

      gate.resolve();
      await Promise.all([firstPromise, secondPromise]);

      expect(seen).toHaveLength(2);
      expect(seen).toEqual(
        expect.arrayContaining([
          {text: 'first', metadata: {tenant: 'alpha'}},
          {text: 'second', metadata: {tenant: 'beta'}},
        ]),
      );
    });

    it('isolates concurrent sendMessageStream calls sharing the same messageId across interleaved next() steps', async () => {
      const gate = createDeferred();
      const handler = buildTestHandler({
        streaming: true,
        execute: async (ctx, eventBus) => {
          const text = getUserText(ctx);
          const metaPart = () =>
            agentMessage(
              `${text}-ev`,
              JSON.stringify(getA2aRequestMetadata(ctx)),
            );
          eventBus.publish({
            kind: 'task',
            id: ctx.taskId,
            contextId: ctx.contextId,
            status: {state: 'working', message: metaPart()},
          });
          await gate.promise;
          eventBus.publish({
            kind: 'status-update',
            taskId: ctx.taskId,
            contextId: ctx.contextId,
            status: {state: 'completed', message: metaPart()},
            final: true,
          });
        },
      });

      const streamA = handler.sendMessageStream(
        buildUserParams({
          messageId: 'shared-stream-id',
          text: 'a',
          metadata: {tenant: 'stream-alpha'},
        }),
      );
      const streamB = handler.sendMessageStream(
        buildUserParams({
          messageId: 'shared-stream-id',
          text: 'b',
          metadata: {tenant: 'stream-beta'},
        }),
      );

      const a1 = await streamA.next();
      const b1 = await streamB.next();
      gate.resolve();
      const a2 = await streamA.next();
      const b2 = await streamB.next();

      expect((await streamA.next()).done).toBe(true);
      expect((await streamB.next()).done).toBe(true);
      expect([a1.value, a2.value]).toMatchObject([
        {status: {message: {parts: [{text: '{"tenant":"stream-alpha"}'}]}}},
        {status: {message: {parts: [{text: '{"tenant":"stream-alpha"}'}]}}},
      ]);
      expect([b1.value, b2.value]).toMatchObject([
        {status: {message: {parts: [{text: '{"tenant":"stream-beta"}'}]}}},
        {status: {message: {parts: [{text: '{"tenant":"stream-beta"}'}]}}},
      ]);
    });

    it('prevents nested calls with undefined metadata or distinct messageId from inheriting outer metadata', async () => {
      const seen: Record<string, Record<string, unknown> | undefined> = {
        send: {stale: true},
        stream: {stale: true},
        directSend: {stale: true},
        directStream: {stale: true},
      };
      const outerSeen: Array<Record<string, unknown> | undefined> = [];
      const handler = buildTestHandler({
        streaming: true,
        execute: async (ctx, eventBus) => {
          const text = getUserText(ctx);
          const distinctCtx = new RequestContext(
            buildUserParams({messageId: `distinct-${text}`}).message,
            't-inner',
            'c-inner',
          );
          if (text === 'outer-send') {
            seen['directSend'] = getA2aRequestMetadata(distinctCtx);
            await handler.sendMessage(
              buildUserParams({messageId: 'inner-send-id', text: 'inner-send'}),
            );
            outerSeen.push(getA2aRequestMetadata(ctx));
          } else if (text === 'inner-send') {
            seen['send'] = getA2aRequestMetadata(ctx);
          } else if (text === 'outer-stream') {
            seen['directStream'] = getA2aRequestMetadata(distinctCtx);
            for await (const _ of handler.sendMessageStream(
              buildUserParams({
                messageId: 'inner-stream-id',
                text: 'inner-stream',
              }),
            )) {
              // drain
            }
            outerSeen.push(getA2aRequestMetadata(ctx));
          } else if (text === 'inner-stream') {
            seen['stream'] = getA2aRequestMetadata(ctx);
          }
          eventBus.publish(agentMessage(`res-${text}`));
        },
      });

      await handler.sendMessage(
        buildUserParams({
          messageId: 'outer-send-id',
          text: 'outer-send',
          metadata: {secret: 'outer-token'},
        }),
      );
      for await (const _ of handler.sendMessageStream(
        buildUserParams({
          messageId: 'outer-stream-id',
          text: 'outer-stream',
          metadata: {secret: 'outer-stream-token'},
        }),
      )) {
        // drain
      }

      expect(seen).toEqual({
        send: undefined,
        stream: undefined,
        directSend: undefined,
        directStream: undefined,
      });
      expect(outerSeen).toEqual([
        {secret: 'outer-token'},
        {secret: 'outer-stream-token'},
      ]);
    });

    it('returns undefined when messageId is empty', async () => {
      let capturedMeta: Record<string, unknown> | undefined = {stale: true};
      vi.spyOn(
        DefaultRequestHandler.prototype,
        'sendMessage',
      ).mockImplementationOnce(async () => {
        capturedMeta = getA2aRequestMetadata(
          new RequestContext(
            buildUserParams({messageId: ''}).message,
            't-empty',
            'c-empty',
          ),
        );
        return agentMessage('res-empty');
      });

      await buildTestHandler().sendMessage(
        buildUserParams({messageId: '', metadata: {auth: 'secret'}}),
      );
      expect(capturedMeta).toBeUndefined();
    });

    it('binds AsyncLocalStorage across next(), throw(), and return()', async () => {
      const ctx = new RequestContext(
        buildUserParams({messageId: 'm-ops'}).message,
        't-ops',
        'c-ops',
      );
      const seen: Array<[string, Record<string, unknown> | undefined]> = [];
      const record = (op: string) =>
        seen.push([op, getA2aRequestMetadata(ctx)]);

      vi.spyOn(
        DefaultRequestHandler.prototype,
        'sendMessageStream',
      ).mockImplementationOnce(() => {
        record('init');
        return {
          next: async () => {
            record('next');
            return {value: agentMessage('ev-1'), done: false};
          },
          return: async () => {
            record('return');
            return {value: undefined, done: true};
          },
          throw: async (err?: unknown) => {
            record('throw');
            throw err;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      });

      const handler = buildTestHandler({streaming: true});
      const expected = {traceId: 'ops-123'};
      const stream = handler.sendMessageStream(
        buildUserParams({messageId: 'm-ops', metadata: expected}),
      );
      await stream.next();
      await expect(stream.throw(new Error('thrown'))).rejects.toThrow('thrown');
      await stream.return();
      expect(seen).toEqual([
        ['init', expected],
        ['next', expected],
        ['throw', expected],
        ['return', expected],
      ]);
    });

    describe('push notification SSRF guard', () => {
      const flushImmediate = () =>
        new Promise<void>((resolve) => setImmediate(resolve));

      async function dispatchPushExpectingWarning({
        pushNotificationStore,
        pushNotificationConfig,
        fetchImpl,
      }: {
        pushNotificationStore?: PushNotificationStore;
        pushNotificationConfig?: {id: string; url: string; token?: string};
        fetchImpl?: typeof fetch;
      }) {
        const warnDone = createDeferred();
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {
          warnDone.resolve();
        });
        const fetchSpy = fetchImpl
          ? vi.spyOn(globalThis, 'fetch').mockImplementation(fetchImpl)
          : vi.spyOn(globalThis, 'fetch');
        const handler = buildTestHandler({
          capabilities: {pushNotifications: true},
          pushNotificationStore,
        });
        const rejections: unknown[] = [];
        const onRejection = (reason: unknown) => rejections.push(reason);
        process.on('unhandledRejection', onRejection);
        try {
          await handler.sendMessage(
            buildUserParams({
              messageId: 'm-push-warn',
              ...(pushNotificationConfig
                ? {configuration: {pushNotificationConfig}}
                : {}),
            }),
          );
          await warnDone.promise;
          await flushImmediate();
        } finally {
          process.off('unhandledRejection', onRejection);
        }
        expect(rejections).toEqual([]);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        return {fetchSpy, logText: String(warnSpy.mock.calls[0]?.[0])};
      }

      it('blocks loopback URL with credentials and query without calling fetch, rejecting, or leaking secrets', async () => {
        const {fetchSpy, logText} = await dispatchPushExpectingWarning({
          pushNotificationConfig: {
            id: 'cfg-ssrf',
            url: `http://${'user'}:${'secret'}@127.0.0.1:8080/path-secret?apiKey=topsecret`,
          },
        });

        expect(fetchSpy).not.toHaveBeenCalled();
        for (const secret of ['user', 'secret', 'path-secret', 'topsecret']) {
          expect(logText).not.toContain(secret);
        }
      });

      it('delivers valid webhooks with redirect: error, omits empty token, and preserves custom store', async () => {
        let fetchCount = 0;
        const done = createDeferred();
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async () => {
            if (++fetchCount === 2) done.resolve();
            return new Response(null, {status: 200});
          });

        const pushStore: PushNotificationStore = {
          save: vi.fn(),
          load: vi.fn(async () => [
            {
              id: 'cfg-token',
              url: 'https://93.184.216.34/hook',
              token: 'direct-tok',
            },
            {
              id: 'cfg-empty',
              url: 'https://93.184.216.34/no-token',
              token: '',
            },
          ]),
          delete: vi.fn(),
        };

        const handler = buildTestHandler({
          capabilities: {pushNotifications: true},
          pushNotificationStore: pushStore,
        });
        const result = (await handler.sendMessage(
          buildUserParams({messageId: 'm-ok'}),
        )) as Task;
        await done.promise;

        const body = JSON.stringify(result);
        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://93.184.216.34/hook',
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
            body,
            headers: {
              'Content-Type': 'application/json',
              'X-A2A-Notification-Token': 'direct-tok',
            },
          }),
        );
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://93.184.216.34/no-token',
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
            body,
            headers: {'Content-Type': 'application/json'},
          }),
        );
      });

      it.each([
        {
          label: 'store.load rejection',
          setupStore: (store: PushNotificationStore) => {
            vi.spyOn(store, 'load').mockRejectedValue(new Error('store down'));
          },
          expectFetchCalled: false,
        },
        {
          label: 'invalid CRLF token header',
          pushNotificationConfig: {
            id: 'cfg-bad-token',
            url: 'https://93.184.216.34/hook?secret=q1',
            token: 'secret-tok\r\nX-Injected: evil',
          },
          expectFetchCalled: false,
        },
        {
          label: 'HTTP 502 response',
          pushNotificationConfig: {
            id: 'cfg-502',
            url: 'https://93.184.216.34/api/webhooks/path-secret-xyz?secret=q1',
            token: 'secret-tok',
          },
          fetchImpl: async () => new Response('bad gateway', {status: 502}),
          expectFetchCalled: true,
        },
      ])(
        'never rejects or leaks secrets on $label',
        async ({
          setupStore,
          pushNotificationConfig,
          fetchImpl,
          expectFetchCalled,
        }) => {
          const store = new InMemoryPushNotificationStore();
          setupStore?.(store);
          const {fetchSpy, logText} = await dispatchPushExpectingWarning({
            pushNotificationStore: store,
            pushNotificationConfig,
            fetchImpl,
          });

          expect(fetchSpy).toHaveBeenCalledTimes(expectFetchCalled ? 1 : 0);
          for (const secret of [
            'secret=q1',
            'path-secret-xyz',
            'X-Injected',
            'secret-tok',
          ]) {
            expect(logText).not.toContain(secret);
          }
        },
      );

      it('preserves an explicit custom pushNotificationSender', async () => {
        const senderCalled = createDeferred<Task>();
        const customSender: PushNotificationSender = {
          send: vi.fn(async (task: Task) => senderCalled.resolve(task)),
        };
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const handler = buildTestHandler({
          capabilities: {pushNotifications: true},
          pushNotificationStore: new InMemoryPushNotificationStore(),
          pushNotificationSender: customSender,
        });

        await handler.sendMessage(
          buildUserParams({
            messageId: 'm-custom',
            configuration: {
              pushNotificationConfig: {
                id: 'cfg-custom',
                url: 'https://93.184.216.34/hook',
              },
            },
          }),
        );

        expect((await senderCalled.promise).status.state).toBe('completed');
        expect(customSender.send).toHaveBeenCalledTimes(1);
        expect(fetchSpy).not.toHaveBeenCalled();
      });

      it('snapshots push configs and preserves per-task dispatch order across out-of-order loads', async () => {
        const releaseFirstLoad = createDeferred();
        const secondLoaded = createDeferred();
        const bothDone = createDeferred();
        let loadCount = 0;
        const dispatched: Array<[string, string]> = [];

        vi.spyOn(globalThis, 'fetch').mockImplementation(
          async (input, init) => {
            const payload = JSON.parse(String(init?.body)) as Task;
            dispatched.push([
              payload.status.state,
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.toString()
                  : input.url,
            ]);
            if (dispatched.length === 2) bothDone.resolve();
            return new Response(null, {status: 200});
          },
        );

        const batch2Configs = [
          {id: 'cfg-1', url: 'https://93.184.216.34/hook'},
        ];
        const store: PushNotificationStore = {
          save: vi.fn(),
          load: vi.fn(async () => {
            if (++loadCount === 1) {
              await releaseFirstLoad.promise;
              return [{id: 'cfg-1', url: 'https://93.184.216.34/hook'}];
            }
            secondLoaded.resolve();
            return batch2Configs;
          }),
          delete: vi.fn(),
        };
        const handler = buildTestHandler({
          capabilities: {pushNotifications: true},
          pushNotificationStore: store,
          execute: async (ctx, eventBus) => {
            eventBus.publish({
              kind: 'task',
              id: ctx.taskId,
              contextId: ctx.contextId,
              status: {state: 'working'},
            });
            eventBus.publish({
              kind: 'status-update',
              taskId: ctx.taskId,
              contextId: ctx.contextId,
              status: {state: 'completed'},
              final: true,
            });
            eventBus.finished();
          },
        });

        const sendPromise = handler.sendMessage(
          buildUserParams({messageId: 'm-order'}),
        );
        await secondLoaded.promise;
        await flushImmediate();
        batch2Configs.push({
          id: 'cfg-mutated',
          url: 'https://93.184.216.34/mutated',
        });
        expect(dispatched).toEqual([]);

        releaseFirstLoad.resolve();
        await Promise.all([sendPromise, bothDone.promise]);
        await flushImmediate();

        expect(dispatched).toEqual([
          ['working', 'https://93.184.216.34/hook'],
          ['completed', 'https://93.184.216.34/hook'],
        ]);
      });
    });
  });

  describe('InvocationContext, ReadonlyContext, and Context integration', () => {
    it('stores and exposes a2aMetadata on InvocationContext', () => {
      const metadata = {'https://example.org/ext': {data: 123}};
      const session = {
        id: 's-1',
        userId: 'u-1',
        appName: 'app-1',
        state: {},
        events: [],
      } as unknown as Session;

      const invCtx = new InvocationContext({
        invocationId: 'inv-1',
        session,
        pluginManager: new PluginManager([]),
        a2aMetadata: metadata,
      });

      expect(invCtx.a2aMetadata).toEqual(metadata);
    });

    it('exposes a2aMetadata through ReadonlyContext and Context', () => {
      const metadata = {
        traceParent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
      };
      const session = {
        id: 's-1',
        userId: 'u-1',
        appName: 'app-1',
        state: {},
        events: [],
      } as unknown as Session;

      const invCtx = new InvocationContext({
        invocationId: 'inv-1',
        session,
        pluginManager: new PluginManager([]),
        a2aMetadata: metadata,
      });

      const readonlyCtx = new ReadonlyContext(invCtx);
      expect(readonlyCtx.a2aMetadata).toEqual(metadata);

      const ctx = new Context({
        invocationContext: invCtx,
        eventActions: createEventActions(),
      });
      expect(ctx.a2aMetadata).toEqual(metadata);
    });

    it('preserves a2aMetadata across InvocationContext clone', () => {
      const metadata = {tenant: 'tenant-abc'};
      const session = {
        id: 's-1',
        userId: 'u-1',
        appName: 'app-1',
        state: {},
        events: [],
      } as unknown as Session;

      const invCtx = new InvocationContext({
        invocationId: 'inv-1',
        session,
        pluginManager: new PluginManager([]),
        a2aMetadata: metadata,
      });

      const clonedCtx = new InvocationContext({
        ...invCtx,
        branch: 'agent1.subagent2',
      });

      expect(clonedCtx.a2aMetadata).toEqual(metadata);
      expect(clonedCtx.branch).toBe('agent1.subagent2');
    });
  });

  describe('A2AAgentExecutor full pipeline propagation', () => {
    it('passes a2aMetadata to runConfig and beforeExecuteCallback', async () => {
      const mockSessionService = {
        getSession: vi.fn().mockResolvedValue({
          id: 'session-id',
          userId: 'test-user',
          appName: 'test-app',
          events: [],
          state: {},
        }),
        getOrCreateSession: BaseSessionService.prototype.getOrCreateSession,
      } as unknown as Mocked<BaseSessionService>;

      let passedRunConfig: RunConfig | undefined;
      const runner = new Runner({
        agent: new MockAgent(),
        appName: 'test-app',
        sessionService: mockSessionService,
      });

      vi.spyOn(runner, 'runAsync').mockImplementation(async function* (params: {
        runConfig?: RunConfig;
      }) {
        passedRunConfig = params.runConfig;
        yield {
          author: 'mock-agent',
        } as Event;
      });

      let callbackMetadata: Record<string, unknown> | undefined;
      const expectedMetadata = {
        'https://spec.a2a.dev/extensions/oauth': {token: 'oauth-xyz'},
      };

      const executor = new A2AAgentExecutor({
        runner,
        beforeExecuteCallback: async (_reqCtx, a2aMetadata) => {
          callbackMetadata = a2aMetadata;
        },
      });

      const ctx = {
        contextId: 'test-context',
        taskId: 'test-task',
        userMessage: {
          messageId: 'msg-piped',
          role: MessageRole.USER,
          parts: [{kind: 'text', text: 'run agent'}],
        },
        request: {
          metadata: expectedMetadata,
        },
      } as unknown as RequestContext;

      const mockEventBus = {
        publish: vi.fn(),
      } as unknown as ExecutionEventBus;

      await executor.execute(ctx, mockEventBus);

      expect(callbackMetadata).toEqual(expectedMetadata);
      expect(passedRunConfig?.a2aMetadata).toEqual(expectedMetadata);
    });
  });

  describe('Runner invocation context wiring', () => {
    it('initializes InvocationContext.a2aMetadata from runConfig.a2aMetadata in runAsync', async () => {
      const {InMemorySessionService} =
        await import('../../src/sessions/in_memory_session_service.js');
      const sessionService = new InMemorySessionService();
      await sessionService.createSession({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'session-id',
      });

      let capturedInvocationContext: InvocationContext | undefined;
      class ContextCapturingAgent extends BaseAgent {
        constructor() {
          super({name: 'capturing-agent'});
        }
        protected async *runAsyncImpl(
          context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          capturedInvocationContext = context;
          yield {
            author: this.name,
          } as Event;
        }
        protected async *runLiveImpl(
          _context: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield {
            author: this.name,
          } as Event;
        }
      }

      const runner = new Runner({
        agent: new ContextCapturingAgent(),
        appName: 'test-app',
        sessionService,
      });

      const expectedMetadata = {
        'https://example.com/test': {feature: 'flag_on'},
      };

      for await (const _ of runner.runAsync({
        userId: 'test-user',
        sessionId: 'session-id',
        newMessage: {role: 'user', parts: [{text: 'hello'}]},
        runConfig: {
          a2aMetadata: expectedMetadata,
        },
      })) {
        // drain
      }

      expect(capturedInvocationContext).toBeDefined();
      expect(capturedInvocationContext?.a2aMetadata).toEqual(expectedMetadata);
    });
  });

  describe('RemoteA2AAgent metadata forwarding', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function createStubClient(streaming: boolean) {
      const card: AgentCard = {
        name: 'remoteMetaPeer',
        description: 'Handles metadata forwarding requests.',
        protocolVersion: '0.3.0',
        version: '1.0.0',
        url: 'http://127.0.0.1:1/',
        preferredTransport: 'JSONRPC',
        capabilities: {streaming},
        skills: [],
        defaultInputModes: ['text/plain'],
        defaultOutputModes: ['text/plain'],
      };
      const reply: Message = {
        kind: 'message',
        messageId: 'reply-meta-1',
        role: MessageRole.AGENT,
        parts: [{kind: 'text', text: 'acknowledged'}],
      };
      const unsupported = (): never => {
        throw new Error('Unexpected transport call');
      };
      const transport: Transport = {
        getExtendedAgentCard: unsupported,
        sendMessage: async () => reply,
        sendMessageStream: async function* () {
          yield reply;
        },
        setTaskPushNotificationConfig: unsupported,
        getTaskPushNotificationConfig: unsupported,
        listTaskPushNotificationConfig: unsupported,
        deleteTaskPushNotificationConfig: unsupported,
        getTask: unsupported,
        cancelTask: unsupported,
        resubscribeTask: unsupported,
      };
      const client = new Client(transport, card);
      return {
        card,
        client,
        sendMessageSpy: vi.spyOn(client, 'sendMessage'),
        sendMessageStreamSpy: vi.spyOn(client, 'sendMessageStream'),
      };
    }

    function buildMetaContext(
      agent: RemoteA2AAgent,
      a2aMetadata?: Record<string, unknown>,
    ): InvocationContext {
      return new InvocationContext({
        invocationId: 'inv-meta-1',
        session: createSession({
          id: 'sess-meta-1',
          appName: 'meta-app',
          userId: 'user-meta-1',
          events: [
            createEvent({
              invocationId: 'inv-meta-1',
              author: 'user',
              content: {role: 'user', parts: [{text: 'hello remote'}]},
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
        a2aMetadata,
        agent,
      });
    }

    async function runRemoteAgent(
      agent: RemoteA2AAgent,
      context: InvocationContext,
    ): Promise<Event[]> {
      const events: Event[] = [];
      for await (const event of agent.runAsync(context)) {
        events.push(event);
      }
      return events;
    }

    it.each<{
      label: string;
      provider?: A2ARequestMetaProvider;
      configMetadata?: Record<string, unknown>;
      contextMetadata?: Record<string, unknown>;
      expectedMetadata: Record<string, unknown>;
    }>([
      {
        label:
          'forwards context.a2aMetadata when metadata config and provider are omitted',
        contextMetadata: {'https://trace.dev/span': {id: '12345'}},
        expectedMetadata: {'https://trace.dev/span': {id: '12345'}},
      },
      {
        label:
          'prefers config metadata over context.a2aMetadata when provider is omitted',
        configMetadata: {'https://custom.dev': {override: true}},
        contextMetadata: {'https://trace.dev/span': {id: '12345'}},
        expectedMetadata: {'https://custom.dev': {override: true}},
      },
      {
        label:
          'prefers a2aRequestMetaProvider over config metadata and context.a2aMetadata',
        provider: () => ({source: 'provider'}),
        configMetadata: {source: 'config'},
        contextMetadata: {source: 'context'},
        expectedMetadata: {source: 'provider'},
      },
      {
        label:
          'preserves an empty object from a2aRequestMetaProvider without falling back',
        provider: () => ({}),
        configMetadata: {source: 'config'},
        contextMetadata: {source: 'context'},
        expectedMetadata: {},
      },
      {
        label:
          'falls back to config metadata when a2aRequestMetaProvider returns undefined',
        provider: () => undefined,
        configMetadata: {source: 'config'},
        contextMetadata: {source: 'context'},
        expectedMetadata: {source: 'config'},
      },
    ])(
      '$label',
      async ({provider, configMetadata, contextMetadata, expectedMetadata}) => {
        const {card, client, sendMessageStreamSpy} = createStubClient(true);
        const agent = new RemoteA2AAgent({
          name: 'remoteMetaAgent',
          agentCard: card,
          client,
          metadata: configMetadata,
          a2aRequestMetaProvider: provider,
        });

        const events = await runRemoteAgent(
          agent,
          buildMetaContext(agent, contextMetadata),
        );

        expect(sendMessageStreamSpy).toHaveBeenCalledTimes(1);
        expect(sendMessageStreamSpy).toHaveBeenCalledWith(
          expect.objectContaining({metadata: expectedMetadata}),
        );
        expect(events).toHaveLength(1);
        expect(events[0].customMetadata?.['a2a:request']).toEqual(
          expect.objectContaining({metadata: expectedMetadata}),
        );
      },
    );

    it('omits params.metadata when a2aRequestMetaProvider returns undefined without fallback metadata', async () => {
      const {card, client, sendMessageStreamSpy} = createStubClient(true);
      const agent = new RemoteA2AAgent({
        name: 'remoteMetaAgent',
        agentCard: card,
        client,
        a2aRequestMetaProvider: () => undefined,
      });

      const events = await runRemoteAgent(agent, buildMetaContext(agent));

      const sentParams = sendMessageStreamSpy.mock.calls[0]?.[0];
      expect(sentParams).toBeDefined();
      expect(sentParams && 'metadata' in sentParams).toBe(false);
      expect(events[0].customMetadata?.['a2a:request']).not.toHaveProperty(
        'metadata',
      );
    });

    it.each([
      {
        label: 'streaming transport with a synchronous provider',
        streaming: true,
        asyncProvider: false,
      },
      {
        label: 'non-streaming transport with an async provider',
        streaming: false,
        asyncProvider: true,
      },
    ])(
      'invokes a2aRequestMetaProvider once with context and message for $label',
      async ({streaming, asyncProvider}) => {
        const {card, client, sendMessageSpy, sendMessageStreamSpy} =
          createStubClient(streaming);
        const expectedMetadata = {
          customMeta: 'value',
          asyncMode: asyncProvider,
        };
        const provider = vi.fn<A2ARequestMetaProvider>(() =>
          asyncProvider ? Promise.resolve(expectedMetadata) : expectedMetadata,
        );

        const agent = new RemoteA2AAgent({
          name: 'remoteMetaAgent',
          agentCard: card,
          client,
          a2aRequestMetaProvider: provider,
        });
        const context = buildMetaContext(agent);

        const events = await runRemoteAgent(agent, context);

        expect(provider).toHaveBeenCalledTimes(1);
        expect(provider).toHaveBeenCalledWith(
          context,
          expect.objectContaining({
            kind: 'message',
            role: MessageRole.USER,
            parts: [{kind: 'text', text: 'hello remote'}],
          }),
        );
        const activeSpy = streaming ? sendMessageStreamSpy : sendMessageSpy;
        const inactiveSpy = streaming ? sendMessageSpy : sendMessageStreamSpy;
        expect(inactiveSpy).not.toHaveBeenCalled();
        expect(activeSpy).toHaveBeenCalledWith(
          expect.objectContaining({metadata: expectedMetadata}),
        );
        expect(events).toHaveLength(1);
        expect(events[0].customMetadata?.['a2a:request']).toEqual(
          expect.objectContaining({metadata: expectedMetadata}),
        );
      },
    );

    it('runs a2aRequestMetaProvider before beforeRequestCallbacks', async () => {
      const {card, client, sendMessageSpy} = createStubClient(false);
      const callOrder: string[] = [];

      const agent = new RemoteA2AAgent({
        name: 'remoteMetaAgent',
        agentCard: card,
        client,
        a2aRequestMetaProvider: () => {
          callOrder.push('provider');
          return {providerKey: 'fromProvider', sharedKey: 'providerValue'};
        },
        beforeRequestCallbacks: [
          (_ctx, params) => {
            callOrder.push('beforeCallback');
            expect(params.metadata).toEqual({
              providerKey: 'fromProvider',
              sharedKey: 'providerValue',
            });
            params.metadata = {
              ...params.metadata,
              sharedKey: 'callbackValue',
              callbackKey: 'fromCallback',
            };
          },
        ],
      });

      const events = await runRemoteAgent(agent, buildMetaContext(agent));

      const expectedMetadata = {
        providerKey: 'fromProvider',
        sharedKey: 'callbackValue',
        callbackKey: 'fromCallback',
      };
      expect(callOrder).toEqual(['provider', 'beforeCallback']);
      expect(sendMessageSpy).toHaveBeenCalledWith(
        expect.objectContaining({metadata: expectedMetadata}),
      );
      expect(events[0].customMetadata?.['a2a:request']).toEqual(
        expect.objectContaining({metadata: expectedMetadata}),
      );
    });

    it('does not call a2aRequestMetaProvider when no outgoing parts remain', async () => {
      vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const {card, client, sendMessageStreamSpy} = createStubClient(true);
      const provider = vi.fn<A2ARequestMetaProvider>(() => ({
        shouldNotRun: true,
      }));

      const agent = new RemoteA2AAgent({
        name: 'remoteMetaAgent',
        agentCard: card,
        client,
        genAIPartConverter: () => undefined,
        a2aRequestMetaProvider: provider,
      });

      const events = await runRemoteAgent(agent, buildMetaContext(agent));

      expect(provider).not.toHaveBeenCalled();
      expect(sendMessageStreamSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0].turnComplete).toBe(true);
      expect(events[0].content).toBeUndefined();
    });

    it('yields a turnComplete error event with a2a:error and a2a:request when a2aRequestMetaProvider fails', async () => {
      vi.spyOn(logger, 'error').mockImplementation(() => {});
      const {card, client, sendMessageStreamSpy} = createStubClient(true);
      const agent = new RemoteA2AAgent({
        name: 'remoteMetaAgent',
        agentCard: card,
        client,
        a2aRequestMetaProvider: async () => {
          throw new Error('metadata provider failure');
        },
      });

      const events = await runRemoteAgent(agent, buildMetaContext(agent));

      expect(sendMessageStreamSpy).not.toHaveBeenCalled();
      expect(events).toHaveLength(1);
      expect(events[0].turnComplete).toBe(true);
      expect(events[0].errorMessage).toBe(
        'A2A request failed: metadata provider failure',
      );
      expect(events[0].customMetadata?.['a2a:error']).toBe(
        'A2A request failed: metadata provider failure',
      );
      expect(events[0].customMetadata?.['a2a:request']).toEqual(
        expect.objectContaining({
          message: expect.objectContaining({
            kind: 'message',
            role: MessageRole.USER,
          }),
        }),
      );
      expect(events[0].customMetadata?.['a2a:request']).not.toHaveProperty(
        'metadata',
      );
    });
  });

  describe('End-to-end toA2a HTTP metadata propagation', () => {
    class EchoAgent extends BaseAgent {
      capturedContext?: InvocationContext;

      constructor() {
        super({name: 'echo-agent'});
      }
      protected async *runAsyncImpl(
        context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        this.capturedContext = context;
        yield {
          author: this.name,
          content: {role: 'model', parts: [{text: 'Echo response'}]},
        } as unknown as Event;
      }
      protected async *runLiveImpl(
        _context: InvocationContext,
      ): AsyncGenerator<Event, void, void> {
        yield {
          author: this.name,
        } as Event;
      }
    }

    it('propagates params.metadata to agent execution via JSON-RPC endpoint', async () => {
      const {toA2a} = await import('../../src/a2a/agent_to_a2a.js');
      const echoAgent = new EchoAgent();

      const app = await toA2a(echoAgent, {allowUnauthenticated: true});
      const server = app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const port = (server.address() as AddressInfo).port;

      try {
        const payload = {
          jsonrpc: '2.0',
          id: 1,
          method: 'message/send',
          params: {
            message: {
              messageId: 'msg-rpc-meta-1',
              role: 'user',
              parts: [{kind: 'text', text: 'Hello via JSON-RPC'}],
            },
            metadata: {
              'https://a2a.google.com/ext/tracing': {traceId: 'trace-xyz-789'},
              'https://custom.org/auth': {tenant: 'acme-corp'},
            },
          },
        };

        const res = await fetch(`http://127.0.0.1:${port}/jsonrpc`, {
          method: 'POST',
          headers: {'content-type': 'application/json'},
          body: JSON.stringify(payload),
        });

        expect(res.status).toBe(200);
        const data = (await res.json()) as {result?: unknown};
        expect(data.result).toBeDefined();

        expect(echoAgent.capturedContext).toBeDefined();
        expect(echoAgent.capturedContext?.a2aMetadata).toEqual({
          'https://a2a.google.com/ext/tracing': {traceId: 'trace-xyz-789'},
          'https://custom.org/auth': {tenant: 'acme-corp'},
        });
        expect(
          echoAgent.capturedContext?.runConfig?.customMetadata?.[
            A2A_METADATA_KEY
          ],
        ).toEqual({
          'https://a2a.google.com/ext/tracing': {traceId: 'trace-xyz-789'},
          'https://custom.org/auth': {tenant: 'acme-corp'},
        });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });

    it('propagates params.metadata to agent execution via REST endpoint', async () => {
      const {toA2a} = await import('../../src/a2a/agent_to_a2a.js');
      const echoAgent = new EchoAgent();

      const app = await toA2a(echoAgent, {allowUnauthenticated: true});
      const server = app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const port = (server.address() as AddressInfo).port;

      try {
        const payload = {
          message: {
            messageId: 'msg-rest-meta-1',
            role: 'ROLE_USER',
            content: [{text: 'Hello via REST'}],
          },
          metadata: {
            'https://a2a.google.com/ext/routing': {
              targetRegion: 'us-central1',
            },
          },
        };

        const res = await fetch(
          `http://127.0.0.1:${port}/rest/v1/message:send`,
          {
            method: 'POST',
            headers: {'content-type': 'application/json'},
            body: JSON.stringify(payload),
          },
        );

        expect(res.status).toBe(201);

        expect(echoAgent.capturedContext).toBeDefined();
        expect(echoAgent.capturedContext?.a2aMetadata).toEqual({
          'https://a2a.google.com/ext/routing': {targetRegion: 'us-central1'},
        });
        expect(
          echoAgent.capturedContext?.runConfig?.customMetadata?.[
            A2A_METADATA_KEY
          ],
        ).toEqual({
          'https://a2a.google.com/ext/routing': {targetRegion: 'us-central1'},
        });
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
      }
    });
  });
});
