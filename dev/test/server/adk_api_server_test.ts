/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AGENT_CARD_PATH, AgentCard} from '@a2a-js/sdk';
import * as adk from '@google/adk';
import {
  App,
  BaseArtifactService,
  BaseCredentialService,
  BaseMemoryService,
  BaseSessionService,
  BaseToolset,
  createEvent,
  createSession,
  EVAL_SESSION_ID_PREFIX,
  EvalCase,
  EvalSet,
  EvalSetResult,
  EvalSetResultsManager,
  EvalSetsManager,
  EvalStatus,
  Event,
  FunctionTool,
  getRegisteredEvalMetrics,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemorySessionService,
  INTERNAL_METADATA_PREFIX,
  InvocationContext,
  type ListMetricsInfoResponse,
  LlmAgent,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  type MetricInfo,
  node,
  NotFoundError,
  RESTORED_EVENT_KEY,
  Runner,
  Session,
  StreamingMode,
  Workflow,
} from '@google/adk';
import {
  context,
  type SpanContext,
  trace,
  type TracerProvider,
} from '@opentelemetry/api';
import {AsyncLocalStorageContextManager} from '@opentelemetry/context-async-hooks';
import {emptyResource} from '@opentelemetry/resources';
import {ReadableSpan, SpanProcessor} from '@opentelemetry/sdk-trace-base';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {z} from 'zod';

import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AdkApiServer,
  type ServerOptions,
} from '../../src/server/adk_api_server.js';
import type {CachingAgentLoader} from '../../src/utils/agent_change_handler.js';
import {AgentLoader} from '../../src/utils/agent_loader.js';
import {
  type AgentFileHandle,
  BaseAgentLoader,
} from '../../src/utils/base_agent_loader.js';
import {AdkLogger} from '../../src/utils/logger.js';
import {isSharedValue} from '../../src/utils/shared_value.js';
import {version} from '../../src/version.js';

interface JsonRpcResponse {
  result?: unknown;
  error?: {code: number; message: string};
}

/**
 * Sends a genuine A2A `message/send` JSON-RPC call, optionally with an
 * `Authorization` header and extra headers, and reports the raw HTTP status so
 * authentication failures can be told apart from agent responses.
 */
async function sendA2aMessage(
  baseUrl: string,
  authorization?: string,
  headers: Record<string, string> = {},
): Promise<{status: number; body: JsonRpcResponse}> {
  const response = await fetch(`${baseUrl}/a2a/testApp/jsonrpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(authorization ? {Authorization: authorization} : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'a2a-test-request',
      method: 'message/send',
      params: {
        message: {
          kind: 'message',
          messageId: 'a2a-test-message',
          role: 'user',
          parts: [{kind: 'text', text: 'Hello'}],
        },
      },
    }),
  });

  return {
    status: response.status,
    body: (await response.json()) as JsonRpcResponse,
  };
}

/**
 * Http client for testing the AdkWebServer. It makes real http requests to the
 * server.
 */
class HttpClient {
  constructor(private readonly baseUrl: string) {}

  get<T>(url: string) {
    return this.request<T>(url, {method: 'GET'});
  }

  post<T>(url: string, body?: unknown, headers?: Record<string, string>) {
    return this.request<T>(url, {method: 'POST', body, headers});
  }

  put<T>(url: string, body?: unknown) {
    return this.request<T>(url, {method: 'PUT', body});
  }

  delete<T>(url: string) {
    return this.request<T>(url, {method: 'DELETE'});
  }

  private async request<T = unknown>(
    url: string,
    {
      method,
      body,
      headers,
    }: {method: string; body?: unknown; headers?: Record<string, string>},
  ): Promise<{status: number; data?: T; text?: string}> {
    const options = {
      method,
      headers: body
        ? {'Content-Type': 'application/json', ...headers}
        : headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'manual' as const,
    };

    const response = await fetch(`${this.baseUrl}${url}`, options);
    const contentType = response.headers.get('content-type');
    let data: T | undefined = undefined;
    let text: string | undefined = undefined;

    if (contentType?.includes('application/json')) {
      data = (await response.json().catch(() => undefined)) as T;
    } else {
      text = await response.text();
    }

    if (response.status > 399) {
      throw {
        response: {status: response.status, data, text},
        message: (data as {error?: string})?.error || response.statusText,
      };
    }

    return {
      status: response.status,
      data,
      text,
    };
  }
}

class TestAgent extends LlmAgent {
  async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        parts: [
          {
            text: "Hello user! I'm streaming you events now!",
          },
        ],
        role: 'model',
      },
    });

    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        parts: [
          {
            text: 'Event 1',
          },
        ],
        role: 'model',
      },
    });

    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        parts: [
          {
            text: 'Event 2',
          },
        ],
        role: 'model',
      },
    });

    return;
  }

  async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {
        parts: [
          {
            text: 'test live content',
          },
        ],
        role: 'model',
      },
    });
  }
}

const TEST_AGENT = new TestAgent({
  name: 'testAgent',
  description: 'test agent',
  tools: [
    new FunctionTool({
      name: 'foo',
      description: 'foo tool',
      parameters: z.object({}),
      execute: async () => 'bar',
    }),
  ],
});

/** An in-memory {@link EvalSetsManager} whose methods all resolve later. */
class AsyncFakeEvalSetsManager implements EvalSetsManager {
  readonly evalSets = new Map<string, EvalSet>();

  async getEvalSet(
    appName: string,
    evalSetId: string,
  ): Promise<EvalSet | undefined> {
    return this.evalSets.get(`${appName}/${evalSetId}`);
  }

  async createEvalSet(appName: string, evalSetId: string): Promise<EvalSet> {
    const evalSet: EvalSet = {evalSetId, evalCases: []};
    this.evalSets.set(`${appName}/${evalSetId}`, evalSet);
    return evalSet;
  }

  async listEvalSets(appName: string): Promise<string[]> {
    return [...this.evalSets.keys()]
      .filter((key) => key.startsWith(`${appName}/`))
      .map((key) => key.slice(appName.length + 1))
      .sort();
  }

  async getEvalCase(
    appName: string,
    evalSetId: string,
    evalCaseId: string,
  ): Promise<EvalCase | undefined> {
    return (await this.getEvalSet(appName, evalSetId))?.evalCases.find(
      (c) => c.evalId === evalCaseId,
    );
  }

  async addEvalCase(
    appName: string,
    evalSetId: string,
    evalCase: EvalCase,
  ): Promise<void> {
    (await this.requireEvalSet(appName, evalSetId)).evalCases.push(evalCase);
  }

  async updateEvalCase(
    appName: string,
    evalSetId: string,
    updatedEvalCase: EvalCase,
  ): Promise<void> {
    const evalSet = await this.requireEvalSet(appName, evalSetId);
    evalSet.evalCases = evalSet.evalCases.map((c) =>
      c.evalId === updatedEvalCase.evalId ? updatedEvalCase : c,
    );
  }

  async deleteEvalCase(
    appName: string,
    evalSetId: string,
    evalCaseId: string,
  ): Promise<void> {
    const evalSet = await this.requireEvalSet(appName, evalSetId);
    if (!evalSet.evalCases.some((c) => c.evalId === evalCaseId)) {
      throw new NotFoundError(`Fake eval case ${evalCaseId} not found.`);
    }
    evalSet.evalCases = evalSet.evalCases.filter(
      (c) => c.evalId !== evalCaseId,
    );
  }

  private async requireEvalSet(
    appName: string,
    evalSetId: string,
  ): Promise<EvalSet> {
    const evalSet = await this.getEvalSet(appName, evalSetId);
    if (!evalSet) {
      throw new NotFoundError(`Fake eval set ${evalSetId} not found.`);
    }
    return evalSet;
  }
}

/** An in-memory {@link EvalSetResultsManager} whose methods resolve later. */
class AsyncFakeEvalSetResultsManager implements EvalSetResultsManager {
  readonly results = new Map<string, EvalSetResult>();

  async saveEvalSetResult({
    appName,
    evalSetId,
  }: {
    appName: string;
    evalSetId: string;
  }): Promise<EvalSetResult> {
    const result: EvalSetResult = {
      evalSetResultId: `${appName}_${evalSetId}_1`,
      evalSetResultName: `${appName}_${evalSetId}_1`,
      evalSetId,
      evalCaseResults: [],
      creationTimestamp: 1,
    };
    this.results.set(`${appName}/${result.evalSetResultId}`, result);
    return result;
  }

  async getEvalSetResult(
    appName: string,
    evalSetResultId: string,
  ): Promise<EvalSetResult> {
    const result = this.results.get(`${appName}/${evalSetResultId}`);
    if (!result) {
      throw new NotFoundError(`Fake eval result ${evalSetResultId} not found.`);
    }
    return result;
  }

  async listEvalSetResults(appName: string): Promise<string[]> {
    return [...this.results.keys()]
      .filter((key) => key.startsWith(`${appName}/`))
      .map((key) => key.slice(appName.length + 1))
      .sort();
  }
}

describe('AdkWebServer', () => {
  let agentLoader: AgentLoader;
  let sessionService: BaseSessionService;
  let memoryService: BaseMemoryService;
  let artifactService: BaseArtifactService;
  let server: AdkApiServer;
  let client: HttpClient;

  beforeEach(async () => {
    agentLoader = {
      listAgents: () => Promise.resolve(['testApp']),
      getAgentFile: () =>
        Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load() {
            return Promise.resolve(TEST_AGENT);
          },
          async [Symbol.asyncDispose](): Promise<void> {
            return;
          },
        }),
    } as unknown as AgentLoader;
    sessionService = new InMemorySessionService();
    memoryService = new InMemoryMemoryService();
    artifactService = new InMemoryArtifactService();
    server = new AdkApiServer({
      agentLoader,
      sessionService,
      memoryService,
      artifactService,
    });
    await server.start();

    client = new HttpClient(server.url);
  });

  afterEach(async () => {
    await server.stop();
  });

  describe('Version', () => {
    it('reports the ADK version the server is running', async () => {
      const response = await client.get<{version: string}>('/version');

      expect(response.status).toBe(200);
      expect(response.data?.version).toBe(version);
      expect(response.data?.version).toMatch(/^\d+\.\d+\.\d+/);
    });
  });

  /**
   * Sends a GET with an explicit Host header, bypassing whatever Host `url`'s
   * hostname would otherwise imply. `fetch()` cannot do this: undici rewrites
   * Host to match the actual connection target for any request it dispatches,
   * which is exactly why the DNS-rebinding guard below has to be tested with
   * a lower-level client that reproduces what a rebound page's browser
   * actually sends on the wire.
   */
  function getWithHost(url: string, hostHeader: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const req = http.request(
        {
          host: target.hostname,
          port: target.port,
          path: target.pathname,
          method: 'GET',
          headers: {Host: hostHeader},
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
  }

  describe('DNS-rebinding guard', () => {
    // Regression tests for a missing DNS-rebinding guard: the server bound
    // to loopback with no --allow_origins configured accepted requests
    // naming an arbitrary Host, which a page reached via a rebound hostname
    // would send. Origin cannot catch this -- browsers omit it on requests
    // they consider same-origin, as a rebound page's are -- so the guard
    // must key off Host instead, on every method including GET.
    let guardServer: AdkApiServer;

    beforeEach(async () => {
      guardServer = new AdkApiServer({
        agentLoader: {
          listAgents: () => Promise.resolve(['testApp']),
        } as unknown as AgentLoader,
      });
      await guardServer.start();
    });

    afterEach(async () => {
      await guardServer.stop();
    });

    it('accepts a request whose Host names the loopback bind', async () => {
      const status = await getWithHost(
        `${guardServer.url}/version`,
        'localhost',
      );
      expect(status).toBe(200);
    });

    it('rejects a GET whose Host does not name loopback', async () => {
      const status = await getWithHost(
        `${guardServer.url}/version`,
        'evil.attacker.example',
      );
      expect(status).toBe(403);
    });

    it('rejects a read endpoint with no Origin header at all', async () => {
      // The exact shape of a DNS-rebound page's request: same-origin as far
      // as the browser is concerned, so no Origin header is sent.
      const status = await getWithHost(
        `${guardServer.url}/list-apps`,
        'evil.attacker.example',
      );
      expect(status).toBe(403);
    });
  });

  describe('Sessions', () => {
    it('should return an empty list of sessions', async () => {
      const response = await client.get<{
        sessions: Session[];
      }>('/apps/testApp/users/testUser/sessions');

      expect(response.status).toBe(200);
      expect(response.data?.sessions).toEqual([]);
    });

    it('should create a session with a random id', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {},
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toBeDefined();
      expect(response.data?.appName).toEqual('testApp');
      expect(response.data?.userId).toEqual('testUser');
    });

    it('should create a session with a given id', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions/sessionId',
        {},
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toEqual('sessionId');
      expect(response.data?.appName).toEqual('testApp');
      expect(response.data?.userId).toEqual('testUser');
    });

    it('should create a session with a given id and state', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions/sessionId',
        {state: {foo: 'bar'}},
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toEqual('sessionId');
      expect(response.data?.appName).toEqual('testApp');
      expect(response.data?.userId).toEqual('testUser');
      expect(response.data?.state).toEqual({foo: 'bar'});
    });

    it('should create a session with random id and state', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {state: {foo: 'bar'}},
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toBeDefined();
      expect(response.data?.appName).toEqual('testApp');
      expect(response.data?.userId).toEqual('testUser');
      expect(response.data?.state).toEqual({foo: 'bar'});
    });

    it('should return 400 if session with given id already exists', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      try {
        await client.post(
          '/apps/testApp/users/testUser/sessions/sessionId',
          {},
        );
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(400);
      }
    });

    it('should return a session by id', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.get<Session>(
        '/apps/testApp/users/testUser/sessions/sessionId',
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toEqual('sessionId');
    });

    it('should return 404 if session not found', async () => {
      try {
        await client.get('/apps/testApp/users/testUser/sessions/sessionId');
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should delete a session', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.delete(
        '/apps/testApp/users/testUser/sessions/sessionId',
      );

      expect(response.status).toBe(204);
      expect(
        await sessionService.getSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
        }),
      ).toBeUndefined();
    });

    it('accepts initial text events when creating a session', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {
          events: [
            {
              author: 'user',
              invocationId: 'init-invocation',
              content: {
                role: 'user',
                parts: [{text: 'hello'}],
              },
            },
          ],
        },
      );

      expect(response.status).toBe(200);
      expect(response.data?.events?.[0]?.content?.parts?.[0]?.text).toBe(
        'hello',
      );
    });

    it('accepts initial tool events when creating a session', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {
          events: [
            {
              author: 'agent',
              invocation_id: 'init-invocation',
              content: {
                role: 'model',
                parts: [
                  {
                    function_call: {
                      id: 'tool-call-id',
                      name: 'write_files',
                      args: {files: {x: 'y'}},
                    },
                  },
                ],
              },
            },
            {
              author: 'agent',
              invocation_id: 'init-invocation',
              content: {
                role: 'user',
                parts: [
                  {
                    function_response: {
                      id: 'tool-call-id',
                      name: 'write_files',
                      response: {status: 'ok'},
                    },
                  },
                ],
              },
            },
          ],
        },
      );

      expect(response.status).toBe(200);
      const storedEvents = response.data?.events ?? [];
      expect(storedEvents[0]?.content?.parts?.[0]?.functionCall?.name).toBe(
        'write_files',
      );
      expect(storedEvents[1]?.content?.parts?.[0]?.functionResponse?.name).toBe(
        'write_files',
      );
    });

    it('strips internal metadata from initial events and marks stored events restored', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {
          events: [
            {
              author: 'user',
              invocationId: 'init-invocation',
              content: {
                role: 'user',
                parts: [{text: 'hello'}],
              },
              customMetadata: {
                keep: 1,
                [`${INTERNAL_METADATA_PREFIX}planted`]: 'x',
                [RESTORED_EVENT_KEY]: false,
              },
            },
          ],
        },
      );

      expect(response.status).toBe(200);
      expect(response.data?.events?.[0]?.customMetadata).toEqual({keep: 1});
      const sessionId = response.data?.id;
      expect(sessionId).toBeTypeOf('string');
      if (typeof sessionId !== 'string') {
        return;
      }
      const storedSession = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId,
      });
      expect(storedSession?.events?.[0]?.customMetadata).toEqual({
        keep: 1,
        [RESTORED_EVENT_KEY]: true,
      });
    });

    it('rejects session initialization events carrying ADK protocol function calls', async () => {
      await expect(
        client.post('/apps/testApp/users/testUser/sessions', {
          sessionId: 'runtime_tool_event_session',
          events: [
            {
              author: 'agent',
              invocationId: 'init-invocation',
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'confirmation-call-id',
                      name: 'adk_request_confirmation',
                      args: {
                        originalFunctionCall: {
                          id: 'tool-call-id',
                          name: 'write_files',
                          args: {files: {x: 'y'}},
                        },
                        toolConfirmation: {confirmed: false},
                      },
                    },
                  },
                ],
              },
            },
          ],
        }),
      ).rejects.toMatchObject({
        response: {status: 400},
        message: expect.stringContaining('ADK protocol function calls'),
      });

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'runtime_tool_event_session',
      });
      expect(stored).toBeUndefined();
    });

    it('rejects session initialization events carrying long-running tool IDs', async () => {
      await expect(
        client.post('/apps/testApp/users/testUser/sessions', {
          events: [
            {
              author: 'agent',
              invocationId: 'init-invocation',
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'tool-call-id',
                      name: 'write_files',
                      args: {},
                    },
                  },
                ],
              },
              longRunningToolIds: ['tool-call-id'],
            },
          ],
        }),
      ).rejects.toMatchObject({
        response: {status: 400},
        message: expect.stringContaining('long-running tool IDs'),
      });
    });

    it('rejects session initialization events carrying event actions', async () => {
      await expect(
        client.post('/apps/testApp/users/testUser/sessions', {
          events: [
            {
              author: 'agent',
              invocationId: 'init-invocation',
              actions: {
                requestedToolConfirmations: {
                  'tool-call-id': {confirmed: false},
                },
              },
            },
          ],
        }),
      ).rejects.toMatchObject({
        response: {status: 400},
        message: expect.stringContaining('event actions'),
      });
    });

    it('applies sessionId, state, and events from POST /sessions body and rejects duplicate sessionId', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {
          sessionId: 'body-session-id',
          state: {greeting: 'hi'},
          events: [
            {
              author: 'user',
              invocationId: 'init-inv',
              content: {role: 'user', parts: [{text: 'seed'}]},
            },
          ],
        },
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toBe('body-session-id');
      expect(response.data?.state).toEqual({greeting: 'hi'});
      expect(response.data?.events?.[0]?.content?.parts?.[0]?.text).toBe(
        'seed',
      );

      await expect(
        client.post('/apps/testApp/users/testUser/sessions', {
          sessionId: 'body-session-id',
          state: {},
        }),
      ).rejects.toMatchObject({
        response: {status: 400},
        message: expect.stringContaining('Session already exists'),
      });
    });

    it('trims the body sessionId before checking for an existing session', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'existing',
        state: {original: true},
      });

      await expect(
        client.post('/apps/testApp/users/testUser/sessions', {
          sessionId: ' existing ',
          state: {overwritten: true},
        }),
      ).rejects.toMatchObject({
        response: {status: 400},
        message: expect.stringContaining('Session already exists: existing'),
      });

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'existing',
      });
      expect(stored?.state).toEqual({original: true});
    });

    it('falls back to session_id when sessionId is blank', async () => {
      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        {sessionId: '   ', session_id: 'snake-session-id'},
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toBe('snake-session-id');
    });

    it.each([
      {name: 'a non-object body', body: [{state: {}}]},
      {name: 'a non-object state', body: {state: 'not-an-object'}},
      {name: 'a non-string sessionId', body: {sessionId: 42}},
      {name: 'a non-array events value', body: {events: {0: {}}}},
      {name: 'a non-object event', body: {events: ['hello']}},
      {name: 'a non-object content', body: {events: [{content: 'hi'}]}},
      {
        name: 'content.parts that is not an array',
        body: {events: [{content: {parts: {0: {text: 'hi'}}}}]},
      },
      {
        name: 'a null part',
        body: {events: [{content: {parts: [null]}}]},
      },
      {
        name: 'a functionCall without a string name',
        body: {events: [{content: {parts: [{functionCall: {args: {}}}]}}]},
      },
      {
        name: 'a functionResponse that is not an object',
        body: {events: [{content: {parts: [{function_response: 'x'}]}}]},
      },
      {
        name: 'longRunningToolIds that is not an array of strings',
        body: {events: [{longRunningToolIds: [1]}]},
      },
      {
        name: 'a non-empty long_running_tool_ids next to an empty longRunningToolIds',
        body: {
          events: [{longRunningToolIds: [], long_running_tool_ids: ['bad-id']}],
        },
      },
    ])(
      'rejects a create session request with $name and creates no session',
      async ({body}) => {
        await expect(
          client.post('/apps/testApp/users/testUser/sessions', body),
        ).rejects.toMatchObject({response: {status: 400}});

        const sessions = await sessionService.listSessions({
          appName: 'testApp',
          userId: 'testUser',
        });
        expect(sessions.sessions).toEqual([]);
      },
    );

    it('rejects initialization events on POST /sessions/:sessionId before creating the session', async () => {
      await expect(
        client.post('/apps/testApp/users/testUser/sessions/path-session', {
          events: [{content: {parts: [null]}}],
        }),
      ).rejects.toMatchObject({response: {status: 400}});

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'path-session',
      });
      expect(stored).toBeUndefined();
    });
  });

  describe('Artifacts', () => {
    it('should return an empty list of artifacts', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.get(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts',
      );

      expect(response.status).toBe(200);
      expect(response.data).toEqual([]);
    });

    it('should return an artifact by name', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'artifact.txt',
        artifact: {
          text: 'content',
        },
      });

      const response = await client.get(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/artifact.txt',
      );

      expect(response.status).toBe(200);
      expect(response.data).toEqual({
        text: 'content',
      });
    });

    it('should return 404 if artifact not found', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      try {
        await client.get(
          '/apps/testApp/users/testUser/sessions/sessionId/artifacts/artifact.txt',
        );
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should return an artifact by version', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'artifact.txt',
        artifact: {
          text: 'content',
        },
      });

      const response = await client.get(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/artifact.txt/versions/0',
      );

      expect(response.status).toBe(200);
      expect(response.data).toEqual({text: 'content'});
    });

    it('should return a list of artifact versions', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'artifact.txt',
        artifact: {
          text: 'content',
        },
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'artifact.txt',
        artifact: {
          text: 'content2',
        },
      });

      const response = await client.get<string[]>(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/artifact.txt/versions',
      );

      expect(response.status).toBe(200);
      expect(response.data?.length).toEqual(2);
    });

    it('should delete an artifact', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'artifact.txt',
        artifact: {
          text: 'content',
        },
      });

      const response = await client.delete(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/artifact.txt',
      );

      expect(response.status).toBe(204);
      expect(
        await artifactService.loadArtifact({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          filename: 'artifact.txt',
        }),
      ).toBeUndefined();
    });
  });

  describe('run', () => {
    it('should return a list of events', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [
            {
              text: 'Hello test agent!',
            },
          ],
          role: 'user',
        },
      });

      expect(response.status).toBe(200);
      expect(Array.isArray(response.data)).toBe(true);
      expect(response.data!.length).toBe(3);
      expect((response.data as Event[])[0].content!.parts![0].text).toBe(
        "Hello user! I'm streaming you events now!",
      );
    });

    it('wires an InMemoryCredentialService (or caller-provided credentialService) into Runner', async () => {
      const capturedCredentialServices: Array<
        BaseCredentialService | undefined
      > = [];
      const originalRunAsync = Runner.prototype.runAsync;
      const runAsyncSpy = vi
        .spyOn(Runner.prototype, 'runAsync')
        .mockImplementation(async function* (
          this: Runner,
          ...args: Parameters<Runner['runAsync']>
        ) {
          capturedCredentialServices.push(this.credentialService);
          yield* originalRunAsync.apply(this, args);
        });

      const customCredentialService = new InMemoryCredentialService();
      const credServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        credentialService: customCredentialService,
      });
      await credServer.start();
      try {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'defaultCredSession',
        });
        const defaultResponse = await client.post<Event[]>('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'defaultCredSession',
          newMessage: {role: 'user', parts: [{text: 'check default cred'}]},
        });
        expect(defaultResponse.status).toBe(200);
        expect(capturedCredentialServices[0]).toBeInstanceOf(
          InMemoryCredentialService,
        );

        const credClient = new HttpClient(credServer.url);
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'customCredSession',
        });
        const customResponse = await credClient.post<Event[]>('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'customCredSession',
          newMessage: {role: 'user', parts: [{text: 'check custom cred'}]},
        });
        expect(customResponse.status).toBe(200);
        expect(capturedCredentialServices[1]).toBe(customCredentialService);
      } finally {
        runAsyncSpy.mockRestore();
        await credServer.stop();
      }
    });

    it('should find session in /run when exported App.name differs from route appName', async () => {
      agentLoader.getAgentFile = (() =>
        Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load() {
            return Promise.resolve(
              new App({name: 'real_name', rootAgent: TEST_AGENT}),
            );
          },
          async [Symbol.asyncDispose](): Promise<void> {
            return;
          },
        })) as unknown as AgentLoader['getAgentFile'];

      await client.post<Session>(
        '/apps/my_file/users/testUser/sessions/sessionId',
        {},
      );

      const response = await client.post<Event[]>('/run', {
        appName: 'my_file',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
      });

      expect(response.status).toBe(200);
      expect(Array.isArray(response.data)).toBe(true);
      expect(response.data!.length).toBe(3);
    });

    it('should update session state if stateDelta is provided', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        state: {foo: 'bar'},
      });

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [
            {
              text: 'Hello test agent!',
            },
          ],
          role: 'user',
        },
        stateDelta: {baz: 'qux'},
      });

      expect(response.status).toBe(200);
      const session = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      // The state should be merged or updated. Assuming deep merge or at least key addition.
      // If Runner does shallow merge of stateDelta:
      expect(session?.state).toEqual({foo: 'bar', baz: 'qux'});
    });

    it('should return 404 if session not found', async () => {
      try {
        await client.post('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          newMessage: {
            parts: [{text: 'Hello'}],
            role: 'user',
          },
        });
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should return 500 if execution fails', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      agentLoader.getAgentFile = () => Promise.reject(new Error('Load failed'));

      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      try {
        await client.post('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          newMessage: {parts: [{text: 'Hello'}], role: 'user'},
        });
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(500);
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
      }
    });

    it('should return the events a failed invocation produced', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      agentLoader.getAgentFile = (() =>
        Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load: () =>
            Promise.resolve(
              new Workflow({
                name: 'wf',
                edges: [
                  [
                    'START',
                    node(async () => 'ok', {name: 'first'}),
                    node(
                      async () => {
                        throw new Error('boom');
                      },
                      {name: 'second'},
                    ),
                  ],
                ],
              }),
            ),
          async [Symbol.asyncDispose](): Promise<void> {
            return;
          },
        })) as unknown as AgentLoader['getAgentFile'];

      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'failSession',
      });

      let status: number | undefined;
      let body: {error: string; events: Event[]} | undefined;
      try {
        await client.post('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'failSession',
          newMessage: {parts: [{text: 'Hello'}], role: 'user'},
        });
      } catch (e: unknown) {
        const response = (e as {response: {status: number; data: typeof body}})
          .response;
        status = response.status;
        body = response.data;
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
      }

      expect(status).toBe(500);
      expect(body?.error).toContain('Failed to run agent');
      expect(body?.events.some((e) => e.author === 'first')).toBe(true);
      const nodeError = body?.events.find(
        (e) => (e as Event & {isNodeError?: boolean}).isNodeError,
      );
      expect(nodeError?.nodeInfo?.path).toBe('wf.second');
    });

    it('should pass abortSignal to Runner.runAsync in /run', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalled();
      const runAsyncParams = spy.mock.calls[0][0];
      expect(runAsyncParams.abortSignal).toBeDefined();
      expect(runAsyncParams.abortSignal).toBeInstanceOf(AbortSignal);

      spy.mockRestore();
    });

    it('forwards customMetadata from the request body to Runner.runAsync', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
        customMetadata: {requestId: 'abc-123', tenant: 'acme'},
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].customMetadata).toEqual({
        requestId: 'abc-123',
        tenant: 'acme',
      });

      spy.mockRestore();
    });

    it('leaves customMetadata undefined when the body omits it', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].customMetadata).toBeUndefined();

      spy.mockRestore();
    });

    it('stamps customMetadata onto the user message event persisted in the session', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
        customMetadata: {requestId: 'abc-123'},
      });

      expect(response.status).toBe(200);
      const session = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      const userEvent = session?.events.find((e) => e.author === 'user');
      expect(userEvent?.customMetadata).toEqual({requestId: 'abc-123'});
    });
  });

  describe('ADK-internal customMetadata', () => {
    const INTERNAL_KEY = `${INTERNAL_METADATA_PREFIX}stamp`;
    const runBody = {
      appName: 'testApp',
      userId: 'testUser',
      sessionId: 'sessionId',
      newMessage: {parts: [{text: 'Hello'}], role: 'user'},
    };

    beforeEach(async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
    });

    it('is hidden from session endpoints but kept in storage', async () => {
      const session = (await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      }))!;
      await sessionService.appendEvent({
        session,
        event: createEvent({
          author: 'user',
          customMetadata: {keep: 1, [RESTORED_EVENT_KEY]: true},
        }),
      });

      const fetched = await client.get<Session>(
        '/apps/testApp/users/testUser/sessions/sessionId',
      );
      const listed = await client.get<{sessions: Session[]}>(
        '/apps/testApp/users/testUser/sessions',
      );

      expect(fetched.data?.events[0].customMetadata).toEqual({keep: 1});
      const listedSession = listed.data?.sessions.find(
        (s) => s.id === 'sessionId',
      );
      // The in-memory service lists sessions without events; others may not.
      for (const event of listedSession?.events ?? []) {
        expect(event.customMetadata).toEqual({keep: 1});
      }
      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      expect(stored?.events[0].customMetadata).toEqual({
        keep: 1,
        [RESTORED_EVENT_KEY]: true,
      });
    });

    it.each(['/run', '/run_sse'])(
      'is hidden from events streamed by %s',
      async (endpoint) => {
        const spy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* () {
            yield createEvent({
              author: 'testAgent',
              content: {role: 'model', parts: [{text: 'reply'}]},
              customMetadata: {keep: 1, [INTERNAL_KEY]: 'x'},
            });
          });

        const response = await client.post<Event[]>(endpoint, runBody);

        const events =
          endpoint === '/run'
            ? response.data!
            : response
                .text!.split('\n')
                .filter((line) => line.startsWith('data: '))
                .map(
                  (line) => JSON.parse(line.slice('data: '.length)) as Event,
                );
        expect(events.map((e) => e.customMetadata)).toEqual([{keep: 1}]);
        spy.mockRestore();
      },
    );
  });

  describe('run_sse', () => {
    it('should return a stream of events', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.post('/run_sse', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [
            {
              text: 'Hello test agent!',
            },
          ],
          role: 'user',
        },
      });

      const rawEvent = response.text!.split('\n\n');
      // Last element is always empty.
      rawEvent.pop();

      const events = rawEvent.map(
        (eventText) => JSON.parse(eventText.split('data: ')[1]) as Event,
      );

      expect(response.status).toBe(200);
      expect(events.length).toBe(3);
      expect(events[0]!.content?.parts?.[0].text).toBe(
        "Hello user! I'm streaming you events now!",
      );
      expect(events[1]!.content?.parts?.[0].text).toBe('Event 1');
      expect(events[2]!.content?.parts?.[0].text).toBe('Event 2');
    });

    it('should update session state if stateDelta is provided', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        state: {foo: 'bar'},
      });

      const response = await client.post('/run_sse', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [
            {
              text: 'Hello test agent!',
            },
          ],
          role: 'user',
        },
        stateDelta: {baz: 'qux'},
      });

      expect(response.status).toBe(200);
      const session = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      expect(session?.state).toEqual({foo: 'bar', baz: 'qux'});
    });

    it('should return 404 if session not found', async () => {
      try {
        await client.post('/run_sse', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          newMessage: {
            parts: [{text: 'Hello'}],
            role: 'user',
          },
        });
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should return 500 if execution fails', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      agentLoader.getAgentFile = () => Promise.reject(new Error('Load failed'));

      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      try {
        await client.post('/run_sse', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          newMessage: {parts: [{text: 'Hello'}], role: 'user'},
        });
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(500);
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
      }
    });

    it('should pass abortSignal to Runner.runAsync in /run_sse', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post('/run_sse', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalled();
      const runAsyncParams = spy.mock.calls[0][0];
      expect(runAsyncParams.abortSignal).toBeDefined();
      expect(runAsyncParams.abortSignal).toBeInstanceOf(AbortSignal);

      spy.mockRestore();
    });

    it('forwards customMetadata from the request body to Runner.runAsync', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post('/run_sse', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: {
          parts: [{text: 'Hello test agent!'}],
          role: 'user',
        },
        streaming: true,
        customMetadata: {requestId: 'abc-123', tenant: 'acme'},
      });

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      const runAsyncParams = spy.mock.calls[0][0];
      expect(runAsyncParams.customMetadata).toEqual({
        requestId: 'abc-123',
        tenant: 'acme',
      });
      // The metadata travels beside runConfig, so streaming is unaffected.
      expect(runAsyncParams.runConfig?.streamingMode).toBe(StreamingMode.SSE);

      spy.mockRestore();
    });
  });

  describe('List Apps', () => {
    it('should return list of apps', async () => {
      const response = await client.get<string[]>('/list-apps');
      expect(response.status).toBe(200);
      expect(response.data).toEqual(['testApp']);
    });

    it('should return 500 if listAgents fails', async () => {
      const originalListAgents = agentLoader.listAgents;
      agentLoader.listAgents = () => Promise.reject(new Error('List failed'));

      try {
        await client.get('/list-apps');
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(500);
      } finally {
        agentLoader.listAgents = originalListAgents;
      }
    });
  });

  describe('Debug UI', () => {
    it('should redirect / and /dev-ui to /dev-ui/ when enabled', async () => {
      const browserDir = path.resolve(__dirname, '../../browser');
      const createdBrowserDir = !fs.existsSync(browserDir);
      const indexFile = path.join(browserDir, 'index.html');
      const createdIndexFile = !fs.existsSync(indexFile);
      if (createdBrowserDir) {
        fs.mkdirSync(browserDir, {recursive: true});
      }
      if (createdIndexFile) {
        fs.writeFileSync(indexFile, '<app-root></app-root>', 'utf-8');
      }

      const debugServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        serveDebugUI: true,
      });
      await debugServer.start();

      try {
        const rootRes = await fetch(`${debugServer.url}/`, {
          redirect: 'manual',
        });
        expect(rootRes.status).toBe(302);
        expect(rootRes.headers.get('location')).toBe('/dev-ui/');

        const devUiRes = await fetch(`${debugServer.url}/dev-ui`, {
          redirect: 'manual',
        });
        expect([301, 302]).toContain(devUiRes.status);
        expect(devUiRes.headers.get('location')).toBe('/dev-ui/');

        const devUiSlashRes = await fetch(`${debugServer.url}/dev-ui/`, {
          redirect: 'manual',
        });
        expect(devUiSlashRes.status).toBe(200);
      } finally {
        await debugServer.stop();
        if (createdBrowserDir) {
          fs.rmSync(browserDir, {recursive: true, force: true});
        } else if (createdIndexFile) {
          fs.rmSync(indexFile, {force: true});
        }
      }
    });
  });

  describe('Debug Trace', () => {
    it('should return trace by event id', async () => {
      (server as unknown as {traceDict: {[key: string]: unknown}}).traceDict[
        'event1'
      ] = {some: 'trace'};

      const response = await client.get<{some: string}>('/debug/trace/event1');
      expect(response.status).toBe(200);
      expect(response.data).toEqual({some: 'trace'});
    });

    it('should return 404 for missing trace', async () => {
      try {
        await client.get('/debug/trace/missing');
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should return session traces', async () => {
      const mockSpan = {
        name: 'call_llm',
        spanContext: () => ({traceId: 'trace1', spanId: 'span1'}),
        startTime: [1, 0],
        endTime: [2, 0],
        attributes: {'gcp.vertex.agent.session_id': 'session1'},
        parentSpanContext: undefined,
      } as unknown as ReadableSpan;

      (
        server as unknown as {
          memoryExporter: {
            export: (
              spans: ReadableSpan[],
              resultCallback: (result: {code: number}) => void,
            ) => void;
          };
        }
      ).memoryExporter.export([mockSpan], () => {});

      const response = await client.get<{name: string}[]>(
        '/debug/trace/session/session1',
      );

      expect(response.status).toBe(200);
      expect(response.data).toHaveLength(1);
      expect(response.data![0].name).toBe('call_llm');
    });

    // The dev UI asks for traces under `/dev/apps/<app>/`; the same store
    // answers, since a trace is keyed by event and session id alone.
    it('serves the same traces under the dev UI prefix', async () => {
      (server as unknown as {traceDict: {[key: string]: unknown}}).traceDict[
        'event2'
      ] = {some: 'prefixed trace'};
      const mockSpan = {
        name: 'call_llm',
        spanContext: () => ({traceId: 'trace2', spanId: 'span2'}),
        startTime: [1, 0],
        endTime: [2, 0],
        attributes: {'gcp.vertex.agent.session_id': 'session2'},
        parentSpanContext: undefined,
      } as unknown as ReadableSpan;
      (
        server as unknown as {
          memoryExporter: {
            export: (
              spans: ReadableSpan[],
              resultCallback: (result: {code: number}) => void,
            ) => void;
          };
        }
      ).memoryExporter.export([mockSpan], () => {});

      const event = await client.get<{some: string}>(
        '/dev/apps/testApp/debug/trace/event2',
      );
      const session = await client.get<{name: string}[]>(
        '/dev/apps/testApp/debug/trace/session/session2',
      );

      expect(event.status).toBe(200);
      expect(event.data).toEqual({some: 'prefixed trace'});
      expect(session.status).toBe(200);
      expect(session.data![0].name).toBe('call_llm');
    });

    it('serves traces for a workflow with no LLM span', async () => {
      const workflowSpan = {
        name: 'invoke_workflow wf',
        spanContext: () => ({traceId: 'trace3', spanId: 'span3'}),
        startTime: [1, 0],
        endTime: [2, 0],
        attributes: {'gen_ai.conversation.id': 'session3'},
        parentSpanContext: undefined,
      } as unknown as ReadableSpan;
      const nodeSpan = {
        name: 'execute_node wf.one',
        spanContext: () => ({traceId: 'trace3', spanId: 'span4'}),
        startTime: [1, 0],
        endTime: [2, 0],
        attributes: {'adk.node.path': 'wf.one'},
        parentSpanContext: {spanId: 'span3'},
      } as unknown as ReadableSpan;
      (
        server as unknown as {
          memoryExporter: {
            export: (
              spans: ReadableSpan[],
              resultCallback: (result: {code: number}) => void,
            ) => void;
          };
        }
      ).memoryExporter.export([workflowSpan, nodeSpan], () => {});

      const response = await client.get<{name: string}[]>(
        '/debug/trace/session/session3',
      );

      expect(response.status).toBe(200);
      expect(response.data!.map((s) => s.name)).toEqual([
        'invoke_workflow wf',
        'execute_node wf.one',
      ]);
    });
  });

  describe('Graph', () => {
    it('should return graph for function calls', async () => {
      const originalGetSession = sessionService.getSession;
      sessionService.getSession = async () =>
        createSession({
          id: 'fullSession',
          appName: 'testApp',
          userId: 'testUser',
          events: [
            createEvent({
              id: 'event1',
              author: 'model',
              content: {parts: [{functionCall: {name: 'foo', args: {}}}]},
              invocationId: 'inv-1',
            }),
          ],
        });

      try {
        const response = await client.get<{
          dotSrc: string;
        }>(
          '/apps/testApp/users/testUser/sessions/fullSession/events/event1/graph',
        );

        expect(response.status).toBe(200);
        expect(response.data!.dotSrc).toBeDefined();
        expect(response.data!.dotSrc).toContain('testAgent');
        expect(response.data!.dotSrc).toContain('foo');
      } finally {
        sessionService.getSession = originalGetSession;
      }
    });

    it('should highlight the workflow node that produced the event', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      const originalGetSession = sessionService.getSession;
      agentLoader.getAgentFile = (() =>
        Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load: () =>
            Promise.resolve(
              new Workflow({
                name: 'wf',
                edges: [
                  [
                    'START',
                    node(async () => 'a', {name: 'one'}),
                    node(async () => 'b', {name: 'two'}),
                  ],
                ],
              }),
            ),
          async [Symbol.asyncDispose](): Promise<void> {
            return;
          },
        })) as unknown as AgentLoader['getAgentFile'];
      sessionService.getSession = async () =>
        createSession({
          id: 'workflowSession',
          appName: 'testApp',
          userId: 'testUser',
          events: [
            createEvent({
              id: 'wfEvent1',
              author: 'one',
              invocationId: 'inv-1',
              nodeInfo: {path: 'wf.one'},
            }),
            createEvent({
              id: 'wfEvent2',
              author: 'two',
              invocationId: 'inv-1',
              nodeInfo: {path: 'wf.two'},
            }),
          ],
        });

      try {
        const response = await client.get<{dotSrc: string}>(
          '/apps/testApp/users/testUser/sessions/workflowSession/events/wfEvent2/graph',
        );

        expect(response.status).toBe(200);
        expect(response.data!.dotSrc).toContain('"wf.one" -> "wf.two"');
        expect(response.data!.dotSrc).toContain('#69CB87');
        expect(response.data!.dotSrc).toContain('#0F5223');
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
        sessionService.getSession = originalGetSession;
      }
    });

    it('should return 404 if session not found', async () => {
      try {
        await client.get(
          '/apps/testApp/users/testUser/sessions/missing/events/event1/graph',
        );
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    it('should return 404 if event not found', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionNoEvents',
      });
      try {
        await client.get(
          '/apps/testApp/users/testUser/sessions/sessionNoEvents/events/missing/graph',
        );
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });
  });

  describe('Structure graph', () => {
    /** Points the loader at `agent` for the rest of the test. */
    function loadInstead(agent: unknown, readme?: string) {
      agentLoader.getAgentFile = (() =>
        Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load: () => Promise.resolve(agent),
          readReadme: () => Promise.resolve(readme),
          async [Symbol.asyncDispose](): Promise<void> {
            return;
          },
        })) as unknown as AgentLoader['getAgentFile'];
    }

    /** A workflow nesting another workflow, to exercise per-level paths. */
    function nestedWorkflow() {
      const inner = new Workflow({
        name: 'inner',
        edges: [['START', node(async () => 'b', {name: 'inner_step'})]],
      });

      return new Workflow({
        name: 'outer',
        edges: [['START', node(async () => 'a', {name: 'outer_step'}), inner]],
      });
    }

    describe('build_graph', () => {
      it('serializes the agent tree, its tools and its sub-agents', async () => {
        const child = new LlmAgent({name: 'child', description: 'a child'});
        loadInstead(
          new LlmAgent({
            name: 'parent',
            tools: [
              new FunctionTool({
                name: 'lookup',
                description: 'lookup',
                execute: async () => 'ok',
              }),
            ],
            subAgents: [child],
          }),
        );

        const response = await client.get<{
          name: string;
          root_agent: {
            name: string;
            type: string;
            tools?: Array<{name: string}>;
            sub_agents?: Array<{name: string}>;
          };
        }>('/dev/apps/testApp/build_graph');

        expect(response.status).toBe(200);
        expect(response.data?.name).toBe('testApp');
        expect(response.data?.root_agent.name).toBe('parent');
        expect(response.data?.root_agent.type).toBe('agent');
        expect(response.data?.root_agent.tools).toEqual([
          {name: 'lookup', type: 'tool'},
        ]);
        expect(response.data?.root_agent.sub_agents).toEqual([
          expect.objectContaining({name: 'child', description: 'a child'}),
        ]);
      });

      it('includes the README.md the agent file resolves', async () => {
        loadInstead(
          new LlmAgent({name: 'documented'}),
          '# Sample\n\nWhat it shows.\n',
        );

        const response = await client.get<{readme?: string}>(
          '/dev/apps/testApp/build_graph',
        );

        expect(response.status).toBe(200);
        expect(response.data?.readme).toBe('# Sample\n\nWhat it shows.\n');
      });

      it('omits readme when the agent file resolves none', async () => {
        loadInstead(new LlmAgent({name: 'undocumented'}));

        const response = await client.get<{name: string; readme?: string}>(
          '/dev/apps/testApp/build_graph',
        );

        expect(response.status).toBe(200);
        expect(response.data?.name).toBe('testApp');
        expect(response.data?.readme).toBeUndefined();
      });

      // A workflow keeps its structure in its edges, so a serializer that only
      // walks `subAgents` reports an empty tree for it — the same trap the DOT
      // renderer hit before it learned to walk `edges`.
      it('serializes a workflow from its edges rather than its sub-agents', async () => {
        loadInstead(nestedWorkflow());

        const response = await client.get<{
          root_agent: {
            name: string;
            type: string;
            graph?: {
              nodes: Array<{name: string; type: string}>;
              edges: Array<{
                from_node: {name: string};
                to_node: {name: string};
              }>;
            };
          };
        }>('/dev/apps/testApp/build_graph');

        expect(response.status).toBe(200);
        const root = response.data!.root_agent;
        expect(root.type).toBe('workflow');
        expect(root.graph?.nodes.map((n) => n.name)).toEqual([
          '__START__',
          'outer_step',
          'inner',
        ]);
        expect(root.graph?.nodes.find((n) => n.name === 'inner')?.type).toBe(
          'workflow',
        );
        expect(
          root.graph?.edges.map((e) => [e.from_node.name, e.to_node.name]),
        ).toEqual([
          ['__START__', 'outer_step'],
          ['outer_step', 'inner'],
        ]);
      });

      it('returns 404 for an app that does not exist', async () => {
        await expect(
          client.get('/dev/apps/nope/build_graph'),
        ).rejects.toMatchObject({response: {status: 404}});
      });
    });

    describe('build_graph_image', () => {
      it('returns the DOT for the app, keyed by level and at the top level', async () => {
        const response = await client.get<
          Record<string, unknown> & {dotSrc?: string}
        >('/dev/apps/testApp/build_graph_image');

        expect(response.status).toBe(200);
        // The UI preloads every level from the map, but reads `dotSrc` on the
        // single-level fetch it falls back to, so both have to be present.
        expect(response.data?.dotSrc).toContain('digraph');
        expect(response.data?.['']).toEqual({
          dotSrc: expect.stringContaining('testAgent'),
        });
      });

      // The click handler matches a node's `<title>` against a bare child name,
      // so a qualified `parent.child` id would render but never be clickable.
      it('names nodes so the UI can match them to a child', async () => {
        loadInstead(nestedWorkflow());

        const response = await client.get<{dotSrc: string}>(
          '/dev/apps/testApp/build_graph_image',
        );

        expect(response.data?.dotSrc).toContain('"outer_step"');
        expect(response.data?.dotSrc).toContain('"inner"');
        expect(response.data?.dotSrc).not.toContain('"outer.outer_step"');
      });

      it('returns one entry per nested workflow, keyed by its path', async () => {
        loadInstead(nestedWorkflow());

        const response = await client.get<Record<string, {dotSrc: string}>>(
          '/dev/apps/testApp/build_graph_image',
        );

        expect(Object.keys(response.data!).sort()).toEqual([
          '',
          'dotSrc',
          'inner',
        ]);
        expect(response.data!['inner'].dotSrc).toContain('inner_step');
        expect(response.data!['inner'].dotSrc).not.toContain('outer_step');
      });

      it('returns just the requested level for a node path', async () => {
        loadInstead(nestedWorkflow());

        const response = await client.get<
          Record<string, unknown> & {dotSrc?: string}
        >('/dev/apps/testApp/build_graph_image?node=inner');

        expect(Object.keys(response.data!).sort()).toEqual(['dotSrc', 'inner']);
        expect(response.data?.dotSrc).toContain('inner_step');
      });

      it('draws each theme with its own palette', async () => {
        const light = await client.get<{dotSrc: string}>(
          '/dev/apps/testApp/build_graph_image?dark_mode=false',
        );
        const dark = await client.get<{dotSrc: string}>(
          '/dev/apps/testApp/build_graph_image?dark_mode=true',
        );

        expect(light.data?.dotSrc).toContain('bgcolor = "#F8FAFC"');
        expect(dark.data?.dotSrc).toContain('bgcolor = "#0F172A"');
      });

      // A dynamic workflow builds its nodes as it runs, so it has no static
      // graph to expand. It still has to draw as something.
      it('draws a dynamic workflow as a single node', async () => {
        loadInstead(
          new Workflow({
            name: 'dynamic_flow',
            dynamicEntry: async () => 'done',
          }),
        );

        const response = await client.get<{dotSrc: string}>(
          '/dev/apps/testApp/build_graph_image',
        );

        expect(response.status).toBe(200);
        expect(response.data?.dotSrc).toContain('"dynamic_flow"');
      });

      it('returns 404 for an app that does not exist', async () => {
        await expect(
          client.get('/dev/apps/nope/build_graph_image'),
        ).rejects.toMatchObject({response: {status: 404}});
      });

      it('returns 404 for a node path that resolves to nothing', async () => {
        await expect(
          client.get('/dev/apps/testApp/build_graph_image?node=ghost'),
        ).rejects.toMatchObject({response: {status: 404}});
      });
    });
  });

  describe('A2A', () => {
    const A2A_TOKEN = 'test-a2a-token';
    let a2aServer: AdkApiServer | undefined;

    const startA2aServer = async (a2aAuthToken?: string) => {
      a2aServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        a2a: true,
        a2aAuthToken,
      });
      await a2aServer.start();
      return a2aServer.url;
    };

    beforeEach(() => {
      vi.stubEnv(A2A_AUTH_TOKEN_ENV_VAR, undefined);
      // The SDK logs the rejection thrown by the authenticator; keep it out of
      // the test output.
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(async () => {
      await a2aServer?.stop();
      a2aServer = undefined;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('should return 404 for A2A endpoints when disabled', async () => {
      try {
        await client.get(`/a2a/testApp/${AGENT_CARD_PATH}`);
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(404);
      }
    });

    // The agent card route is mounted without a user builder, so it stays
    // readable whether or not the rest of the surface is authenticated.
    it.each([undefined, A2A_TOKEN])(
      'should serve the agent card publicly (auth token: %s)',
      async (a2aAuthToken) => {
        const a2aClient = new HttpClient(await startA2aServer(a2aAuthToken));

        const response = await a2aClient.get<AgentCard>(
          `/a2a/testApp/${AGENT_CARD_PATH}`,
        );

        expect(response.status).toBe(200);
        expect(response.data?.name).toBe('testAgent');
        expect(response.data?.url).toBe(
          `${a2aServer!.url}/a2a/testApp/jsonrpc`,
        );
      },
    );

    it('should run the agent for a call carrying the configured token', async () => {
      const url = await startA2aServer(A2A_TOKEN);

      const response = await sendA2aMessage(url, `Bearer ${A2A_TOKEN}`);

      expect(response.status).toBe(200);
      expect(response.body.error).toBeUndefined();
      expect(response.body.result).toBeDefined();
    });

    it('should reject a call with a missing or wrong token', async () => {
      const url = await startA2aServer(A2A_TOKEN);

      for (const authorization of [undefined, 'Bearer wrong-token']) {
        const response = await sendA2aMessage(url, authorization);

        // The SDK picks the status; all that matters is that the agent was
        // not reached.
        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(response.body.result).toBeUndefined();
        expect(response.body.error).toBeDefined();
      }
    });

    it(`should honour the ${A2A_AUTH_TOKEN_ENV_VAR} environment variable`, async () => {
      vi.stubEnv(A2A_AUTH_TOKEN_ENV_VAR, A2A_TOKEN);
      const url = await startA2aServer();

      expect((await sendA2aMessage(url)).status).toBeGreaterThanOrEqual(400);
      expect((await sendA2aMessage(url, `Bearer ${A2A_TOKEN}`)).status).toBe(
        200,
      );
    });

    it('should prefer the explicit token over the environment variable', async () => {
      vi.stubEnv(A2A_AUTH_TOKEN_ENV_VAR, 'env-token');
      const url = await startA2aServer(A2A_TOKEN);

      expect(
        (await sendA2aMessage(url, 'Bearer env-token')).status,
      ).toBeGreaterThanOrEqual(400);
      expect((await sendA2aMessage(url, `Bearer ${A2A_TOKEN}`)).status).toBe(
        200,
      );
    });

    it('should serve an unauthenticated surface when no token is configured', async () => {
      const url = await startA2aServer();

      const response = await sendA2aMessage(url);

      expect(response.status).toBe(200);
      expect(response.body.result).toBeDefined();
    });
  });

  describe('Reasoning Engine', () => {
    it('should return 200 OK on health endpoints when debug UI is disabled', async () => {
      const healthResponse = await client.get<string>('/health');
      expect(healthResponse.status).toBe(200);
      expect(healthResponse.text).toBe('OK');

      const rootResponse = await client.get<string>('/');
      expect(rootResponse.status).toBe(200);
      expect(rootResponse.text).toBe('OK');
    });

    it('should query the agent using reasoning_engine route with valid JSON', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const response = await client.post<{output: Event[]}>(
        '/api/reasoning_engine',
        {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
            newMessage: {
              parts: [{text: 'Hello'}],
              role: 'user',
            },
          },
        },
      );

      expect(response.status).toBe(200);
      expect(response.data?.output).toBeDefined();
      expect(response.data?.output.length).toBe(3);
      expect(response.data?.output[0].content?.parts?.[0].text).toBe(
        "Hello user! I'm streaming you events now!",
      );
    });

    it('forwards customMetadata from the reasoning engine input to Runner.runAsync', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const spy = vi.spyOn(Runner.prototype, 'runAsync');

      const response = await client.post<{output: Event[]}>(
        '/api/reasoning_engine',
        {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
            newMessage: {
              parts: [{text: 'Hello'}],
              role: 'user',
            },
            customMetadata: {requestId: 'abc-123'},
          },
        },
      );

      expect(response.status).toBe(200);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].customMetadata).toEqual({
        requestId: 'abc-123',
      });

      spy.mockRestore();
    });

    it('should auto-create session if not exists on reasoning_engine query', async () => {
      const response = await client.post<{output: Event[]}>(
        '/api/reasoning_engine',
        {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'newSessionId',
            newMessage: {
              parts: [{text: 'Hello'}],
              role: 'user',
            },
          },
        },
      );

      expect(response.status).toBe(200);
      expect(response.data?.output).toBeDefined();

      const session = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'newSessionId',
      });
      expect(session).toBeDefined();
    });

    it('should support raw body query and parse headers workaround', async () => {
      const url = `${server.url}/api/reasoning_engine`;
      const payload = {
        input: {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'rawSessionId',
          newMessage: {
            parts: [{text: 'Hello'}],
            role: 'user',
          },
        },
      };

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json,application/json',
        },
        body: JSON.stringify(payload),
      });

      expect(res.status).toBe(200);
      const data = (await res.json()) as {output: Event[]};
      expect(data.output).toBeDefined();
      expect(data.output[0].content?.parts?.[0].text).toBe(
        "Hello user! I'm streaming you events now!",
      );
    });

    it('should return 400 if appName is missing', async () => {
      try {
        await client.post('/api/reasoning_engine', {
          input: {
            userId: 'testUser',
            sessionId: 'sessionId',
          },
        });
        expect.fail('Should fail with 400');
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(400);
        expect((e as {message: string}).message).toContain(
          'appName is required',
        );
      }
    });

    it('should return 500 if execution fails', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      agentLoader.getAgentFile = () => Promise.reject(new Error('Load failed'));

      try {
        await client.post('/api/reasoning_engine', {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
          },
        });
        expect.fail('Should fail with 500');
      } catch (e: unknown) {
        expect((e as {response: {status: number}}).response.status).toBe(500);
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
      }
    });

    it('returns 400 when a raw request body is not valid JSON', async () => {
      const res = await fetch(`${server.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json,application/json'},
        body: '{not valid json',
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({
        error: 'Request body is not valid JSON.',
      });
    });

    it('returns 413 when a raw request body is larger than the limit', async () => {
      const res = await fetch(`${server.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json,application/json'},
        body: 'a'.repeat(50 * 1024 * 1024 + 1),
      });

      expect(res.status).toBe(413);
    });

    it('returns 400 and does not log sensitive payload when raw body is malformed JSON', async () => {
      const sentinel = 'secret-malformed-sentinel';
      const loggedMessages: string[] = [];
      const recordArgs = (...args: unknown[]) => {
        loggedMessages.push(args.map(String).join(' '));
      };
      const spies = [
        vi.spyOn(AdkLogger.prototype, 'debug').mockImplementation(recordArgs),
        vi.spyOn(AdkLogger.prototype, 'info').mockImplementation(recordArgs),
        vi.spyOn(AdkLogger.prototype, 'warn').mockImplementation(recordArgs),
        vi.spyOn(AdkLogger.prototype, 'error').mockImplementation(recordArgs),
        vi
          .spyOn(AdkLogger.prototype, 'log')
          .mockImplementation((_level, ...args) => {
            recordArgs(...args);
          }),
      ];

      try {
        const res = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json,application/json'},
          body: `{"input": "${sentinel}"`,
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Request body is not valid JSON.',
        });
        const allLogs = loggedMessages.join('\n');
        expect(allLogs).toContain('Failed to parse raw body as JSON');
        expect(allLogs).not.toContain(sentinel);
      } finally {
        for (const spy of spies) {
          spy.mockRestore();
        }
      }
    });

    it.each(['null', '[]', '"string"', '123'])(
      'returns 400 when a raw request body is non-object JSON value %s',
      async (rawBody) => {
        const res = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json,application/json'},
          body: rawBody,
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Request body is not valid JSON.',
        });
      },
    );

    it.each([
      {name: 'already-parsed JSON body', contentType: 'application/json'},
      {
        name: 'raw request stream body',
        contentType: 'application/json,application/json',
      },
    ])(
      'does not log request headers or body for $name',
      async ({contentType}) => {
        const authSentinel = 'secret-bearer-token-sentinel';
        const cookieSentinel = 'secret-cookie-value-sentinel';
        const bodySentinel = 'secret-user-message-sentinel';
        const loggedMessages: string[] = [];
        const recordArgs = (...args: unknown[]) => {
          loggedMessages.push(args.map(String).join(' '));
        };
        const spies = [
          vi.spyOn(AdkLogger.prototype, 'debug').mockImplementation(recordArgs),
          vi.spyOn(AdkLogger.prototype, 'info').mockImplementation(recordArgs),
          vi.spyOn(AdkLogger.prototype, 'warn').mockImplementation(recordArgs),
          vi.spyOn(AdkLogger.prototype, 'error').mockImplementation(recordArgs),
          vi
            .spyOn(AdkLogger.prototype, 'log')
            .mockImplementation((_level, ...args) => {
              recordArgs(...args);
            }),
        ];

        try {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {
              'Content-Type': contentType,
              Authorization: `Bearer ${authSentinel}`,
              Cookie: `session=${cookieSentinel}`,
            },
            body: JSON.stringify({
              input: {
                appName: 'testApp',
                userId: 'testUser',
                sessionId: 'sentinelSession',
                newMessage: {
                  parts: [{text: bodySentinel}],
                  role: 'user',
                },
              },
            }),
          });

          expect(res.status).toBe(200);
          expect(loggedMessages).toContain('POST /api/reasoning_engine');
          const allLogs = loggedMessages.join('\n');
          expect(allLogs).not.toContain(authSentinel);
          expect(allLogs).not.toContain(cookieSentinel);
          expect(allLogs).not.toContain(bodySentinel);
        } finally {
          for (const spy of spies) {
            spy.mockRestore();
          }
        }
      },
    );

    describe('Agent Engine class methods', () => {
      it.each(['async_create_session', 'create_session'])(
        'creates a session for %s without appName or running the agent',
        async (classMethod) => {
          const spy = vi.spyOn(Runner.prototype, 'runAsync');
          try {
            const response = await client.post<{output: Session}>(
              '/api/reasoning_engine',
              {class_method: classMethod, input: {user_id: 'u1'}},
            );

            expect(response.status).toBe(200);
            expect(response.data?.output.id).toBeTruthy();
            expect(response.data?.output.appName).toBe('testApp');
            expect(response.data?.output.userId).toBe('u1');
            expect(spy).not.toHaveBeenCalled();

            const stored = await sessionService.getSession({
              appName: 'testApp',
              userId: 'u1',
              sessionId: response.data?.output.id ?? '',
            });
            expect(stored).toBeDefined();
          } finally {
            spy.mockRestore();
          }
        },
      );

      it('creates a session with the requested id and state', async () => {
        const response = await client.post<{output: Session}>(
          '/api/reasoning_engine',
          {
            classMethod: 'async_create_session',
            input: {user_id: 'u1', session_id: 's1', state: {count: 1}},
          },
        );

        expect(response.data?.output.id).toBe('s1');
        expect(response.data?.output.state).toEqual({count: 1});
      });

      it('gets a session with async_get_session', async () => {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 's1',
        });

        const response = await client.post<{output: Session}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_get_session',
            input: {user_id: 'u1', session_id: 's1'},
          },
        );

        expect(response.status).toBe(200);
        expect(response.data?.output.id).toBe('s1');
        expect(response.data?.output.userId).toBe('u1');
      });

      it('returns 400 for async_get_session without session_id', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_get_session',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe(
            'session_id is required',
          );
        }
      });

      it('returns 404 for async_get_session with an unknown session', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_get_session',
            input: {user_id: 'u1', session_id: 'missing'},
          });
          expect.fail('Should fail with 404');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(404);
          expect((e as {message: string}).message).toBe(
            'Session not found: missing',
          );
        }
      });

      it('lists sessions with async_list_sessions and hides eval sessions', async () => {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 's1',
        });
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: `${EVAL_SESSION_ID_PREFIX}hidden`,
        });

        const response = await client.post<{output: {sessions: Session[]}}>(
          '/api/reasoning_engine',
          {class_method: 'async_list_sessions', input: {user_id: 'u1'}},
        );

        expect(response.status).toBe(200);
        expect(response.data?.output.sessions.map((s) => s.id)).toEqual(['s1']);
      });

      it('deletes a session with async_delete_session', async () => {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 's1',
        });

        const response = await client.post<{output: null}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_delete_session',
            input: {user_id: 'u1', session_id: 's1'},
          },
        );

        expect(response.status).toBe(200);
        expect(response.data).toEqual({output: null});
        expect(
          await sessionService.getSession({
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
          }),
        ).toBeUndefined();
      });

      it('returns 400 for async_delete_session without session_id', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_delete_session',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
        }
      });

      it('runs a query with snake_case fields and a string message', async () => {
        const spy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          const response = await client.post<{output: Event[]}>(
            '/api/reasoning_engine',
            {
              class_method: 'query',
              input: {user_id: 'u1', session_id: 's1', message: 'Hello'},
            },
          );

          expect(response.status).toBe(200);
          expect(response.data?.output[0].content?.parts?.[0].text).toBe(
            "Hello user! I'm streaming you events now!",
          );
          expect(spy).toHaveBeenCalledTimes(1);
          expect(spy.mock.calls[0][0]).toMatchObject({
            userId: 'u1',
            sessionId: 's1',
            newMessage: {role: 'user', parts: [{text: 'Hello'}]},
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('runs a query with only a message and no class_method or appName', async () => {
        const response = await client.post<{output: Event[]}>(
          '/api/reasoning_engine',
          {input: {user_id: 'u1', message: 'Hello'}},
        );

        expect(response.status).toBe(200);
        expect(response.data?.output.length).toBe(3);
      });

      it('passes a snake_case run_config to the runner in camelCase', async () => {
        const spy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_stream_query',
            input: {
              user_id: 'u1',
              message: 'Hello',
              run_config: {
                max_llm_calls: 5,
                speech_config: {language_code: 'en-US'},
                a2a_metadata: {kept_key: 1},
              },
              state_delta: {some_key: 1},
            },
          });

          expect(spy.mock.calls[0][0].runConfig).toEqual({
            maxLlmCalls: 5,
            speechConfig: {languageCode: 'en-US'},
            a2aMetadata: {kept_key: 1},
          });
          expect(spy.mock.calls[0][0].stateDelta).toEqual({some_key: 1});
        } finally {
          spy.mockRestore();
        }
      });

      it('does not pass operator-only run_config fields to the runner', async () => {
        const spy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_stream_query',
            input: {
              user_id: 'u1',
              message: 'Hello',
              run_config: {
                remote_delivered: true,
                allow_remote_tool_confirmation: true,
                plain_text_tool_confirmation: true,
                telemetry: {capture_message_content: true},
                max_llm_calls: 0,
                streaming_mode: 'sse',
              },
            },
          });

          expect(spy.mock.calls[0][0].runConfig).toEqual({
            streamingMode: 'sse',
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('passes a snake_case custom_metadata to the runner', async () => {
        const spy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'query',
            input: {
              user_id: 'u1',
              message: 'Hello',
              custom_metadata: {trace_tag: 'abc'},
            },
          });

          expect(spy.mock.calls[0][0].customMetadata).toEqual({
            trace_tag: 'abc',
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('sets the user role on a Content message that has no role', async () => {
        const spy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'query',
            input: {user_id: 'u1', message: {parts: [{text: 'Hello'}]}},
          });

          expect(spy.mock.calls[0][0].newMessage).toEqual({
            role: 'user',
            parts: [{text: 'Hello'}],
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('still requires appName when several apps are loaded', async () => {
        agentLoader.listAgents = () => Promise.resolve(['appA', 'appB']);
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_create_session',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe(
            'appName is required in input',
          );
        }
      });

      it('returns 400 for an unsupported class_method', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'bogus',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe(
            'Unsupported class_method: bogus',
          );
        }
      });

      it('forwards ttl and expire_time separately on async_create_session', async () => {
        const spy = vi.spyOn(sessionService, 'createSession');
        try {
          const ttlResponse = await client.post<{output: Session}>(
            '/api/reasoning_engine',
            {
              class_method: 'async_create_session',
              input: {
                user_id: 'u1',
                session_id: 's-ttl',
                ttl: '3600s',
              },
            },
          );

          expect(ttlResponse.status).toBe(200);
          expect(spy).toHaveBeenCalledWith({
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's-ttl',
            state: {},
            ttl: '3600s',
          });

          const expireResponse = await client.post<{output: Session}>(
            '/api/reasoning_engine',
            {
              class_method: 'async_create_session',
              input: {
                user_id: 'u1',
                session_id: 's-expire',
                expire_time: '2030-01-01T00:00:00Z',
              },
            },
          );

          expect(expireResponse.status).toBe(200);
          expect(spy).toHaveBeenCalledWith({
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's-expire',
            state: {},
            expireTime: '2030-01-01T00:00:00Z',
          });
        } finally {
          spy.mockRestore();
        }
      });

      it('returns 400 when both ttl and expire_time are passed on async_create_session', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_create_session',
            input: {
              user_id: 'u1',
              session_id: 's-both',
              ttl: '3600s',
              expire_time: '2030-01-01T00:00:00Z',
            },
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe(
            "Cannot specify both 'ttl' and 'expire_time' simultaneously.",
          );
        }
      });

      it('adds a session to memory and searches memory via async_add_session_to_memory and async_search_memory', async () => {
        const addRes = await client.post<{output: null}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_add_session_to_memory',
            input: {
              session: {
                id: 's-mem-1',
                app_name: 'testApp',
                user_id: 'u1',
                state: {},
                events: [
                  {
                    id: 'e1',
                    invocation_id: 'inv1',
                    author: 'user',
                    timestamp: 1700000000000,
                    content: {
                      role: 'user',
                      parts: [{text: 'My favorite planet is Saturn'}],
                    },
                  },
                ],
              },
            },
          },
        );
        expect(addRes.status).toBe(200);
        expect(addRes.data).toEqual({output: null});

        const searchRes = await client.post<{
          output: {memories: Array<{content: {parts: Array<{text: string}>}}>};
        }>('/api/reasoning_engine', {
          class_method: 'async_search_memory',
          input: {user_id: 'u1', query: 'Saturn'},
        });
        expect(searchRes.status).toBe(200);
        expect(searchRes.data?.output.memories.length).toBe(1);
        expect(
          searchRes.data?.output.memories[0].content.parts[0].text,
        ).toContain('Saturn');
      });

      it('loads stored session events when async_add_session_to_memory receives a session without events', async () => {
        const created = await sessionService.createSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 's-stored',
        });
        await sessionService.appendEvent({
          session: created,
          event: createEvent({
            author: 'user',
            content: {
              role: 'user',
              parts: [{text: 'Stored session memory keyword Neptune'}],
            },
          }),
        });

        const addRes = await client.post<{output: null}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_add_session_to_memory',
            input: {session: {id: 's-stored', user_id: 'u1', events: []}},
          },
        );
        expect(addRes.status).toBe(200);

        const searchRes = await client.post<{
          output: {memories: Array<{content: {parts: Array<{text: string}>}}>};
        }>('/api/reasoning_engine', {
          class_method: 'async_search_memory',
          input: {user_id: 'u1', query: 'Neptune'},
        });
        expect(searchRes.status).toBe(200);
        expect(searchRes.data?.output.memories.length).toBe(1);
      });

      it('returns 400 when session or query is missing on memory class methods', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_add_session_to_memory',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe('session is required');
        }

        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_search_memory',
            input: {user_id: 'u1'},
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe('query is required');
        }
      });

      it('supports all 7 artifact class methods on /api/reasoning_engine', async () => {
        const saveRes0 = await client.post<{output: number}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_save_artifact',
            input: {
              user_id: 'u1',
              session_id: 's-art',
              filename: 'doc.txt',
              artifact: {text: 'version zero'},
              custom_metadata: {tag: 'v0'},
            },
          },
        );
        expect(saveRes0.status).toBe(200);
        expect(saveRes0.data).toEqual({output: 0});

        const saveRes1 = await client.post<{output: number}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_save_artifact',
            input: {
              user_id: 'u1',
              session_id: 's-art',
              filename: 'doc.txt',
              artifact: {
                inline_data: {
                  mime_type: 'text/plain',
                  data: Buffer.from('version one').toString('base64'),
                },
              },
              custom_metadata: {tag: 'v1'},
            },
          },
        );
        expect(saveRes1.status).toBe(200);
        expect(saveRes1.data).toEqual({output: 1});

        const loadLatest = await client.post<{
          output: {inlineData?: {mimeType: string; data: string}};
        }>('/api/reasoning_engine', {
          class_method: 'async_load_artifact',
          input: {user_id: 'u1', session_id: 's-art', filename: 'doc.txt'},
        });
        expect(loadLatest.status).toBe(200);
        expect(loadLatest.data?.output.inlineData?.mimeType).toBe('text/plain');

        const loadV0 = await client.post<{output: {text?: string}}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_load_artifact',
            input: {
              user_id: 'u1',
              session_id: 's-art',
              filename: 'doc.txt',
              version: 0,
            },
          },
        );
        expect(loadV0.status).toBe(200);
        expect(loadV0.data).toEqual({output: {text: 'version zero'}});

        const listKeys = await client.post<{output: string[]}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_list_artifact_keys',
            input: {user_id: 'u1', session_id: 's-art'},
          },
        );
        expect(listKeys.status).toBe(200);
        expect(listKeys.data).toEqual({output: ['doc.txt']});

        const listVersions = await client.post<{output: number[]}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_list_versions',
            input: {user_id: 'u1', session_id: 's-art', filename: 'doc.txt'},
          },
        );
        expect(listVersions.status).toBe(200);
        expect(listVersions.data).toEqual({output: [0, 1]});

        const listArtifactVersions = await client.post<{
          output: Array<{
            version: number;
            customMetadata?: Record<string, unknown>;
          }>;
        }>('/api/reasoning_engine', {
          class_method: 'async_list_artifact_versions',
          input: {user_id: 'u1', session_id: 's-art', filename: 'doc.txt'},
        });
        expect(listArtifactVersions.status).toBe(200);
        expect(listArtifactVersions.data?.output.map((v) => v.version)).toEqual(
          [0, 1],
        );
        expect(listArtifactVersions.data?.output[0].customMetadata).toEqual({
          tag: 'v0',
        });

        const getArtifactVersion = await client.post<{
          output: {version: number; customMetadata?: Record<string, unknown>};
        }>('/api/reasoning_engine', {
          class_method: 'async_get_artifact_version',
          input: {
            user_id: 'u1',
            session_id: 's-art',
            filename: 'doc.txt',
            version: 0,
          },
        });
        expect(getArtifactVersion.status).toBe(200);
        expect(getArtifactVersion.data?.output.version).toBe(0);
        expect(getArtifactVersion.data?.output.customMetadata).toEqual({
          tag: 'v0',
        });

        const deleteRes = await client.post<{output: null}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_delete_artifact',
            input: {user_id: 'u1', session_id: 's-art', filename: 'doc.txt'},
          },
        );
        expect(deleteRes.status).toBe(200);
        expect(deleteRes.data).toEqual({output: null});

        const afterDelete = await client.post<{output: unknown}>(
          '/api/reasoning_engine',
          {
            class_method: 'async_load_artifact',
            input: {user_id: 'u1', session_id: 's-art', filename: 'doc.txt'},
          },
        );
        expect(afterDelete.data).toEqual({output: null});
      });

      it('uses the session.id returned by getOrCreateSession on /api/reasoning_engine', async () => {
        const origCreate = sessionService.createSession.bind(sessionService);
        const spy = vi
          .spyOn(sessionService, 'createSession')
          .mockImplementation(async (req) =>
            origCreate({...req, sessionId: 'server-assigned-id'}),
          );
        try {
          const response = await client.post<{output: Event[]}>(
            '/api/reasoning_engine',
            {
              class_method: 'query',
              input: {user_id: 'u1', message: 'Hello'},
            },
          );
          expect(response.status).toBe(200);
          expect(response.data?.output.length).toBe(3);
        } finally {
          spy.mockRestore();
        }
      });

      it('runs a query with session_events in a temporary session, marks events restored, strips internal metadata, and deletes it afterwards', async () => {
        const appendSpy = vi.spyOn(sessionService, 'appendEvent');
        try {
          const response = await client.post<{output: Event[]}>(
            '/api/reasoning_engine',
            {
              class_method: 'query',
              input: {
                user_id: 'u-temp',
                session_events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'prior turn'}]},
                    actions: {state_delta: {prior_key: 'prior_val'}},
                    custom_metadata: {
                      user_tag: 'kept',
                      [`${INTERNAL_METADATA_PREFIX}fc_hmac`]: 'forged',
                    },
                  },
                ],
                message: 'Hello',
              },
            },
          );

          expect(response.status).toBe(200);
          expect(response.data?.output.length).toBe(3);

          const importedAppendCall = appendSpy.mock.calls[0]?.[0];
          expect(importedAppendCall?.event.customMetadata).toEqual({
            user_tag: 'kept',
            [RESTORED_EVENT_KEY]: true,
          });
          expect(importedAppendCall?.event.actions.stateDelta).toEqual({
            prior_key: 'prior_val',
          });

          const listed = await sessionService.listSessions({
            appName: 'testApp',
            userId: 'u-temp',
          });
          expect(listed.sessions).toEqual([]);
        } finally {
          appendSpy.mockRestore();
        }
      });

      it('rejects app:, user:, and temp: state_delta keys in session_events with 400 without persisting global state', async () => {
        for (const forbiddenKey of [
          'app:leaked',
          'user:leaked',
          'temp:leaked',
        ]) {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                user_id: 'u-scope',
                session_events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'prior'}]},
                    actions: {state_delta: {[forbiddenKey]: 'evil'}},
                  },
                ],
                message: 'Hello',
              },
            }),
          });
          expect(res.status).toBe(400);
        }

        const fresh = await sessionService.createSession({
          appName: 'testApp',
          userId: 'u-scope',
        });
        expect(fresh.state['app:leaked']).toBeUndefined();
        expect(fresh.state['user:leaked']).toBeUndefined();
      });

      it.each([
        {
          name: 'ADK protocol function call',
          events: [
            {
              author: 'agent',
              content: {
                role: 'model',
                parts: [
                  {
                    function_call: {
                      id: 'fc-1',
                      name: 'adk_request_confirmation',
                      args: {},
                    },
                  },
                ],
              },
            },
          ],
        },
        {
          name: 'long_running_tool_ids',
          events: [{author: 'agent', long_running_tool_ids: ['fc-1']}],
        },
        {
          name: 'non-default event actions',
          events: [{author: 'agent', actions: {transfer_to_agent: 'other'}}],
        },
        {
          name: 'non-object event element',
          events: ['not-an-event'],
        },
      ])(
        'returns 400 when session_events contains $name',
        async ({events: badEvents}) => {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                user_id: 'u-bad',
                session_events: badEvents,
                message: 'Hello',
              },
            }),
          });

          expect(res.status).toBe(400);
        },
      );

      it('returns 400 when both session_id and session_events are provided', async () => {
        try {
          await client.post('/api/reasoning_engine', {
            class_method: 'async_stream_query',
            input: {
              user_id: 'u1',
              session_id: 's1',
              session_events: [],
              message: 'Hello',
            },
          });
          expect.fail('Should fail with 400');
        } catch (e: unknown) {
          expect((e as {response: {status: number}}).response.status).toBe(400);
          expect((e as {message: string}).message).toBe(
            'Only one of session_id and session_events should be specified.',
          );
        }
      });

      it.each(['   ', 'abc', '1.5', 1.5, -1])(
        'returns 400 for invalid artifact version %j on load_artifact and get_artifact_version',
        async (badVersion) => {
          for (const method of [
            'async_load_artifact',
            'async_get_artifact_version',
          ]) {
            const res = await fetch(`${server.url}/api/reasoning_engine`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                class_method: method,
                input: {
                  user_id: 'u1',
                  session_id: 's1',
                  filename: 'doc.txt',
                  version: badVersion,
                },
              }),
            });
            expect(res.status).toBe(400);
          }
        },
      );

      it.each([{}, '', {text: ''}, 123, []])(
        'returns 400 for invalid artifact payload %j on async_save_artifact',
        async (badArtifact) => {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'async_save_artifact',
              input: {
                user_id: 'u1',
                session_id: 's1',
                filename: 'doc.txt',
                artifact: badArtifact,
              },
            }),
          });
          expect(res.status).toBe(400);
        },
      );

      it.each([
        {
          name: 'non-object state',
          body: {
            class_method: 'async_create_session',
            input: {user_id: 'u1', state: 'bad'},
          },
        },
        {
          name: 'non-object state_delta',
          body: {
            class_method: 'query',
            input: {user_id: 'u1', message: 'hi', state_delta: ['bad']},
          },
        },
        {
          name: 'non-object custom_metadata',
          body: {
            class_method: 'query',
            input: {user_id: 'u1', message: 'hi', custom_metadata: 42},
          },
        },
        {
          name: 'non-object run_config',
          body: {
            class_method: 'query',
            input: {user_id: 'u1', message: 'hi', run_config: 'bad'},
          },
        },
        {
          name: 'non-object authorizations',
          body: {
            class_method: 'query',
            input: {user_id: 'u1', message: 'hi', authorizations: 'bad'},
          },
        },
        {
          name: 'non-object session even when session_id is present',
          body: {
            class_method: 'async_add_session_to_memory',
            input: {user_id: 'u1', session_id: 's1', session: 'bad'},
          },
        },
        {
          name: 'non-array session.events in async_add_session_to_memory',
          body: {
            class_method: 'async_add_session_to_memory',
            input: {user_id: 'u1', session: {id: 's1', events: 'bad'}},
          },
        },
        {
          name: 'non-object event in session.events in async_add_session_to_memory',
          body: {
            class_method: 'async_add_session_to_memory',
            input: {user_id: 'u1', session: {id: 's1', events: ['bad']}},
          },
        },
      ])('returns 400 for $name', async ({body}) => {
        const res = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(body),
        });
        expect(res.status).toBe(400);
      });

      it('does not fail when scratch session cleanup throws after /api/reasoning_engine sends response', async () => {
        const deleteSpy = vi
          .spyOn(sessionService, 'deleteSession')
          .mockRejectedValueOnce(new Error('delete failed'));
        try {
          const response = await client.post<{output: Event[]}>(
            '/api/reasoning_engine',
            {
              class_method: 'query',
              input: {
                user_id: 'u-cleanup-ok',
                session_events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'hi'}]},
                  },
                ],
                message: 'Hello',
              },
            },
          );
          expect(response.status).toBe(200);
          expect(response.data?.output.length).toBe(3);
          expect(deleteSpy).toHaveBeenCalledTimes(1);
        } finally {
          deleteSpy.mockRestore();
        }
      });

      it('preserves the original run error when scratch session cleanup also throws', async () => {
        const runSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          // eslint-disable-next-line require-yield
          .mockImplementation(async function* () {
            throw new Error('original run boom');
          });
        const deleteSpy = vi
          .spyOn(sessionService, 'deleteSession')
          .mockRejectedValueOnce(new Error('cleanup boom'));
        try {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                user_id: 'u-cleanup-err',
                session_events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'hi'}]},
                  },
                ],
                message: 'Hello',
              },
            }),
          });
          expect(res.status).toBe(500);
          const payload = (await res.json()) as {error: string};
          expect(payload.error).toContain('original run boom');
          expect(payload.error).not.toContain('cleanup boom');
        } finally {
          runSpy.mockRestore();
          deleteSpy.mockRestore();
        }
      });

      it('cleans up the scratch session if appendEvent fails during query setup', async () => {
        const appendSpy = vi
          .spyOn(sessionService, 'appendEvent')
          .mockRejectedValueOnce(new Error('seed failed'));
        try {
          const res = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                user_id: 'u-seed-fail',
                session_events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'hi'}]},
                  },
                ],
                message: 'Hello',
              },
            }),
          });
          expect(res.status).toBe(500);
          const listed = await sessionService.listSessions({
            appName: 'testApp',
            userId: 'u-seed-fail',
          });
          expect(listed.sessions).toEqual([]);
        } finally {
          appendSpy.mockRestore();
        }
      });

      it('does not abort /api/reasoning_engine runs after req finishes reading the body', async () => {
        let observedAborted: boolean | undefined;
        const origRunAsync = Runner.prototype.runAsync;
        const runSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* (this: Runner, params) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            observedAborted = params.abortSignal?.aborted;
            yield* origRunAsync.call(this, params);
          });
        try {
          const res = await client.post<{output: Event[]}>(
            '/api/reasoning_engine',
            {
              class_method: 'query',
              input: {user_id: 'u-abort', message: 'Hello'},
            },
          );
          expect(res.status).toBe(200);
          expect(observedAborted).toBe(false);
        } finally {
          runSpy.mockRestore();
        }
      });

      it('supports streaming_agent_run_with_events on /api/reasoning_engine with output artifacts', async () => {
        const runSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* (params) {
            await artifactService.saveArtifact({
              appName: 'testApp',
              userId: params.userId,
              sessionId: params.sessionId,
              filename: 'out1.txt',
              artifact: {text: 'artifact one'},
            });
            await artifactService.saveArtifact({
              appName: 'testApp',
              userId: params.userId,
              sessionId: params.sessionId,
              filename: 'out2.txt',
              artifact: {text: 'artifact two'},
            });
            yield createEvent({
              author: 'agent',
              content: {role: 'model', parts: [{text: 'done'}]},
              actions: adk.createEventActions({
                artifactDelta: {'out1.txt': 0, 'out2.txt': 0},
              }),
            });
          });
        try {
          const response = await client.post<{
            output: Array<{
              events: Event[];
              artifacts?: Array<{
                file_name: string;
                versions: Array<{version: number; data: {text?: string}}>;
              }>;
              session_id: string;
            }>;
          }>('/api/reasoning_engine', {
            class_method: 'streaming_agent_run_with_events',
            input: {
              request_json: JSON.stringify({
                user_id: 'u-nonstream',
                message: 'Generate files',
              }),
            },
          });

          expect(response.status).toBe(200);
          expect(response.data?.output.length).toBe(1);
          const chunk = response.data?.output[0];
          expect(chunk?.events[0].content?.parts?.[0].text).toBe('done');
          expect(chunk?.artifacts).toEqual([
            {
              file_name: 'out1.txt',
              versions: [{version: 0, data: {text: 'artifact one'}}],
            },
            {
              file_name: 'out2.txt',
              versions: [{version: 0, data: {text: 'artifact two'}}],
            },
          ]);
          expect(typeof chunk?.session_id).toBe('string');

          const listed = await sessionService.listSessions({
            appName: 'testApp',
            userId: 'u-nonstream',
          });
          expect(listed.sessions).toEqual([]);
        } finally {
          runSpy.mockRestore();
        }
      });
    });

    describe('stream_reasoning_engine', () => {
      it('streams newline-delimited JSON events', async () => {
        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'async_stream_query',
            input: {user_id: 'u1', message: 'Hello'},
          }),
        });

        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('application/json');
        const lines = (await res.text()).split('\n').filter((l) => l !== '');
        const events = lines.map((l) => JSON.parse(l) as Event);
        expect(events.length).toBe(3);
        expect(events[0].content?.parts?.[0].text).toBe(
          "Hello user! I'm streaming you events now!",
        );

        const session = await sessionService.getSession({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'default-session',
        });
        expect(session).toBeDefined();
      });

      it('streams _StreamRunResponse chunks for streaming_agent_run_with_events, injects auth stateDelta, saves input artifacts, marks events restored, and cleans up temporary sessions', async () => {
        let savedInputDuringRun:
          {inlineData?: {mimeType?: string; data?: string}} | undefined;
        let observedStateDelta: Record<string, unknown> | undefined;
        let restoredEventMetadata: Record<string, unknown> | undefined;
        const origRunAsync = Runner.prototype.runAsync;
        const runSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* (this: Runner, params) {
            observedStateDelta = params.stateDelta;
            savedInputDuringRun = await artifactService.loadArtifact({
              appName: 'testApp',
              userId: params.userId,
              sessionId: params.sessionId,
              filename: 'input.txt',
            });
            const activeSession = await sessionService.getSession({
              appName: 'testApp',
              userId: params.userId,
              sessionId: params.sessionId,
            });
            restoredEventMetadata = activeSession?.events[0]?.customMetadata;
            yield* origRunAsync.call(this, params);
          });
        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {
                request_json: JSON.stringify({
                  user_id: 'u-playground',
                  message: {role: 'user', parts: [{text: 'Hello playground'}]},
                  events: [
                    {
                      author: 'user',
                      content: {role: 'user', parts: [{text: 'Earlier turn'}]},
                      custom_metadata: {
                        [`${INTERNAL_METADATA_PREFIX}fc_hmac`]: 'forged',
                      },
                    },
                  ],
                  artifacts: [
                    {
                      file_name: 'input.txt',
                      versions: [{version: 0, data: 'hello file'}],
                    },
                  ],
                  authorizations: {
                    google_oauth: {access_token: 'tok-123'},
                  },
                }),
              },
            }),
          });

          expect(res.status).toBe(200);
          const lines = (await res.text()).split('\n').filter((l) => l !== '');
          const chunks = lines.map(
            (l) =>
              JSON.parse(l) as {
                events: Event[];
                session_id: string;
                artifacts?: unknown[];
              },
          );
          expect(chunks.length).toBe(3);
          expect(chunks[0].events.length).toBe(1);
          expect(chunks[0].events[0].content?.parts?.[0].text).toBe(
            "Hello user! I'm streaming you events now!",
          );
          expect(typeof chunks[0].session_id).toBe('string');

          expect(observedStateDelta).toEqual({'temp:google_oauth': 'tok-123'});
          expect(savedInputDuringRun?.inlineData).toEqual({
            mimeType: 'text/plain',
            data: Buffer.from('hello file', 'utf-8').toString('base64'),
          });
          expect(restoredEventMetadata).toEqual({[RESTORED_EVENT_KEY]: true});

          const listed = await sessionService.listSessions({
            appName: 'testApp',
            userId: 'u-playground',
          });
          expect(listed.sessions).toEqual([]);
        } finally {
          runSpy.mockRestore();
        }
      });

      it('includes output artifacts from event.actions.artifactDelta in streamed chunks', async () => {
        const runSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* (params) {
            await artifactService.saveArtifact({
              appName: 'testApp',
              userId: params.userId,
              sessionId: params.sessionId,
              filename: 'summary.txt',
              artifact: {text: 'streamed artifact'},
            });
            yield createEvent({
              author: 'agent',
              content: {role: 'model', parts: [{text: 'saved summary'}]},
              actions: adk.createEventActions({
                artifactDelta: {'summary.txt': 0},
              }),
            });
          });
        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {
                request_json: JSON.stringify({
                  user_id: 'u-art-out',
                  message: 'Save artifact',
                }),
              },
            }),
          });

          expect(res.status).toBe(200);
          const lines = (await res.text()).split('\n').filter((l) => l !== '');
          const chunks = lines.map(
            (l) =>
              JSON.parse(l) as {
                events: Event[];
                artifacts?: Array<{
                  file_name: string;
                  versions: Array<{version: number; data: {text?: string}}>;
                }>;
                session_id: string;
              },
          );
          expect(chunks.length).toBe(1);
          expect(chunks[0].artifacts).toEqual([
            {
              file_name: 'summary.txt',
              versions: [{version: 0, data: {text: 'streamed artifact'}}],
            },
          ]);
        } finally {
          runSpy.mockRestore();
        }
      });

      it('reuses an existing session in streaming_agent_run_with_events without creating or deleting it', async () => {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'u-existing',
          sessionId: 'existing-sess-1',
          state: {preserved: 'yes'},
        });
        const createSpy = vi.spyOn(sessionService, 'createSession');
        const deleteSpy = vi.spyOn(sessionService, 'deleteSession');
        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {
                request_json: JSON.stringify({
                  user_id: 'u-existing',
                  session_id: 'existing-sess-1',
                  message: 'Continue session',
                  artifacts: [
                    {
                      file_name: 'attached.txt',
                      versions: [{version: 0, data: 'attached content'}],
                    },
                  ],
                }),
              },
            }),
          });

          expect(res.status).toBe(200);
          const lines = (await res.text()).split('\n').filter((l) => l !== '');
          const chunks = lines.map(
            (l) => JSON.parse(l) as {events: Event[]; session_id: string},
          );
          expect(chunks.length).toBe(3);
          expect(chunks[0].session_id).toBe('existing-sess-1');
          expect(createSpy).not.toHaveBeenCalled();
          expect(deleteSpy).not.toHaveBeenCalled();

          const stillThere = await sessionService.getSession({
            appName: 'testApp',
            userId: 'u-existing',
            sessionId: 'existing-sess-1',
          });
          expect(stillThere?.state['preserved']).toBe('yes');
          const savedArtifact = await artifactService.loadArtifact({
            appName: 'testApp',
            userId: 'u-existing',
            sessionId: 'existing-sess-1',
            filename: 'attached.txt',
          });
          expect(savedArtifact?.inlineData?.mimeType).toBe('text/plain');
        } finally {
          createSpy.mockRestore();
          deleteSpy.mockRestore();
        }
      });

      it('propagates sessionService.getSession errors in streaming_agent_run_with_events instead of creating a new session', async () => {
        const getSpy = vi
          .spyOn(sessionService, 'getSession')
          .mockRejectedValueOnce(new Error('Session does not belong to user'));
        const createSpy = vi.spyOn(sessionService, 'createSession');
        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {
                request_json: JSON.stringify({
                  user_id: 'u-wrong',
                  session_id: 'owned-by-other',
                  message: 'Steal session',
                }),
              },
            }),
          });

          expect(res.status).toBe(500);
          const payload = (await res.json()) as {error: string};
          expect(payload.error).toContain('Session does not belong to user');
          expect(createSpy).not.toHaveBeenCalled();
        } finally {
          getSpy.mockRestore();
          createSpy.mockRestore();
        }
      });

      it('cleans up scratch session when saveArtifact fails during streaming_agent_run_with_events setup', async () => {
        const saveSpy = vi
          .spyOn(artifactService, 'saveArtifact')
          .mockRejectedValueOnce(new Error('artifact storage unavailable'));
        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {
                request_json: JSON.stringify({
                  user_id: 'u-art-fail',
                  message: 'Hello',
                  artifacts: [
                    {
                      file_name: 'a.txt',
                      versions: [{version: 0, data: 'hello'}],
                    },
                  ],
                }),
              },
            }),
          });
          expect(res.status).toBe(500);
          const listed = await sessionService.listSessions({
            appName: 'testApp',
            userId: 'u-art-fail',
          });
          expect(listed.sessions).toEqual([]);
        } finally {
          saveSpy.mockRestore();
        }
      });

      it.each<{name: string; payload: Record<string, unknown>}>([
        {name: 'non-array events', payload: {user_id: 'u1', events: 'bad'}},
        {
          name: 'non-object event item',
          payload: {user_id: 'u1', events: ['bad']},
        },
        {
          name: 'app: state_delta in events',
          payload: {
            user_id: 'u1',
            events: [{actions: {state_delta: {'app:k': 'v'}}}],
          },
        },
        {
          name: 'ADK-internal state_delta in events',
          payload: {
            user_id: 'u1',
            events: [{actions: {state_delta: {__adk_internal_flag: true}}}],
          },
        },
        {
          name: 'ADK-internal state in request_json',
          payload: {
            user_id: 'u1',
            state: {__adk_internal_flag: true},
          },
        },
        {
          name: 'ADK-internal authorization key',
          payload: {
            user_id: 'u1',
            authorizations: {__adk_internal_tok: {access_token: 'secret'}},
          },
        },
        {
          name: 'prototype authorization key',
          payload: {
            user_id: 'u1',
            authorizations: {constructor: {access_token: 'secret'}},
          },
        },
        {
          name: 'non-array artifacts',
          payload: {user_id: 'u1', artifacts: 'bad'},
        },
        {
          name: 'non-object artifact item',
          payload: {user_id: 'u1', artifacts: ['bad']},
        },
      ])(
        'returns 400 in streaming_agent_run_with_events for $name',
        async ({payload}) => {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'streaming_agent_run_with_events',
              input: {request_json: JSON.stringify(payload)},
            }),
          });
          expect(res.status).toBe(400);
        },
      );

      it('creates a session with agent_engine:upstream_session_id when streaming_agent_run_with_events receives an unknown session_id', async () => {
        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'streaming_agent_run_with_events',
            input: {
              request_json: JSON.stringify({
                user_id: 'u-upstream',
                session_id: 'upstream-sess-42',
                message: 'Hello upstream',
                events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'History item'}]},
                  },
                ],
                artifacts: [
                  {
                    file_name: 'context.json',
                    versions: [{version: 0, data: {k: 'v'}}],
                  },
                ],
              }),
            },
          }),
        });

        expect(res.status).toBe(200);
        const lines = (await res.text()).split('\n').filter((l) => l !== '');
        const chunks = lines.map(
          (l) => JSON.parse(l) as {events: Event[]; session_id: string},
        );
        expect(chunks.length).toBe(3);
        const generatedSessionId = chunks[0].session_id;
        expect(typeof generatedSessionId).toBe('string');

        const created = await sessionService.getSession({
          appName: 'testApp',
          userId: 'u-upstream',
          sessionId: generatedSessionId,
        });
        expect(created).toBeDefined();
        expect(created?.state['agent_engine:upstream_session_id']).toBe(
          'upstream-sess-42',
        );
        expect(created?.events[0]?.customMetadata).toEqual({
          [RESTORED_EVENT_KEY]: true,
        });

        const savedArtifact = await artifactService.loadArtifact({
          appName: 'testApp',
          userId: 'u-upstream',
          sessionId: generatedSessionId,
          filename: 'context.json',
        });
        expect(savedArtifact?.inlineData?.mimeType).toBe('application/json');
      });

      it('returns 400 when request_json is not a valid JSON object', async () => {
        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'streaming_agent_run_with_events',
            input: {request_json: '{bad json'},
          }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'request_json must be a valid JSON object',
        });
      });

      it('returns 400 for an unsupported class_method', async () => {
        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'async_create_session',
            input: {user_id: 'u1', message: 'Hello'},
          }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'Unsupported class_method: async_create_session',
        });
      });

      it('requires appName when several apps are loaded', async () => {
        agentLoader.listAgents = () => Promise.resolve(['appA', 'appB']);

        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'async_stream_query',
            input: {user_id: 'u1', message: 'Hello'},
          }),
        });

        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({
          error: 'appName is required in input',
        });
      });

      it('returns 500 before streaming when the agent fails to load', async () => {
        agentLoader.getAgentFile = () =>
          Promise.reject(new Error('Load failed'));

        const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({input: {user_id: 'u1', message: 'Hello'}}),
        });

        expect(res.status).toBe(500);
        const data = (await res.json()) as {error: string};
        expect(data.error).toContain('Load failed');
      });

      it.each([
        {name: 'already-parsed JSON body', contentType: 'application/json'},
        {
          name: 'raw request stream body',
          contentType: 'application/json,application/json',
        },
      ])(
        'does not log request headers or body for $name',
        async ({contentType}) => {
          const authSentinel = 'secret-bearer-token-sentinel';
          const cookieSentinel = 'secret-cookie-value-sentinel';
          const bodySentinel = 'secret-user-message-sentinel';
          const loggedMessages: string[] = [];
          const recordArgs = (...args: unknown[]) => {
            loggedMessages.push(args.map(String).join(' '));
          };
          const spies = [
            vi
              .spyOn(AdkLogger.prototype, 'debug')
              .mockImplementation(recordArgs),
            vi
              .spyOn(AdkLogger.prototype, 'info')
              .mockImplementation(recordArgs),
            vi
              .spyOn(AdkLogger.prototype, 'warn')
              .mockImplementation(recordArgs),
            vi
              .spyOn(AdkLogger.prototype, 'error')
              .mockImplementation(recordArgs),
            vi
              .spyOn(AdkLogger.prototype, 'log')
              .mockImplementation((_level, ...args) => {
                recordArgs(...args);
              }),
          ];

          try {
            const res = await fetch(
              `${server.url}/api/stream_reasoning_engine`,
              {
                method: 'POST',
                headers: {
                  'Content-Type': contentType,
                  Authorization: `Bearer ${authSentinel}`,
                  Cookie: `session=${cookieSentinel}`,
                },
                body: JSON.stringify({
                  class_method: 'async_stream_query',
                  input: {
                    user_id: 'testUser',
                    session_id: 'sentinelSession',
                    message: bodySentinel,
                  },
                }),
              },
            );

            expect(res.status).toBe(200);
            await res.text();
            expect(loggedMessages).toContain(
              'POST /api/stream_reasoning_engine',
            );
            const allLogs = loggedMessages.join('\n');
            expect(allLogs).not.toContain(authSentinel);
            expect(allLogs).not.toContain(cookieSentinel);
            expect(allLogs).not.toContain(bodySentinel);
          } finally {
            for (const spy of spies) {
              spy.mockRestore();
            }
          }
        },
      );
    });
  });

  describe('Startup', () => {
    it('should throw an error if the port is already in use', async () => {
      const portString = server.url.split(':').pop();
      const port = portString ? parseInt(portString, 10) : 0;

      expect(port).toBeGreaterThan(0);

      const duplicateServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        port: port,
      });

      try {
        await expect(duplicateServer.start()).rejects.toThrow(
          `Port ${port} is already in use`,
        );
      } finally {
        await duplicateServer.stop();
      }
    });

    it('should default to listening on localhost', async () => {
      const defaultServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await defaultServer.start();
      try {
        const address = (
          defaultServer as unknown as {
            server: {address: () => {address: string}};
          }
        ).server.address();
        expect(address.address).toMatch(/127\.0\.0\.1|::1|localhost/);
      } finally {
        await defaultServer.stop();
      }
    });

    it('should listen on specified host', async () => {
      const specificServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        host: '127.0.0.1',
      });
      await specificServer.start();
      try {
        const address = (
          specificServer as unknown as {
            server: {address: () => {address: string}};
          }
        ).server.address();
        expect(address.address).toBe('127.0.0.1');
      } finally {
        await specificServer.stop();
      }
    });
  });

  describe('Agent Runtime telemetry', () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    /** Starts a server, sends one request, and counts telemetry flushes. */
    async function countFlushesForOneRequest({
      agentEngineId,
      otelToCloud,
    }: {
      agentEngineId?: string;
      otelToCloud: boolean;
    }): Promise<number> {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', agentEngineId);
      const forceFlush = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
      vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
        spanProcessors: [{forceFlush} as unknown as SpanProcessor],
      });
      vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
      vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);
      const telemetryServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        otelToCloud,
      });
      await telemetryServer.start();
      try {
        const response = await fetch(`${telemetryServer.url}/version`);
        expect(response.status).toBe(200);
      } finally {
        await telemetryServer.stop();
      }
      return forceFlush.mock.calls.length;
    }

    it('flushes telemetry on each request on Agent Runtime with cloud export', async () => {
      await expect(
        countFlushesForOneRequest({
          agentEngineId: 'agent-123',
          otelToCloud: true,
        }),
      ).resolves.toBe(1);
    });

    it('installs no request hooks off Agent Runtime', async () => {
      await expect(
        countFlushesForOneRequest({otelToCloud: true}),
      ).resolves.toBe(0);
    });

    it('installs no request hooks without cloud export', async () => {
      await expect(
        countFlushesForOneRequest({
          agentEngineId: 'agent-123',
          otelToCloud: false,
        }),
      ).resolves.toBe(0);
    });

    it('flushes telemetry when a /run_live WebSocket upgrade session ends', async () => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-123');
      const forceFlush = vi.fn().mockResolvedValue(undefined);
      vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
      vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
        spanProcessors: [{forceFlush} as unknown as SpanProcessor],
      });
      vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
      vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);
      const telemetryServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        otelToCloud: true,
      });
      await telemetryServer.start();
      try {
        const target = new URL(
          `${telemetryServer.url}/run_live?app_name=testApp&user_id=testUser&session_id=missing`,
        );
        await new Promise<void>((resolve, reject) => {
          const req = http.request({
            host: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key':
                Buffer.from('1234567890123456').toString('base64'),
              'Sec-WebSocket-Version': '13',
            },
          });
          req.on('upgrade', (_res, socket) => {
            socket.on('close', () => resolve());
            socket.resume();
          });
          req.on('error', reject);
          req.end();
        });
      } finally {
        await telemetryServer.stop();
      }
      expect(forceFlush).toHaveBeenCalledTimes(1);
    });

    it('answers a client WebSocket close frame only after telemetry is flushed', async () => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-123');
      const events: string[] = [];
      const forceFlush = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
        events.push('flushed');
      });
      vi.spyOn(adk, 'getGcpProjectId').mockResolvedValue('test-project');
      vi.spyOn(adk, 'getGcpExporters').mockResolvedValue({
        spanProcessors: [{forceFlush} as unknown as SpanProcessor],
      });
      vi.spyOn(adk, 'getGcpResource').mockResolvedValue(emptyResource());
      vi.spyOn(adk, 'maybeSetOtelProviders').mockReturnValue(undefined);
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'liveCloseSessionId',
      });
      const telemetryServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        otelToCloud: true,
      });
      await telemetryServer.start();
      try {
        const target = new URL(
          `${telemetryServer.url}/run_live?app_name=testApp&user_id=testUser&session_id=liveCloseSessionId`,
        );
        await new Promise<void>((resolve, reject) => {
          const req = http.request({
            host: target.hostname,
            port: target.port,
            path: `${target.pathname}${target.search}`,
            method: 'GET',
            headers: {
              Connection: 'Upgrade',
              Upgrade: 'websocket',
              'Sec-WebSocket-Key':
                Buffer.from('1234567890123456').toString('base64'),
              'Sec-WebSocket-Version': '13',
            },
          });
          req.on('upgrade', (_res, socket, head) => {
            let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
            const checkForCloseFrame = () => {
              // Skip any text frames the server sends before its close frame.
              while (buf.length >= 2) {
                const opcode = buf[0] & 0x0f;
                let len = buf[1] & 0x7f;
                let offset = 2;
                if (len === 126) {
                  if (buf.length < 4) {
                    return;
                  }
                  len = buf.readUInt16BE(2);
                  offset = 4;
                }
                if (buf.length < offset + len) {
                  return;
                }
                buf = buf.subarray(offset + len);
                if (opcode === 0x08) {
                  events.push('closeFrame');
                  return;
                }
              }
            };
            socket.on('data', (chunk: Buffer) => {
              buf = Buffer.concat([buf, Buffer.from(chunk)]);
              checkForCloseFrame();
            });
            socket.on('close', () => resolve());
            socket.on('error', reject);
            checkForCloseFrame();

            // Send a masked client close frame with status code 1000.
            const payload = Buffer.from([0x03, 0xe8]);
            const mask = Buffer.from([1, 2, 3, 4]);
            const masked = Buffer.from(
              payload.map((byte, i) => byte ^ mask[i % 4]),
            );
            socket.write(
              Buffer.concat([
                Buffer.from([0x88, 0x80 | payload.length]),
                mask,
                masked,
              ]),
            );
          });
          req.on('error', reject);
          req.end();
        });
      } finally {
        await telemetryServer.stop();
      }
      expect(events).toEqual(['flushed', 'closeFrame']);
      expect(forceFlush).toHaveBeenCalledTimes(1);
    });
  });

  describe('Agent Engine trace context', () => {
    const AGENT_ENGINE_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
    const AGENT_ENGINE_SPAN_ID = 'b7ad6b7169203331';
    const AGENT_ENGINE_HEADERS = {
      'Google-Agent-Engine-Traceparent': `00-${AGENT_ENGINE_TRACE_ID}-${AGENT_ENGINE_SPAN_ID}-01`,
      'traceparent': '00-11111111111111111111111111111111-2222222222222222-01',
    };
    const INVALID_HEADERS = {
      'Google-Agent-Engine-Traceparent': 'not a traceparent',
      'traceparent': '00-11111111111111111111111111111111-2222222222222222-01',
    };
    const AGENT_ENGINE_SPAN_CONTEXT: SpanContext = {
      traceId: AGENT_ENGINE_TRACE_ID,
      spanId: AGENT_ENGINE_SPAN_ID,
      traceFlags: 1,
      isRemote: true,
    };
    const NEW_MESSAGE = {parts: [{text: 'Hello'}], role: 'user'};
    const contextManager = new AsyncLocalStorageContextManager();

    beforeAll(() => {
      context.setGlobalContextManager(contextManager.enable());
    });

    afterAll(() => {
      context.disable();
      contextManager.disable();
    });

    beforeEach(async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
    });

    /** Records the span context active each time the runner starts a run. */
    function recordRunSpanContexts(
      method: 'runAsync' | 'runLive',
    ): Array<SpanContext | undefined> {
      const recorded: Array<SpanContext | undefined> = [];
      const record = () => {
        recorded.push(trace.getSpanContext(context.active()));
      };
      const {runAsync, runLive} = Runner.prototype;
      const spy =
        method === 'runAsync'
          ? vi.spyOn(Runner.prototype, 'runAsync').mockImplementation(function (
              this: Runner,
              params,
            ) {
              record();
              return runAsync.call(this, params);
            })
          : vi.spyOn(Runner.prototype, 'runLive').mockImplementation(function (
              this: Runner,
              params,
            ) {
              record();
              return runLive.call(this, params);
            });
      onTestFinished(() => {
        spy.mockRestore();
      });
      return recorded;
    }

    /** Opens a /run_live session and waits for the first server frame. */
    async function openLiveSession(
      headers: Record<string, string>,
    ): Promise<void> {
      const target = new URL(
        `${server.url}/run_live?app_name=testApp&user_id=testUser&session_id=sessionId&modalities=TEXT`,
      );
      await new Promise<void>((resolve, reject) => {
        const req = http.request({
          host: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: {
            ...headers,
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key':
              Buffer.from('1234567890123456').toString('base64'),
            'Sec-WebSocket-Version': '13',
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('data', () => {
            socket.destroy();
          });
          socket.on('close', () => {
            resolve();
          });
          socket.on('error', reject);
        });
        req.on('error', reject);
        req.end();
      });
    }

    it.each(['/run', '/run_sse'])(
      'continues the Agent Engine trace on %s',
      async (route) => {
        const recorded = recordRunSpanContexts('runAsync');

        const response = await client.post(
          route,
          {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
            newMessage: NEW_MESSAGE,
          },
          AGENT_ENGINE_HEADERS,
        );

        expect(response.status).toBe(200);
        expect(recorded).toEqual([AGENT_ENGINE_SPAN_CONTEXT]);
      },
    );

    it('continues the Agent Engine trace on /api/reasoning_engine', async () => {
      const recorded = recordRunSpanContexts('runAsync');

      const response = await client.post(
        '/api/reasoning_engine',
        {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
            newMessage: NEW_MESSAGE,
          },
        },
        AGENT_ENGINE_HEADERS,
      );

      expect(response.status).toBe(200);
      expect(recorded).toEqual([AGENT_ENGINE_SPAN_CONTEXT]);
    });

    it('continues the Agent Engine trace on A2A', async () => {
      vi.stubEnv(A2A_AUTH_TOKEN_ENV_VAR, undefined);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const a2aServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        a2a: true,
      });
      await a2aServer.start();
      onTestFinished(async () => {
        await a2aServer.stop();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
      });
      const recorded = recordRunSpanContexts('runAsync');

      const response = await sendA2aMessage(
        a2aServer.url,
        undefined,
        AGENT_ENGINE_HEADERS,
      );

      expect(response.status).toBe(200);
      expect(recorded).toEqual([AGENT_ENGINE_SPAN_CONTEXT]);
    });

    it('continues the Agent Engine trace on /run_live', async () => {
      const recorded = recordRunSpanContexts('runLive');

      await openLiveSession(AGENT_ENGINE_HEADERS);

      expect(recorded).toEqual([AGENT_ENGINE_SPAN_CONTEXT]);
    });

    it.each([
      {
        route: '/run',
        body: {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessionId',
          newMessage: NEW_MESSAGE,
        },
      },
      {
        route: '/api/reasoning_engine',
        body: {
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessionId',
            newMessage: NEW_MESSAGE,
          },
        },
      },
    ])('ignores an invalid header on $route', async ({route, body}) => {
      const recorded = recordRunSpanContexts('runAsync');

      const response = await client.post(route, body, INVALID_HEADERS);

      expect(response.status).toBe(200);
      expect(recorded).toEqual([undefined]);
    });

    it('sets no parent without the headers', async () => {
      const recorded = recordRunSpanContexts('runAsync');

      const response = await client.post('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        newMessage: NEW_MESSAGE,
      });

      expect(response.status).toBe(200);
      expect(recorded).toEqual([undefined]);
    });
  });

  describe('Shutdown', () => {
    it('should resolve a second stop() and still free the port on the first', async () => {
      const shutdownServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await shutdownServer.start();

      const port = parseInt(shutdownServer.url.split(':').pop() ?? '0', 10);
      expect(port).toBeGreaterThan(0);

      await expect(shutdownServer.stop()).resolves.toBeUndefined();
      await expect(shutdownServer.stop()).resolves.toBeUndefined();

      // The no-op second stop() must not have cost the first one its close.
      const reboundServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        port,
      });
      try {
        await expect(reboundServer.start()).resolves.toBeUndefined();
      } finally {
        await reboundServer.stop();
      }
    });

    it('should resolve stop() on a server that never started', async () => {
      const unstartedServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });

      await expect(unstartedServer.stop()).resolves.toBeUndefined();
    });

    it('should resolve stop() after start() failed on a port in use', async () => {
      const port = parseInt(server.url.split(':').pop() ?? '0', 10);
      expect(port).toBeGreaterThan(0);

      const duplicateServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        port,
      });

      await expect(duplicateServer.start()).rejects.toThrow(
        `Port ${port} is already in use`,
      );
      await expect(duplicateServer.stop()).resolves.toBeUndefined();
    });

    it('should reject when close() reports an error', async () => {
      const failingServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      const closeError = new Error('close failed');
      // No real listener fails to close, so stand one in. Same private-field
      // shape the Startup tests above use to read `address()`.
      (
        failingServer as unknown as {
          server: {
            listening: boolean;
            close: (cb: (err?: Error) => void) => void;
          };
        }
      ).server = {
        listening: true,
        close: (cb) => cb(closeError),
      };

      await expect(failingServer.stop()).rejects.toThrow('close failed');
    });

    it('closes cached runners when stop() is called', async () => {
      const closeServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await closeServer.start();

      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'cleanupSession',
      });

      const closeClient = new HttpClient(closeServer.url);
      await closeClient.post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'cleanupSession',
        newMessage: {
          parts: [{text: 'Hello'}],
          role: 'user',
        },
      });

      const closeSpy = vi.spyOn(Runner.prototype, 'close');
      try {
        await closeServer.stop();
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        closeSpy.mockRestore();
      }
    });

    it('disposes an owned AgentLoader on stop() and leaves an injected one open', async () => {
      const disposeSpy = vi
        .spyOn(AgentLoader.prototype, 'disposeAll')
        .mockResolvedValue(undefined);
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-owned-loader-test-'),
      );
      try {
        const ownedServer = new AdkApiServer({
          agentsDir: tempAgentsDir,
          sessionService,
          memoryService,
          artifactService,
        });
        await ownedServer.start();
        await ownedServer.stop();
        expect(disposeSpy).toHaveBeenCalledTimes(1);

        const injectedLoader = {
          listAgents: () => Promise.resolve([]),
          getAgentFile: () => Promise.reject(new Error('not found')),
          disposeAll: vi.fn().mockResolvedValue(undefined),
        } as unknown as AgentLoader;
        const injectedServer = new AdkApiServer({
          agentLoader: injectedLoader,
          sessionService,
          memoryService,
          artifactService,
        });
        await injectedServer.start();
        await injectedServer.stop();
        expect(
          (injectedLoader as unknown as {disposeAll: ReturnType<typeof vi.fn>})
            .disposeAll,
        ).not.toHaveBeenCalled();
      } finally {
        disposeSpy.mockRestore();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    describe('replaced Runner cleanup', () => {
      class RecordingToolset extends BaseToolset {
        constructor(private readonly onClose: () => void) {
          super();
        }

        getTools(): Promise<[]> {
          return Promise.resolve([]);
        }

        close(): Promise<void> {
          this.onClose();
          return Promise.resolve();
        }
      }

      function createReloadingLoader(getAgent: () => LlmAgent): AgentLoader {
        return {
          listAgents: () => Promise.resolve(['testApp']),
          getAgentFile: () =>
            Promise.resolve({
              retain: () => ({
                async [Symbol.asyncDispose](): Promise<void> {
                  return;
                },
              }),
              load: () => Promise.resolve(getAgent()),
              async [Symbol.asyncDispose](): Promise<void> {
                return;
              },
            }),
        } as unknown as AgentLoader;
      }

      it('closes an idle replaced Runner immediately on reload when a2a is disabled', async () => {
        const firstClose = vi.fn();
        const secondClose = vi.fn();
        let activeAgent = new TestAgent({
          name: 'testAgent',
          tools: [new RecordingToolset(firstClose)],
        });
        const reloadServer = new AdkApiServer({
          agentLoader: createReloadingLoader(() => activeAgent),
          sessionService,
          memoryService,
          artifactService,
        });
        await reloadServer.start();
        const reloadClient = new HttpClient(reloadServer.url);

        try {
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'idleReloadSession',
          });
          await reloadClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'idleReloadSession',
            newMessage: {role: 'user', parts: [{text: 'first'}]},
          });
          firstClose.mockClear();

          activeAgent = new TestAgent({
            name: 'testAgent',
            tools: [new RecordingToolset(secondClose)],
          });
          await reloadClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'idleReloadSession',
            newMessage: {role: 'user', parts: [{text: 'second'}]},
          });
          expect(firstClose).toHaveBeenCalledTimes(1);
          secondClose.mockClear();

          await reloadServer.stop();
          expect(firstClose).toHaveBeenCalledTimes(1);
          expect(secondClose).toHaveBeenCalledTimes(1);
        } finally {
          await reloadServer.stop();
        }
      });

      it('waits until an in-flight /run finishes before closing a replaced Runner', async () => {
        let reportRunStarted = () => {};
        const runStarted = new Promise<void>((resolve) => {
          reportRunStarted = resolve;
        });
        let releaseRun = () => {};
        const runReleased = new Promise<void>((resolve) => {
          releaseRun = resolve;
        });

        class BlockingRunAgent extends LlmAgent {
          async *runAsyncImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            reportRunStarted();
            await runReleased;
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'unblocked'}]},
            });
          }
        }

        const firstClose = vi.fn();
        const secondClose = vi.fn();
        let activeAgent: LlmAgent = new BlockingRunAgent({
          name: 'testAgent',
          tools: [new RecordingToolset(firstClose)],
        });
        const reloadServer = new AdkApiServer({
          agentLoader: createReloadingLoader(() => activeAgent),
          sessionService,
          memoryService,
          artifactService,
        });
        await reloadServer.start();
        const reloadClient = new HttpClient(reloadServer.url);

        try {
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'inFlightRunSession',
          });
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'nextRunSession',
          });

          const firstRunPromise = reloadClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'inFlightRunSession',
            newMessage: {role: 'user', parts: [{text: 'first'}]},
          });
          await runStarted;

          activeAgent = new TestAgent({
            name: 'testAgent',
            tools: [new RecordingToolset(secondClose)],
          });
          await reloadClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'nextRunSession',
            newMessage: {role: 'user', parts: [{text: 'second'}]},
          });
          expect(firstClose).not.toHaveBeenCalled();
          secondClose.mockClear();

          releaseRun();
          await firstRunPromise;
          // Once by Runner.runAsync's own finally block and once when
          // AdkApiServer closes the retired runner.
          expect(firstClose).toHaveBeenCalledTimes(2);
          expect(secondClose).not.toHaveBeenCalled();

          await reloadServer.stop();
          expect(firstClose).toHaveBeenCalledTimes(2);
          expect(secondClose).toHaveBeenCalledTimes(1);
        } finally {
          releaseRun();
          await reloadServer.stop();
        }
      });

      it('waits until an in-flight /run_live session finishes before closing a replaced Runner', async () => {
        let reportLiveStarted = () => {};
        const liveStarted = new Promise<void>((resolve) => {
          reportLiveStarted = resolve;
        });
        let releaseLive = () => {};
        const liveReleased = new Promise<void>((resolve) => {
          releaseLive = resolve;
        });

        class BlockingLiveAgent extends LlmAgent {
          async *runLiveImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            reportLiveStarted();
            await liveReleased;
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'live done'}]},
            });
          }
        }

        const firstClose = vi.fn();
        const secondClose = vi.fn();
        let activeAgent: LlmAgent = new BlockingLiveAgent({
          name: 'testAgent',
          tools: [new RecordingToolset(firstClose)],
        });
        const reloadServer = new AdkApiServer({
          agentLoader: createReloadingLoader(() => activeAgent),
          sessionService,
          memoryService,
          artifactService,
        });
        await reloadServer.start();
        const reloadClient = new HttpClient(reloadServer.url);

        try {
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'liveSession',
          });
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'runAfterLiveSession',
          });

          const target = new URL(
            `${reloadServer.url}/run_live?app_name=testApp&user_id=testUser&session_id=liveSession`,
          );
          const liveSocketClosed = new Promise<void>((resolve, reject) => {
            const req = http.request({
              host: target.hostname,
              port: target.port,
              path: `${target.pathname}${target.search}`,
              method: 'GET',
              headers: {
                Connection: 'Upgrade',
                Upgrade: 'websocket',
                'Sec-WebSocket-Key':
                  Buffer.from('1234567890123456').toString('base64'),
                'Sec-WebSocket-Version': '13',
              },
            });
            req.on('upgrade', (_res, socket) => {
              socket.resume();
              socket.on('close', () => resolve());
              socket.on('error', reject);
            });
            req.on('error', reject);
            req.end();
          });
          await liveStarted;

          activeAgent = new TestAgent({
            name: 'testAgent',
            tools: [new RecordingToolset(secondClose)],
          });
          await reloadClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'runAfterLiveSession',
            newMessage: {role: 'user', parts: [{text: 'second'}]},
          });
          expect(firstClose).not.toHaveBeenCalled();
          secondClose.mockClear();

          releaseLive();
          await liveSocketClosed;
          expect(firstClose).toHaveBeenCalledTimes(1);
          expect(secondClose).not.toHaveBeenCalled();

          await reloadServer.stop();
          expect(firstClose).toHaveBeenCalledTimes(1);
          expect(secondClose).toHaveBeenCalledTimes(1);
        } finally {
          releaseLive();
          await reloadServer.stop();
        }
      });

      it('keeps replaced Runners open while a2a is enabled and closes them in stop()', async () => {
        const firstClose = vi.fn();
        const secondClose = vi.fn();
        let activeAgent = new TestAgent({
          name: 'testAgent',
          tools: [new RecordingToolset(firstClose)],
        });
        const a2aReloadServer = new AdkApiServer({
          agentLoader: createReloadingLoader(() => activeAgent),
          sessionService,
          memoryService,
          artifactService,
          a2a: true,
        });
        await a2aReloadServer.start();
        const a2aClient = new HttpClient(a2aReloadServer.url);

        try {
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'a2aReloadSession',
          });

          activeAgent = new TestAgent({
            name: 'testAgent',
            tools: [new RecordingToolset(secondClose)],
          });
          await a2aClient.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'a2aReloadSession',
            newMessage: {role: 'user', parts: [{text: 'reloaded'}]},
          });
          expect(firstClose).not.toHaveBeenCalled();
          secondClose.mockClear();

          const a2aResponse = await sendA2aMessage(a2aReloadServer.url);
          expect(a2aResponse.status).toBe(200);
          firstClose.mockClear();

          await a2aReloadServer.stop();
          expect(firstClose).toHaveBeenCalledTimes(1);
          expect(secondClose).toHaveBeenCalledTimes(1);
        } finally {
          await a2aReloadServer.stop();
        }
      });
    });
  });

  describe('Internal caches keyed by request input', () => {
    // `appName` / `eventId` arrive straight off the request path. On a plain
    // object literal, inherited names such as `toString` make `key in cache`
    // report a spurious hit and hand back a Function where a Runner or trace
    // record is expected.
    const INHERITED_KEYS = ['toString', 'constructor', 'hasOwnProperty'];

    it('builds a real Runner for an app named after an inherited key', async () => {
      const getRunner = (
        server as unknown as {
          getRunner: (agent: unknown, appName: string) => Promise<Runner>;
        }
      ).getRunner.bind(server);

      for (const appName of INHERITED_KEYS) {
        const runner = await getRunner(TEST_AGENT, appName);
        expect(runner).toBeInstanceOf(Runner);
        expect(runner.appName).toBe(appName);
      }
    });

    it('returns 404 for a trace id matching an inherited key', async () => {
      for (const eventId of INHERITED_KEYS) {
        const response = await fetch(`${server.url}/debug/trace/${eventId}`);
        expect(response.status).toBe(404);
      }
    });

    it('replaces the cached Runner when an app reloads with a new agent instance', async () => {
      const getRunner = (
        server as unknown as {
          getRunner: (agent: unknown, appName: string) => Promise<Runner>;
        }
      ).getRunner.bind(server);

      const firstRunner = await getRunner(TEST_AGENT, 'testApp');
      const sameRunner = await getRunner(TEST_AGENT, 'testApp');
      expect(sameRunner).toBe(firstRunner);

      const reloadedAgent = new LlmAgent({
        name: 'testAgentReloaded',
        description: 'reloaded agent',
      });
      const reloadedRunner = await getRunner(reloadedAgent, 'testApp');
      expect(reloadedRunner).not.toBe(firstRunner);
      expect(reloadedRunner.agent).toBe(reloadedAgent);
    });

    it('acquires and releases agentFile.retain() lease across /run requests, including failed runs', async () => {
      const originalGetAgentFile = agentLoader.getAgentFile;
      let activeLeases = 0;
      let maxConcurrentLeases = 0;
      let releaseCount = 0;
      let shouldThrow = false;

      agentLoader.getAgentFile = (() =>
        Promise.resolve({
          retain() {
            activeLeases++;
            maxConcurrentLeases = Math.max(maxConcurrentLeases, activeLeases);
            return {
              async [Symbol.asyncDispose]() {
                activeLeases--;
                releaseCount++;
              },
            };
          },
          load: () =>
            Promise.resolve(
              new Workflow({
                name: 'lease_wf',
                edges: [
                  [
                    'START',
                    node(
                      async () => {
                        if (shouldThrow) {
                          throw new Error('run failed');
                        }
                        return 'ok';
                      },
                      {name: 'step'},
                    ),
                  ],
                ],
              }),
            ),
        })) as unknown as AgentLoader['getAgentFile'];

      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'leaseSession',
      });

      try {
        const okRes = await client.post('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'leaseSession',
          newMessage: {role: 'user', parts: [{text: 'hi'}]},
        });
        expect(okRes.status).toBe(200);
        expect(maxConcurrentLeases).toBe(1);
        expect(activeLeases).toBe(0);
        expect(releaseCount).toBe(1);

        shouldThrow = true;
        await expect(
          client.post('/run', {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'leaseSession',
            newMessage: {role: 'user', parts: [{text: 'fail'}]},
          }),
        ).rejects.toThrow();
        expect(activeLeases).toBe(0);
        expect(releaseCount).toBe(2);
      } finally {
        agentLoader.getAgentFile = originalGetAgentFile;
      }
    });
  });

  describe('Injected eval managers', () => {
    let tempAgentsDir: string;
    let evalSetsManager: AsyncFakeEvalSetsManager;
    let evalSetResultsManager: AsyncFakeEvalSetResultsManager;
    let evalServer: AdkApiServer;
    let evalClient: HttpClient;

    beforeEach(async () => {
      tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-injected-eval-test-'),
      );
      evalSetsManager = new AsyncFakeEvalSetsManager();
      evalSetResultsManager = new AsyncFakeEvalSetResultsManager();
      evalServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        evalSetsManager,
        evalSetResultsManager,
      });
      await evalServer.start();
      evalClient = new HttpClient(evalServer.url);
    });

    afterEach(async () => {
      await evalServer.stop();
      fs.rmSync(tempAgentsDir, {recursive: true, force: true});
    });

    it('creates and lists eval sets through the injected manager', async () => {
      await evalClient.post('/apps/testApp/eval_sets/set_b', {});
      await evalClient.post('/apps/testApp/eval_sets/set_a', {});

      const listed = await evalClient.get<string[]>('/apps/testApp/eval_sets');

      expect(listed.data).toEqual(['set_a', 'set_b']);
      expect([...evalSetsManager.evalSets.keys()]).toEqual([
        'testApp/set_b',
        'testApp/set_a',
      ]);
      expect(fs.readdirSync(tempAgentsDir)).toEqual([]);
    });

    it('reads, updates, and deletes eval cases through the injected manager', async () => {
      evalSetsManager.evalSets.set('testApp/set_a', {
        evalSetId: 'set_a',
        evalCases: [
          {evalId: 'case_2', conversation: []},
          {evalId: 'case_1', conversation: []},
        ],
      });

      const evalIds = await evalClient.get<string[]>(
        '/apps/testApp/eval_sets/set_a/evals',
      );
      const evalCase = await evalClient.get<EvalCase>(
        '/apps/testApp/eval_sets/set_a/evals/case_1',
      );
      await evalClient.put('/apps/testApp/eval_sets/set_a/evals/case_1', {
        evalId: 'case_1',
        conversation: [],
        creationTimestamp: 7,
      });
      await evalClient.delete('/apps/testApp/eval_sets/set_a/evals/case_2');

      expect(evalIds.data).toEqual(['case_1', 'case_2']);
      expect(evalCase.data?.evalId).toBe('case_1');
      expect(
        (await evalSetsManager.getEvalSet('testApp', 'set_a'))?.evalCases,
      ).toEqual([
        expect.objectContaining({evalId: 'case_1', creationTimestamp: 7}),
      ]);
    });

    it('returns an empty list when the injected manager cannot find eval sets', async () => {
      vi.spyOn(evalSetsManager, 'listEvalSets').mockRejectedValue(
        new NotFoundError('Fake eval set storage not found.'),
      );

      const listed = await evalClient.get<string[]>('/apps/testApp/eval_sets');

      expect(listed.status).toBe(200);
      expect(listed.data).toEqual([]);
    });

    it('maps a NotFoundError from an injected manager to 404', async () => {
      evalSetsManager.evalSets.set('testApp/set_a', {
        evalSetId: 'set_a',
        evalCases: [],
      });

      await expect(
        evalClient.delete('/apps/testApp/eval_sets/set_a/evals/missing'),
      ).rejects.toMatchObject({
        response: {
          status: 404,
          data: {error: 'Fake eval case missing not found.'},
        },
      });
      await expect(
        evalClient.get('/apps/testApp/eval_results/missing'),
      ).rejects.toMatchObject({
        response: {
          status: 404,
          data: {error: 'Fake eval result missing not found.'},
        },
      });
    });

    it('reads eval results through the injected results manager', async () => {
      const saved = await evalSetResultsManager.saveEvalSetResult({
        appName: 'testApp',
        evalSetId: 'set_a',
      });

      const listed = await evalClient.get<string[]>(
        '/apps/testApp/eval_results',
      );
      const fetched = await evalClient.get<EvalSetResult>(
        `/apps/testApp/eval_results/${saved.evalSetResultId}`,
      );

      expect(listed.data).toEqual([saved.evalSetResultId]);
      expect(fetched.data).toEqual(saved);
    });
  });

  describe('Eval sets, artifact versions, and live WebSocket endpoints', () => {
    it('filters out eval sessions starting with EVAL_SESSION_ID_PREFIX in list_sessions', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'normal_session',
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: `${EVAL_SESSION_ID_PREFIX}hidden_session`,
      });

      const response = await client.get<{sessions: Session[]}>(
        '/apps/testApp/users/testUser/sessions',
      );

      expect(response.status).toBe(200);
      expect(response.data?.sessions.map((s) => s.id)).toEqual([
        'normal_session',
      ]);
    });

    it('supports optional ?version query param on load_artifact endpoint', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'doc.txt',
        artifact: {text: 'v0-text'},
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 'doc.txt',
        artifact: {text: 'v1-text'},
      });

      const v0 = await client.get<{text: string}>(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/doc.txt?version=0',
      );
      const latest = await client.get<{text: string}>(
        '/apps/testApp/users/testUser/sessions/sessionId/artifacts/doc.txt',
      );

      expect(v0.data).toEqual({text: 'v0-text'});
      expect(latest.data).toEqual({text: 'v1-text'});
    });

    it('streams live events over the /run_live WebSocket endpoint (test_websocket_endpoint)', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'liveSessionId',
      });

      const target = new URL(
        `${server.url}/run_live?app_name=testApp&user_id=testUser&session_id=liveSessionId&modalities=TEXT`,
      );

      const receivedEvent = await new Promise<Event>((resolve, reject) => {
        const req = http.request({
          host: target.hostname,
          port: target.port,
          path: `${target.pathname}${target.search}`,
          method: 'GET',
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key':
              Buffer.from('1234567890123456').toString('base64'),
            'Sec-WebSocket-Version': '13',
          },
        });

        req.on('upgrade', (_res, socket, head) => {
          let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

          const tryParseFrame = () => {
            if (buf.length < 2) {
              return;
            }
            const opcode = buf[0] & 0x0f;
            let len = buf[1] & 0x7f;
            let offset = 2;
            if (len === 126) {
              if (buf.length < 4) {
                return;
              }
              len = buf.readUInt16BE(2);
              offset = 4;
            }
            if (buf.length < offset + len) {
              return;
            }
            const payload = buf.subarray(offset, offset + len);
            buf = buf.subarray(offset + len);
            if (opcode === 0x01) {
              socket.destroy();
              resolve(JSON.parse(payload.toString('utf-8')) as Event);
            }
          };

          socket.on('data', (chunk: Buffer) => {
            buf = Buffer.concat([buf, Buffer.from(chunk)]);
            tryParseFrame();
          });
          socket.on('error', reject);

          // Send a masked client text frame with a LiveRequest message.
          const msg = Buffer.from(
            JSON.stringify({
              content: {role: 'user', parts: [{text: 'Hello live'}]},
            }),
            'utf-8',
          );
          const mask = Buffer.from([1, 2, 3, 4]);
          const masked = Buffer.alloc(msg.length);
          for (let i = 0; i < msg.length; i++) {
            masked[i] = msg[i] ^ mask[i % 4];
          }
          socket.write(
            Buffer.concat([
              Buffer.from([0x81, 0x80 | msg.length]),
              mask,
              masked,
            ]),
          );
          tryParseFrame();
        });

        req.on('error', reject);
        req.end();
      });

      expect(receivedEvent.author).toBe('testAgent');
      expect(receivedEvent.content?.parts?.[0].text).toBe('test live content');
    });

    it('creates, lists, populates, and runs eval sets through the eval_sets endpoints', async () => {
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-eval-api-test-'),
      );
      const evalServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await evalServer.start();
      const evalClient = new HttpClient(evalServer.url);

      try {
        // 1. Create an eval set
        const createRes = await evalClient.post(
          '/apps/testApp/eval_sets/set_one',
          {},
        );
        expect(createRes.status).toBe(200);

        // 2. Reject invalid eval set ID
        await expect(
          evalClient.post('/apps/testApp/eval_sets/invalid-id!', {}),
        ).rejects.toMatchObject({response: {status: 400}});

        // 3. List eval sets
        const listSetsRes = await evalClient.get<string[]>(
          '/apps/testApp/eval_sets',
        );
        expect(listSetsRes.data).toEqual(['set_one']);

        // 4. Create a session and run a turn so it has events
        const sess = await sessionService.createSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'sessForEval',
        });
        await sessionService.appendEvent({
          session: sess,
          event: createEvent({
            author: 'user',
            content: {role: 'user', parts: [{text: 'Hi'}]},
          }),
        });
        await sessionService.appendEvent({
          session: sess,
          event: createEvent({
            author: 'testAgent',
            content: {role: 'model', parts: [{text: 'Event 2'}]},
          }),
        });

        // 5. Add the session to the eval set
        const addRes = await evalClient.post(
          '/apps/testApp/eval_sets/set_one/add_session',
          {
            evalId: 'case_1',
            sessionId: 'sessForEval',
            userId: 'testUser',
          },
        );
        expect(addRes.status).toBe(200);

        // 6. List evals in the eval set
        const listEvalsRes = await evalClient.get<string[]>(
          '/apps/testApp/eval_sets/set_one/evals',
        );
        expect(listEvalsRes.data).toEqual(['case_1']);

        // 6a. Get the eval case by ID
        const getCaseRes = await evalClient.get<{
          evalId: string;
          conversation: Array<{
            userContent: {parts: Array<{text?: string}>};
            finalResponse?: {parts: Array<{text?: string}>};
          }>;
        }>('/apps/testApp/eval_sets/set_one/evals/case_1');
        expect(getCaseRes.status).toBe(200);
        expect(getCaseRes.data?.evalId).toBe('case_1');
        expect(getCaseRes.data?.conversation).toHaveLength(1);
        expect(
          getCaseRes.data?.conversation[0].userContent.parts[0]?.text,
        ).toBe('Hi');
        expect(
          getCaseRes.data?.conversation[0].finalResponse?.parts[0]?.text,
        ).toBe('Event 2');

        // 6b. Return 404 when getting a missing eval case or missing eval set
        await expect(
          evalClient.get('/apps/testApp/eval_sets/set_one/evals/missing_case'),
        ).rejects.toMatchObject({response: {status: 404}});
        await expect(
          evalClient.get('/apps/testApp/eval_sets/missing_set/evals/case_1'),
        ).rejects.toMatchObject({response: {status: 404}});

        // 6c. Reject PUT when body evalId does not match route evalCaseId
        await expect(
          evalClient.put('/apps/testApp/eval_sets/set_one/evals/case_1', {
            evalId: 'different_id',
            conversation: getCaseRes.data?.conversation ?? [],
          }),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              error: expect.stringMatching(
                /Eval id in EvalCase should match the eval id in the API route/,
              ),
            },
          },
        });

        // 6d. Update the eval case (with matching evalId and with empty evalId)
        const putResMatching = await evalClient.put(
          '/apps/testApp/eval_sets/set_one/evals/case_1',
          {
            evalId: 'case_1',
            conversation: getCaseRes.data?.conversation ?? [],
            creationTimestamp: 999,
          },
        );
        expect(putResMatching.status).toBe(200);

        const putResEmptyId = await evalClient.put(
          '/apps/testApp/eval_sets/set_one/evals/case_1',
          {
            evalId: '',
            conversation: getCaseRes.data?.conversation ?? [],
            creationTimestamp: 1000,
          },
        );
        expect(putResEmptyId.status).toBe(200);

        const updatedCaseRes = await evalClient.get<{
          evalId: string;
          creationTimestamp: number;
        }>('/apps/testApp/eval_sets/set_one/evals/case_1');
        expect(updatedCaseRes.data?.evalId).toBe('case_1');
        expect(updatedCaseRes.data?.creationTimestamp).toBe(1000);

        // 6e. Return 404 when updating a missing eval case
        await expect(
          evalClient.put(
            '/apps/testApp/eval_sets/set_one/evals/non_existent_case',
            {
              evalId: 'non_existent_case',
              conversation: [],
            },
          ),
        ).rejects.toMatchObject({response: {status: 404}});

        // 7. Run the eval set
        const runEvalRes = await evalClient.post<
          Array<Record<string, unknown>>
        >('/apps/testApp/eval_sets/set_one/run_eval', {
          evalIds: ['case_1'],
          evalMetrics: [
            {metric_name: 'tool_trajectory_avg_score', threshold: 1.0},
            {metric_name: 'response_match_score', threshold: 0.8},
          ],
        });
        expect(runEvalRes.status).toBe(200);
        expect(runEvalRes.data).toHaveLength(1);
        expect(runEvalRes.data?.[0].evalId).toBe('case_1');
        expect(runEvalRes.data?.[0].evalSetId).toBe('set_one');
        expect(runEvalRes.data?.[0].finalEvalStatus).toBe(EvalStatus.PASSED);
        expect(runEvalRes.data?.[0].sessionDetails).toBeDefined();
        expect(runEvalRes.data?.[0]).not.toHaveProperty('eval_id');
        expect(runEvalRes.data?.[0]).not.toHaveProperty('final_eval_status');
        expect(runEvalRes.data?.[0]).not.toHaveProperty('session_details');

        // 8. List persisted eval results
        const listResultsRes = await evalClient.get<string[]>(
          '/apps/testApp/eval_results',
        );
        expect(listResultsRes.status).toBe(200);
        expect(listResultsRes.data).toHaveLength(1);

        // 9. Get persisted eval result by ID
        const resultId = listResultsRes.data![0];
        const getResultRes = await evalClient.get<{
          evalSetResultId: string;
          evalSetId: string;
          evalCaseResults: Array<Record<string, unknown>>;
        }>(`/apps/testApp/eval_results/${resultId}`);
        expect(getResultRes.status).toBe(200);
        expect(getResultRes.data?.evalSetId).toBe('set_one');
        expect(getResultRes.data?.evalCaseResults).toHaveLength(1);
        expect(getResultRes.data?.evalCaseResults[0].evalId).toBe('case_1');
        expect(getResultRes.data?.evalCaseResults[0].evalSetId).toBe('set_one');
        expect(getResultRes.data?.evalCaseResults[0].finalEvalStatus).toBe(
          EvalStatus.PASSED,
        );
        expect(
          getResultRes.data?.evalCaseResults[0].overallEvalMetricResults,
        ).toHaveLength(2);
        expect(
          getResultRes.data?.evalCaseResults[0].evalMetricResultPerInvocation,
        ).toHaveLength(1);
        expect(
          getResultRes.data?.evalCaseResults[0].sessionDetails,
        ).toBeDefined();
        expect(getResultRes.data?.evalCaseResults[0]).not.toHaveProperty(
          'eval_id',
        );
        expect(getResultRes.data?.evalCaseResults[0]).not.toHaveProperty(
          'final_eval_status',
        );
        expect(getResultRes.data?.evalCaseResults[0]).not.toHaveProperty(
          'session_details',
        );

        // 10. Return 404 for missing or traversal eval result ID
        await expect(
          evalClient.get('/apps/testApp/eval_results/non_existent_result'),
        ).rejects.toMatchObject({response: {status: 404}});
        await expect(
          evalClient.get('/apps/testApp/eval_results/..%2Fsecret'),
        ).rejects.toMatchObject({
          response: {
            status: 404,
            data: {error: expect.stringMatching(/path separators/)},
          },
        });

        // 11. Return 500 when stored eval result JSON is corrupt
        const historyDir = path.join(
          tempAgentsDir,
          'testApp',
          '.adk',
          'eval_history',
        );
        fs.writeFileSync(
          path.join(historyDir, 'corrupt_result.evalset_result.json'),
          '{not valid json',
          'utf-8',
        );
        await expect(
          evalClient.get('/apps/testApp/eval_results/corrupt_result'),
        ).rejects.toMatchObject({response: {status: 500}});

        // 12. Delete the eval case and verify it is removed
        const deleteCaseRes = await evalClient.delete(
          '/apps/testApp/eval_sets/set_one/evals/case_1',
        );
        expect(deleteCaseRes.status).toBe(200);
        await expect(
          evalClient.get('/apps/testApp/eval_sets/set_one/evals/case_1'),
        ).rejects.toMatchObject({response: {status: 404}});

        // 13. Return 404 when deleting an already-deleted or missing eval case
        await expect(
          evalClient.delete('/apps/testApp/eval_sets/set_one/evals/case_1'),
        ).rejects.toMatchObject({response: {status: 404}});
      } finally {
        await evalServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it('validates eval set requests and serves them under the /dev prefix', async () => {
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-eval-api-validation-test-'),
      );
      const evalServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await evalServer.start();
      const evalClient = new HttpClient(evalServer.url);

      try {
        // Create through the /dev prefix that the web UI uses.
        const createRes = await evalClient.post(
          '/dev/apps/testApp/eval_sets/dev_set',
          {},
        );
        expect(createRes.status).toBe(200);

        // Reject a second create for the same eval set.
        await expect(
          evalClient.post('/apps/testApp/eval_sets/dev_set', {}),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              error: 'EvalSet dev_set already exists for app testApp.',
            },
          },
        });

        const listRes = await evalClient.get<string[]>(
          '/dev/apps/testApp/eval_sets',
        );
        expect(listRes.data).toEqual(['dev_set']);

        const evalSetsManager = new LocalEvalSetsManager(tempAgentsDir);
        evalSetsManager.addEvalCase('testApp', 'dev_set', {
          evalId: 'case_1',
          conversation: [],
        });

        const listEvalsRes = await evalClient.get<string[]>(
          '/dev/apps/testApp/eval_sets/dev_set/evals',
        );
        expect(listEvalsRes.data).toEqual(['case_1']);

        const getCaseRes = await evalClient.get<{evalId: string}>(
          '/dev/apps/testApp/eval_sets/dev_set/evals/case_1',
        );
        expect(getCaseRes.data?.evalId).toBe('case_1');

        // Reject a PUT body that is an array.
        await expect(
          evalClient.put('/dev/apps/testApp/eval_sets/dev_set/evals/case_1', [
            {conversation: []},
          ]),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {error: 'Invalid EvalCase: expected a JSON object.'},
          },
        });

        // Reject a PUT body whose evalId is not a string.
        await expect(
          evalClient.put('/apps/testApp/eval_sets/dev_set/evals/case_1', {
            evalId: 123,
            conversation: [],
          }),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {error: 'Invalid EvalCase: evalId must be a string.'},
          },
        });

        const deleteRes = await evalClient.delete(
          '/dev/apps/testApp/eval_sets/dev_set/evals/case_1',
        );
        expect(deleteRes.status).toBe(200);
      } finally {
        await evalServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it('lists registered evaluation metrics from /apps/:appName/eval_metrics and /dev/apps/:appName/metrics-info', async () => {
      const expectedMetrics = getRegisteredEvalMetrics();

      const evalMetricsRes = await client.get<MetricInfo[]>(
        '/apps/testApp/eval_metrics',
      );
      expect(evalMetricsRes.status).toBe(200);
      expect(evalMetricsRes.data).toEqual(expectedMetrics);

      const devMetricsInfoRes = await client.get<ListMetricsInfoResponse>(
        '/dev/apps/testApp/metrics-info',
      );
      expect(devMetricsInfoRes.status).toBe(200);
      expect(devMetricsInfoRes.data).toEqual({metricsInfo: expectedMetrics});
    });

    it('does not load the .env file of an app that the loader does not know', async () => {
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-unknown-app-env-test-'),
      );
      const envKey = 'ADK_UNKNOWN_APP_ENV_SENTINEL';
      fs.mkdirSync(path.join(tempAgentsDir, 'ghostApp'));
      fs.writeFileSync(
        path.join(tempAgentsDir, 'ghostApp', '.env'),
        `${envKey}=loaded\n`,
      );
      const rejectingLoader = {
        listAgents: () => Promise.resolve([]),
        getAgentFile: (name: string) =>
          Promise.reject(new Error(`Agent '${name}' not found`)),
      } as unknown as AgentLoader;
      const envServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader: rejectingLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await envServer.start();
      const envClient = new HttpClient(envServer.url);

      try {
        await sessionService.createSession({
          appName: 'ghostApp',
          userId: 'testUser',
          sessionId: 'ghostSession',
        });

        await expect(
          envClient.post('/run', {
            appName: 'ghostApp',
            userId: 'testUser',
            sessionId: 'ghostSession',
            newMessage: {role: 'user', parts: [{text: 'Hello'}]},
          }),
        ).rejects.toMatchObject({response: {status: 500}});
        expect(process.env[envKey]).toBeUndefined();
      } finally {
        delete process.env[envKey];
        await envServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it('reports a thrown non-Error value as readable text when listing eval results fails', async () => {
      const listSpy = vi
        .spyOn(LocalEvalSetResultsManager.prototype, 'listEvalSetResults')
        .mockImplementation(() => {
          throw {code: 'EIO'};
        });
      const evalServer = new AdkApiServer({
        agentsDir: os.tmpdir(),
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
      });
      await evalServer.start();
      const evalClient = new HttpClient(evalServer.url);

      try {
        await expect(
          evalClient.get('/apps/testApp/eval_results'),
        ).rejects.toMatchObject({
          response: {
            status: 500,
            data: {error: 'Failed to list eval results: {"code":"EIO"}'},
          },
        });
      } finally {
        listSpy.mockRestore();
        await evalServer.stop();
      }
    });
  });
});

interface RawResponse {
  status: number;
  body: string;
}

/**
 * Sends a request with the path exactly as given. `fetch` normalizes `..` and
 * `%2E%2E` path segments on the client, so traversal paths need this helper.
 */
function sendRawRequest(
  baseUrl: string,
  {method, rawPath, body}: {method: string; rawPath: string; body?: unknown},
): Promise<RawResponse> {
  const target = new URL(baseUrl);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: rawPath,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : undefined,
      },
      (res) => {
        let text = '';
        res.setEncoding('utf-8');
        res.on('data', (chunk: string) => {
          text += chunk;
        });
        res.on('end', () => resolve({status: res.statusCode ?? 0, body: text}));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

/**
 * Opens a `/run_live` WebSocket and resolves with the close code that the
 * server sends.
 */
function getRunLiveCloseCode(baseUrl: string, query: string): Promise<number> {
  const target = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: target.hostname,
      port: target.port,
      path: `/run_live?${query}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': Buffer.from('1234567890123456').toString('base64'),
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (_res, socket, head) => {
      let buf = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      const tryParseClose = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const len = buf[1] & 0x7f;
          if (buf.length < 2 + len) {
            return;
          }
          const payload = buf.subarray(2, 2 + len);
          buf = buf.subarray(2 + len);
          if (opcode === 0x08) {
            socket.destroy();
            resolve(payload.readUInt16BE(0));
            return;
          }
        }
      };
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, Buffer.from(chunk)]);
        tryParseClose();
      });
      socket.on('end', () => reject(new Error('Socket ended without close.')));
      socket.on('error', reject);
      tryParseClose();
    });
    req.on('error', reject);
    req.end();
  });
}

describe('AdkApiServer path validation', () => {
  const AGENT_SECRET_KEY = 'ADK_TEST_AGENT_SECRET';
  const OUTSIDE_SECRET_KEY = 'ADK_TEST_OUTSIDE_SECRET';

  let rootDir: string;
  let agentsDir: string;
  let sessionService: BaseSessionService;
  let server: AdkApiServer;

  const newMessage = {role: 'user', parts: [{text: 'Hello'}]};

  function createLoader(): AgentLoader {
    return {
      listAgents: () => Promise.resolve(['testApp']),
      getAgentFile: (appName: string) => {
        if (appName !== 'testApp') {
          return Promise.reject(new Error(`Agent '${appName}' not found.`));
        }
        return Promise.resolve({
          retain: () => ({
            async [Symbol.asyncDispose](): Promise<void> {
              return;
            },
          }),
          load() {
            return Promise.resolve(TEST_AGENT);
          },
        });
      },
    } as unknown as AgentLoader;
  }

  async function startServer(serverAgentsDir: string): Promise<void> {
    server = new AdkApiServer({
      agentsDir: serverAgentsDir,
      agentLoader: createLoader(),
      sessionService,
      memoryService: new InMemoryMemoryService(),
      artifactService: new InMemoryArtifactService(),
    });
    await server.start();
  }

  beforeEach(async () => {
    delete process.env[AGENT_SECRET_KEY];
    delete process.env[OUTSIDE_SECRET_KEY];
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-path-validation-'));
    agentsDir = path.join(rootDir, 'agents');
    fs.mkdirSync(path.join(agentsDir, 'testApp'), {recursive: true});
    fs.writeFileSync(
      path.join(agentsDir, 'testApp', '.env'),
      `${AGENT_SECRET_KEY}=agent\n`,
    );
    fs.writeFileSync(
      path.join(rootDir, '.env'),
      `${OUTSIDE_SECRET_KEY}=root\n`,
    );
    fs.mkdirSync(path.join(rootDir, 'outside_secret'));
    fs.writeFileSync(
      path.join(rootDir, 'outside_secret', '.env'),
      `${OUTSIDE_SECRET_KEY}=outside\n`,
    );
    fs.mkdirSync(path.join(rootDir, 'outside'));
    sessionService = new InMemorySessionService();
    await startServer(agentsDir);
  });

  afterEach(async () => {
    await server.stop();
    fs.rmSync(rootDir, {recursive: true, force: true});
    delete process.env[AGENT_SECRET_KEY];
    delete process.env[OUTSIDE_SECRET_KEY];
  });

  describe('eval set routes', () => {
    const invalidAppNames = ['..%2Foutside', '..', 'foo%5Cbar'];
    const invalidEvalSetIds = [
      '..%2Foutside',
      '..',
      'invalid-id!',
      'foo%5Cbar',
    ];
    const routes: Array<{
      name: string;
      method: string;
      buildPath: (appName: string, evalSetId: string) => string;
      body?: unknown;
    }> = [
      {
        name: 'POST eval_sets/:evalSetId',
        method: 'POST',
        buildPath: (a, s) => `/apps/${a}/eval_sets/${s}`,
        body: {},
      },
      {
        name: 'POST add_session',
        method: 'POST',
        buildPath: (a, s) => `/apps/${a}/eval_sets/${s}/add_session`,
        body: {evalId: 'case_1', sessionId: 'session_1', userId: 'user_1'},
      },
      {
        name: 'GET evals',
        method: 'GET',
        buildPath: (a, s) => `/apps/${a}/eval_sets/${s}/evals`,
      },
      {
        name: 'POST run_eval',
        method: 'POST',
        buildPath: (a, s) => `/apps/${a}/eval_sets/${s}/run_eval`,
        body: {},
      },
    ];

    describe.each(routes)('$name', ({method, buildPath, body}) => {
      it.each(invalidAppNames)(
        'returns 400 for appName %s',
        async (appName) => {
          const response = await sendRawRequest(server.url, {
            method,
            rawPath: buildPath(appName, 'set_one'),
            body,
          });

          expect(response.status).toBe(400);
          expect(JSON.parse(response.body).error).toMatch(/appName/);
        },
      );

      it.each(invalidEvalSetIds)(
        'returns 400 for evalSetId %s',
        async (evalSetId) => {
          const response = await sendRawRequest(server.url, {
            method,
            rawPath: buildPath('testApp', evalSetId),
            body,
          });

          expect(response.status).toBe(400);
          expect(JSON.parse(response.body).error).toMatch(
            /evalSetId|eval set ID/,
          );
        },
      );
    });

    it.each(invalidAppNames)(
      'returns 400 from GET eval_sets for appName %s',
      async (appName) => {
        const response = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/${appName}/eval_sets`,
        });

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body).error).toMatch(/appName/);
      },
    );

    it.each(invalidAppNames)(
      'returns 400 from GET eval_metrics for appName %s',
      async (appName) => {
        const response = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/${appName}/eval_metrics`,
        });

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body).error).toMatch(/appName/);
      },
    );

    it.each(invalidAppNames)(
      'returns 400 from GET /dev/apps/:appName/metrics-info for appName %s',
      async (appName) => {
        const response = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/dev/apps/${appName}/metrics-info`,
        });

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body).error).toMatch(/appName/);
      },
    );

    it('does not create an eval set outside agentsDir', async () => {
      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/apps/..%2Foutside/eval_sets/set_one',
        body: {},
      });

      expect(response.status).toBe(400);
      expect(fs.readdirSync(path.join(rootDir, 'outside'))).toEqual([]);
      expect(fs.existsSync(path.join(rootDir, 'set_one.evalset.json'))).toBe(
        false,
      );
    });

    it('does not list eval sets outside agentsDir', async () => {
      fs.writeFileSync(
        path.join(rootDir, 'outside', 'planted.evalset.json'),
        '[]',
      );

      const response = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath: '/apps/..%2Foutside/eval_sets',
      });

      expect(response.status).toBe(400);
      expect(response.body).not.toContain('planted');
    });
  });

  describe('.env loading', () => {
    it.each([
      ['a traversal appName', {appName: '../outside_secret'}],
      ['an empty appName', {appName: ''}],
      ['a missing appName', {}],
    ])(
      'POST /run returns 400 for %s and loads no .env',
      async (_label, fields) => {
        await sessionService.createSession({
          appName: '../outside_secret',
          userId: 'user_1',
          sessionId: 'session_1',
        });

        const response = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            ...fields,
            userId: 'user_1',
            sessionId: 'session_1',
            newMessage,
          },
        });

        expect(response.status).toBe(400);
        expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
      },
    );

    it.each([
      ['a traversal appName', {appName: '../outside_secret'}],
      ['an empty appName', {appName: ''}],
      ['a missing appName', {}],
    ])(
      'POST /run_sse returns 400 for %s and loads no .env',
      async (_label, fields) => {
        await sessionService.createSession({
          appName: '../outside_secret',
          userId: 'user_1',
          sessionId: 'session_1',
        });

        const response = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/run_sse',
          body: {
            ...fields,
            userId: 'user_1',
            sessionId: 'session_1',
            newMessage,
          },
        });

        expect(response.status).toBe(400);
        expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
      },
    );

    it('POST /run returns 500 for an unknown appName and loads no .env', async () => {
      await sessionService.createSession({
        appName: 'ghost',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/run',
        body: {
          appName: 'ghost',
          userId: 'user_1',
          sessionId: 'session_1',
          newMessage,
        },
      });

      expect(response.status).toBe(500);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('POST /api/reasoning_engine fails for a traversal appName and loads no .env', async () => {
      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/api/reasoning_engine',
        body: {
          input: {
            appName: '../outside_secret',
            userId: 'user_1',
            sessionId: 'session_1',
            newMessage,
          },
        },
      });

      expect([400, 500]).toContain(response.status);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('/run_live closes with 1008 for a traversal appName and loads no .env', async () => {
      await sessionService.createSession({
        appName: '../outside_secret',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const code = await getRunLiveCloseCode(
        server.url,
        'app_name=../outside_secret&user_id=user_1&session_id=session_1',
      );

      expect(code).toBe(1008);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('/run_live closes with 1011 for an unknown appName and loads no .env', async () => {
      await sessionService.createSession({
        appName: 'ghost',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const code = await getRunLiveCloseCode(
        server.url,
        'app_name=ghost&user_id=user_1&session_id=session_1',
      );

      expect(code).toBe(1011);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('run_eval returns 400 for a traversal appName and loads no .env', async () => {
      fs.writeFileSync(
        path.join(rootDir, 'outside_secret', 'set_one.evalset.json'),
        '[]',
      );

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/apps/..%2Foutside_secret/eval_sets/set_one/run_eval',
        body: {},
      });

      expect(response.status).toBe(400);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('run_eval returns 500 for an unknown appName and loads no .env', async () => {
      fs.mkdirSync(path.join(agentsDir, 'ghost'));
      fs.writeFileSync(
        path.join(agentsDir, 'ghost', 'set_one.evalset.json'),
        '[]',
      );

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/apps/ghost/eval_sets/set_one/run_eval',
        body: {},
      });

      expect(response.status).toBe(500);
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('POST /run loads the .env of a registered agent', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/run',
        body: {
          appName: 'testApp',
          userId: 'user_1',
          sessionId: 'session_1',
          newMessage,
        },
      });

      expect(response.status).toBe(200);
      expect(process.env[AGENT_SECRET_KEY]).toBe('agent');
      expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
    });

    it('POST /run loads the .env next to a single-file agentsDir', async () => {
      await server.stop();
      const agentFilePath = path.join(agentsDir, 'testApp', 'agent.ts');
      fs.writeFileSync(agentFilePath, '');
      await startServer(agentFilePath);
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/run',
        body: {
          appName: 'testApp',
          userId: 'user_1',
          sessionId: 'session_1',
          newMessage,
        },
      });

      expect(response.status).toBe(200);
      expect(process.env[AGENT_SECRET_KEY]).toBe('agent');
    });

    describe('with a real AgentLoader', () => {
      const prototypeNames = [
        'constructor',
        'toString',
        'hasOwnProperty',
        'valueOf',
      ];
      let realLoader: AgentLoader;

      beforeEach(async () => {
        await server.stop();
        realLoader = new AgentLoader(agentsDir);
        server = new AdkApiServer({
          agentsDir,
          agentLoader: realLoader,
          sessionService,
          memoryService: new InMemoryMemoryService(),
          artifactService: new InMemoryArtifactService(),
        });
        await server.start();
      });

      afterEach(async () => {
        await realLoader.disposeAll();
      });

      it.each(prototypeNames)(
        'POST /run returns 500 for appName %s and loads no .env',
        async (appName) => {
          await sessionService.createSession({
            appName,
            userId: 'user_1',
            sessionId: 'session_1',
          });

          const response = await sendRawRequest(server.url, {
            method: 'POST',
            rawPath: '/run',
            body: {
              appName,
              userId: 'user_1',
              sessionId: 'session_1',
              newMessage,
            },
          });

          expect(response.status).toBe(500);
          expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
        },
      );

      it.each(prototypeNames)(
        '/run_live closes with 1011 for appName %s and loads no .env',
        async (appName) => {
          await sessionService.createSession({
            appName,
            userId: 'user_1',
            sessionId: 'session_1',
          });

          const code = await getRunLiveCloseCode(
            server.url,
            `app_name=${appName}&user_id=user_1&session_id=session_1`,
          );

          expect(code).toBe(1011);
          expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
        },
      );

      it.each(prototypeNames)(
        'run_eval returns 500 for appName %s and loads no .env',
        async (appName) => {
          fs.mkdirSync(path.join(agentsDir, appName));
          fs.writeFileSync(
            path.join(agentsDir, appName, 'set_one.evalset.json'),
            '[]',
          );

          const response = await sendRawRequest(server.url, {
            method: 'POST',
            rawPath: `/apps/${appName}/eval_sets/set_one/run_eval`,
            body: {},
          });

          expect(response.status).toBe(500);
          expect(process.env[OUTSIDE_SECRET_KEY]).toBeUndefined();
        },
      );
    });
  });
});

class MapAgentLoader extends BaseAgentLoader implements CachingAgentLoader {
  readonly evictedNames: string[] = [];
  private readonly cache = new Map<string, adk.RunnableRoot | App>();

  constructor(private readonly entries: Map<string, adk.RunnableRoot | App>) {
    super();
  }

  removeAgentFromCache(agentName: string): void {
    this.evictedNames.push(agentName);
    this.cache.delete(agentName);
  }

  override async listAgents(): Promise<string[]> {
    return [...this.entries.keys()].sort();
  }

  override async getAgentFile(agentName: string): Promise<AgentFileHandle> {
    let entry = this.cache.get(agentName);
    if (!entry) {
      entry = this.entries.get(agentName);
      if (!entry) {
        throw new Error(`Agent '${agentName}' not found.`);
      }
      this.cache.set(agentName, entry);
    }
    const resolvedEntry = entry;
    return {
      load: async () => resolvedEntry,
      retain: () => ({
        async [Symbol.asyncDispose](): Promise<void> {},
      }),
      async [Symbol.asyncDispose](): Promise<void> {},
    };
  }
}

class ReplyAgent extends LlmAgent {
  constructor(
    name: string,
    private readonly replyText: string,
    tools: adk.ToolUnion[] = [],
  ) {
    super({
      name,
      model: 'gemini-flash-latest',
      instruction: 'Reply deterministically.',
      tools,
    });
  }

  override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      branch: context.branch,
      content: {role: 'model', parts: [{text: this.replyText}]},
    });
  }

  override async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(context);
  }
}

class CountingToolset extends BaseToolset {
  closeCalls = 0;

  override async getTools(): Promise<adk.BaseTool[]> {
    return [];
  }

  override async close(): Promise<void> {
    this.closeCalls += 1;
  }
}

describe('AdkApiServer custom BaseAgentLoader and reload support', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('serves a custom BaseAgentLoader without readReadme and updates currentAppNameRef', async () => {
    const alphaAgent = new ReplyAgent('alphaAgent', 'alpha reply');
    const betaAgent = new ReplyAgent('betaAgent', 'beta reply');
    const customLoader = new MapAgentLoader(
      new Map<string, adk.RunnableRoot | App>([
        ['alphaApp', alphaAgent],
        ['betaApp', betaAgent],
      ]),
    );
    const sessionService = new InMemorySessionService();
    const serverOptions: ServerOptions = {
      agentLoader: customLoader,
      sessionService,
    };
    const apiServer = new AdkApiServer(serverOptions);
    await apiServer.start();
    const client = new HttpClient(apiServer.url);

    try {
      expect(isSharedValue(apiServer.currentAppNameRef)).toBe(true);
      expect(apiServer.currentAppNameRef.value).toBe('');

      const listRes = await client.get<string[]>('/list-apps');
      expect(listRes.data).toEqual(['alphaApp', 'betaApp']);

      const graphRes = await client.get<{
        name: string;
        readme?: string;
        root_agent: {name: string};
      }>('/dev/apps/alphaApp/build_graph');
      expect(graphRes.data).toMatchObject({
        name: 'alphaApp',
        root_agent: {name: 'alphaAgent'},
      });
      expect(graphRes.data?.readme).toBeUndefined();

      await sessionService.createSession({
        appName: 'alphaApp',
        userId: 'user-1',
        sessionId: 'sess-alpha',
      });
      const alphaRun = await client.post<Event[]>('/run', {
        appName: 'alphaApp',
        userId: 'user-1',
        sessionId: 'sess-alpha',
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
      });
      expect(alphaRun.data?.[0]?.content?.parts?.[0]?.text).toBe('alpha reply');
      expect(apiServer.currentAppNameRef.value).toBe('alphaApp');

      await sessionService.createSession({
        appName: 'betaApp',
        userId: 'user-1',
        sessionId: 'sess-beta',
      });
      await client.post<Event[]>('/run', {
        appName: 'betaApp',
        userId: 'user-1',
        sessionId: 'sess-beta',
        newMessage: {role: 'user', parts: [{text: 'hi'}]},
      });
      expect(apiServer.currentAppNameRef.value).toBe('betaApp');
    } finally {
      await apiServer.stop();
    }
  });

  it('retires and recreates a cached Runner when runnersToClean or file reload fires', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-custom-loader-reload-'),
    );
    tempDirs.push(tempDir);
    // Keep appDir empty until the file-reload step so macOS FSEvents cannot
    // deliver a coalesced pre-startup write notification during turns 1-3.
    const appDir = path.join(tempDir, 'hotApp');
    fs.mkdirSync(appDir, {recursive: true});
    const entryFile = path.join(appDir, 'agent.ts');

    const firstToolset = new CountingToolset();
    const firstAgent = new ReplyAgent('hotAgent', 'version one', [
      firstToolset,
    ]);
    const entries = new Map<string, adk.RunnableRoot | App>([
      ['hotApp', firstAgent],
    ]);
    const customLoader = new MapAgentLoader(entries);
    const sessionService = new InMemorySessionService();
    const apiServer = new AdkApiServer({
      agentsDir: tempDir,
      agentLoader: customLoader,
      reloadAgents: true,
      sessionService,
    });
    await apiServer.start();
    const client = new HttpClient(apiServer.url);

    try {
      await sessionService.createSession({
        appName: 'hotApp',
        userId: 'user-1',
        sessionId: 'sess-1',
      });

      const initialRun = await client.post<Event[]>('/run', {
        appName: 'hotApp',
        userId: 'user-1',
        sessionId: 'sess-1',
        newMessage: {role: 'user', parts: [{text: 'turn 1'}]},
      });
      expect(initialRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'version one',
      );
      // Runner.runAsync closes toolsets once at the end of each turn.
      expect(firstToolset.closeCalls).toBe(1);

      // A second turn with runnersToClean empty reuses the cached Runner, so
      // close() runs only once for the turn itself (1 -> 2).
      await client.post<Event[]>('/run', {
        appName: 'hotApp',
        userId: 'user-1',
        sessionId: 'sess-1',
        newMessage: {role: 'user', parts: [{text: 'turn 2'}]},
      });
      expect(firstToolset.closeCalls).toBe(2);

      // Even with the same agent instance, marking runnersToClean retires and
      // closes the previous Runner (+1) before the new Runner executes its turn
      // (+1), advancing closeCalls by 2 (2 -> 4).
      apiServer.runnersToClean.add('hotApp');
      await client.post<Event[]>('/run', {
        appName: 'hotApp',
        userId: 'user-1',
        sessionId: 'sess-1',
        newMessage: {role: 'user', parts: [{text: 'turn 3'}]},
      });
      expect(firstToolset.closeCalls).toBe(4);
      expect(apiServer.runnersToClean.has('hotApp')).toBe(false);

      // Writing a watched agent file evicts the loader cache and marks the
      // runner for cleanup so the previous Runner is retired (+1 -> 5) and the
      // updated agent runs on the next request.
      const updatedAgent = new ReplyAgent('hotAgent', 'version two');
      entries.set('hotApp', updatedAgent);
      let pollCount = 0;
      fs.writeFileSync(entryFile, '// v2\n');

      await vi.waitFor(
        () => {
          if (!apiServer.runnersToClean.has('hotApp')) {
            pollCount += 1;
            if (pollCount % 10 === 0) {
              fs.writeFileSync(entryFile, `// v2-${pollCount}\n`);
            }
          }
          expect(customLoader.evictedNames).toContain('hotApp');
          expect(apiServer.runnersToClean.has('hotApp')).toBe(true);
        },
        {timeout: 5000, interval: 25},
      );

      const reloadedRun = await client.post<Event[]>('/run', {
        appName: 'hotApp',
        userId: 'user-1',
        sessionId: 'sess-1',
        newMessage: {role: 'user', parts: [{text: 'turn 4'}]},
      });
      expect(reloadedRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'version two',
      );
      expect(firstToolset.closeCalls).toBe(5);
    } finally {
      await apiServer.stop();
    }
  });

  it('reloads a single-file agentsDir across consecutive atomic saves while ignoring sibling files', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-single-file-atomic-reload-'),
    );
    tempDirs.push(tempDir);
    const watchedFile = path.join(tempDir, 'singleAgent.ts');
    const siblingFile = path.join(tempDir, 'siblingAgent.ts');
    fs.writeFileSync(watchedFile, '// v1\n');
    fs.writeFileSync(siblingFile, '// sibling v1\n');

    const entries = new Map<string, adk.RunnableRoot | App>([
      ['singleAgent', new ReplyAgent('singleAgent', 'atomic one')],
      ['siblingAgent', new ReplyAgent('siblingAgent', 'sibling one')],
    ]);
    const customLoader = new MapAgentLoader(entries);
    const sessionService = new InMemorySessionService();
    const apiServer = new AdkApiServer({
      agentsDir: watchedFile,
      agentLoader: customLoader,
      reloadAgents: true,
      sessionService,
    });
    await apiServer.start();
    const client = new HttpClient(apiServer.url);

    try {
      // Wait for one initial watch delivery so macOS FSEvents' startup batch
      // flushes before tracking per-save evictions.
      let warmupPolls = 0;
      fs.writeFileSync(watchedFile, '// v1-ready\n');
      await vi.waitFor(
        () => {
          if (!apiServer.runnersToClean.has('singleAgent')) {
            warmupPolls += 1;
            if (warmupPolls % 10 === 0) {
              fs.writeFileSync(watchedFile, `// v1-ready-${warmupPolls}\n`);
            }
          }
          expect(apiServer.runnersToClean.has('singleAgent')).toBe(true);
        },
        {timeout: 5000, interval: 25},
      );

      await sessionService.createSession({
        appName: 'singleAgent',
        userId: 'user-1',
        sessionId: 'sess-atomic',
      });
      await sessionService.createSession({
        appName: 'siblingAgent',
        userId: 'user-1',
        sessionId: 'sess-sibling',
      });

      const initialRun = await client.post<Event[]>('/run', {
        appName: 'singleAgent',
        userId: 'user-1',
        sessionId: 'sess-atomic',
        newMessage: {role: 'user', parts: [{text: 'turn 1'}]},
      });
      expect(initialRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'atomic one',
      );
      const initialSiblingRun = await client.post<Event[]>('/run', {
        appName: 'siblingAgent',
        userId: 'user-1',
        sessionId: 'sess-sibling',
        newMessage: {role: 'user', parts: [{text: 'sibling turn 1'}]},
      });
      expect(initialSiblingRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'sibling one',
      );

      customLoader.evictedNames.length = 0;
      apiServer.runnersToClean.clear();

      entries.set(
        'siblingAgent',
        new ReplyAgent('siblingAgent', 'sibling two'),
      );
      const siblingTempOne = path.join(tempDir, 'siblingAgent.save1.tmp.ts');
      fs.writeFileSync(siblingTempOne, '// sibling v2\n');
      fs.renameSync(siblingTempOne, siblingFile);

      entries.set('singleAgent', new ReplyAgent('singleAgent', 'atomic two'));
      const atomicTempOne = path.join(tempDir, '.singleAgent.ts.save1.tmp');
      fs.writeFileSync(atomicTempOne, '// v2\n');
      fs.renameSync(atomicTempOne, watchedFile);

      await vi.waitFor(
        () => {
          expect(customLoader.evictedNames).toContain('singleAgent');
          expect(apiServer.runnersToClean.has('singleAgent')).toBe(true);
        },
        {timeout: 5000, interval: 25},
      );
      expect(new Set(customLoader.evictedNames)).toEqual(
        new Set(['singleAgent']),
      );
      expect([...apiServer.runnersToClean]).toEqual(['singleAgent']);

      const secondRun = await client.post<Event[]>('/run', {
        appName: 'singleAgent',
        userId: 'user-1',
        sessionId: 'sess-atomic',
        newMessage: {role: 'user', parts: [{text: 'turn 2'}]},
      });
      expect(secondRun.data?.[0]?.content?.parts?.[0]?.text).toBe('atomic two');
      const secondSiblingRun = await client.post<Event[]>('/run', {
        appName: 'siblingAgent',
        userId: 'user-1',
        sessionId: 'sess-sibling',
        newMessage: {role: 'user', parts: [{text: 'sibling turn 2'}]},
      });
      expect(secondSiblingRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'sibling one',
      );

      customLoader.evictedNames.length = 0;
      apiServer.runnersToClean.clear();
      fs.writeFileSync(siblingFile, '// sibling v3\n');

      entries.set('singleAgent', new ReplyAgent('singleAgent', 'atomic three'));
      const atomicTempTwo = path.join(tempDir, '.singleAgent.ts.save2.tmp');
      fs.writeFileSync(atomicTempTwo, '// v3\n');
      fs.renameSync(atomicTempTwo, watchedFile);

      await vi.waitFor(
        () => {
          expect(customLoader.evictedNames).toContain('singleAgent');
          expect(apiServer.runnersToClean.has('singleAgent')).toBe(true);
        },
        {timeout: 5000, interval: 25},
      );
      expect(new Set(customLoader.evictedNames)).toEqual(
        new Set(['singleAgent']),
      );
      expect([...apiServer.runnersToClean]).toEqual(['singleAgent']);

      const thirdRun = await client.post<Event[]>('/run', {
        appName: 'singleAgent',
        userId: 'user-1',
        sessionId: 'sess-atomic',
        newMessage: {role: 'user', parts: [{text: 'turn 3'}]},
      });
      expect(thirdRun.data?.[0]?.content?.parts?.[0]?.text).toBe(
        'atomic three',
      );
    } finally {
      await apiServer.stop();
    }
  });

  it('seeds Workflow instruction placeholders when adding a session to an eval set', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-workflow-eval-add-session-'),
    );
    tempDirs.push(tempDir);

    const stepAgent = new LlmAgent({
      name: 'workflowStep',
      model: 'gemini-flash-latest',
      instruction: 'Handle {workflowTopic} in {workflowTone} tone.',
    });
    const rootWorkflow = new Workflow({
      name: 'supportWorkflow',
      edges: [[adk.START, stepAgent]],
    });
    const customLoader = new MapAgentLoader(
      new Map<string, adk.RunnableRoot | App>([['workflowApp', rootWorkflow]]),
    );
    const sessionService = new InMemorySessionService();
    const apiServer = new AdkApiServer({
      agentsDir: tempDir,
      agentLoader: customLoader,
      sessionService,
    });
    await apiServer.start();
    const client = new HttpClient(apiServer.url);

    try {
      await client.post('/apps/workflowApp/eval_sets/workflowSet', {});
      const created = await sessionService.createSession({
        appName: 'workflowApp',
        userId: 'user-1',
        sessionId: 'sess-wf',
        state: {workflowTone: 'friendly'},
      });
      await sessionService.appendEvent({
        session: created,
        event: createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'Help me'}]},
        }),
      });

      const addRes = await client.post(
        '/apps/workflowApp/eval_sets/workflowSet/add_session',
        {
          evalId: 'caseOne',
          sessionId: 'sess-wf',
          userId: 'user-1',
        },
      );
      expect(addRes.status).toBe(200);

      const getCaseRes = await client.get<{
        sessionInput?: {state: Record<string, unknown>};
      }>('/apps/workflowApp/eval_sets/workflowSet/evals/caseOne');
      expect(getCaseRes.data?.sessionInput?.state).toEqual({
        workflowTopic: '',
        workflowTone: 'friendly',
      });
    } finally {
      await apiServer.stop();
    }
  });

  it('invokes registerProcessors once with the active TracerProvider during start', async () => {
    const customLoader = new MapAgentLoader(
      new Map<string, adk.RunnableRoot | App>([
        ['traceApp', new ReplyAgent('traceAgent', 'ok')],
      ]),
    );
    const activeProvider = trace.getTracerProvider();
    const getProviderSpy = vi
      .spyOn(trace, 'getTracerProvider')
      .mockReturnValue(activeProvider);
    const receivedProviders: TracerProvider[] = [];
    const apiServer = new AdkApiServer({
      agentLoader: customLoader,
      registerProcessors: (provider) => {
        receivedProviders.push(provider);
      },
    });

    try {
      await apiServer.start();
      expect(receivedProviders).toEqual([activeProvider]);
    } finally {
      getProviderSpy.mockRestore();
      await apiServer.stop();
    }
  });

  it('invokes the loaded agent module resetData hook between run_eval cases', async () => {
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-run-eval-reset-'),
    );
    tempDirs.push(tempDir);

    fs.writeFileSync(
      path.join(tempDir, 'package.json'),
      JSON.stringify({name: 'run-eval-reset-fixture', type: 'module'}),
      'utf-8',
    );
    fs.symlinkSync(
      path.resolve(process.cwd(), 'node_modules'),
      path.join(tempDir, 'node_modules'),
      'dir',
    );

    const appDir = path.join(tempDir, 'statefulApp');
    fs.mkdirSync(appDir, {recursive: true});
    fs.writeFileSync(
      path.join(appDir, 'agent.ts'),
      [
        `import {BaseAgent, createEvent, type Event, type InvocationContext} from '@google/adk';`,
        `let turnCount = 0;`,
        `class StatefulEvalAgent extends BaseAgent {`,
        `  constructor() { super({name: 'statefulEvalAgent'}); }`,
        `  protected override async *runAsyncImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {`,
        `    turnCount += 1;`,
        `    yield createEvent({`,
        `      invocationId: ctx.invocationId,`,
        `      author: this.name,`,
        `      content: {role: 'model', parts: [{text: 'Turn ' + turnCount}]},`,
        `    });`,
        `  }`,
        `  protected override async *runLiveImpl(ctx: InvocationContext): AsyncGenerator<Event, void, void> {`,
        `    yield* this.runAsyncImpl(ctx);`,
        `  }`,
        `}`,
        `export const rootAgent = new StatefulEvalAgent();`,
        `export function resetData(): void { turnCount = 0; }`,
      ].join('\n'),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(appDir, 'resetSet.evalset.json'),
      JSON.stringify({
        evalSetId: 'resetSet',
        evalCases: [
          {
            evalId: 'firstCase',
            conversation: [
              {
                invocationId: 'inv-1',
                userContent: {role: 'user', parts: [{text: 'ping'}]},
                finalResponse: {role: 'model', parts: [{text: 'Turn 1'}]},
              },
            ],
          },
          {
            evalId: 'secondCase',
            conversation: [
              {
                invocationId: 'inv-2',
                userContent: {role: 'user', parts: [{text: 'pong'}]},
                finalResponse: {role: 'model', parts: [{text: 'Turn 1'}]},
              },
            ],
          },
        ],
      }),
      'utf-8',
    );

    const apiServer = new AdkApiServer({
      agentsDir: tempDir,
      agentFileLoadOptions: {
        compile: true,
        bundle: false,
        minify: false,
      },
    });
    await apiServer.start();
    const client = new HttpClient(apiServer.url);

    try {
      const evalRes = await client.post<
        Array<{evalId: string; finalEvalStatus: EvalStatus}>
      >('/apps/statefulApp/eval_sets/resetSet/run_eval', {
        evalMetrics: [{metric_name: 'response_match_score', threshold: 1.0}],
      });

      expect(evalRes.status).toBe(200);
      expect(evalRes.data).toEqual([
        expect.objectContaining({
          evalId: 'firstCase',
          finalEvalStatus: EvalStatus.PASSED,
        }),
        expect.objectContaining({
          evalId: 'secondCase',
          finalEvalStatus: EvalStatus.PASSED,
        }),
      ]);
    } finally {
      await apiServer.stop();
    }
  });
});
