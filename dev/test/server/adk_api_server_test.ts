/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AGENT_CARD_PATH, AgentCard} from '@a2a-js/sdk';
import * as adk from '@google/adk';
import {
  allowFileUriPrefixes,
  AlreadyExistsError,
  App,
  type ArtifactVersion,
  BaseAgent,
  BaseArtifactService,
  BaseCredentialService,
  BaseLlm,
  type BaseLlmConnection,
  BaseMemoryService,
  BasePlugin,
  BaseSessionService,
  BaseToolset,
  bearerTokenAuthenticator,
  createEvent,
  createResumabilityConfig,
  createSession,
  denyAllFileUris,
  EVAL_SESSION_ID_PREFIX,
  EvalCase,
  EvalSet,
  EvalSetResult,
  EvalSetResultsManager,
  EvalSetsManager,
  EvalStatus,
  Event,
  type FileUriPolicy,
  type FileUriPolicyContext,
  FunctionTool,
  getFunctionCalls,
  getRegisteredEvalMetrics,
  InMemoryArtifactService,
  InMemoryCredentialService,
  InMemoryMemoryService,
  InMemorySessionService,
  InputValidationError,
  INTERNAL_METADATA_PREFIX,
  InvocationContext,
  type ListEvalResultsResponse,
  type ListEvalSetsResponse,
  type ListMetricsInfoResponse,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  LoggingPlugin,
  type MetricInfo,
  node,
  NotFoundError,
  RESTORED_EVENT_KEY,
  type RunEvalResponse,
  Runner,
  Session,
  SessionNotFoundError,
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
import express from 'express';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {z} from 'zod';

import type {
  UpdateMemoryRequest as PublicUpdateMemoryRequest,
  UpdateSessionRequest as PublicUpdateSessionRequest,
} from '@google/adk-devtools';
import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AdkApiServer,
  ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
  type ApiCreateSessionRequest,
  type ApiSaveArtifactRequest,
  AUTH_TOKEN_ENV_VAR,
  type ListAppsResponse,
  type ServerOptions,
  type UpdateMemoryRequest,
  type UpdateSessionRequest,
} from '../../src/server/adk_api_server.js';
import {validateUrlPrefix} from '../../src/server/path_validation_utils.js';
import type {CreateSessionBody} from '../../src/server/session_event_utils.js';
import type {CachingAgentLoader} from '../../src/utils/agent_change_handler.js';
import {AgentLoader} from '../../src/utils/agent_loader.js';
import {
  type AgentFileHandle,
  BaseAgentLoader,
} from '../../src/utils/base_agent_loader.js';
import {AdkLogger} from '../../src/utils/logger.js';
import {isSharedValue} from '../../src/utils/shared_value.js';
import {version} from '../../src/version.js';

const {loadExtraPluginsHook} = vi.hoisted(() => ({
  loadExtraPluginsHook: {
    current: undefined as
      | ((
          actual: typeof import('../../src/utils/plugin_loader.js').loadExtraPlugins,
          ...args: Parameters<
            typeof import('../../src/utils/plugin_loader.js').loadExtraPlugins
          >
        ) => ReturnType<
          typeof import('../../src/utils/plugin_loader.js').loadExtraPlugins
        >)
      | undefined,
  },
}));

vi.mock('../../src/utils/plugin_loader.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/plugin_loader.js')>();
  return {
    ...actual,
    loadExtraPlugins: (...args: Parameters<typeof actual.loadExtraPlugins>) => {
      if (loadExtraPluginsHook.current) {
        return loadExtraPluginsHook.current(actual.loadExtraPlugins, ...args);
      }
      return actual.loadExtraPlugins(...args);
    },
  };
});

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

  patch<T>(url: string, body?: unknown) {
    return this.request<T>(url, {method: 'PATCH', body});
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
    vi.stubEnv(AUTH_TOKEN_ENV_VAR, undefined);
    vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, undefined);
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
      enableDevRoutes: true,
    });
    await server.start();

    client = new HttpClient(server.url);
  });

  afterEach(async () => {
    await server.stop();
    vi.unstubAllEnvs();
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

  /**
   * Sends a raw HTTP/1.1 request over TCP and resolves with the response status
   * line. Needed to deliver duplicate `Host:` lines, which `http.request`
   * collapses before writing to the socket.
   */
  function sendRawHttpStatusLine(
    url: string,
    rawRequest: string,
  ): Promise<string> {
    const target = new URL(url);
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(
        {host: target.hostname, port: Number(target.port)},
        () => {
          socket.write(rawRequest);
        },
      );
      let buffer = '';
      let settled = false;
      const finish = (statusLine: string) => {
        if (settled) {
          return;
        }
        settled = true;
        socket.destroy();
        resolve(statusLine);
      };
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd !== -1) {
          finish(buffer.slice(0, lineEnd));
        }
      });
      socket.on('end', () => {
        finish(buffer.split('\r\n')[0] ?? '');
      });
      socket.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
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

    it('rejects HTTP GET with duplicate Host headers', async () => {
      const statusLine = await sendRawHttpStatusLine(
        guardServer.url,
        [
          'GET /version HTTP/1.1',
          'Host: localhost',
          'Host: evil.attacker.example',
          'Connection: close',
          '',
          '',
        ].join('\r\n'),
      );
      expect(statusLine).toContain('403 Forbidden');
    });

    it('rejects /run_live WebSocket upgrade with duplicate Host headers', async () => {
      const wsKey = Buffer.from('1234567890123456').toString('base64');
      const statusLine = await sendRawHttpStatusLine(
        guardServer.url,
        [
          'GET /run_live?app_name=testApp&user_id=user1&session_id=session1 HTTP/1.1',
          'Host: localhost',
          'Host: evil.attacker.example',
          'Connection: Upgrade',
          'Upgrade: websocket',
          `Sec-WebSocket-Key: ${wsKey}`,
          'Sec-WebSocket-Version: 13',
          '',
          '',
        ].join('\r\n'),
      );
      expect(statusLine).toContain('403 Forbidden');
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

    it('returns 409 if session with given id already exists', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
      });

      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      try {
        await expect(
          client.post('/apps/testApp/users/testUser/sessions/sessionId', {}),
        ).rejects.toMatchObject({
          response: {status: 409},
          message: 'Session already exists: sessionId',
        });
        expect(getSessionSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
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
        response: {status: 409},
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
        response: {status: 409},
        message: expect.stringContaining('Session already exists: existing'),
      });

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'existing',
      });
      expect(stored?.state).toEqual({original: true});
    });

    it('returns 409 when POST /sessions/:sessionId creates a duplicate without pre-checking getSession', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'race-path-id',
        state: {original: true},
      });

      const getSessionSpy = vi.spyOn(sessionService, 'getSession');

      try {
        await expect(
          client.post('/apps/testApp/users/testUser/sessions/race-path-id', {
            state: {overwritten: true},
          }),
        ).rejects.toMatchObject({
          response: {status: 409},
          message: 'Session already exists: race-path-id',
        });
        expect(getSessionSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
      }

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'race-path-id',
      });
      expect(stored?.state).toEqual({original: true});
    });

    it('returns 409 when POST /sessions creates a duplicate without pre-checking getSession', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'race-body-id',
        state: {original: true},
      });

      const getSessionSpy = vi.spyOn(sessionService, 'getSession');

      try {
        await expect(
          client.post('/apps/testApp/users/testUser/sessions', {
            sessionId: 'race-body-id',
            state: {overwritten: true},
          }),
        ).rejects.toMatchObject({
          response: {status: 409},
          message: 'Session already exists: race-body-id',
        });
        expect(getSessionSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
      }

      const stored = await sessionService.getSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'race-body-id',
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

    it('creates a session from an ApiCreateSessionRequest body with sessionId, state, and events', async () => {
      expectTypeOf<
        Partial<CreateSessionBody>
      >().toEqualTypeOf<ApiCreateSessionRequest>();

      const body: ApiCreateSessionRequest = {
        sessionId: 'typed-session-id',
        state: {theme: 'dark'},
        events: [
          createEvent({
            author: 'user',
            invocationId: 'init-req-inv',
            content: {role: 'user', parts: [{text: 'hello'}]},
          }),
        ],
      };

      const response = await client.post<Session>(
        '/apps/testApp/users/testUser/sessions',
        body,
      );

      expect(response.status).toBe(200);
      expect(response.data?.id).toBe('typed-session-id');
      expect(response.data?.state).toEqual({theme: 'dark'});
      expect(response.data?.events).toHaveLength(1);
    });

    it('patches session state via PATCH without running an agent and strips internal metadata', async () => {
      const created = await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'patchSession',
        state: {existing: 'kept'},
      });
      await sessionService.appendEvent({
        session: created,
        event: createEvent({
          author: 'user',
          invocationId: 'init-inv',
          customMetadata: {
            keep: true,
            [`${INTERNAL_METADATA_PREFIX}secret`]: 'hidden',
          },
        }),
      });

      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        expectTypeOf<UpdateSessionRequest>().toEqualTypeOf<PublicUpdateSessionRequest>();
        const patchBody: UpdateSessionRequest = {
          stateDelta: {testKey: 'testValue', counter: 42},
        };
        const response = await client.patch<Session>(
          '/apps/testApp/users/testUser/sessions/patchSession',
          patchBody,
        );

        expect(response.status).toBe(200);
        expect(runAsyncSpy).not.toHaveBeenCalled();
        expect(response.data?.id).toBe('patchSession');
        expect(response.data?.state).toEqual({
          existing: 'kept',
          testKey: 'testValue',
          counter: 42,
        });
        expect(response.data?.events?.[0]?.customMetadata).toEqual({
          keep: true,
        });

        const retrieved = await client.get<Session>(
          '/apps/testApp/users/testUser/sessions/patchSession',
        );
        expect(retrieved.status).toBe(200);
        expect(retrieved.data?.state).toEqual({
          existing: 'kept',
          testKey: 'testValue',
          counter: 42,
        });
        const patchEvents = (retrieved.data?.events ?? []).filter((e) =>
          e.invocationId?.startsWith('p-'),
        );
        expect(patchEvents).toHaveLength(1);
        expect(patchEvents[0]?.author).toBe('user');
        expect(patchEvents[0]?.actions?.stateDelta).toEqual({
          testKey: 'testValue',
          counter: 42,
        });
      } finally {
        runAsyncSpy.mockRestore();
      }
    });

    it('accepts snake_case state_delta on PATCH session', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'patchSnakeSession',
      });

      const response = await client.patch<Session>(
        '/apps/testApp/users/testUser/sessions/patchSnakeSession',
        {state_delta: {snakeKey: 'snakeValue'}},
      );

      expect(response.status).toBe(200);
      expect(response.data?.state).toEqual({snakeKey: 'snakeValue'});
    });

    it('returns 404 when patching a missing session', async () => {
      const res = await sendRawRequest(server.url, {
        method: 'PATCH',
        rawPath: '/apps/testApp/users/testUser/sessions/nonexistent',
        body: {stateDelta: {testKey: 'testValue'}},
      });

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({
        error: 'Session not found: nonexistent',
      });
    });

    it.each([
      {name: 'missing body', body: undefined},
      {name: 'array body', body: ['invalid']},
      {name: 'missing stateDelta', body: {}},
      {name: 'null stateDelta', body: {stateDelta: null}},
      {name: 'non-object stateDelta', body: {stateDelta: 'not-an-object'}},
      {
        name: 'conflicting stateDelta and state_delta',
        body: {stateDelta: {a: 1}, state_delta: {b: 2}},
      },
    ])(
      'returns 400 on PATCH session for $name without calling sessionService.getSession',
      async ({body}) => {
        const getSessionSpy = vi.spyOn(sessionService, 'getSession');
        try {
          const res = await sendRawRequest(server.url, {
            method: 'PATCH',
            rawPath: '/apps/testApp/users/testUser/sessions/someSession',
            body,
          });
          expect(res.status).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            error: expect.any(String),
          });
          expect(getSessionSpy).not.toHaveBeenCalled();
        } finally {
          getSessionSpy.mockRestore();
        }
      },
    );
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

    it('saves and validates artifacts via POST', async () => {
      const url = '/apps/testApp/users/testUser/sessions/sessionId/artifacts';
      const post = (body: ApiSaveArtifactRequest | Record<string, unknown>) =>
        client.post<ArtifactVersion>(url, body);
      expect(
        (await post({filename: 'g.txt', artifact: {text: 'hi'}})).data,
      ).toMatchObject({version: 0, mimeType: 'text/plain'});
      const binBody = {
        filename: 's.bin',
        artifact: {
          inline_data: {
            data: 'eHl6',
            mime_type: 'image/png',
            display_name: 's.png',
          },
          part_metadata: {nested_key: 'v'},
          video_metadata: {start_offset: '0s'},
          thought: false,
        },
        custom_metadata: {s: 1},
      };
      expect((await post(binBody)).data).toMatchObject({
        version: 0,
        mimeType: 'image/png',
        customMetadata: {s: 1},
      });
      const loaded = await artifactService.loadArtifact({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'sessionId',
        filename: 's.bin',
      });
      expect(loaded).toEqual({
        inlineData: {data: 'eHl6', mimeType: 'image/png', displayName: 's.png'},
        partMetadata: {nested_key: 'v'},
        videoMetadata: {startOffset: '0s'},
        thought: false,
      });
      const b = 'artifact://apps/testApp/users/testUser';
      const postRef = (s: string) =>
        post({filename: 'r.txt', artifact: {fileData: {fileUri: `${b}/${s}`}}});
      expect(
        (await postRef('sessions/sessionId/artifacts/g.txt/versions/0')).status,
      ).toBe(200);
      expect((await postRef('artifacts/u.txt/versions/0')).status).toBe(200);
      expect(
        (
          await post({
            filename: 'ref-meta.txt',
            artifact: {
              fileData: {
                fileUri: `${b}/sessions/sessionId/artifacts/g.txt/versions/0`,
                mimeType: 'text/plain',
                displayName: 'g.txt',
              },
              partMetadata: {nestedKey: 'a', nested_key: 'b'},
            },
          })
        ).status,
      ).toBe(200);

      const postRaw = (body: unknown) =>
        sendRawRequest(server.url, {method: 'POST', rawPath: url, body});
      const bad = (artifact: unknown) => ({filename: 'a.txt', artifact});
      const badUri = (fileUri: string) => bad({fileData: {fileUri}});
      for (const body of [
        'str',
        {filename: '../e.txt', artifact: {text: 'x'}},
        {
          filename: 'c.txt',
          artifact: {text: 'x'},
          customMetadata: {},
          custom_metadata: {},
        },
        bad({}),
        bad({text: 123}),
        bad({inlineData: {data: 123}}),
        bad({inlineData: {data: 'eHl6', mimeType: 123}}),
        bad({inlineData: {data: 'eHl6'}, inline_data: {data: 'eHl6'}}),
        bad({
          text: 'ok',
          fileData: null,
          file_data: {fileUri: 'gs://private/s.pdf'},
        }),
        bad({
          inlineData: {
            data: 'eHl6',
            mimeType: 'text/plain',
            mime_type: 'image/png',
          },
        }),
        bad({
          fileData: {
            fileUri: `${b}/artifacts/u.txt/versions/0`,
            file_uri: `${b}/artifacts/u.txt/versions/0`,
          },
        }),
        bad({text: 'ok', partMetadata: {a: 1}, part_metadata: {b: 2}}),
        bad({
          text: 'ok',
          videoMetadata: {startOffset: '0s'},
          video_metadata: {startOffset: '1s'},
        }),
        bad({fileData: 'bad'}),
        bad({fileData: {fileUri: ''}}),
        bad({
          fileData: {
            fileUri: `${b}/sessions/sessionId/artifacts/g.txt/versions/0`,
            mimeType: 123,
          },
        }),
        bad({
          fileData: {
            fileUri: `${b}/sessions/sessionId/artifacts/g.txt/versions/0`,
            displayName: 123,
          },
        }),
        bad({text: 'ok', partMetadata: 'bad'}),
        bad({text: 'ok', part_metadata: ['bad']}),
        bad({text: 'ok', videoMetadata: 'bad'}),
        bad({text: 'ok', video_metadata: [1]}),
        bad({functionCall: {name: 't', args: {}}}),
        bad({text: 'x', thought: true}),
        badUri('gs://private/s.pdf'),
        badUri('artifact://malformed'),
        badUri(
          'artifact://apps/other/users/testUser/sessions/s/artifacts/x/versions/0',
        ),
        badUri(`${b}/sessions/sessionId/artifacts/../../x/versions/0`),
      ]) {
        expect((await postRaw(body)).status).toBe(400);
      }
      const pRes = await fetch(`${server.url}${url}`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: '{"filename":"p.txt","artifact":{"text":"ok"},"customMetadata":{"__proto__":{"x":1}}}',
      });
      expect(pRes.status).toBe(400);

      const chkErr = async (body: unknown, status: number, err: string) =>
        expect(await postRaw(body)).toMatchObject({
          status,
          body: JSON.stringify({error: err}),
        });
      vi.spyOn(artifactService, 'saveArtifact').mockRejectedValueOnce(
        new InputValidationError('bad'),
      );
      await chkErr(bad({text: 'x'}), 400, 'bad');
      vi.spyOn(artifactService, 'saveArtifact').mockRejectedValueOnce(
        new Error('bucket gs://secret denied'),
      );
      await chkErr(bad({text: 'ok'}), 500, 'Failed to save artifact');
      vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValueOnce(
        undefined,
      );
      await chkErr(bad({text: 'ok'}), 500, 'Artifact metadata unavailable');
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

    it('forwards stateDelta directly to Runner.runAsync on POST /run', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'stateDeltaRunSession',
        state: {existing: 'kept'},
      });

      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        const response = await client.post<Event[]>('/run', {
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'stateDeltaRunSession',
          newMessage: {
            parts: [{text: 'Apply delta'}],
            role: 'user',
          },
          stateDelta: {key: 'value', count: 1},
        });

        expect(response.status).toBe(200);
        expect(runAsyncSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'testUser',
            sessionId: 'stateDeltaRunSession',
            stateDelta: {key: 'value', count: 1},
          }),
        );
        const session = await sessionService.getSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'stateDeltaRunSession',
        });
        expect(session?.state).toEqual({
          existing: 'kept',
          key: 'value',
          count: 1,
        });
      } finally {
        runAsyncSpy.mockRestore();
      }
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

    it('forwards invocationId from POST /run to Runner.runAsync and allows resuming without newMessage', async () => {
      class ResumableReplyAgent extends BaseAgent {
        constructor() {
          super({name: 'resumableReplyAgent'});
        }

        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          const text =
            ctx.userContent?.parts?.map((p) => p.text ?? '').join('') ?? '';
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: `resumed:${text}`}]},
          });
        }

        protected override async *runLiveImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield* this.runAsyncImpl(ctx);
        }
      }

      const resumableApp = new App({
        name: 'resumableApp',
        rootAgent: new ResumableReplyAgent(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      const resumableLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['resumableApp', resumableApp],
        ]),
      );
      const resumableSessionService = new InMemorySessionService();
      const resumableServer = new AdkApiServer({
        agentLoader: resumableLoader,
        sessionService: resumableSessionService,
      });
      await resumableServer.start();

      const spy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        const session = await resumableSessionService.createSession({
          appName: 'resumableApp',
          userId: 'testUser',
          sessionId: 'resumeSess',
        });
        await resumableSessionService.appendEvent({
          session,
          event: createEvent({
            invocationId: 'inv-paused-1',
            author: 'user',
            content: {role: 'user', parts: [{text: 'start task'}]},
          }),
        });

        const resumableClient = new HttpClient(resumableServer.url);
        const resumeRes = await resumableClient.post<Event[]>('/run', {
          appName: 'resumableApp',
          userId: 'testUser',
          sessionId: 'resumeSess',
          invocationId: 'inv-paused-1',
        });

        expect(resumeRes.status).toBe(200);
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'testUser',
            sessionId: 'resumeSess',
            invocationId: 'inv-paused-1',
            newMessage: undefined,
          }),
        );
        expect(resumeRes.data?.[0]?.invocationId).toBe('inv-paused-1');
        expect(resumeRes.data?.[0]?.content?.parts?.[0]?.text).toBe(
          'resumed:start task',
        );
      } finally {
        spy.mockRestore();
        await resumableServer.stop();
      }
    });

    it('resumes a paused long-running LlmAgent invocation via POST /run after PATCH updates session state', async () => {
      class ScriptedLroLlm extends BaseLlm {
        callCount = 0;

        constructor() {
          super({model: 'scripted-lro-llm'});
        }

        override async *generateContentAsync(
          request: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          this.callCount += 1;
          if (this.callCount === 1) {
            yield {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'lro-call-1',
                      name: 'longTask',
                      args: {},
                    },
                  },
                ],
              },
            };
            return;
          }
          const instruction =
            typeof request.config?.systemInstruction === 'string'
              ? request.config.systemInstruction
              : '';
          yield {
            content: {
              role: 'model',
              parts: [{text: `completed:${instruction}`}],
            },
          };
        }

        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connections are not used in this test.');
        }
      }

      const longTaskTool = new FunctionTool({
        name: 'longTask',
        description: 'Long-running task requiring approval.',
        isLongRunning: true,
        execute: () => ({status: 'pending'}),
      });
      const llm = new ScriptedLroLlm();
      const lroAgent = new LlmAgent({
        name: 'lroResumeAgent',
        model: llm,
        instruction: 'Note={approvalNote}',
        tools: [longTaskTool],
      });
      const lroApp = new App({
        name: 'lroResumeApp',
        rootAgent: lroAgent,
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      const lroLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([['lroResumeApp', lroApp]]),
      );
      const lroSessionService = new InMemorySessionService();
      const lroServer = new AdkApiServer({
        agentLoader: lroLoader,
        sessionService: lroSessionService,
      });
      await lroServer.start();

      try {
        await lroSessionService.createSession({
          appName: 'lroResumeApp',
          userId: 'testUser',
          sessionId: 'lroSess',
          state: {approvalNote: 'initial'},
        });
        const lroClient = new HttpClient(lroServer.url);

        const pauseRes = await lroClient.post<Event[]>('/run', {
          appName: 'lroResumeApp',
          userId: 'testUser',
          sessionId: 'lroSess',
          newMessage: {role: 'user', parts: [{text: 'start long task'}]},
        });
        expect(pauseRes.status).toBe(200);
        const firstEvent = pauseRes.data?.[0];
        const pausedInvocationId = firstEvent?.invocationId;
        const callId = firstEvent
          ? getFunctionCalls(firstEvent)[0]?.id
          : undefined;
        expect(typeof pausedInvocationId).toBe('string');
        expect(callId).toBe('lro-call-1');

        const patchRes = await lroClient.patch<Session>(
          '/apps/lroResumeApp/users/testUser/sessions/lroSess',
          {stateDelta: {approvalNote: 'approved-via-patch'}},
        );
        expect(patchRes.status).toBe(200);
        expect(patchRes.data?.state['approvalNote']).toBe('approved-via-patch');

        const resumeRes = await lroClient.post<Event[]>('/run', {
          appName: 'lroResumeApp',
          userId: 'testUser',
          sessionId: 'lroSess',
          invocationId: pausedInvocationId,
          newMessage: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: 'longTask',
                  response: {approved: true},
                },
              },
            ],
          },
        });

        expect(resumeRes.status).toBe(200);
        expect(llm.callCount).toBe(2);
        expect(
          resumeRes.data?.some((event) =>
            event.content?.parts?.some((p) => p.text?.includes('completed:')),
          ),
        ).toBe(true);
        expect(
          resumeRes.data?.some((event) =>
            event.content?.parts?.some((p) =>
              p.text?.includes('Note=approved-via-patch'),
            ),
          ),
        ).toBe(true);
      } finally {
        await lroServer.stop();
      }
    });

    it('maps SessionNotFoundError from Runner.runAsync to HTTP 404 on POST /run when no events were emitted', async () => {
      const existing = await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'raceDeletedSession',
      });
      // First lookup in POST /run finds the session; Runner's resolveSession
      // lookup sees undefined (simulating a concurrent DELETE race).
      const getSessionSpy = vi
        .spyOn(sessionService, 'getSession')
        .mockResolvedValueOnce(existing)
        .mockResolvedValueOnce(undefined);

      try {
        const res = await fetch(`${server.url}/run`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'raceDeletedSession',
            newMessage: {role: 'user', parts: [{text: 'hello'}]},
          }),
        });

        expect(res.status).toBe(404);
        expect(await res.json()).toEqual({
          error:
            'Session not found: raceDeletedSession (appName=testApp, userId=testUser)',
        });
      } finally {
        getSessionSpy.mockRestore();
      }
    });

    it('returns HTTP 500 with emitted events when SessionNotFoundError occurs after events are yielded on POST /run', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'partialErrorSession',
      });
      const partialEvent = createEvent({
        invocationId: 'inv-partial',
        author: 'testAgent',
        content: {role: 'model', parts: [{text: 'partial output'}]},
      });
      const runAsyncSpy = vi
        .spyOn(Runner.prototype, 'runAsync')
        .mockImplementationOnce(async function* () {
          yield partialEvent;
          throw new SessionNotFoundError('Session deleted mid-run');
        });

      try {
        const res = await fetch(`${server.url}/run`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'partialErrorSession',
            newMessage: {role: 'user', parts: [{text: 'hello'}]},
          }),
        });

        expect(res.status).toBe(500);
        const body = (await res.json()) as {error: string; events: Event[]};
        expect(body.error).toContain('Session deleted mid-run');
        expect(body.events).toHaveLength(1);
        expect(body.events[0]?.invocationId).toBe('inv-partial');
      } finally {
        runAsyncSpy.mockRestore();
      }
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

    it('forwards invocationId on /run_sse and allows resuming a resumable invocation without newMessage', async () => {
      class ResumableSseAgent extends BaseAgent {
        constructor() {
          super({name: 'resumableSseAgent'});
        }

        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          const text =
            ctx.userContent?.parts?.map((p) => p.text ?? '').join('') ?? '';
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: `sse-resumed:${text}`}]},
          });
        }

        protected override async *runLiveImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield* this.runAsyncImpl(ctx);
        }
      }

      const resumableApp = new App({
        name: 'resumableSseApp',
        rootAgent: new ResumableSseAgent(),
        resumabilityConfig: createResumabilityConfig({isResumable: true}),
      });
      const resumableLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['resumableSseApp', resumableApp],
        ]),
      );
      const resumableSessionService = new InMemorySessionService();
      const resumableServer = new AdkApiServer({
        agentLoader: resumableLoader,
        sessionService: resumableSessionService,
      });
      await resumableServer.start();

      const spy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        const session = await resumableSessionService.createSession({
          appName: 'resumableSseApp',
          userId: 'testUser',
          sessionId: 'resumeSseSess',
        });
        await resumableSessionService.appendEvent({
          session,
          event: createEvent({
            invocationId: 'inv-sse-paused',
            author: 'user',
            content: {role: 'user', parts: [{text: 'initial sse prompt'}]},
          }),
        });

        const resumableClient = new HttpClient(resumableServer.url);
        const sseRes = await resumableClient.post('/run_sse', {
          appName: 'resumableSseApp',
          userId: 'testUser',
          sessionId: 'resumeSseSess',
          invocation_id: 'inv-sse-paused',
          streaming: false,
        });

        expect(sseRes.status).toBe(200);
        expect(spy).toHaveBeenCalledWith(
          expect.objectContaining({
            userId: 'testUser',
            sessionId: 'resumeSseSess',
            invocationId: 'inv-sse-paused',
            newMessage: undefined,
          }),
        );
        expect(sseRes.text).toContain('sse-resumed:initial sse prompt');
      } finally {
        spy.mockRestore();
        await resumableServer.stop();
      }
    });
  });

  describe('client disconnect', () => {
    const newMessage = {parts: [{text: 'Hello'}], role: 'user'};
    const ids = {
      appName: 'testApp',
      userId: 'testUser',
      sessionId: 'sessionId',
    };

    it.each([
      ['/run', {...ids, newMessage}],
      ['/run_sse', {...ids, newMessage, streaming: true}],
      ['/api/reasoning_engine', {input: {...ids, newMessage}}],
    ])(
      'aborts the run when the client disconnects from %s',
      async (endpoint, body) => {
        await sessionService.createSession(ids);
        let runStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          runStarted = resolve;
        });
        let runSignal: AbortSignal | undefined;
        const spy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementation(async function* ({abortSignal}) {
            runSignal = abortSignal;
            runStarted();
            yield createEvent({author: 'testAgent'});
            await new Promise((resolve) =>
              abortSignal?.addEventListener('abort', resolve, {once: true}),
            );
          });
        onTestFinished(() => spy.mockRestore());

        const target = new URL(server.url);
        const payload = JSON.stringify(body);
        const request = http.request({
          host: target.hostname,
          port: target.port,
          path: endpoint,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload),
          },
        });
        request.on('error', () => {});
        request.end(payload);
        await started;
        request.destroy();

        await vi.waitFor(() => expect(runSignal?.aborted).toBe(true));
      },
    );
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

    it('returns detailed app metadata when detailed=true, list when detailed=false, and 400 on invalid detailed query', async () => {
      expect(agentLoader.listAgentsDetailed).toBeUndefined();
      const det = await client.get<ListAppsResponse>(
        '/list-apps?detailed=true',
      );
      expect(det.data?.apps).toEqual([
        {
          name: 'testApp',
          rootAgentName: 'testAgent',
          description: 'test agent',
          language: 'typescript',
          isComputerUse: false,
        },
      ]);
      const flat = await client.get<string[]>('/list-apps?detailed=false');
      expect(flat.data).toEqual(['testApp']);
      const getStatus = async (q: string) =>
        (await fetch(`${server.url}/list-apps?${q}`)).status;
      expect(await getStatus('detailed=invalid')).toBe(400);
      expect(await getStatus('detailed=true&detailed=false')).toBe(400);

      const customApps: ListAppsResponse['apps'] = [
        {
          name: 'customApp',
          rootAgentName: 'customAgent',
          description: 'custom description',
          language: 'javascript',
          isComputerUse: true,
        },
      ];
      const customListDetailed = vi.fn(async () => customApps);
      agentLoader.listAgentsDetailed = customListDetailed;
      const direct = await client.get<ListAppsResponse>(
        '/list-apps?detailed=true',
      );
      expect(customListDetailed).toHaveBeenCalledTimes(1);
      expect(direct.data?.apps).toEqual(customApps);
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
        if (createdIndexFile) {
          fs.rmSync(indexFile, {force: true});
        }
        if (createdBrowserDir) {
          try {
            fs.rmdirSync(browserDir);
          } catch {
            // Keep directory if a parallel test file holds its own fixture.
          }
        }
      }
    });

    it('rejects half-specified logoText or logoImageUrl when serveDebugUI is true and ignores it when false', () => {
      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            serveDebugUI: true,
            logoText: 'ACME',
          }),
      ).toThrow('Both --logo-text and --logo-image-url must be defined');

      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            serveDebugUI: true,
            logoImageUrl: 'https://example.com/logo.png',
          }),
      ).toThrow('Both --logo-text and --logo-image-url must be defined');

      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            serveDebugUI: true,
            logoText: '',
            logoImageUrl: 'https://example.com/logo.png',
          }),
      ).toThrow('Both --logo-text and --logo-image-url must be defined');

      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            logoText: 'ACME',
          }),
      ).not.toThrow();

      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            serveDebugUI: false,
            logoImageUrl: 'https://example.com/logo.png',
          }),
      ).not.toThrow();
    });

    it('rejects empty, whitespace-only, control-character, and unsafe logoImageUrl values when serveDebugUI is true', () => {
      const invalidCases: Array<{
        label: string;
        logoText: string;
        logoImageUrl: string;
      }> = [
        {label: 'both empty strings', logoText: '', logoImageUrl: ''},
        {label: 'both whitespace-only', logoText: '   ', logoImageUrl: '   '},
        {
          label: 'whitespace-only logoText',
          logoText: ' \t ',
          logoImageUrl: 'https://example.com/logo.png',
        },
        {
          label: 'whitespace-only logoImageUrl',
          logoText: 'ACME',
          logoImageUrl: '   ',
        },
        {
          label: 'newline in logoText',
          logoText: 'ACME\n',
          logoImageUrl: 'https://example.com/logo.png',
        },
        {
          label: 'escape control char in logoText',
          logoText: 'ACME\x1b[31m',
          logoImageUrl: 'https://example.com/logo.png',
        },
        {
          label: 'CR control char in logoImageUrl',
          logoText: 'ACME',
          logoImageUrl: 'https://example.com/logo.png\r',
        },
        {
          label: 'tab inside javascript scheme',
          logoText: 'ACME',
          logoImageUrl: 'java\tscript:alert(1)',
        },
        {
          label: 'javascript scheme',
          logoText: 'ACME',
          logoImageUrl: 'javascript:alert(1)',
        },
        {
          label: 'uppercase JAVASCRIPT scheme',
          logoText: 'ACME',
          logoImageUrl: 'JAVASCRIPT:alert(1)',
        },
        {
          label: 'vbscript scheme',
          logoText: 'ACME',
          logoImageUrl: 'vbscript:msgbox(1)',
        },
        {
          label: 'data svg scheme',
          logoText: 'ACME',
          logoImageUrl: 'data:image/svg+xml,<svg onload=alert(1)>',
        },
        {
          label: 'data html scheme',
          logoText: 'ACME',
          logoImageUrl: 'data:text/html,<script>alert(1)</script>',
        },
        {
          label: 'file scheme',
          logoText: 'ACME',
          logoImageUrl: 'file:///etc/passwd',
        },
        {
          label: 'ftp scheme',
          logoText: 'ACME',
          logoImageUrl: 'ftp://example.com/logo.png',
        },
        {
          label: 'embedded user:pass credentials',
          logoText: 'ACME',
          logoImageUrl: 'https://user:' + 'pass' + '@example.com/logo.png',
        },
        {
          label: 'embedded username only',
          logoText: 'ACME',
          logoImageUrl: 'https://user@example.com/logo.png',
        },
        {
          label: 'empty credentials @ in authority',
          logoText: 'ACME',
          logoImageUrl: 'https://@example.com/logo.png',
        },
        {
          label: 'backslash in https URL',
          logoText: 'ACME',
          logoImageUrl: 'https://example.com\\logo.png',
        },
        {
          label: 'scheme without //',
          logoText: 'ACME',
          logoImageUrl: 'https:example.com/logo.png',
        },
        {
          label: 'protocol-relative // path',
          logoText: 'ACME',
          logoImageUrl: '//evil.com/logo.png',
        },
        {
          label: 'triple-slash protocol-relative path',
          logoText: 'ACME',
          logoImageUrl: '///evil.com/logo.png',
        },
        {
          label: 'slash-backslash protocol-relative path',
          logoText: 'ACME',
          logoImageUrl: '/\\evil.com/logo.png',
        },
        {
          label: 'double-backslash path',
          logoText: 'ACME',
          logoImageUrl: '\\\\evil.com\\logo.png',
        },
        {
          label: 'double-slash inside relative path',
          logoText: 'ACME',
          logoImageUrl: '/assets//logo.png',
        },
        {
          label: 'dot-dot traversal in relative path',
          logoText: 'ACME',
          logoImageUrl: '/assets/../secret.png',
        },
        {
          label: 'bare root slash',
          logoText: 'ACME',
          logoImageUrl: '/',
        },
        {
          label: 'schemeless relative path without leading slash',
          logoText: 'ACME',
          logoImageUrl: 'assets/logo.png',
        },
      ];

      for (const {label, logoText, logoImageUrl} of invalidCases) {
        expect(
          () =>
            new AdkApiServer({
              agentLoader,
              serveDebugUI: true,
              logoText,
              logoImageUrl,
            }),
          label,
        ).toThrow(InputValidationError);
      }
    });

    it('trims valid logoText and logoImageUrl and accepts http, https, and safe relative paths', async () => {
      const validUrls = [
        'http://localhost:8080/logo.png',
        '/assets/logo.png',
        '/assets/images/brand.svg?v=1',
        './assets/logo.png',
      ];
      for (const validUrl of validUrls) {
        expect(
          () =>
            new AdkApiServer({
              agentLoader,
              serveDebugUI: true,
              logoText: 'ACME',
              logoImageUrl: validUrl,
            }),
          validUrl,
        ).not.toThrow();
      }

      const trimmedServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        serveDebugUI: true,
        logoText: '  ACME  ',
        logoImageUrl: '  /assets/logo.png  ',
      });
      await trimmedServer.start();
      try {
        const runtimeRes = await fetch(
          `${trimmedServer.url}/dev-ui/assets/config/runtime-config.json`,
        );
        expect(runtimeRes.status).toBe(200);
        expect(await runtimeRes.json()).toEqual({
          backendUrl: '',
          logo: {text: 'ACME', imageUrl: '/assets/logo.png'},
        });

        const configRes = await fetch(`${trimmedServer.url}/dev-ui/config`);
        expect(configRes.status).toBe(200);
        expect(await configRes.json()).toEqual({
          logoText: 'ACME',
          logoImageUrl: '/assets/logo.png',
        });
      } finally {
        await trimmedServer.stop();
      }
    });

    it('serves dynamic runtime-config.json ahead of static files without writing to disk', async () => {
      const tempStaticDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-runtime-config-static-'),
      );
      const staleConfigDir = path.join(tempStaticDir, 'assets', 'config');
      fs.mkdirSync(staleConfigDir, {recursive: true});
      const staleConfigPath = path.join(staleConfigDir, 'runtime-config.json');
      const staleContents = JSON.stringify({
        backendUrl: 'https://stale.example.com',
        logo: {text: 'STALE', imageUrl: 'https://stale.example.com/logo.png'},
      });
      fs.writeFileSync(staleConfigPath, staleContents, 'utf-8');
      fs.writeFileSync(
        path.join(tempStaticDir, 'index.html'),
        '<app-root>temp-static</app-root>',
        'utf-8',
      );

      const distRuntimeConfigPath = path.resolve(
        __dirname,
        '../../dist/browser/assets/config/runtime-config.json',
      );
      const beforeDistConfig = fs.existsSync(distRuntimeConfigPath)
        ? fs.readFileSync(distRuntimeConfigPath, 'utf-8')
        : undefined;

      const originalStatic = express.static;
      const staticSpy = vi
        .spyOn(express, 'static')
        .mockImplementation((_root, options) =>
          originalStatic(tempStaticDir, options),
        );

      const configuredServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        serveDebugUI: true,
        logoText: 'ACME',
        logoImageUrl: 'https://example.com/logo.png',
      });
      await configuredServer.start();

      const defaultServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        serveDebugUI: true,
      });
      await defaultServer.start();

      try {
        const indexRes = await fetch(
          `${configuredServer.url}/dev-ui/index.html`,
        );
        expect(indexRes.status).toBe(200);
        expect(await indexRes.text()).toContain('temp-static');

        const configuredRes = await fetch(
          `${configuredServer.url}/dev-ui/assets/config/runtime-config.json`,
        );
        expect(configuredRes.status).toBe(200);
        expect(configuredRes.headers.get('cache-control')).toBe('no-store');
        expect(await configuredRes.json()).toEqual({
          backendUrl: '',
          logo: {
            text: 'ACME',
            imageUrl: 'https://example.com/logo.png',
          },
        });

        const uiConfigRes = await fetch(
          `${configuredServer.url}/dev-ui/config`,
        );
        expect(uiConfigRes.status).toBe(200);
        expect(await uiConfigRes.json()).toEqual({
          logoText: 'ACME',
          logoImageUrl: 'https://example.com/logo.png',
        });

        const defaultRes = await fetch(
          `${defaultServer.url}/dev-ui/assets/config/runtime-config.json`,
        );
        expect(defaultRes.status).toBe(200);
        expect(defaultRes.headers.get('cache-control')).toBe('no-store');
        expect(await defaultRes.json()).toEqual({
          backendUrl: '',
        });

        const defaultUiConfigRes = await fetch(
          `${defaultServer.url}/dev-ui/config`,
        );
        expect(defaultUiConfigRes.status).toBe(200);
        expect(await defaultUiConfigRes.json()).toEqual({
          logoText: null,
          logoImageUrl: null,
        });

        expect(fs.readFileSync(staleConfigPath, 'utf-8')).toBe(staleContents);
        const afterDistConfig = fs.existsSync(distRuntimeConfigPath)
          ? fs.readFileSync(distRuntimeConfigPath, 'utf-8')
          : undefined;
        expect(afterDistConfig).toBe(beforeDistConfig);
      } finally {
        await defaultServer.stop();
        await configuredServer.stop();
        staticSpy.mockRestore();
        fs.rmSync(tempStaticDir, {recursive: true, force: true});
      }
    });

    it('omits /dev-ui/config and runtime-config.json when serveDebugUI is false', async () => {
      const configRes = await fetch(`${server.url}/dev-ui/config`);
      expect(configRes.status).toBe(404);

      const runtimeRes = await fetch(
        `${server.url}/dev-ui/assets/config/runtime-config.json`,
      );
      expect(runtimeRes.status).toBe(404);
    });

    const withPrefixServer = async (
      options: Partial<ServerOptions>,
      fn: (srv: AdkApiServer) => Promise<void>,
    ): Promise<void> => {
      let prefixServer: AdkApiServer | undefined;
      try {
        prefixServer = new AdkApiServer({
          agentLoader,
          sessionService,
          memoryService,
          artifactService,
          ...options,
        });
        await prefixServer.start();
        await fn(prefixServer);
      } finally {
        await prefixServer?.stop();
      }
    };

    const probeWsUpgrade = (
      serverUrl: string,
      reqPath: string,
      headers: Record<string, string> = {},
    ): Promise<number> =>
      new Promise((resolve, reject) => {
        const req = http.request(new URL(reqPath, serverUrl), {
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key':
              Buffer.from('1234567890123456').toString('base64'),
            'Sec-WebSocket-Version': '13',
            ...headers,
          },
        });
        req.on('upgrade', (_res, socket) => {
          socket.on('error', () => {});
          socket.destroy();
          resolve(101);
        });
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      });

    it('serves dev-ui redirects, runtime-config.json, and prefix-stripped or retained routes for urlPrefix', async () => {
      const tempStaticDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-url-prefix-static-'),
      );
      fs.writeFileSync(
        path.join(tempStaticDir, 'index.html'),
        '<app-root>prefix-test</app-root>',
        'utf-8',
      );
      const originalStatic = express.static;
      const staticSpy = vi
        .spyOn(express, 'static')
        .mockImplementation((_root, staticOpts) =>
          originalStatic(tempStaticDir, staticOpts),
        );
      try {
        await withPrefixServer(
          {
            serveDebugUI: true,
            urlPrefix: '/adk/',
            logoText: 'ACME',
            logoImageUrl: 'https://example.com/logo.png',
          },
          async (srv) => {
            for (const pathPrefix of ['', '/adk']) {
              const rootQueryRes = await fetch(
                `${srv.url}${pathPrefix || '/'}?app=myApp`,
                {redirect: 'manual'},
              );
              expect(rootQueryRes.status).toBe(302);
              expect(rootQueryRes.headers.get('location')).toBe(
                '/adk/dev-ui/?app=myApp',
              );

              const devUiRes = await fetch(
                `${srv.url}${pathPrefix}/dev-ui?app=myApp`,
                {redirect: 'manual'},
              );
              expect(devUiRes.status).toBe(302);
              expect(devUiRes.headers.get('location')).toBe(
                '/adk/dev-ui/?app=myApp',
              );

              const devUiSlashRes = await fetch(
                `${srv.url}${pathPrefix}/dev-ui/`,
                {redirect: 'manual'},
              );
              expect(devUiSlashRes.status).toBe(200);
              expect(await devUiSlashRes.text()).toContain('prefix-test');

              const runtimeRes = await fetch(
                `${srv.url}${pathPrefix}/dev-ui/assets/config/runtime-config.json`,
              );
              expect(runtimeRes.status).toBe(200);
              expect(runtimeRes.headers.get('cache-control')).toBe('no-store');
              expect(await runtimeRes.json()).toEqual({
                backendUrl: '/adk',
                logo: {text: 'ACME', imageUrl: 'https://example.com/logo.png'},
              });
            }
            expect((await fetch(`${srv.url}/adk/list-apps`)).status).toBe(200);
            expect((await fetch(`${srv.url}/ADK/list-apps`)).status).toBe(404);
            expect((await fetch(`${srv.url}/adk-other/list-apps`)).status).toBe(
              404,
            );
          },
        );

        await withPrefixServer(
          {serveDebugUI: true, urlPrefix: ''},
          async (srv) => {
            const rootQueryRes = await fetch(`${srv.url}/?app=myApp`, {
              redirect: 'manual',
            });
            expect(rootQueryRes.status).toBe(302);
            expect(rootQueryRes.headers.get('location')).toBe(
              '/dev-ui/?app=myApp',
            );

            const devUiRes = await fetch(`${srv.url}/dev-ui?app=myApp`, {
              redirect: 'manual',
            });
            expect(devUiRes.status).toBe(302);
            expect(devUiRes.headers.get('location')).toBe('/dev-ui/?app=myApp');

            const runtimeRes = await fetch(
              `${srv.url}/dev-ui/assets/config/runtime-config.json`,
            );
            expect(await runtimeRes.json()).toEqual({backendUrl: ''});
          },
        );
      } finally {
        staticSpy.mockRestore();
        fs.rmSync(tempStaticDir, {recursive: true, force: true});
      }
    });

    it('routes prefix-retained HTTP, auth, A2A, and /run_live WebSocket requests when serveDebugUI is false', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'u1',
        sessionId: 'ws1',
      });
      await withPrefixServer(
        {
          serveDebugUI: false,
          urlPrefix: '/api/v1/',
          a2a: true,
          authToken: 'api-tok',
          a2aAuthToken: 'a2a-tok',
        },
        async (srv) => {
          expect((await fetch(`${srv.url}/api/v1`)).status).toBe(200);
          expect((await fetch(`${srv.url}/api/v1/health`)).status).toBe(200);

          for (const cardPath of [
            `/api/v1/a2a/testApp/${AGENT_CARD_PATH}`,
            `/a2a/testApp/${AGENT_CARD_PATH}`,
          ]) {
            const cardRes = await fetch(`${srv.url}${cardPath}`);
            expect(cardRes.status).toBe(200);
            expect(await cardRes.json()).toEqual(
              expect.objectContaining({
                url: `${srv.url}/api/v1/a2a/testApp/jsonrpc`,
                additionalInterfaces: expect.arrayContaining([
                  {
                    url: `${srv.url}/api/v1/a2a/testApp/jsonrpc`,
                    transport: 'JSONRPC',
                  },
                  {
                    url: `${srv.url}/api/v1/a2a/testApp/rest`,
                    transport: 'HTTP+JSON',
                  },
                ]),
              }),
            );
          }

          expect((await fetch(`${srv.url}/api/v1/list-apps`)).status).toBe(401);
          const apiHeaders = {Authorization: 'Bearer api-tok'};
          const appsRes = await fetch(`${srv.url}/api/v1/list-apps`, {
            headers: apiHeaders,
          });
          expect(appsRes.status).toBe(200);
          expect(await appsRes.json()).toEqual(['testApp']);
          // 400 (from parseStrictVersionParam) rather than 404 (missing artifact)
          // verifies req.query survives urlPrefix stripping.
          expect(
            (
              await fetch(
                `${srv.url}/api/v1/apps/testApp/users/u1/sessions/ws1/artifacts/note.txt?version=bad`,
                {headers: apiHeaders},
              )
            ).status,
          ).toBe(400);
          expect(
            (await fetch(`${srv.url}/list-apps`, {headers: apiHeaders})).status,
          ).toBe(200);

          expect((await sendA2aMessage(`${srv.url}/api/v1`)).status).toBe(401);
          expect(
            (await sendA2aMessage(`${srv.url}/api/v1`, 'Bearer a2a-tok'))
              .status,
          ).toBe(200);
          expect((await sendA2aMessage(srv.url, 'Bearer a2a-tok')).status).toBe(
            200,
          );

          expect(
            await probeWsUpgrade(
              srv.url,
              '/api/v1/run_live?app_name=testApp&user_id=u1&session_id=ws1',
              apiHeaders,
            ),
          ).toBe(101);
          expect(
            await probeWsUpgrade(
              srv.url,
              '/run_live?app_name=testApp&user_id=u1&session_id=ws1',
              apiHeaders,
            ),
          ).toBe(101);
          expect(
            await probeWsUpgrade(
              srv.url,
              '/other/run_live?app_name=testApp&user_id=u1&session_id=ws1',
              apiHeaders,
            ),
          ).toBe(404);
        },
      );
    });

    it('rejects invalid urlPrefix in AdkApiServer constructor even when serveDebugUI is false', () => {
      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            serveDebugUI: false,
            urlPrefix: '//evil.com',
          }),
      ).toThrow(InputValidationError);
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

    it('unwraps App instances before building the event graph', async () => {
      class GraphAppAgent extends BaseAgent {
        protected override async *runAsyncImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
        protected override async *runLiveImpl(): AsyncGenerator<
          Event,
          void,
          void
        > {}
      }
      const rootAgent = new GraphAppAgent({name: 'wrappedGraphAgent'});
      const appInstance = new App({name: 'wrappedApp', rootAgent});
      const appSessionService = new InMemorySessionService();
      const created = await appSessionService.createSession({
        appName: 'wrappedApp',
        userId: 'testUser',
        sessionId: 'appGraphSession',
      });
      const event = createEvent({
        id: 'appGraphEvent',
        author: 'wrappedGraphAgent',
      });
      await appSessionService.appendEvent({session: created, event});

      const appServer = new AdkApiServer({
        agentLoader: new MapAgentLoader(new Map([['wrappedApp', appInstance]])),
        sessionService: appSessionService,
        memoryService,
        artifactService,
        enableDevRoutes: true,
      });
      await appServer.start();
      const appClient = new HttpClient(appServer.url);

      try {
        const response = await appClient.get<{dotSrc: string}>(
          '/apps/wrappedApp/users/testUser/sessions/appGraphSession/events/appGraphEvent/graph',
        );
        expect(response.status).toBe(200);
        expect(response.data?.dotSrc).toContain('wrappedGraphAgent');
      } finally {
        await appServer.stop();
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

    const writeMjsReplyAgentFile = (
      filePath: string,
      agentName: string,
      replyText: string,
    ): void => {
      fs.mkdirSync(path.dirname(filePath), {recursive: true});
      fs.writeFileSync(
        filePath,
        [
          `import {BaseAgent, createEvent} from '@google/adk';`,
          `class StaticReplyAgent extends BaseAgent {`,
          `  constructor() { super({name: ${JSON.stringify(agentName)}}); }`,
          `  async *runAsyncImpl(ctx) {`,
          `    yield createEvent({`,
          `      invocationId: ctx.invocationId,`,
          `      author: this.name,`,
          `      content: {role: 'model', parts: [{text: ${JSON.stringify(replyText)}}]},`,
          `    });`,
          `  }`,
          `  async *runLiveImpl(ctx) { yield* this.runAsyncImpl(ctx); }`,
          `}`,
          `export const rootAgent = new StaticReplyAgent();`,
        ].join('\n'),
        'utf-8',
      );
    };

    const sendA2aMessageToApp = async (
      baseUrl: string,
      appName: string,
    ): Promise<{status: number; body: JsonRpcResponse}> => {
      const response = await fetch(`${baseUrl}/a2a/${appName}/jsonrpc`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'a2a-custom-request',
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: 'a2a-custom-message',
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
    };

    it('preserves the custom agent.json card URL when serving a directory of agents', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-dir-card-'),
      );
      const customUrl = 'https://public.example.com/a2a/customApp/jsonrpc';
      const customServer = new AdkApiServer({
        agentsDir: tempDir,
        agentFileLoadOptions: {compile: false, bundle: false},
        a2a: true,
      });

      try {
        writeMjsReplyAgentFile(
          path.join(tempDir, 'customApp', 'agent.mjs'),
          'customAgent',
          'custom directory reply',
        );
        fs.writeFileSync(
          path.join(tempDir, 'customApp', 'agent.json'),
          JSON.stringify({
            name: 'customCardName',
            description: 'Custom A2A card',
            url: customUrl,
            version: '2.3.4',
            capabilities: {},
            defaultInputModes: ['text'],
            defaultOutputModes: ['text'],
            skills: [],
          }),
          'utf-8',
        );

        await customServer.start();
        const a2aClient = new HttpClient(customServer.url);

        const cardRes = await a2aClient.get<AgentCard>(
          `/a2a/customApp/${AGENT_CARD_PATH}`,
        );
        expect(cardRes.status).toBe(200);
        expect(cardRes.data?.url).toBe(customUrl);
        expect(cardRes.data?.version).toBe('2.3.4');
        expect(cardRes.data?.name).toBe('customCardName');

        const rpcRes = await sendA2aMessageToApp(customServer.url, 'customApp');
        expect(rpcRes.status).toBe(200);
        expect(rpcRes.body.error).toBeUndefined();
        expect(rpcRes.body.result).toBeDefined();
      } finally {
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('preserves a sibling agent.json card URL when agentsDir points to a single agent file', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-single-card-'),
      );
      const agentFilePath = path.join(tempDir, 'singleApp.mjs');
      const customUrl = 'https://single.example.com/a2a/singleApp/jsonrpc';
      writeMjsReplyAgentFile(agentFilePath, 'singleAgent', 'single file reply');
      fs.writeFileSync(
        path.join(tempDir, 'agent.json'),
        JSON.stringify({
          name: 'singleFileCard',
          description: 'Single file A2A card',
          url: customUrl,
          version: '3.0.0',
          capabilities: {},
          defaultInputModes: ['text'],
          defaultOutputModes: ['text'],
          skills: [],
        }),
        'utf-8',
      );
      const customServer = new AdkApiServer({
        agentsDir: agentFilePath,
        agentFileLoadOptions: {compile: false, bundle: false},
        a2a: true,
      });

      try {
        await customServer.start();
        const a2aClient = new HttpClient(customServer.url);

        const cardRes = await a2aClient.get<AgentCard>(
          `/a2a/singleApp/${AGENT_CARD_PATH}`,
        );
        expect(cardRes.status).toBe(200);
        expect(cardRes.data?.url).toBe(customUrl);
        expect(cardRes.data?.version).toBe('3.0.0');

        const rpcRes = await sendA2aMessageToApp(customServer.url, 'singleApp');
        expect(rpcRes.status).toBe(200);
        expect(rpcRes.body.error).toBeUndefined();
        expect(rpcRes.body.result).toBeDefined();
      } finally {
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('logs a setup error for a malformed agent.json and still mounts healthy A2A agents', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-malformed-card-'),
      );
      const loggedErrors: string[] = [];
      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation((...args: unknown[]) => {
          loggedErrors.push(args.map(String).join(' '));
        });
      const customServer = new AdkApiServer({
        agentsDir: tempDir,
        agentFileLoadOptions: {compile: false, bundle: false},
        a2a: true,
      });

      try {
        writeMjsReplyAgentFile(
          path.join(tempDir, 'brokenApp', 'agent.mjs'),
          'brokenAgent',
          'broken reply',
        );
        fs.writeFileSync(
          path.join(tempDir, 'brokenApp', 'agent.json'),
          '{not valid json',
          'utf-8',
        );
        writeMjsReplyAgentFile(
          path.join(tempDir, 'healthyApp', 'agent.mjs'),
          'healthyAgent',
          'healthy reply',
        );

        await customServer.start();

        expect(
          loggedErrors.some((msg) =>
            msg.includes('Failed to setup A2A agent brokenApp:'),
          ),
        ).toBe(true);

        const brokenRes = await fetch(
          `${customServer.url}/a2a/brokenApp/${AGENT_CARD_PATH}`,
        );
        expect(brokenRes.status).toBe(404);

        const healthyRes = await fetch(
          `${customServer.url}/a2a/healthyApp/${AGENT_CARD_PATH}`,
        );
        expect(healthyRes.status).toBe(200);
        const healthyCard = (await healthyRes.json()) as AgentCard;
        expect(healthyCard.url).toBe(
          `${customServer.url}/a2a/healthyApp/jsonrpc`,
        );
      } finally {
        errorSpy.mockRestore();
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('logs setup errors for agent.json cards with a missing or relative url and still mounts healthy A2A agents', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-invalid-url-card-'),
      );
      const loggedErrors: string[] = [];
      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation((...args: unknown[]) => {
          loggedErrors.push(args.map(String).join(' '));
        });
      const customServer = new AdkApiServer({
        agentsDir: tempDir,
        agentFileLoadOptions: {compile: false, bundle: false},
        a2a: true,
      });

      try {
        writeMjsReplyAgentFile(
          path.join(tempDir, 'missingUrlApp', 'agent.mjs'),
          'missingUrlAgent',
          'missing url',
        );
        fs.writeFileSync(
          path.join(tempDir, 'missingUrlApp', 'agent.json'),
          JSON.stringify({
            name: 'missingUrlCard',
            description: 'Missing URL card',
            version: '1.0.0',
            capabilities: {},
            defaultInputModes: ['text'],
            defaultOutputModes: ['text'],
            skills: [],
          }),
          'utf-8',
        );

        writeMjsReplyAgentFile(
          path.join(tempDir, 'relativeUrlApp', 'agent.mjs'),
          'relativeUrlAgent',
          'relative url',
        );
        fs.writeFileSync(
          path.join(tempDir, 'relativeUrlApp', 'agent.json'),
          JSON.stringify({
            name: 'relativeUrlCard',
            description: 'Relative URL card',
            url: '/a2a/relativeUrlApp/jsonrpc',
            version: '1.0.0',
            capabilities: {},
            defaultInputModes: ['text'],
            defaultOutputModes: ['text'],
            skills: [],
          }),
          'utf-8',
        );

        writeMjsReplyAgentFile(
          path.join(tempDir, 'healthyApp', 'agent.mjs'),
          'healthyAgent',
          'healthy reply',
        );

        await customServer.start();

        expect(
          loggedErrors.some((msg) =>
            msg.includes('Failed to setup A2A agent missingUrlApp:'),
          ),
        ).toBe(true);
        expect(
          loggedErrors.some((msg) =>
            msg.includes('Failed to setup A2A agent relativeUrlApp:'),
          ),
        ).toBe(true);

        const missingRes = await fetch(
          `${customServer.url}/a2a/missingUrlApp/${AGENT_CARD_PATH}`,
        );
        expect(missingRes.status).toBe(404);

        const relativeRes = await fetch(
          `${customServer.url}/a2a/relativeUrlApp/${AGENT_CARD_PATH}`,
        );
        expect(relativeRes.status).toBe(404);

        const healthyRes = await fetch(
          `${customServer.url}/a2a/healthyApp/${AGENT_CARD_PATH}`,
        );
        expect(healthyRes.status).toBe(200);
      } finally {
        errorSpy.mockRestore();
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('ignores cwd agent.json files and mounts non-segment app names for a custom agentLoader without agentsDir', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-custom-no-dir-'),
      );
      const originalCwd = process.cwd();
      const customLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['plainApp', new ReplyAgent('plainAgent', 'plain reply')],
          [
            'team/nonSegmentApp',
            new ReplyAgent('nonSegmentAgent', 'nested reply'),
          ],
        ]),
      );
      const customServer = new AdkApiServer({
        agentLoader: customLoader,
        a2a: true,
      });

      try {
        for (const relDir of ['.', 'plainApp', 'team/nonSegmentApp']) {
          const cardDir = path.join(tempDir, relDir);
          fs.mkdirSync(cardDir, {recursive: true});
          fs.writeFileSync(
            path.join(cardDir, 'agent.json'),
            JSON.stringify({
              name: 'cwdCardShouldIgnore',
              description: 'Should not load from cwd',
              url: 'https://cwd.example.com/should-not-load',
              version: '9.9.9',
              capabilities: {},
              defaultInputModes: ['text'],
              defaultOutputModes: ['text'],
              skills: [],
            }),
            'utf-8',
          );
        }

        process.chdir(tempDir);
        await customServer.start();

        const plainCardRes = await fetch(
          `${customServer.url}/a2a/plainApp/${AGENT_CARD_PATH}`,
        );
        expect(plainCardRes.status).toBe(200);
        const plainCard = (await plainCardRes.json()) as AgentCard;
        expect(plainCard.url).toBe(`${customServer.url}/a2a/plainApp/jsonrpc`);

        const nestedCardRes = await fetch(
          `${customServer.url}/a2a/team/nonSegmentApp/${AGENT_CARD_PATH}`,
        );
        expect(nestedCardRes.status).toBe(200);
        const nestedCard = (await nestedCardRes.json()) as AgentCard;
        expect(nestedCard.url).toBe(
          `${customServer.url}/a2a/team/nonSegmentApp/jsonrpc`,
        );
      } finally {
        process.chdir(originalCwd);
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('uses agentsDir agent.json overrides and mounts non-segment app names for a custom agentLoader with agentsDir', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-custom-with-dir-'),
      );
      const customLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['customApp', new ReplyAgent('customAgent', 'custom reply')],
          ['team/nestedApp', new ReplyAgent('nestedAgent', 'nested reply')],
        ]),
      );
      const customServer = new AdkApiServer({
        agentsDir: tempDir,
        agentLoader: customLoader,
        a2a: true,
      });

      try {
        fs.mkdirSync(path.join(tempDir, 'customApp'), {recursive: true});
        fs.writeFileSync(
          path.join(tempDir, 'customApp', 'agent.json'),
          JSON.stringify({
            name: 'dirCardName',
            description: 'Custom directory override',
            url: 'https://custom-dir.example.com/a2a/customApp/jsonrpc',
            version: '1.2.3',
            capabilities: {},
            defaultInputModes: ['text'],
            defaultOutputModes: ['text'],
            skills: [],
          }),
          'utf-8',
        );
        fs.mkdirSync(path.join(tempDir, 'team', 'nestedApp'), {
          recursive: true,
        });
        fs.writeFileSync(
          path.join(tempDir, 'team', 'nestedApp', 'agent.json'),
          JSON.stringify({
            name: 'nestedCardIgnored',
            description: 'Non-segment custom app should ignore agent.json',
            url: 'https://ignored-nested.example.com/a2a/team/nestedApp/jsonrpc',
            version: '4.5.6',
            capabilities: {},
            defaultInputModes: ['text'],
            defaultOutputModes: ['text'],
            skills: [],
          }),
          'utf-8',
        );

        await customServer.start();

        const customCardRes = await fetch(
          `${customServer.url}/a2a/customApp/${AGENT_CARD_PATH}`,
        );
        expect(customCardRes.status).toBe(200);
        const customCard = (await customCardRes.json()) as AgentCard;
        expect(customCard.name).toBe('dirCardName');
        expect(customCard.url).toBe(
          'https://custom-dir.example.com/a2a/customApp/jsonrpc',
        );

        const nestedCardRes = await fetch(
          `${customServer.url}/a2a/team/nestedApp/${AGENT_CARD_PATH}`,
        );
        expect(nestedCardRes.status).toBe(200);
        const nestedCard = (await nestedCardRes.json()) as AgentCard;
        expect(nestedCard.url).toBe(
          `${customServer.url}/a2a/team/nestedApp/jsonrpc`,
        );
      } finally {
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
    });

    it('validates appName before loading and closes and evicts newly created runners when A2A setup fails', async () => {
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-a2a-evict-runner-'),
      );
      const loggedErrors: string[] = [];
      const errorSpy = vi
        .spyOn(AdkLogger.prototype, 'error')
        .mockImplementation((...args: unknown[]) => {
          loggedErrors.push(args.map(String).join(' '));
        });
      const listAgentsSpy = vi
        .spyOn(AgentLoader.prototype, 'listAgents')
        .mockResolvedValue(['../invalidApp', 'failingApp']);
      const getAgentFileSpy = vi.spyOn(AgentLoader.prototype, 'getAgentFile');
      const closeSpy = vi.spyOn(Runner.prototype, 'close');
      const customServer = new AdkApiServer({
        agentsDir: tempDir,
        agentFileLoadOptions: {compile: false, bundle: false},
        a2a: true,
      });

      try {
        writeMjsReplyAgentFile(
          path.join(tempDir, 'failingApp', 'agent.mjs'),
          'failingAgent',
          'failing reply',
        );
        fs.writeFileSync(
          path.join(tempDir, 'failingApp', 'agent.json'),
          '{not valid json',
          'utf-8',
        );

        await customServer.start();

        expect(getAgentFileSpy).not.toHaveBeenCalledWith('../invalidApp');
        expect(getAgentFileSpy).toHaveBeenCalledWith('failingApp');
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(
          loggedErrors.some((msg) =>
            msg.includes('Failed to setup A2A agent ../invalidApp:'),
          ),
        ).toBe(true);
        expect(
          loggedErrors.some((msg) =>
            msg.includes('Failed to setup A2A agent failingApp:'),
          ),
        ).toBe(true);

        await customServer.stop();
        expect(closeSpy).toHaveBeenCalledTimes(1);
      } finally {
        listAgentsSpy.mockRestore();
        getAgentFileSpy.mockRestore();
        closeSpy.mockRestore();
        errorSpy.mockRestore();
        await customServer.stop();
        fs.rmSync(tempDir, {recursive: true, force: true});
      }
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

      it.each(['async_create_session', 'create_session'])(
        'returns 409 when %s receives a duplicate session_id',
        async (classMethod) => {
          await sessionService.createSession({
            appName: 'testApp',
            userId: 'u1',
            sessionId: 'dup-engine-id',
            state: {original: true},
          });

          await expect(
            client.post('/api/reasoning_engine', {
              class_method: classMethod,
              input: {
                user_id: 'u1',
                session_id: 'dup-engine-id',
                state: {overwritten: true},
              },
            }),
          ).rejects.toMatchObject({
            response: {status: 409},
            message: 'Session with id dup-engine-id already exists.',
          });

          const stored = await sessionService.getSession({
            appName: 'testApp',
            userId: 'u1',
            sessionId: 'dup-engine-id',
          });
          expect(stored?.state).toEqual({original: true});
        },
      );

      it('returns 500 when AlreadyExistsError is thrown after an agent run starts on /api/reasoning_engine', async () => {
        const runAsyncSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementationOnce(() => {
            throw new AlreadyExistsError('resource conflict during run');
          });

        try {
          await expect(
            client.post('/api/reasoning_engine', {
              class_method: 'query',
              input: {
                user_id: 'u1',
                session_id: 'run-conflict-id',
                message: 'hi',
              },
            }),
          ).rejects.toMatchObject({
            response: {status: 500},
            message: expect.stringContaining('resource conflict during run'),
          });
        } finally {
          runAsyncSpy.mockRestore();
        }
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
              },
              state_delta: {some_key: 1},
            },
          });

          expect(spy.mock.calls[0][0].runConfig).toEqual({
            maxLlmCalls: 5,
            speechConfig: {languageCode: 'en-US'},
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
                a2a_metadata: {kept_key: 1},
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

      it('returns 409 when getOrCreateSession throws AlreadyExistsError before streaming', async () => {
        const getOrCreateSpy = vi
          .spyOn(sessionService, 'getOrCreateSession')
          .mockRejectedValueOnce(
            new AlreadyExistsError(
              'Session with id dup-stream-id already exists.',
            ),
          );

        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'async_stream_query',
              input: {
                user_id: 'u1',
                session_id: 'dup-stream-id',
                message: 'Hello',
              },
            }),
          });

          expect(res.status).toBe(409);
          expect(await res.json()).toEqual({
            error: 'Session with id dup-stream-id already exists.',
          });
        } finally {
          getOrCreateSpy.mockRestore();
        }
      });

      it('returns 500 when AlreadyExistsError is thrown after an agent run starts on /api/stream_reasoning_engine', async () => {
        const runAsyncSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockImplementationOnce(() => {
            throw new AlreadyExistsError('resource conflict during stream run');
          });

        try {
          const res = await fetch(`${server.url}/api/stream_reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'async_stream_query',
              input: {
                user_id: 'u1',
                session_id: 'run-conflict-stream-id',
                message: 'Hello',
              },
            }),
          });

          expect(res.status).toBe(500);
          expect(await res.json()).toEqual({
            error: expect.stringContaining(
              'resource conflict during stream run',
            ),
          });
        } finally {
          runAsyncSpy.mockRestore();
        }
      });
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
        const statusCode = await new Promise<number>((resolve, reject) => {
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
            socket.destroy();
            reject(new Error('Expected 404 rejection before 101 upgrade.'));
          });
          req.on('response', (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode ?? 0));
          });
          req.on('error', reject);
          req.end();
        });
        expect(statusCode).toBe(404);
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

    it('closes owned closable sessionService once, awaits concurrent stop(), leaves caller-owned open, and closes listener first', async () => {
      class ClosableSessionService extends InMemorySessionService {
        readonly close = vi.fn(async () => {});
      }

      const callerOwned = new ClosableSessionService();
      const callerServer = new AdkApiServer({
        agentLoader,
        sessionService: callerOwned,
      });
      await callerServer.start();
      await callerServer.stop();
      expect(callerOwned.close).not.toHaveBeenCalled();

      let resolveRunnerClose: () => void = () => {};
      const runnerCloseGate = new Promise<void>((resolve) => {
        resolveRunnerClose = resolve;
      });
      let resolveClose: () => void = () => {};
      const closeGate = new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
      const owned = new ClosableSessionService();
      owned.close.mockImplementationOnce(async () => {
        await closeGate;
      });
      const ownedServer = new AdkApiServer({
        agentLoader,
        sessionService: owned,
        ownsSessionService: true,
      });
      await ownedServer.start();
      await owned.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'concurrentStopSession',
      });
      await new HttpClient(ownedServer.url).post<Event[]>('/run', {
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'concurrentStopSession',
        newMessage: {
          parts: [{text: 'Hello'}],
          role: 'user',
        },
      });

      const originalRunnerClose = Runner.prototype.close;
      const runnerCloseSpy = vi
        .spyOn(Runner.prototype, 'close')
        .mockImplementationOnce(async function (this: Runner) {
          await runnerCloseGate;
          return originalRunnerClose.call(this);
        });
      try {
        const firstStop = ownedServer.stop();
        const secondStop = ownedServer.stop();
        let secondSettled = false;
        void (async () => {
          await secondStop;
          secondSettled = true;
        })();
        while (runnerCloseSpy.mock.calls.length === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        expect(owned.close).not.toHaveBeenCalled();
        expect(secondSettled).toBe(false);

        resolveRunnerClose();
        while (owned.close.mock.calls.length === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
        expect(secondSettled).toBe(false);
        resolveClose();
        await Promise.all([firstStop, secondStop]);
        expect(secondSettled).toBe(true);
        await ownedServer.stop();
        expect(owned.close).toHaveBeenCalledTimes(1);
      } finally {
        resolveRunnerClose();
        resolveClose();
        runnerCloseSpy.mockRestore();
        await ownedServer.stop();
      }

      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-stop-order-'),
      );
      const disposeSpy = vi
        .spyOn(AgentLoader.prototype, 'disposeAll')
        .mockRejectedValueOnce(new Error('dispose failed'));
      const ordered = new ClosableSessionService();
      const orderedServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        sessionService: ordered,
        ownsSessionService: true,
      });
      try {
        await orderedServer.start();
        const serverUrl = orderedServer.url;
        expect((await fetch(`${serverUrl}/list-apps`)).status).toBe(200);
        let listenerClosedBeforeSessionClose = false;
        ordered.close.mockImplementationOnce(async () => {
          try {
            await fetch(`${serverUrl}/list-apps`);
          } catch {
            listenerClosedBeforeSessionClose = true;
          }
        });
        await expect(orderedServer.stop()).rejects.toThrow('dispose failed');
        expect(ordered.close).toHaveBeenCalledTimes(1);
        expect(listenerClosedBeforeSessionClose).toBe(true);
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
        enableDevRoutes: true,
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

    it.each([
      {
        endpoint: '/run',
        buildBody: () => ({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'streamFailureSession',
          newMessage: {role: 'user', parts: [{text: 'Hello'}]},
        }),
      },
      {
        endpoint: '/run_sse',
        buildBody: () => ({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'streamFailureSession',
          newMessage: {role: 'user', parts: [{text: 'Hello'}]},
        }),
      },
      {
        endpoint: '/api/reasoning_engine',
        buildBody: () => ({
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'streamFailureSession',
            newMessage: {role: 'user', parts: [{text: 'Hello'}]},
          },
        }),
      },
      {
        endpoint: '/api/stream_reasoning_engine',
        buildBody: () => ({
          class_method: 'async_stream_query',
          input: {
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'streamFailureSession',
            message: 'Hello',
          },
        }),
      },
    ])(
      'closes the runner async generator via return when $endpoint rejects',
      async ({endpoint, buildBody}) => {
        await sessionService.createSession({
          appName: 'testApp',
          userId: 'testUser',
          sessionId: 'streamFailureSession',
        });

        const returnSpy = vi.fn(
          async (): Promise<IteratorResult<Event, void>> => ({
            value: undefined,
            done: true,
          }),
        );
        const customGenerator: AsyncGenerator<Event, void, undefined> = {
          next: async () => {
            throw new Error('runner stream failure');
          },
          return: returnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
        const runAsyncSpy = vi
          .spyOn(Runner.prototype, 'runAsync')
          .mockReturnValue(customGenerator);

        try {
          const response = await fetch(`${server.url}${endpoint}`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(buildBody()),
          });
          await response.text();
          expect(returnSpy).toHaveBeenCalledTimes(1);
          expect(returnSpy).toHaveBeenCalledWith(undefined);
        } finally {
          runAsyncSpy.mockRestore();
        }
      },
    );

    it('closes the runner live generator via return when /run_live rejects', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'testUser',
        sessionId: 'liveFailureSession',
      });

      const returnSpy = vi.fn(
        async (): Promise<IteratorResult<Event, void>> => ({
          value: undefined,
          done: true,
        }),
      );
      const customGenerator: AsyncGenerator<Event, void, undefined> = {
        next: async () => {
          throw new Error('live stream failure');
        },
        return: returnSpy,
        throw: async (error: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      const runLiveSpy = vi
        .spyOn(Runner.prototype, 'runLive')
        .mockReturnValue(customGenerator);

      try {
        const closeCode = await getRunLiveCloseCode(
          server.url,
          'app_name=testApp&user_id=testUser&session_id=liveFailureSession',
        );
        expect(closeCode).toBe(1011);
        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
      } finally {
        runLiveSpy.mockRestore();
      }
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
        enableDevRoutes: true,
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
          getCaseRes.data?.conversation?.[0]?.userContent.parts[0]?.text,
        ).toBe('Hi');
        expect(
          getCaseRes.data?.conversation?.[0]?.finalResponse?.parts[0]?.text,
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

        // 10. Return 404 for missing eval result ID and 400 for traversal ID
        await expect(
          evalClient.get('/apps/testApp/eval_results/non_existent_result'),
        ).rejects.toMatchObject({response: {status: 404}});
        await expect(
          evalClient.get('/apps/testApp/eval_results/..%2Fsecret'),
        ).rejects.toMatchObject({
          response: {
            status: 400,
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
        enableDevRoutes: true,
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

      const appMetricsInfoRes = await client.get<ListMetricsInfoResponse>(
        '/apps/testApp/metrics-info',
      );
      expect(appMetricsInfoRes.status).toBe(200);
      expect(appMetricsInfoRes.data).toEqual({metricsInfo: expectedMetrics});
    });

    it.each(['/apps/testApp', '/dev/apps/testApp'])(
      'creates, lists, updates, runs, and fetches eval sets and results via hyphenated routes under %s',
      async (prefix) => {
        const tempAgentsDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk-eval-hyphenated-test-'),
        );
        const evalServer = new AdkApiServer({
          agentsDir: tempAgentsDir,
          agentLoader,
          sessionService,
          memoryService,
          artifactService,
          enableDevRoutes: true,
        });
        await evalServer.start();
        const evalClient = new HttpClient(evalServer.url);

        try {
          const createCamel = await evalClient.post<EvalSet>(
            `${prefix}/eval-sets`,
            {evalSet: {evalSetId: 'setOne', evalCases: []}},
          );
          expect(createCamel.status).toBe(200);
          expect(createCamel.data).toMatchObject({
            evalSetId: 'setOne',
            evalCases: [],
          });

          const createSnake = await evalClient.post<EvalSet>(
            `${prefix}/eval-sets`,
            {eval_set: {eval_set_id: 'setTwo', eval_cases: []}},
          );
          expect(createSnake.status).toBe(200);
          expect(createSnake.data).toMatchObject({
            evalSetId: 'setTwo',
            evalCases: [],
          });

          await expect(
            evalClient.post(`${prefix}/eval-sets`, {
              evalSet: {evalSetId: 'setOne', evalCases: []},
            }),
          ).rejects.toMatchObject({response: {status: 400}});

          for (const badBody of [
            ['not-an-object'],
            {},
            {evalSet: {}},
            {evalSet: {evalSetId: ''}},
            {evalSet: {evalSetId: 123}},
            {evalSet: {evalSetId: '../evil'}},
            {evalSet: {evalSetId: 'invalid-id!'}},
          ]) {
            const badRes = await sendRawRequest(evalServer.url, {
              method: 'POST',
              rawPath: `${prefix}/eval-sets`,
              body: badBody,
            });
            expect(badRes.status, JSON.stringify(badBody)).toBe(400);
          }

          const listSets = await evalClient.get<ListEvalSetsResponse>(
            `${prefix}/eval-sets`,
          );
          expect(listSets.status).toBe(200);
          expect(listSets.data).toEqual({evalSetIds: ['setOne', 'setTwo']});

          for (const [sessId, evalId] of [
            ['sessHyphen1', 'caseOne'],
            ['sessHyphen2', 'caseTwo'],
          ]) {
            const sess = await sessionService.createSession({
              appName: 'testApp',
              userId: 'testUser',
              sessionId: sessId,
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

            const addRes = await evalClient.post(
              `${prefix}/eval-sets/setOne/add-session`,
              {
                evalId,
                sessionId: sessId,
                userId: 'testUser',
              },
            );
            expect(addRes.status).toBe(200);
          }

          const fetchedCase = await evalClient.get<EvalCase>(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
          );
          expect(fetchedCase.status).toBe(200);
          expect(fetchedCase.data?.evalId).toBe('caseOne');

          const putRes = await evalClient.put(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
            {
              evalId: 'caseOne',
              conversation: fetchedCase.data?.conversation ?? [],
              creationTimestamp: 42,
            },
          );
          expect(putRes.status).toBe(200);

          const updatedCase = await evalClient.get<EvalCase>(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
          );
          expect(updatedCase.data?.creationTimestamp).toBe(42);

          const putCamelNullId = await evalClient.put(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
            {
              evalId: null,
              conversation: fetchedCase.data?.conversation ?? [],
              creationTimestamp: 43,
            },
          );
          expect(putCamelNullId.status).toBe(200);

          const putSnakeNullId = await evalClient.put(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
            {
              eval_id: null,
              conversation: fetchedCase.data?.conversation ?? [],
              creationTimestamp: 44,
            },
          );
          expect(putSnakeNullId.status).toBe(200);

          const runPrimary = await evalClient.post<RunEvalResponse>(
            `${prefix}/eval-sets/setOne/run`,
            {
              evalCaseIds: ['caseOne'],
              evalMetrics: [
                {metric_name: 'tool_trajectory_avg_score', threshold: 1.0},
                {metric_name: 'response_match_score', threshold: 0.8},
              ],
            },
          );
          expect(runPrimary.status).toBe(200);
          expect(runPrimary.data?.runEvalResults).toHaveLength(1);
          expect(runPrimary.data?.runEvalResults[0]?.evalId).toBe('caseOne');
          expect(runPrimary.data?.runEvalResults[0]?.finalEvalStatus).toBe(
            EvalStatus.PASSED,
          );

          const runPrecedence = await evalClient.post<RunEvalResponse>(
            `${prefix}/eval-sets/setOne/run`,
            {
              evalCaseIds: ['caseTwo'],
              evalIds: ['caseOne'],
              evalMetrics: [],
            },
          );
          expect(runPrecedence.status).toBe(200);
          expect(
            runPrecedence.data?.runEvalResults.map((r) => r.evalId),
          ).toEqual(['caseTwo']);

          const runFallback = await evalClient.post<RunEvalResponse>(
            `${prefix}/eval-sets/setOne/run`,
            {
              evalCaseIds: [],
              evalIds: ['caseOne'],
              evalMetrics: [],
            },
          );
          expect(runFallback.status).toBe(200);
          expect(runFallback.data?.runEvalResults.map((r) => r.evalId)).toEqual(
            ['caseOne'],
          );

          for (const nullOptionalBody of [
            {evalCaseIds: ['caseOne'], evalIds: null, evalMetrics: null},
            {eval_case_ids: ['caseOne'], eval_ids: null, eval_metrics: null},
            {evalCaseIds: null, evalIds: ['caseOne'], evalMetrics: null},
            {eval_case_ids: null, eval_ids: ['caseOne'], eval_metrics: null},
          ]) {
            const nullFieldRes = await evalClient.post<RunEvalResponse>(
              `${prefix}/eval-sets/setOne/run`,
              nullOptionalBody,
            );
            expect(nullFieldRes.status).toBe(200);
            expect(
              nullFieldRes.data?.runEvalResults.map((r) => r.evalId),
            ).toEqual(['caseOne']);
          }

          for (const badRunBody of [
            ['not-an-object'],
            {evalCaseIds: 'caseOne'},
            {evalCaseIds: [123]},
            {evalIds: 'caseOne'},
            {evalMetrics: 'bad'},
          ]) {
            const badRunRes = await sendRawRequest(evalServer.url, {
              method: 'POST',
              rawPath: `${prefix}/eval-sets/setOne/run`,
              body: badRunBody,
            });
            expect(badRunRes.status, JSON.stringify(badRunBody)).toBe(400);
          }

          const listResults = await evalClient.get<ListEvalResultsResponse>(
            `${prefix}/eval-results`,
          );
          expect(listResults.status).toBe(200);
          expect(listResults.data?.evalResultIds).toHaveLength(7);

          const firstResultId = listResults.data?.evalResultIds[0];
          expect(firstResultId).toBeDefined();
          if (firstResultId) {
            const fetchedResult = await evalClient.get<EvalSetResult>(
              `${prefix}/eval-results/${firstResultId}`,
            );
            expect(fetchedResult.status).toBe(200);
            expect(fetchedResult.data?.evalSetResultId).toBe(firstResultId);
            expect(fetchedResult.data?.evalSetId).toBe('setOne');
          }

          const deleteRes = await evalClient.delete(
            `${prefix}/eval-sets/setOne/eval-cases/caseOne`,
          );
          expect(deleteRes.status).toBe(200);
          await expect(
            evalClient.get(`${prefix}/eval-sets/setOne/eval-cases/caseOne`),
          ).rejects.toMatchObject({response: {status: 404}});
        } finally {
          await evalServer.stop();
          fs.rmSync(tempAgentsDir, {recursive: true, force: true});
        }
      },
    );

    it('unwraps App instances in add-session and eval run endpoints', async () => {
      class AppEvalAgent extends BaseAgent {
        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: 'App eval reply'}]},
          });
        }

        protected override async *runLiveImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield* this.runAsyncImpl(ctx);
        }
      }

      const placeholderSubAgent = new LlmAgent({
        name: 'helperSub',
        model: 'gemini-flash-latest',
        instruction: 'Use {topic}.',
      });
      const rootAgent = new AppEvalAgent({
        name: 'wrappedEvalAgent',
        subAgents: [placeholderSubAgent],
      });
      const appInstance = new App({name: 'wrappedEvalApp', rootAgent});
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-app-eval-test-'),
      );
      const appSessionService = new InMemorySessionService();
      const appServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader: new MapAgentLoader(
          new Map([['wrappedEvalApp', appInstance]]),
        ),
        sessionService: appSessionService,
        memoryService,
        artifactService,
        enableDevRoutes: true,
      });
      await appServer.start();
      const appClient = new HttpClient(appServer.url);

      try {
        await appClient.post('/apps/wrappedEvalApp/eval-sets', {
          evalSet: {evalSetId: 'appSet', evalCases: []},
        });

        const sess = await appSessionService.createSession({
          appName: 'wrappedEvalApp',
          userId: 'testUser',
          sessionId: 'appSess1',
        });
        await appSessionService.appendEvent({
          session: sess,
          event: createEvent({
            author: 'user',
            content: {role: 'user', parts: [{text: 'Hello'}]},
          }),
        });
        await appSessionService.appendEvent({
          session: sess,
          event: createEvent({
            author: 'wrappedEvalAgent',
            content: {role: 'model', parts: [{text: 'App eval reply'}]},
          }),
        });

        const addRes = await appClient.post(
          '/apps/wrappedEvalApp/eval-sets/appSet/add-session',
          {
            evalId: 'appCase1',
            sessionId: 'appSess1',
            userId: 'testUser',
          },
        );
        expect(addRes.status).toBe(200);

        const storedCase = await appClient.get<EvalCase>(
          '/apps/wrappedEvalApp/eval-sets/appSet/eval-cases/appCase1',
        );
        expect(storedCase.data?.sessionInput?.state).toEqual({topic: ''});

        const runRes = await appClient.post<RunEvalResponse>(
          '/apps/wrappedEvalApp/eval-sets/appSet/run',
          {
            evalCaseIds: ['appCase1'],
            evalMetrics: [
              {metric_name: 'response_match_score', threshold: 0.8},
            ],
          },
        );
        expect(runRes.status).toBe(200);
        expect(runRes.data?.runEvalResults).toHaveLength(1);
        expect(runRes.data?.runEvalResults[0]?.finalEvalStatus).toBe(
          EvalStatus.PASSED,
        );
      } finally {
        await appServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it('returns HTTP 400 when running evals on a scenario-only EvalCase', async () => {
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-scenario-eval-400-'),
      );
      const scenarioEvalSetsManager = new LocalEvalSetsManager(tempAgentsDir);
      scenarioEvalSetsManager.createEvalSet('testApp', 'scenarioOnlySet');
      scenarioEvalSetsManager.addEvalCase('testApp', 'scenarioOnlySet', {
        evalId: 'scenarioOnlyCase',
        conversationScenario: {
          startingPrompt: 'Hi',
          conversationPlan: 'Ask for status',
        },
      });
      const scenarioServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        evalSetsManager: scenarioEvalSetsManager,
        enableDevRoutes: true,
      });
      await scenarioServer.start();
      const scenarioClient = new HttpClient(scenarioServer.url);

      try {
        await expect(
          scenarioClient.post('/apps/testApp/eval-sets/scenarioOnlySet/run', {
            evalCaseIds: ['scenarioOnlyCase'],
          }),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              error:
                "EvalCase 'scenarioOnlyCase' uses conversationScenario without a static conversation, which is not yet supported by runEvals.",
            },
          },
        });

        await expect(
          scenarioClient.post(
            '/apps/testApp/eval_sets/scenarioOnlySet/run_eval',
            {
              evalIds: ['scenarioOnlyCase'],
            },
          ),
        ).rejects.toMatchObject({
          response: {
            status: 400,
            data: {
              error:
                "EvalCase 'scenarioOnlyCase' uses conversationScenario without a static conversation, which is not yet supported by runEvals.",
            },
          },
        });
      } finally {
        await scenarioServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it.each(['/apps/testApp', '/dev/apps/testApp'])(
      'evaluates bundled web UI run payload with snake_case keys and camelCase metricName at %s/eval-sets/setOne/run',
      async (prefix) => {
        const tempAgentsDir = fs.mkdtempSync(
          path.join(os.tmpdir(), 'adk-eval-webui-payload-test-'),
        );
        const evalServer = new AdkApiServer({
          agentsDir: tempAgentsDir,
          agentLoader,
          sessionService,
          memoryService,
          artifactService,
          enableDevRoutes: true,
        });
        await evalServer.start();
        const evalClient = new HttpClient(evalServer.url);

        try {
          const createRes = await evalClient.post<EvalSet>(
            `${prefix}/eval-sets`,
            {eval_set: {eval_set_id: 'setOne', eval_cases: []}},
          );
          expect(createRes.status).toBe(200);

          const sess = await sessionService.createSession({
            appName: 'testApp',
            userId: 'testUser',
            sessionId: 'sessWebUi',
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

          const addRes = await evalClient.post(
            `${prefix}/eval-sets/setOne/add-session`,
            {
              evalId: 'caseOne',
              sessionId: 'sessWebUi',
              userId: 'testUser',
            },
          );
          expect(addRes.status).toBe(200);

          const runRes = await evalClient.post<RunEvalResponse>(
            `${prefix}/eval-sets/setOne/run`,
            {
              eval_case_ids: ['caseOne'],
              eval_metrics: [
                {metricName: 'response_match_score', threshold: 0.8},
              ],
            },
          );
          expect(runRes.status).toBe(200);
          expect(runRes.data?.runEvalResults).toHaveLength(1);
          expect(runRes.data?.runEvalResults[0]?.evalId).toBe('caseOne');
          expect(runRes.data?.runEvalResults[0]?.finalEvalStatus).toBe(
            EvalStatus.PASSED,
          );
          expect(
            runRes.data?.runEvalResults[0]?.overallEvalMetricResults,
          ).toEqual([
            expect.objectContaining({
              metric_name: 'response_match_score',
              threshold: 0.8,
              score: 1,
              eval_status: EvalStatus.PASSED,
            }),
          ]);
        } finally {
          await evalServer.stop();
          fs.rmSync(tempAgentsDir, {recursive: true, force: true});
        }
      },
    );

    it('rejects malformed evalMetrics entries and non-finite thresholds from direct callers with 400', async () => {
      const tempAgentsDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-eval-metrics-validation-test-'),
      );
      const evalServer = new AdkApiServer({
        agentsDir: tempAgentsDir,
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        enableDevRoutes: true,
      });
      await evalServer.start();
      let injectedBody: unknown;
      const parentApp = express();
      parentApp.use((req, _res, next) => {
        req.body = injectedBody;
        next();
      });
      parentApp.use(evalServer.app);
      const wrapperServer = http.createServer(parentApp);
      await new Promise<void>((resolve) => {
        wrapperServer.listen(0, '127.0.0.1', resolve);
      });
      const address = wrapperServer.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected ephemeral TCP port for test wrapper.');
      }
      const wrapperUrl = `http://127.0.0.1:${address.port}`;

      try {
        const evalSetsManager = new LocalEvalSetsManager(tempAgentsDir);
        evalSetsManager.createEvalSet('testApp', 'setOne');
        evalSetsManager.addEvalCase('testApp', 'setOne', {
          evalId: 'caseOne',
          conversation: [
            {
              userContent: {role: 'user', parts: [{text: 'Hi'}]},
              finalResponse: {role: 'model', parts: [{text: 'Event 2'}]},
            },
          ],
        });

        for (const invalidBody of [
          {evalMetrics: ['not-an-object']},
          {evalMetrics: [{metricName: 123, threshold: 0.8}]},
          {
            evalMetrics: [
              {
                metric_name: 123,
                metricName: 'response_match_score',
                threshold: 0.8,
              },
            ],
          },
          {
            evalMetrics: [
              {metricName: 'response_match_score', threshold: '0.8'},
            ],
          },
          {
            eval_case_ids: ['caseOne'],
            eval_metrics: [
              {metricName: 'response_match_score', threshold: Number.NaN},
            ],
          },
          {
            eval_case_ids: ['caseOne'],
            eval_metrics: [
              {
                metricName: 'response_match_score',
                threshold: Number.POSITIVE_INFINITY,
              },
            ],
          },
          {
            eval_case_ids: ['caseOne'],
            eval_metrics: [
              {
                metricName: 'response_match_score',
                threshold: Number.NEGATIVE_INFINITY,
              },
            ],
          },
        ]) {
          injectedBody = invalidBody;
          const res = await sendRawRequest(wrapperUrl, {
            method: 'POST',
            rawPath: '/apps/testApp/eval-sets/setOne/run',
          });
          expect(res.status).toBe(400);
          expect(JSON.parse(res.body).error).toContain('Invalid evalMetrics');
        }

        injectedBody = {
          eval_case_ids: ['caseOne'],
          eval_metrics: [{metricName: 'response_match_score', threshold: 0.8}],
        };
        const okRes = await sendRawRequest(wrapperUrl, {
          method: 'POST',
          rawPath: '/apps/testApp/eval-sets/setOne/run',
        });
        expect(okRes.status).toBe(200);
      } finally {
        await new Promise<void>((resolve, reject) => {
          wrapperServer.close((err) => (err ? reject(err) : resolve()));
        });
        await evalServer.stop();
        fs.rmSync(tempAgentsDir, {recursive: true, force: true});
      }
    });

    it('returns empty evalSetIds on GET /apps/:appName/eval-sets when storage raises NotFoundError', async () => {
      const listSpy = vi
        .spyOn(LocalEvalSetsManager.prototype, 'listEvalSets')
        .mockImplementation(() => {
          throw new NotFoundError('No eval sets directory.');
        });
      try {
        const res = await client.get<ListEvalSetsResponse>(
          '/apps/testApp/eval-sets',
        );
        expect(res.status).toBe(200);
        expect(res.data).toEqual({evalSetIds: []});
      } finally {
        listSpy.mockRestore();
      }
    });

    it('returns 400 when listing hyphenated eval results fails with InputValidationError', async () => {
      const listSpy = vi
        .spyOn(LocalEvalSetResultsManager.prototype, 'listEvalSetResults')
        .mockImplementation(() => {
          throw new InputValidationError('Invalid appName');
        });
      try {
        await expect(
          client.get('/apps/testApp/eval-results'),
        ).rejects.toMatchObject({
          response: {status: 400, data: {error: 'Invalid appName'}},
        });
        await expect(
          client.get('/dev/apps/testApp/eval-results'),
        ).rejects.toMatchObject({
          response: {status: 400, data: {error: 'Invalid appName'}},
        });
      } finally {
        listSpy.mockRestore();
      }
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
        enableDevRoutes: true,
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
    it('returns 404 for debug, dev, and eval routes when enableDevRoutes is false', async () => {
      const prodServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        enableDevRoutes: false,
      });
      await prodServer.start();
      try {
        const disabledRoutes: Array<{method: 'GET' | 'POST'; path: string}> = [
          {method: 'GET', path: '/debug/trace/event1'},
          {method: 'GET', path: '/debug/trace/session/sess1'},
          {method: 'GET', path: '/dev/apps/testApp/build_graph'},
          {method: 'GET', path: '/dev/apps/testApp/build_graph_image'},
          {
            method: 'GET',
            path: '/apps/testApp/users/u1/sessions/s1/events/e1/graph',
          },
          {method: 'GET', path: '/apps/testApp/eval_sets'},
          {method: 'POST', path: '/apps/testApp/eval_sets/set_one'},
          {method: 'GET', path: '/apps/testApp/eval_results'},
          {method: 'GET', path: '/apps/testApp/eval_metrics'},
          {method: 'GET', path: '/dev/apps/testApp/metrics-info'},
        ];
        for (const route of disabledRoutes) {
          const res = await fetch(`${prodServer.url}${route.path}`, {
            method: route.method,
          });
          expect(res.status, `${route.method} ${route.path}`).toBe(404);
        }
      } finally {
        await prodServer.stop();
      }
    });
  });

  describe('FileUriPolicy, inbound validation, and RunConfig allowlist hardening', () => {
    const startPolicyServer = async (
      extraOptions: Partial<ServerOptions> = {},
    ): Promise<AdkApiServer> => {
      const policyServer = new AdkApiServer({
        agentLoader,
        sessionService,
        memoryService,
        artifactService,
        enableDevRoutes: true,
        ...extraOptions,
      });
      await policyServer.start();
      onTestFinished(async () => {
        await policyServer.stop();
      });
      return policyServer;
    };

    const sendA2aFileMessage = async ({
      endpointUrl,
      uri,
      mimeType = 'application/pdf',
      authorization,
    }: {
      readonly endpointUrl: string;
      readonly uri: string;
      readonly mimeType?: string;
      readonly authorization?: string;
    }): Promise<{
      status: number;
      body: {
        result?: {status?: {state?: string}};
        error?: {code: number; message: string};
      };
    }> => {
      const response = await fetch(endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authorization ? {Authorization: authorization} : {}),
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'a2a-file-uri-req',
          method: 'message/send',
          params: {
            message: {
              kind: 'message',
              messageId: 'a2a-file-uri-msg',
              role: 'user',
              parts: [{kind: 'file', file: {uri, mimeType}}],
            },
          },
        }),
      });
      return {
        status: response.status,
        body: (await response.json()) as {
          result?: {status?: {state?: string}};
          error?: {code: number; message: string};
        },
      };
    };

    it('validates fileUriPolicy and ADK_ALLOWED_FILE_URI_PREFIXES at startup', () => {
      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            // Exercise runtime TypeError guard for untyped JS callers.
            fileUriPolicy: 'not-a-function' as unknown as FileUriPolicy,
          }),
      ).toThrow(TypeError);

      for (const badEnv of [
        'gs://bucket-a/public/,',
        'gs://bucket-a/public/,,gs://bucket-b/public/',
        ',gs://bucket-a/public/',
        'file:///etc/passwd',
      ]) {
        vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, badEnv);
        expect(() => new AdkApiServer({agentLoader})).toThrow(
          InputValidationError,
        );
      }

      // Explicit fileUriPolicy overrides an invalid environment variable.
      vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, 'file:///etc/passwd');
      expect(
        () =>
          new AdkApiServer({
            agentLoader,
            fileUriPolicy: denyAllFileUris,
          }),
      ).not.toThrow();

      // Whitespace-only env variable is treated as unset (defaults to denyAllFileUris).
      vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, '   \t  ');
      expect(() => new AdkApiServer({agentLoader})).not.toThrow();
    });

    it('defaults whitespace-only ADK_ALLOWED_FILE_URI_PREFIXES to fail-closed denyAllFileUris', async () => {
      vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, '   ');
      const policyServer = await startPolicyServer();
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'u1',
        sessionId: 'ws-env-sess',
      });

      const res = await fetch(`${policyServer.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'ws-env-sess',
          newMessage: {
            role: 'user',
            parts: [{fileData: {fileUri: 'gs://bucket-a/public/doc.pdf'}}],
          },
        }),
      });
      expect(res.status).toBe(400);
    });

    it.each([
      [
        'fileData.fileUri blocked by default',
        {
          role: 'user',
          parts: [{fileData: {fileUri: 'gs://bucket/secret.pdf'}}],
        },
      ],
      [
        'nested functionResponse.parts fileData.fileUri',
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'readFile',
                response: {ok: true},
                parts: [{fileData: {fileUri: 'gs://bucket/nested.pdf'}}],
              },
            },
          ],
        },
      ],
      ['model role', {role: 'model', parts: [{text: 'hi'}]}],
      ['system role', {role: 'system', parts: [{text: 'hi'}]}],
      ['developer role', {role: 'developer', parts: [{text: 'hi'}]}],
      ['empty string role', {role: '', parts: [{text: 'hi'}]}],
      ['non-string role', {role: 42, parts: [{text: 'hi'}]}],
      ['non-plain message array', ['not-an-object']],
      ['non-plain message number', 123],
      [
        'functionCall part',
        {role: 'user', parts: [{functionCall: {name: 'foo', args: {}}}]},
      ],
      [
        'executableCode part',
        {
          role: 'user',
          parts: [{executableCode: {code: '1+1', language: 'PYTHON'}}],
        },
      ],
      [
        'codeExecutionResult part',
        {
          role: 'user',
          parts: [{codeExecutionResult: {outcome: 'OUTCOME_OK', output: '2'}}],
        },
      ],
      [
        'thoughtSignature part',
        {role: 'user', parts: [{text: 'hi', thoughtSignature: 'sig'}]},
      ],
      [
        'thought: true part',
        {role: 'user', parts: [{text: 'hi', thought: true}]},
      ],
    ])(
      'rejects %s up front before session lookup or runner execution across HTTP and Reasoning Engine run routes',
      async (_label, badMessage) => {
        const getSessionSpy = vi.spyOn(sessionService, 'getSession');
        const getOrCreateSpy = vi.spyOn(sessionService, 'getOrCreateSession');
        const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
        try {
          for (const route of ['/run', '/run_sse']) {
            const res = await fetch(`${server.url}${route}`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                appName: 'testApp',
                userId: 'u1',
                sessionId: 'missing-session',
                newMessage: badMessage,
              }),
            });
            expect(res.status, route).toBe(400);
            expect(res.headers.get('content-type')).toContain(
              'application/json',
            );
            const payload = (await res.json()) as {error?: string};
            expect(payload.error).toBeTruthy();
          }

          for (const route of [
            '/api/reasoning_engine',
            '/api/stream_reasoning_engine',
          ]) {
            const res = await fetch(`${server.url}${route}`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({
                class_method: 'async_stream_query',
                input: {
                  app_name: 'testApp',
                  user_id: 'u1',
                  session_id: 're-session',
                  message: badMessage,
                },
              }),
            });
            expect(res.status, route).toBe(400);
            const payload = (await res.json()) as {error?: string};
            expect(payload.error).toBeTruthy();
          }

          expect(getSessionSpy).not.toHaveBeenCalled();
          expect(getOrCreateSpy).not.toHaveBeenCalled();
          expect(runAsyncSpy).not.toHaveBeenCalled();
        } finally {
          getSessionSpy.mockRestore();
          getOrCreateSpy.mockRestore();
          runAsyncSpy.mockRestore();
        }
      },
    );

    it('normalizes omitted or null role to user and allows HITL functionResponse across HTTP and Reasoning Engine routes', async () => {
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'u1',
        sessionId: 'hitl-sess',
      });
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        const hitlMessage = {
          role: null,
          parts: [
            {
              functionResponse: {
                id: 'fc-1',
                name: 'foo',
                response: {result: 'approved'},
              },
            },
          ],
        };

        for (const route of ['/run', '/run_sse']) {
          const res = await fetch(`${server.url}${route}`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              appName: 'testApp',
              userId: 'u1',
              sessionId: 'hitl-sess',
              newMessage: hitlMessage,
            }),
          });
          expect(res.status, route).toBe(200);
        }

        for (const route of [
          '/api/reasoning_engine',
          '/api/stream_reasoning_engine',
        ]) {
          const res = await fetch(`${server.url}${route}`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                app_name: 'testApp',
                user_id: 'u1',
                session_id: 'hitl-sess',
                message: hitlMessage,
              },
            }),
          });
          expect(res.status, route).toBe(200);
        }

        expect(runAsyncSpy).toHaveBeenCalledTimes(4);
        for (const call of runAsyncSpy.mock.calls) {
          expect(call[0].newMessage?.role).toBe('user');
        }
      } finally {
        runAsyncSpy.mockRestore();
      }
    });

    it('enforces 403 caller authorization and Unsupported class_method checks before newMessage validation', async () => {
      const authServer = await startPolicyServer({
        authentication: bearerTokenAuthenticator('alice-secret', {
          bindToUser: true,
          userId: 'alice',
        }),
      });

      const badMsg = {role: 'model', parts: [{text: 'forged'}]};
      const authHeader = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer alice-secret',
      };

      const runRes = await fetch(`${authServer.url}/run`, {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'bob',
          sessionId: 's1',
          newMessage: badMsg,
        }),
      });
      expect(runRes.status).toBe(403);

      const reAuthRes = await fetch(`${authServer.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: authHeader,
        body: JSON.stringify({
          class_method: 'query',
          input: {
            app_name: 'testApp',
            user_id: 'bob',
            message: badMsg,
          },
        }),
      });
      expect(reAuthRes.status).toBe(403);

      for (const route of [
        '/api/reasoning_engine',
        '/api/stream_reasoning_engine',
      ]) {
        const methodRes = await fetch(`${authServer.url}${route}`, {
          method: 'POST',
          headers: authHeader,
          body: JSON.stringify({
            class_method: 'bogus_method',
            input: {
              app_name: 'testApp',
              user_id: 'alice',
              message: badMsg,
            },
          }),
        });
        expect(methodRes.status, route).toBe(400);
        expect(await methodRes.json()).toEqual({
          error: 'Unsupported class_method: bogus_method',
        });
      }
    });

    it('passes full FileUriPolicyContext to async custom policies and supports env prefix opt-in', async () => {
      const seenContexts: Array<{uri: string; context?: FileUriPolicyContext}> =
        [];
      const customPolicy: FileUriPolicy = async (uri, ctx) => {
        seenContexts.push({uri, context: ctx});
        await Promise.resolve();
        if (uri === 'gs://throw-bucket/boom.pdf') {
          throw new Error('policy lookup failed');
        }
        return uri.startsWith('gs://allowed-bucket/');
      };
      const policyServer = await startPolicyServer({
        fileUriPolicy: customPolicy,
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'u1',
        sessionId: 'ctx-sess',
      });

      const okRun = await fetch(`${policyServer.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'ctx-sess',
          newMessage: {
            role: 'user',
            parts: [
              {
                fileData: {
                  fileUri: 'gs://allowed-bucket/report.pdf',
                  mimeType: 'application/pdf',
                },
              },
            ],
          },
        }),
      });
      expect(okRun.status).toBe(200);

      const okRe = await fetch(`${policyServer.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          class_method: 'query',
          input: {
            app_name: 'testApp',
            user_id: 'u1',
            session_id: 'ctx-sess',
            message: {
              role: 'user',
              parts: [
                {
                  functionResponse: {
                    name: 'fetchDoc',
                    response: {ok: true},
                    parts: [
                      {
                        fileData: {
                          fileUri: 'gs://allowed-bucket/nested.png',
                          mimeType: 'image/png',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        }),
      });
      expect(okRe.status).toBe(200);

      const throwRun = await fetch(`${policyServer.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'ctx-sess',
          newMessage: {
            role: 'user',
            parts: [{fileData: {fileUri: 'gs://throw-bucket/boom.pdf'}}],
          },
        }),
      });
      expect(throwRun.status).toBe(400);

      const postArt = (artifact: unknown) =>
        sendRawRequest(policyServer.url, {
          method: 'POST',
          rawPath: '/apps/testApp/users/u1/sessions/ctx-sess/artifacts',
          body: {filename: 'a.pdf', artifact},
        });
      expect(
        (await postArt({fileData: {fileUri: 'gs://allowed-bucket/a.pdf'}}))
          .status,
      ).toBe(200);
      expect(
        (await postArt({fileData: {fileUri: 'gs://other/a.pdf'}})).status,
      ).toBe(400);
      expect(
        (
          await postArt({
            fileData: {
              fileUri: 'gs://allowed-bucket/a.pdf',
              displayName: 123,
            },
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await postArt({
            text: 'ok',
            fileData: null,
            file_data: {fileUri: 'gs://other/a.pdf'},
          })
        ).status,
      ).toBe(400);

      expect(seenContexts.slice(0, 2)).toEqual([
        {
          uri: 'gs://allowed-bucket/report.pdf',
          context: {
            source: 'http',
            appName: 'testApp',
            userId: 'u1',
            sessionId: 'ctx-sess',
            mimeType: 'application/pdf',
          },
        },
        {
          uri: 'gs://allowed-bucket/nested.png',
          context: {
            source: 'reasoning_engine',
            appName: 'testApp',
            userId: 'u1',
            sessionId: 'ctx-sess',
            mimeType: 'image/png',
          },
        },
      ]);

      vi.stubEnv(
        ALLOWED_FILE_URI_PREFIXES_ENV_VAR,
        ' gs://env-bucket/public/ , https://cdn.example.com/assets/ ',
      );
      const envServer = await startPolicyServer();
      const allowedEnvRes = await fetch(`${envServer.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'ctx-sess',
          newMessage: {
            role: 'user',
            parts: [{fileData: {fileUri: 'gs://env-bucket/public/a.txt'}}],
          },
        }),
      });
      expect(allowedEnvRes.status).toBe(200);

      const blockedEnvRes = await fetch(`${envServer.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'u1',
          sessionId: 'ctx-sess',
          newMessage: {
            role: 'user',
            parts: [{fileData: {fileUri: 'gs://env-bucket/private/a.txt'}}],
          },
        }),
      });
      expect(blockedEnvRes.status).toBe(400);
    });

    it('exempts top-level live-session artifact URIs on session import, strips interaction_id, and blocks disallowed URIs/events without creating a session', async () => {
      const liveImportRes = await fetch(
        `${server.url}/apps/testApp/users/u1/sessions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            sessionId: 'imported-live',
            events: [
              {
                author: 'agent',
                interaction_id: 'int-should-drop',
                content: {
                  role: 'model',
                  parts: [
                    {
                      file_data: {
                        file_uri:
                          'artifact://otherApp/otherUser/otherSession/_adk_live/turn-1.wav',
                        mime_type: 'audio/wav',
                      },
                    },
                  ],
                },
              },
            ],
          }),
        },
      );
      expect(liveImportRes.status).toBe(200);
      const createdLive = (await liveImportRes.json()) as Session;
      expect(createdLive.events).toHaveLength(1);
      expect(createdLive.events[0].interactionId).toBeUndefined();
      expect(createdLive.events[0].content?.parts?.[0]?.fileData?.fileUri).toBe(
        'artifact://otherApp/otherUser/otherSession/_adk_live/turn-1.wav',
      );

      const badEvents: Array<[string, Record<string, unknown>]> = [
        [
          'non-live artifact:// URI',
          {
            author: 'agent',
            content: {
              role: 'model',
              parts: [
                {fileData: {fileUri: 'artifact://testApp/u1/s1/report.pdf'}},
              ],
            },
          },
        ],
        [
          'gs:// URI',
          {
            author: 'user',
            content: {
              role: 'user',
              parts: [{fileData: {fileUri: 'gs://bucket/secret.pdf'}}],
            },
          },
        ],
        [
          'nested live artifact:// inside functionResponse alongside top-level live artifact',
          {
            author: 'user',
            content: {
              role: 'user',
              parts: [
                {
                  fileData: {
                    fileUri: 'artifact://testApp/u1/s1/_adk_live/ok.wav',
                    mimeType: 'audio/wav',
                  },
                  functionResponse: {
                    name: 'tool',
                    response: {ok: true},
                    parts: [
                      {
                        fileData: {
                          fileUri:
                            'artifact://testApp/u1/s1/_adk_live/nested.wav',
                        },
                      },
                    ],
                  },
                },
              ],
            },
          },
        ],
        [
          'malformed fileData on live artifact part',
          {
            author: 'agent',
            content: {
              role: 'model',
              parts: [
                {
                  fileData: {
                    fileUri: 'artifact://testApp/u1/s1/_adk_live/ok.wav',
                    mimeType: 123,
                  },
                },
              ],
            },
          },
        ],
        ['system author', {author: 'system', content: {parts: [{text: 'x'}]}}],
        [
          'forged user functionCall',
          {
            author: 'user',
            content: {
              role: 'user',
              parts: [{functionCall: {name: 'foo', args: {}}}],
            },
          },
        ],
      ];

      const createSessionSpy = vi.spyOn(sessionService, 'createSession');
      try {
        for (const [index, [label, badEvent]] of badEvents.entries()) {
          const sid1 = `blocked-body-${index}`;
          const res1 = await fetch(
            `${server.url}/apps/testApp/users/u1/sessions`,
            {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({sessionId: sid1, events: [badEvent]}),
            },
          );
          expect(res1.status, `POST .../sessions (${label})`).toBe(400);

          const sid2 = `blocked-param-${index}`;
          const res2 = await fetch(
            `${server.url}/apps/testApp/users/u1/sessions/${sid2}`,
            {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({events: [badEvent]}),
            },
          );
          expect(res2.status, `POST .../sessions/:id (${label})`).toBe(400);
        }
        expect(createSessionSpy).not.toHaveBeenCalled();
      } finally {
        createSessionSpy.mockRestore();
      }
    });

    it('enforces fileUriPolicy on invocation.userContent on eval-case PUT while allowing finalResponse, intermediateResponses, and scenario-only cases', async () => {
      const fakeEvalSets = new AsyncFakeEvalSetsManager();
      await fakeEvalSets.createEvalSet('testApp', 'setOne');
      await fakeEvalSets.addEvalCase('testApp', 'setOne', {
        evalId: 'caseOne',
        conversation: [{userContent: {role: 'user', parts: [{text: 'init'}]}}],
      });

      const seenEvalContexts: Array<{
        uri: string;
        context?: FileUriPolicyContext;
      }> = [];
      const evalServer = await startPolicyServer({
        evalSetsManager: fakeEvalSets,
        fileUriPolicy: (uri, ctx) => {
          seenEvalContexts.push({uri, context: ctx});
          return uri.startsWith('gs://eval-allowed/');
        },
      });
      const updateSpy = vi.spyOn(fakeEvalSets, 'updateEvalCase');
      try {
        const evalRoutes = [
          '/apps/testApp/eval-sets/setOne/eval-cases/caseOne',
          '/apps/testApp/eval_sets/setOne/evals/caseOne',
        ];
        const blockedUserContentBody = {
          evalId: 'caseOne',
          conversation: [
            {
              userContent: {
                role: 'user',
                parts: [{fileData: {fileUri: 'gs://eval-blocked/u.pdf'}}],
              },
            },
          ],
        };

        for (const route of evalRoutes) {
          const res = await fetch(`${evalServer.url}${route}`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(blockedUserContentBody),
          });
          expect(res.status, `${route} (userContent)`).toBe(400);
        }
        expect(updateSpy).not.toHaveBeenCalled();

        // Expected output fields (finalResponse and intermediateResponses) are
        // comparison data that never reach a model, so fileData URIs in them
        // are accepted even when fileUriPolicy would reject them.
        const allowedWithOutputUrisBody = {
          evalId: 'caseOne',
          conversation: [
            {
              userContent: {
                role: 'user',
                parts: [{fileData: {fileUri: 'gs://eval-allowed/u.pdf'}}],
              },
              finalResponse: {
                role: 'model',
                parts: [{fileData: {fileUri: 'gs://eval-blocked/f.pdf'}}],
              },
              intermediateData: {
                toolUses: [],
                intermediateResponses: [
                  [
                    'subAgent',
                    [{fileData: {fileUri: 'gs://eval-blocked/i.pdf'}}],
                  ],
                ],
              },
            },
          ],
        };
        for (const route of evalRoutes) {
          const allowedRes = await fetch(`${evalServer.url}${route}`, {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(allowedWithOutputUrisBody),
          });
          expect(allowedRes.status, `${route} (allowed userContent)`).toBe(200);
        }
        expect(updateSpy).toHaveBeenCalledTimes(evalRoutes.length);
        expect(
          seenEvalContexts.some(
            (entry) =>
              entry.uri === 'gs://eval-allowed/u.pdf' &&
              entry.context?.source === 'eval' &&
              entry.context?.appName === 'testApp',
          ),
        ).toBe(true);
        expect(
          seenEvalContexts.some(
            (entry) =>
              entry.uri === 'gs://eval-blocked/f.pdf' ||
              entry.uri === 'gs://eval-blocked/i.pdf',
          ),
        ).toBe(false);

        const scenarioRes = await fetch(
          `${evalServer.url}/apps/testApp/eval-sets/setOne/eval-cases/caseOne`,
          {
            method: 'PUT',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              evalId: 'caseOne',
              conversationScenario: {
                startingPrompt: 'Hello',
                conversationPlan: 'Ask one question',
              },
            }),
          },
        );
        expect(scenarioRes.status).toBe(200);
      } finally {
        updateSpy.mockRestore();
      }
    });

    it('enforces the closed 10-key toCallerRunConfig allowlist, validates maxLlmCalls and streamingMode, and strips prototype keys', async () => {
      const spy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        const rawPayload = JSON.stringify({
          class_method: 'query',
          input: {
            user_id: 'u1',
            message: 'Hello',
            run_config: {
              streaming_mode: 'sse',
              max_llm_calls: 12,
              speech_config: {language_code: 'en-US'},
              response_modalities: ['TEXT'],
              output_audio_transcription: {},
              input_audio_transcription: {},
              enable_affective_dialog: true,
              proactivity: {proactive_audio: true},
              realtime_input_config: {automatic_activity_detection: {}},
              context_window_compression: {trigger_tokens: 1000},
              support_cfc: true,
              save_input_blobs_as_artifacts: true,
              pause_on_tool_calls: true,
              a2a_metadata: {injected: true},
              save_live_blob: true,
              session_resumption: {handle: 'h'},
              allow_remote_tool_confirmation: true,
              plain_text_tool_confirmation: true,
              remote_delivered: true,
              telemetry: {capture_message_content: true},
              custom_metadata: {injected: true},
              unknown_key: 'dropped',
            },
          },
        });
        // Inject raw JSON prototype-polluting keys on top-level and nested objects.
        const pollutedPayload = rawPayload
          .replace(
            '"language_code":"en-US"',
            '"language_code":"en-US","__proto__":{"polluted":true},"constructor":"bad","prototype":"bad"',
          )
          .replace(
            '"unknown_key":"dropped"',
            '"unknown_key":"dropped","__proto__":{"topPolluted":true},"constructor":"bad","prototype":"bad"',
          );

        const res = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: pollutedPayload,
        });
        expect(res.status).toBe(200);

        const receivedConfig = spy.mock.calls[0][0].runConfig;
        expect(receivedConfig).toEqual({
          streamingMode: StreamingMode.SSE,
          maxLlmCalls: 12,
          speechConfig: {languageCode: 'en-US'},
          responseModalities: ['TEXT'],
          outputAudioTranscription: {},
          inputAudioTranscription: {},
          enableAffectiveDialog: true,
          proactivity: {proactiveAudio: true},
          realtimeInputConfig: {automaticActivityDetection: {}},
          contextWindowCompression: {triggerTokens: 1000},
        });
        expect(receivedConfig).toBeDefined();
        expect(receivedConfig?.speechConfig).toBeDefined();
        if (receivedConfig && receivedConfig.speechConfig) {
          expect(Object.getPrototypeOf(receivedConfig)).toBe(Object.prototype);
          expect(Object.getPrototypeOf(receivedConfig.speechConfig)).toBe(
            Object.prototype,
          );
          expect('topPolluted' in receivedConfig).toBe(false);
          expect('polluted' in receivedConfig.speechConfig).toBe(false);
          expect(Reflect.get(receivedConfig, 'topPolluted')).toBeUndefined();
          expect(
            Reflect.get(receivedConfig.speechConfig, 'polluted'),
          ).toBeUndefined();
          for (const key of ['__proto__', 'constructor', 'prototype']) {
            expect(Object.hasOwn(receivedConfig, key)).toBe(false);
            expect(Object.hasOwn(receivedConfig.speechConfig, key)).toBe(false);
          }
        }

        spy.mockClear();
        for (const [badMaxCalls, badStreamingMode] of [
          [0, 'bidi'],
          [-5, 'invalid'],
          [1.5, 123],
          [Number.MAX_SAFE_INTEGER + 1, 'bidi'],
          ['5', ''],
        ] as const) {
          const checkRes = await fetch(`${server.url}/api/reasoning_engine`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {
                user_id: 'u1',
                message: 'Hello',
                run_config: {
                  max_llm_calls: badMaxCalls,
                  streaming_mode: badStreamingMode,
                },
              },
            }),
          });
          expect(checkRes.status).toBe(200);
        }
        for (const call of spy.mock.calls) {
          expect(call[0].runConfig).toEqual({});
        }
      } finally {
        spy.mockRestore();
      }
    });

    it('forwards fileUriPolicy end-to-end through initA2A() for default deny-all, custom async policy, env fallback, and urlPrefix mounts', async () => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      try {
        // 1. Default deny-all blocks fileData URIs without running the agent.
        const defaultA2aServer = await startPolicyServer({a2a: true});
        const defaultBlocked = await sendA2aFileMessage({
          endpointUrl: `${defaultA2aServer.url}/a2a/testApp/jsonrpc`,
          uri: 'gs://allowed-a2a/doc.pdf',
        });
        expect(defaultBlocked.status).toBe(200);
        expect(defaultBlocked.body.result?.status?.state).toBe('failed');
        expect(runAsyncSpy).not.toHaveBeenCalled();

        // 2. Custom async policy receives source: 'a2a' context and allows/blocks accordingly.
        const a2aContexts: Array<{
          uri: string;
          context?: FileUriPolicyContext;
        }> = [];
        const customA2aServer = await startPolicyServer({
          a2a: true,
          fileUriPolicy: async (uri, ctx) => {
            a2aContexts.push({uri, context: ctx});
            await Promise.resolve();
            return uri.startsWith('gs://allowed-a2a/');
          },
        });
        const customAllowed = await sendA2aFileMessage({
          endpointUrl: `${customA2aServer.url}/a2a/testApp/jsonrpc`,
          uri: 'gs://allowed-a2a/doc.pdf',
        });
        expect(customAllowed.status).toBe(200);
        expect(customAllowed.body.result?.status?.state).toBe('completed');
        expect(a2aContexts[0]).toEqual({
          uri: 'gs://allowed-a2a/doc.pdf',
          context: expect.objectContaining({
            source: 'a2a',
            appName: 'testApp',
            mimeType: 'application/pdf',
          }),
        });

        const customBlocked = await sendA2aFileMessage({
          endpointUrl: `${customA2aServer.url}/a2a/testApp/jsonrpc`,
          uri: 'gs://blocked-a2a/doc.pdf',
        });
        expect(customBlocked.status).toBe(200);
        expect(customBlocked.body.result?.status?.state).toBe('failed');

        // 3. Env fallback ADK_ALLOWED_FILE_URI_PREFIXES forwards into initA2A().
        vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, 'gs://env-a2a/public/');
        const envA2aServer = await startPolicyServer({a2a: true});
        const envAllowed = await sendA2aFileMessage({
          endpointUrl: `${envA2aServer.url}/a2a/testApp/jsonrpc`,
          uri: 'gs://env-a2a/public/file.pdf',
        });
        expect(envAllowed.status).toBe(200);
        expect(envAllowed.body.result?.status?.state).toBe('completed');

        const envBlocked = await sendA2aFileMessage({
          endpointUrl: `${envA2aServer.url}/a2a/testApp/jsonrpc`,
          uri: 'gs://env-a2a/private/file.pdf',
        });
        expect(envBlocked.status).toBe(200);
        expect(envBlocked.body.result?.status?.state).toBe('failed');
        vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, undefined);

        // 4. urlPrefix mount inherits fileUriPolicy via sharedA2aOptions for both allowed and blocked URIs.
        const prefixedA2aServer = await startPolicyServer({
          a2a: true,
          urlPrefix: '/api/v1',
          fileUriPolicy: allowFileUriPrefixes(['gs://prefixed-a2a/public/']),
        });
        const prefixedAllowed = await sendA2aFileMessage({
          endpointUrl: `${prefixedA2aServer.url}/api/v1/a2a/testApp/jsonrpc`,
          uri: 'gs://prefixed-a2a/public/ok.pdf',
        });
        expect(prefixedAllowed.status).toBe(200);
        expect(prefixedAllowed.body.result?.status?.state).toBe('completed');

        const prefixedBlocked = await sendA2aFileMessage({
          endpointUrl: `${prefixedA2aServer.url}/api/v1/a2a/testApp/jsonrpc`,
          uri: 'gs://prefixed-a2a/private/no.pdf',
        });
        expect(prefixedBlocked.status).toBe(200);
        expect(prefixedBlocked.body.result?.status?.state).toBe('failed');
      } finally {
        runAsyncSpy.mockRestore();
        consoleErrorSpy.mockRestore();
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
      enableDevRoutes: true,
    });
    await server.start();
  }

  beforeEach(async () => {
    vi.stubEnv(AUTH_TOKEN_ENV_VAR, undefined);
    vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, undefined);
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
    vi.unstubAllEnvs();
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

    it.each(invalidAppNames)(
      'returns 400 from GET /apps/:appName/metrics-info for appName %s',
      async (appName) => {
        const response = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/${appName}/metrics-info`,
        });

        expect(response.status).toBe(400);
        expect(JSON.parse(response.body).error).toMatch(/appName/);
      },
    );

    it.each(invalidAppNames)(
      'returns 400 from hyphenated eval-sets routes for appName %s',
      async (appName) => {
        for (const req of [
          {method: 'GET', rawPath: `/apps/${appName}/eval-sets`},
          {method: 'GET', rawPath: `/dev/apps/${appName}/eval-sets`},
          {
            method: 'POST',
            rawPath: `/apps/${appName}/eval-sets`,
            body: {evalSet: {evalSetId: 'set_one', evalCases: []}},
          },
        ]) {
          const response = await sendRawRequest(server.url, req);
          expect(response.status, `${req.method} ${req.rawPath}`).toBe(400);
          expect(JSON.parse(response.body).error).toMatch(/appName/);
        }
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

    it('/run_live rejects a traversal appName with 400 before upgrade and loads no .env', async () => {
      await sessionService.createSession({
        appName: '../outside_secret',
        userId: 'user_1',
        sessionId: 'session_1',
      });

      const target = new URL(
        `${server.url}/run_live?app_name=../outside_secret&user_id=user_1&session_id=session_1`,
      );
      const status = await new Promise<number>((resolve, reject) => {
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
          socket.destroy();
          reject(new Error('Expected 400 rejection before 101 upgrade.'));
        });
        req.on('response', (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        });
        req.on('error', reject);
        req.end();
      });

      expect(status).toBe(400);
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

    it('hyphenated eval run returns 400 for a traversal appName and loads no .env', async () => {
      fs.writeFileSync(
        path.join(rootDir, 'outside_secret', 'set_one.evalset.json'),
        '[]',
      );

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/apps/..%2Foutside_secret/eval-sets/set_one/run',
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

    it('hyphenated eval run returns 500 for an unknown appName and loads no .env', async () => {
      fs.mkdirSync(path.join(agentsDir, 'ghost'));
      fs.writeFileSync(
        path.join(agentsDir, 'ghost', 'set_one.evalset.json'),
        '[]',
      );

      const response = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/apps/ghost/eval-sets/set_one/run',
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
          enableDevRoutes: true,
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
      enableDevRoutes: true,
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
      enableDevRoutes: true,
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
      enableDevRoutes: true,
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

describe('AdkApiServer HTTP path-segment validation', () => {
  let server: AdkApiServer;
  let sessionService: InMemorySessionService;
  let memoryService: InMemoryMemoryService;
  let artifactService: InMemoryArtifactService;
  let evalSetsManager: LocalEvalSetsManager;
  let evalSetResultsManager: LocalEvalSetResultsManager;
  let agentLoader: MapAgentLoader;
  let tempDir: string;

  beforeEach(async () => {
    vi.stubEnv(AUTH_TOKEN_ENV_VAR, undefined);
    vi.stubEnv(ALLOWED_FILE_URI_PREFIXES_ENV_VAR, undefined);
    tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-path-validation-test-'),
    );
    sessionService = new InMemorySessionService();
    memoryService = new InMemoryMemoryService();
    artifactService = new InMemoryArtifactService();
    evalSetsManager = new LocalEvalSetsManager(tempDir);
    evalSetResultsManager = new LocalEvalSetResultsManager(tempDir);
    agentLoader = new MapAgentLoader(
      new Map<string, adk.RunnableRoot | App>([
        ['validApp', new ReplyAgent('validAgent', 'ok')],
      ]),
    );
    server = new AdkApiServer({
      agentsDir: tempDir,
      agentLoader,
      sessionService,
      memoryService,
      artifactService,
      evalSetsManager,
      evalSetResultsManager,
      enableDevRoutes: true,
    });
    await server.start();
  });

  afterEach(async () => {
    loadExtraPluginsHook.current = undefined;
    vi.restoreAllMocks();
    await server.stop();
    fs.rmSync(tempDir, {recursive: true, force: true});
    vi.unstubAllEnvs();
  });

  describe('session CRUD', () => {
    const encodedInvalidSegments = [
      '..',
      '.',
      '..%2Fevil',
      'a%5Cb',
      'C%3Aevil',
      'bad%00id',
      '%20..%20',
      '%20.%20',
      '%20%20%20',
      '%20C%3Aevil%20',
    ];

    it.each(encodedInvalidSegments)(
      'rejects invalid path segment %s across session GET/POST/DELETE without calling sessionService',
      async (bad) => {
        const getSpy = vi.spyOn(sessionService, 'getSession');
        const listSpy = vi.spyOn(sessionService, 'listSessions');
        const createSpy = vi.spyOn(sessionService, 'createSession');
        const deleteSpy = vi.spyOn(sessionService, 'deleteSession');

        const cases: Array<{method: string; rawPath: string; body?: unknown}> =
          [
            {
              method: 'GET',
              rawPath: `/apps/${bad}/users/u1/sessions/s1`,
            },
            {
              method: 'GET',
              rawPath: `/apps/validApp/users/${bad}/sessions/s1`,
            },
            {
              method: 'GET',
              rawPath: `/apps/validApp/users/u1/sessions/${bad}`,
            },
            {
              method: 'GET',
              rawPath: `/apps/${bad}/users/u1/sessions`,
            },
            {
              method: 'GET',
              rawPath: `/apps/validApp/users/${bad}/sessions`,
            },
            {
              method: 'POST',
              rawPath: `/apps/validApp/users/u1/sessions/${bad}`,
              body: {},
            },
            {
              method: 'DELETE',
              rawPath: `/apps/validApp/users/u1/sessions/${bad}`,
            },
          ];

        for (const req of cases) {
          const res = await sendRawRequest(server.url, req);
          expect(res.status, `${req.method} ${req.rawPath}`).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            error: expect.any(String),
          });
        }

        expect(getSpy).not.toHaveBeenCalled();
        expect(listSpy).not.toHaveBeenCalled();
        expect(createSpy).not.toHaveBeenCalled();
        expect(deleteSpy).not.toHaveBeenCalled();
      },
    );

    it('rejects whitespace-padded traversal sessionId on POST .../sessions/:sessionId', async () => {
      const getSpy = vi.spyOn(sessionService, 'getSession');
      const createSpy = vi.spyOn(sessionService, 'createSession');

      for (const rawSegment of ['%20..%20', '%20.%20']) {
        const res = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: `/apps/validApp/users/u1/sessions/${rawSegment}`,
          body: {},
        });
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.stringMatching(/sessionId/),
        });
      }

      expect(getSpy).not.toHaveBeenCalled();
      expect(createSpy).not.toHaveBeenCalled();
    });

    it.each([
      '..',
      '.',
      '../evil',
      'a\\b',
      'C:evil',
      'bad\x00id',
      ' .. ',
      ' . ',
      ' C:evil ',
    ])(
      'rejects invalid body sessionId %j on POST .../sessions',
      async (sessionId) => {
        const getSpy = vi.spyOn(sessionService, 'getSession');
        const createSpy = vi.spyOn(sessionService, 'createSession');

        const res = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/apps/validApp/users/u1/sessions',
          body: {sessionId},
        });
        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.stringMatching(/sessionId/),
        });

        expect(getSpy).not.toHaveBeenCalled();
        expect(createSpy).not.toHaveBeenCalled();
      },
    );
  });

  describe('artifact CRUD', () => {
    it('allows user:-prefixed artifactName and version 0', async () => {
      await artifactService.saveArtifact({
        appName: 'validApp',
        userId: 'u1',
        sessionId: 's1',
        filename: 'user:doc.txt',
        artifact: {text: 'hello-user-artifact'},
      });

      const byQuery = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath:
          '/apps/validApp/users/u1/sessions/s1/artifacts/user%3Adoc.txt?version=0',
      });
      expect(byQuery.status).toBe(200);
      expect(JSON.parse(byQuery.body)).toEqual({text: 'hello-user-artifact'});

      const byPath = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath:
          '/apps/validApp/users/u1/sessions/s1/artifacts/user%3Adoc.txt/versions/0',
      });
      expect(byPath.status).toBe(200);
      expect(JSON.parse(byPath.body)).toEqual({text: 'hello-user-artifact'});
    });

    it.each([
      {filename: 'reports/q1.txt', encoded: 'reports%2Fq1.txt'},
      {filename: 'user:dir/file.txt', encoded: 'user%3Adir%2Ffile.txt'},
    ])(
      'allows nested artifactName $filename across GET, versions, and DELETE',
      async ({filename, encoded}) => {
        await artifactService.saveArtifact({
          appName: 'validApp',
          userId: 'u1',
          sessionId: 's1',
          filename,
          artifact: {text: `content-for-${filename}`},
        });

        const getRes = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${encoded}`,
        });
        expect(getRes.status).toBe(200);
        expect(JSON.parse(getRes.body)).toEqual({
          text: `content-for-${filename}`,
        });

        const versionsRes = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${encoded}/versions`,
        });
        expect(versionsRes.status).toBe(200);
        expect(JSON.parse(versionsRes.body)).toEqual([0]);

        const versionRes = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${encoded}/versions/0`,
        });
        expect(versionRes.status).toBe(200);
        expect(JSON.parse(versionRes.body)).toEqual({
          text: `content-for-${filename}`,
        });

        const deleteRes = await sendRawRequest(server.url, {
          method: 'DELETE',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${encoded}`,
        });
        expect(deleteRes.status).toBe(204);
      },
    );

    it.each([
      'user%3A',
      'user%3A%20%20%20',
      'user%3A.',
      'user%3A..',
      'user%3A%20..%20',
      'user%3A%20doc.txt',
      '%20user%3A..',
      '%20user%3Adoc.txt',
      'user%3Auser%3A..',
      'user%3Auser%3Adoc.txt',
      'user%3A%2Fa',
      'user%3A%5Ca',
      'user%3AC%3Aevil',
      'user%3Aa%00b',
      '..',
      '.',
      '..%2Fsecret',
      'reports%2F..%2Fsecret',
      'reports%2F.%2Fq1.txt',
      '%2Freports%2Fq1.txt',
      'reports%2F',
      'reports%2F%2Fq1.txt',
      'reports%2F%20..%20%2Fq1.txt',
      'reports%2FC%3Aevil',
      'a%5Cb',
      '%20..%20',
      '%20%20%20',
    ])(
      'rejects invalid artifactName %s without calling artifactService',
      async (badArtifact) => {
        const loadSpy = vi.spyOn(artifactService, 'loadArtifact');
        const versionsSpy = vi.spyOn(artifactService, 'listVersions');
        const deleteSpy = vi.spyOn(artifactService, 'deleteArtifact');

        const requests = [
          {
            method: 'GET',
            rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${badArtifact}`,
          },
          {
            method: 'GET',
            rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${badArtifact}/versions`,
          },
          {
            method: 'GET',
            rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${badArtifact}/versions/0`,
          },
          {
            method: 'DELETE',
            rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/${badArtifact}`,
          },
        ];

        for (const req of requests) {
          const res = await sendRawRequest(server.url, req);
          expect(res.status, `${req.method} ${req.rawPath}`).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            error: expect.stringMatching(/artifactName/),
          });
        }

        expect(loadSpy).not.toHaveBeenCalled();
        expect(versionsSpy).not.toHaveBeenCalled();
        expect(deleteSpy).not.toHaveBeenCalled();
      },
    );

    it.each(['-1', '1.5', '1abc', 'abc', '9007199254740992'])(
      'rejects invalid version %s in versionId path and ?version query without calling artifactService',
      async (badVersion) => {
        const loadSpy = vi.spyOn(artifactService, 'loadArtifact');

        const pathRes = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/doc.txt/versions/${badVersion}`,
        });
        expect(pathRes.status).toBe(400);
        expect(JSON.parse(pathRes.body)).toMatchObject({
          error: expect.stringMatching(/versionId/),
        });

        const queryRes = await sendRawRequest(server.url, {
          method: 'GET',
          rawPath: `/apps/validApp/users/u1/sessions/s1/artifacts/doc.txt?version=${badVersion}`,
        });
        expect(queryRes.status).toBe(400);
        expect(JSON.parse(queryRes.body)).toMatchObject({
          error: expect.stringMatching(/version/),
        });

        expect(loadSpy).not.toHaveBeenCalled();
      },
    );

    it('rejects duplicate ?version query parameters without calling artifactService', async () => {
      const loadSpy = vi.spyOn(artifactService, 'loadArtifact');

      const res = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath:
          '/apps/validApp/users/u1/sessions/s1/artifacts/doc.txt?version=1&version=2',
      });
      expect(res.status).toBe(400);
      expect(JSON.parse(res.body)).toMatchObject({
        error: expect.stringMatching(/version/),
      });
      expect(loadSpy).not.toHaveBeenCalled();
    });
  });

  describe('eval routes', () => {
    it('rejects traversal evalCaseId, evalResultId, and appName on eval routes before managers', async () => {
      const getEvalCaseSpy = vi.spyOn(evalSetsManager, 'getEvalCase');
      const updateEvalCaseSpy = vi.spyOn(evalSetsManager, 'updateEvalCase');
      const deleteEvalCaseSpy = vi.spyOn(evalSetsManager, 'deleteEvalCase');
      const getEvalResultSpy = vi.spyOn(
        evalSetResultsManager,
        'getEvalSetResult',
      );
      const listEvalResultsSpy = vi.spyOn(
        evalSetResultsManager,
        'listEvalSetResults',
      );

      const requests: Array<{method: string; rawPath: string; body?: unknown}> =
        [
          {
            method: 'GET',
            rawPath: '/apps/validApp/eval_sets/setOne/evals/..%2Fevil',
          },
          {
            method: 'PUT',
            rawPath: '/apps/validApp/eval_sets/setOne/evals/..%2Fevil',
            body: {conversation: []},
          },
          {
            method: 'DELETE',
            rawPath: '/apps/validApp/eval_sets/setOne/evals/..%2Fevil',
          },
          {
            method: 'GET',
            rawPath: '/apps/validApp/eval_results/..%2Fevil',
          },
          {
            method: 'GET',
            rawPath: '/apps/..%2Fevil/eval_results',
          },
        ];

      for (const req of requests) {
        const res = await sendRawRequest(server.url, req);
        expect(res.status, `${req.method} ${req.rawPath}`).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      expect(getEvalCaseSpy).not.toHaveBeenCalled();
      expect(updateEvalCaseSpy).not.toHaveBeenCalled();
      expect(deleteEvalCaseSpy).not.toHaveBeenCalled();
      expect(getEvalResultSpy).not.toHaveBeenCalled();
      expect(listEvalResultsSpy).not.toHaveBeenCalled();
    });

    it('rejects traversal params on hyphenated eval routes before managers', async () => {
      const getEvalCaseSpy = vi.spyOn(evalSetsManager, 'getEvalCase');
      const updateEvalCaseSpy = vi.spyOn(evalSetsManager, 'updateEvalCase');
      const deleteEvalCaseSpy = vi.spyOn(evalSetsManager, 'deleteEvalCase');
      const getEvalResultSpy = vi.spyOn(
        evalSetResultsManager,
        'getEvalSetResult',
      );
      const listEvalResultsSpy = vi.spyOn(
        evalSetResultsManager,
        'listEvalSetResults',
      );

      const requests: Array<{method: string; rawPath: string; body?: unknown}> =
        [
          {
            method: 'GET',
            rawPath: '/apps/validApp/eval-sets/setOne/eval-cases/..%2Fevil',
          },
          {
            method: 'PUT',
            rawPath: '/apps/validApp/eval-sets/setOne/eval-cases/..%2Fevil',
            body: {conversation: []},
          },
          {
            method: 'DELETE',
            rawPath: '/apps/validApp/eval-sets/setOne/eval-cases/..%2Fevil',
          },
          {
            method: 'GET',
            rawPath: '/apps/validApp/eval-results/..%2Fevil',
          },
          {
            method: 'GET',
            rawPath: '/apps/..%2Fevil/eval-results',
          },
        ];

      for (const req of requests) {
        const res = await sendRawRequest(server.url, req);
        expect(res.status, `${req.method} ${req.rawPath}`).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      expect(getEvalCaseSpy).not.toHaveBeenCalled();
      expect(updateEvalCaseSpy).not.toHaveBeenCalled();
      expect(deleteEvalCaseSpy).not.toHaveBeenCalled();
      expect(getEvalResultSpy).not.toHaveBeenCalled();
      expect(listEvalResultsSpy).not.toHaveBeenCalled();
    });

    it('maps downstream InputValidationError to 400 and NotFoundError to 404 on eval routes', async () => {
      vi.spyOn(evalSetsManager, 'getEvalCase').mockRejectedValueOnce(
        new InputValidationError('invalid eval case'),
      );
      const getCaseErrRes = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath: '/apps/validApp/eval_sets/setOne/evals/caseOne',
      });
      expect(getCaseErrRes.status).toBe(400);

      vi.spyOn(evalSetsManager, 'deleteEvalCase').mockRejectedValueOnce(
        new InputValidationError('invalid delete eval case'),
      );
      const deleteCaseErrRes = await sendRawRequest(server.url, {
        method: 'DELETE',
        rawPath: '/apps/validApp/eval_sets/setOne/evals/caseOne',
      });
      expect(deleteCaseErrRes.status).toBe(400);

      vi.spyOn(evalSetResultsManager, 'getEvalSetResult').mockRejectedValueOnce(
        new InputValidationError('invalid eval result'),
      );
      const getResultErrRes = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath: '/apps/validApp/eval_results/resultOne',
      });
      expect(getResultErrRes.status).toBe(400);

      vi.spyOn(
        evalSetResultsManager,
        'listEvalSetResults',
      ).mockRejectedValueOnce(
        new InputValidationError('invalid eval results list'),
      );
      const listResultsErrRes = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath: '/apps/validApp/eval_results',
      });
      expect(listResultsErrRes.status).toBe(400);

      vi.spyOn(evalSetResultsManager, 'getEvalSetResult').mockRejectedValueOnce(
        new NotFoundError('missing result'),
      );
      const missingResultRes = await sendRawRequest(server.url, {
        method: 'GET',
        rawPath: '/apps/validApp/eval_results/resultOne',
      });
      expect(missingResultRes.status).toBe(404);
    });

    it('validates evalId, sessionId, userId, and body shape in POST .../add_session before manager or session lookup', async () => {
      const getEvalSetSpy = vi.spyOn(evalSetsManager, 'getEvalSet');
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');

      const invalidBodies: unknown[] = [
        ['not-an-object'],
        {evalId: '../bad', sessionId: 's1', userId: 'u1'},
        {evalId: 'caseOne', sessionId: '../bad', userId: 'u1'},
        {evalId: 'caseOne', sessionId: 's1', userId: '../bad'},
        {evalId: ' .. ', sessionId: 's1', userId: 'u1'},
        {evalId: 'caseOne', sessionId: '   ', userId: 'u1'},
        {evalId: 'caseOne', sessionId: 's1', userId: ' .. '},
        {evalId: '', sessionId: 's1', userId: 'u1'},
        {evalId: 123, sessionId: 's1', userId: 'u1'},
      ];

      for (const body of invalidBodies) {
        const res = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/apps/validApp/eval_sets/setOne/add_session',
          body,
        });
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      expect(getEvalSetSpy).not.toHaveBeenCalled();
      expect(getSessionSpy).not.toHaveBeenCalled();
    });
  });

  describe('trace and graph routes', () => {
    it('rejects traversal params on trace and graph routes before service or loader calls', async () => {
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const getAgentFileSpy = vi.spyOn(agentLoader, 'getAgentFile');

      const rawPaths = [
        '/debug/trace/..%2Fevil',
        '/dev/apps/..%2Fevil/debug/trace/eventOne',
        '/dev/apps/validApp/debug/trace/..%2Fevil',
        '/debug/trace/session/..%2Fevil',
        '/dev/apps/..%2Fevil/debug/trace/session/sessOne',
        '/dev/apps/validApp/debug/trace/session/..%2Fevil',
        '/dev/apps/..%2Fevil/build_graph',
        '/dev/apps/..%2Fevil/build_graph_image',
        '/apps/..%2Fevil/users/u1/sessions/s1/events/e1/graph',
        '/apps/validApp/users/..%2Fevil/sessions/s1/events/e1/graph',
        '/apps/validApp/users/u1/sessions/..%2Fevil/events/e1/graph',
        '/apps/validApp/users/u1/sessions/s1/events/..%2Fevil/graph',
      ];

      for (const rawPath of rawPaths) {
        const res = await sendRawRequest(server.url, {method: 'GET', rawPath});
        expect(res.status, rawPath).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(getAgentFileSpy).not.toHaveBeenCalled();
    });
  });

  describe('run and reasoning_engine routes', () => {
    const newMessage = {role: 'user', parts: [{text: 'hi'}]};

    it('rejects invalid appName, userId, or sessionId on /run and /run_sse before session lookup', async () => {
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const getAgentFileSpy = vi.spyOn(agentLoader, 'getAgentFile');

      const bodies = [
        {appName: '../evil', userId: 'u1', sessionId: 's1', newMessage},
        {appName: ' .. ', userId: 'u1', sessionId: 's1', newMessage},
        {appName: '   ', userId: 'u1', sessionId: 's1', newMessage},
        {appName: 'validApp', userId: '../evil', sessionId: 's1', newMessage},
        {appName: 'validApp', userId: ' .. ', sessionId: 's1', newMessage},
        {appName: 'validApp', userId: '   ', sessionId: 's1', newMessage},
        {appName: 'validApp', userId: '', sessionId: 's1', newMessage},
        {appName: 'validApp', userId: 'u1', sessionId: '../evil', newMessage},
        {appName: 'validApp', userId: 'u1', sessionId: ' .. ', newMessage},
        {appName: 'validApp', userId: 'u1', sessionId: '   ', newMessage},
        {appName: 'validApp', userId: 'u1', sessionId: '..', newMessage},
        {appName: 'validApp', userId: 'u1', sessionId: 42, newMessage},
      ];

      for (const endpoint of ['/run', '/run_sse']) {
        for (const body of bodies) {
          const res = await sendRawRequest(server.url, {
            method: 'POST',
            rawPath: endpoint,
            body,
          });
          expect(res.status, `${endpoint} ${JSON.stringify(body)}`).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            error: expect.any(String),
          });
        }
      }

      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(getAgentFileSpy).not.toHaveBeenCalled();
    });

    it('rejects invalid appName, userId, or sessionId on /api/reasoning_engine and /api/stream_reasoning_engine before session or loader calls', async () => {
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const createSessionSpy = vi.spyOn(sessionService, 'createSession');
      const listSessionsSpy = vi.spyOn(sessionService, 'listSessions');
      const deleteSessionSpy = vi.spyOn(sessionService, 'deleteSession');
      const getOrCreateSpy = vi.spyOn(sessionService, 'getOrCreateSession');
      const getAgentFileSpy = vi.spyOn(agentLoader, 'getAgentFile');

      const reasoningEngineBodies = [
        {input: {appName: '../evil', userId: 'u1', message: 'hi'}},
        {input: {appName: '', userId: 'u1', message: 'hi'}},
        {input: {appName: 'validApp', userId: '../evil', message: 'hi'}},
        {input: {appName: 'validApp', userId: '', message: 'hi'}},
        {
          input: {
            appName: 'validApp',
            userId: 'u1',
            sessionId: '../evil',
            message: 'hi',
          },
        },
        {
          input: {
            appName: 'validApp',
            userId: 'u1',
            sessionId: '',
            message: 'hi',
          },
        },
        {
          class_method: 'create_session',
          input: {app_name: 'validApp', user_id: '../evil'},
        },
        {
          class_method: 'get_session',
          input: {app_name: 'validApp', user_id: 'u1', session_id: '../evil'},
        },
        {
          class_method: 'list_sessions',
          input: {app_name: '../evil', user_id: 'u1'},
        },
        {
          class_method: 'delete_session',
          input: {app_name: 'validApp', user_id: 'u1', session_id: '..'},
        },
      ];

      for (const body of reasoningEngineBodies) {
        const res = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/api/reasoning_engine',
          body,
        });
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      const streamBodies = [
        {
          class_method: 'stream_query',
          input: {app_name: '../evil', user_id: 'u1', message: 'hi'},
        },
        {
          class_method: 'stream_query',
          input: {app_name: 'validApp', user_id: '../evil', message: 'hi'},
        },
        {
          class_method: 'stream_query',
          input: {
            app_name: 'validApp',
            user_id: 'u1',
            session_id: 'C:evil',
            message: 'hi',
          },
        },
      ];

      for (const body of streamBodies) {
        const res = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/api/stream_reasoning_engine',
          body,
        });
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
      }

      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(listSessionsSpy).not.toHaveBeenCalled();
      expect(deleteSessionSpy).not.toHaveBeenCalled();
      expect(getOrCreateSpy).not.toHaveBeenCalled();
      expect(getAgentFileSpy).not.toHaveBeenCalled();
    });

    it.each([' .. ', ' . ', '   ', ' C:evil '])(
      'rejects whitespace-padded invalid session_id %j on /api/reasoning_engine and /api/stream_reasoning_engine before session or loader calls',
      async (badSessionId) => {
        const getSessionSpy = vi.spyOn(sessionService, 'getSession');
        const createSessionSpy = vi.spyOn(sessionService, 'createSession');
        const deleteSessionSpy = vi.spyOn(sessionService, 'deleteSession');
        const getOrCreateSpy = vi.spyOn(sessionService, 'getOrCreateSession');
        const getAgentFileSpy = vi.spyOn(agentLoader, 'getAgentFile');

        const reasoningEngineMethods = [
          'create_session',
          'async_create_session',
          'query',
        ];
        for (const classMethod of reasoningEngineMethods) {
          const res = await sendRawRequest(server.url, {
            method: 'POST',
            rawPath: '/api/reasoning_engine',
            body: {
              class_method: classMethod,
              input: {
                app_name: 'validApp',
                user_id: 'u1',
                session_id: badSessionId,
                message: 'hi',
              },
            },
          });
          expect(
            res.status,
            `${classMethod} ${JSON.stringify(badSessionId)}`,
          ).toBe(400);
          expect(JSON.parse(res.body)).toMatchObject({
            error: expect.stringMatching(/sessionId/),
          });
        }

        const streamRes = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: '/api/stream_reasoning_engine',
          body: {
            class_method: 'stream_query',
            input: {
              app_name: 'validApp',
              user_id: 'u1',
              session_id: badSessionId,
              message: 'hi',
            },
          },
        });
        expect(streamRes.status).toBe(400);
        expect(JSON.parse(streamRes.body)).toMatchObject({
          error: expect.stringMatching(/sessionId/),
        });

        expect(getSessionSpy).not.toHaveBeenCalled();
        expect(createSessionSpy).not.toHaveBeenCalled();
        expect(deleteSessionSpy).not.toHaveBeenCalled();
        expect(getOrCreateSpy).not.toHaveBeenCalled();
        expect(getAgentFileSpy).not.toHaveBeenCalled();
      },
    );

    it.each([' .. ', ' . ', '   ', ' C:evil '])(
      'rejects whitespace-padded invalid appName and userId %j on /api/reasoning_engine and /api/stream_reasoning_engine',
      async (bad) => {
        const getOrCreateSpy = vi.spyOn(sessionService, 'getOrCreateSession');
        const getAgentFileSpy = vi.spyOn(agentLoader, 'getAgentFile');

        for (const endpoint of [
          '/api/reasoning_engine',
          '/api/stream_reasoning_engine',
        ]) {
          for (const input of [
            {app_name: bad, user_id: 'u1', message: 'hi'},
            {app_name: 'validApp', user_id: bad, message: 'hi'},
          ]) {
            const res = await sendRawRequest(server.url, {
              method: 'POST',
              rawPath: endpoint,
              body: {class_method: 'stream_query', input},
            });
            expect(res.status, `${endpoint} ${JSON.stringify(input)}`).toBe(
              400,
            );
            expect(JSON.parse(res.body)).toMatchObject({
              error: expect.any(String),
            });
          }
        }

        expect(getOrCreateSpy).not.toHaveBeenCalled();
        expect(getAgentFileSpy).not.toHaveBeenCalled();
      },
    );

    it('maps sessionService.getSession rejections to HTTP 400 and 500 on /run and /run_sse', async () => {
      for (const endpoint of ['/run', '/run_sse']) {
        vi.spyOn(sessionService, 'getSession').mockRejectedValueOnce(
          new InputValidationError('non-numeric appName'),
        );
        const badReqRes = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: endpoint,
          body: {
            appName: 'validApp',
            userId: 'u1',
            sessionId: 's1',
            newMessage,
          },
        });
        expect(badReqRes.status, `${endpoint} InputValidationError`).toBe(400);
        expect(JSON.parse(badReqRes.body)).toEqual({
          error: 'non-numeric appName',
        });

        vi.spyOn(sessionService, 'getSession').mockRejectedValueOnce(
          new Error('backend unavailable'),
        );
        const serverErrRes = await sendRawRequest(server.url, {
          method: 'POST',
          rawPath: endpoint,
          body: {
            appName: 'validApp',
            userId: 'u1',
            sessionId: 's1',
            newMessage,
          },
        });
        expect(serverErrRes.status, `${endpoint} Error`).toBe(500);
        expect(JSON.parse(serverErrRes.body)).toMatchObject({
          error: expect.stringContaining('backend unavailable'),
        });
      }
    });

    it('rejects /run and /run_sse with HTTP 400 before session lookup or SSE flush when invocationId is invalid or both newMessage and invocationId are omitted', async () => {
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');

      const invalidRunBodies: Array<{label: string; body: unknown}> = [
        {
          label: 'both newMessage and invocationId omitted',
          body: {appName: 'testApp', userId: 'u1', sessionId: 's1'},
        },
        {
          label: 'null newMessage without invocationId',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            newMessage: null,
          },
        },
        {
          label: 'empty invocationId',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            invocationId: '',
          },
        },
        {
          label: 'whitespace-only invocationId',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            invocationId: '   ',
          },
        },
        {
          label: 'numeric invocationId',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            invocationId: 123,
          },
        },
        {
          label: 'conflicting invocationId and invocation_id',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            invocationId: 'inv-a',
            invocation_id: 'inv-b',
          },
        },
        {
          label: 'non-object newMessage',
          body: {
            appName: 'testApp',
            userId: 'u1',
            sessionId: 's1',
            newMessage: 'not-an-object',
          },
        },
      ];

      try {
        for (const endpoint of ['/run', '/run_sse']) {
          for (const {label, body} of invalidRunBodies) {
            const res = await fetch(`${server.url}${endpoint}`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify(body),
            });
            expect(res.status, `${endpoint} (${label})`).toBe(400);
            expect(res.headers.get('content-type')).toContain(
              'application/json',
            );
            expect(await res.json()).toMatchObject({
              error: expect.any(String),
            });
          }
        }

        expect(getSessionSpy).not.toHaveBeenCalled();
        expect(runAsyncSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
        runAsyncSpy.mockRestore();
      }
    });

    it('rejects /run and /run_sse with HTTP 400 before session lookup when invocationId has control chars, traversal, separators, or padding whitespace', async () => {
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');

      const invalidInvocationIds: Array<{label: string; value: string}> = [
        {label: 'carriage return', value: 'inv\r1'},
        {label: 'newline', value: 'inv\n1'},
        {label: 'CRLF', value: 'inv\r\n1'},
        {label: 'null byte', value: 'inv\0id'},
        {label: 'ANSI escape', value: 'inv\x1b[31m'},
        {label: 'forward slash traversal', value: '../evil'},
        {label: 'forward slash', value: 'a/b'},
        {label: 'backslash', value: 'a\\b'},
        {label: 'dot-dot segment', value: '..'},
        {label: 'dot segment', value: '.'},
        {label: 'padded dot-dot segment', value: ' .. '},
        {label: 'leading whitespace', value: ' inv-1'},
        {label: 'trailing whitespace', value: 'inv-1 '},
        {label: 'drive-qualified value', value: 'C:evil'},
      ];

      try {
        for (const endpoint of ['/run', '/run_sse']) {
          for (const field of ['invocationId', 'invocation_id'] as const) {
            for (const {label, value} of invalidInvocationIds) {
              const res = await fetch(`${server.url}${endpoint}`, {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                  appName: 'testApp',
                  userId: 'u1',
                  sessionId: 's1',
                  [field]: value,
                }),
              });
              expect(res.status, `${endpoint} ${field} (${label})`).toBe(400);
              expect(res.headers.get('content-type')).toContain(
                'application/json',
              );
              expect(await res.json()).toMatchObject({
                error: expect.any(String),
              });
            }
          }
        }

        expect(getSessionSpy).not.toHaveBeenCalled();
        expect(runAsyncSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
        runAsyncSpy.mockRestore();
      }
    });

    it('maps pre-run sessionService InputValidationError to HTTP 400 on /api/reasoning_engine and /api/stream_reasoning_engine', async () => {
      vi.spyOn(sessionService, 'getOrCreateSession').mockRejectedValueOnce(
        new InputValidationError('invalid engine appName'),
      );
      const queryRes = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/api/reasoning_engine',
        body: {
          class_method: 'query',
          input: {app_name: 'validApp', user_id: 'u1', message: 'hi'},
        },
      });
      expect(queryRes.status).toBe(400);
      expect(JSON.parse(queryRes.body)).toEqual({
        error: 'invalid engine appName',
      });

      vi.spyOn(sessionService, 'createSession').mockRejectedValueOnce(
        new InputValidationError('invalid session state'),
      );
      const createRes = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/api/reasoning_engine',
        body: {
          class_method: 'create_session',
          input: {app_name: 'validApp', user_id: 'u1'},
        },
      });
      expect(createRes.status).toBe(400);
      expect(JSON.parse(createRes.body)).toEqual({
        error: 'invalid session state',
      });

      vi.spyOn(sessionService, 'getOrCreateSession').mockRejectedValueOnce(
        new InputValidationError('invalid stream appName'),
      );
      const streamRes = await sendRawRequest(server.url, {
        method: 'POST',
        rawPath: '/api/stream_reasoning_engine',
        body: {
          class_method: 'stream_query',
          input: {app_name: 'validApp', user_id: 'u1', message: 'hi'},
        },
      });
      expect(streamRes.status).toBe(400);
      expect(JSON.parse(streamRes.body)).toEqual({
        error: 'invalid stream appName',
      });
    });

    it('maps SessionNotFoundError before first event to HTTP 404 on /api/reasoning_engine and /api/stream_reasoning_engine', async () => {
      const created = await sessionService.createSession({
        appName: 'validApp',
        userId: 'u1',
        sessionId: 'engineMissingSess',
      });
      const getSessionSpy = vi
        .spyOn(sessionService, 'getSession')
        .mockResolvedValueOnce(created)
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(created)
        .mockResolvedValueOnce(undefined);

      try {
        const queryRes = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'query',
            input: {
              app_name: 'validApp',
              user_id: 'u1',
              session_id: 'engineMissingSess',
              message: 'hi',
            },
          }),
        });
        expect(queryRes.status).toBe(404);
        expect(await queryRes.json()).toEqual({
          error:
            'Session not found: engineMissingSess (appName=validApp, userId=u1)',
        });

        const streamRes = await fetch(
          `${server.url}/api/stream_reasoning_engine`,
          {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'stream_query',
              input: {
                app_name: 'validApp',
                user_id: 'u1',
                session_id: 'engineMissingSess',
                message: 'hi',
              },
            }),
          },
        );
        expect(streamRes.status).toBe(404);
        expect(await streamRes.json()).toEqual({
          error:
            'Session not found: engineMissingSess (appName=validApp, userId=u1)',
        });
      } finally {
        getSessionSpy.mockRestore();
      }
    });
  });

  describe('memory PATCH route', () => {
    it('ingests an existing session into memory for camelCase and snake_case bodies', async () => {
      expectTypeOf<UpdateMemoryRequest>().toEqualTypeOf<PublicUpdateMemoryRequest>();
      const addSpy = vi.spyOn(memoryService, 'addSessionToMemory');
      const created = await sessionService.createSession({
        appName: 'validApp',
        userId: 'u1',
        sessionId: 'memSessionCamel',
      });
      await sessionService.appendEvent({
        session: created,
        event: createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'remember my favorite tea'}]},
        }),
      });

      const requestBody: UpdateMemoryRequest = {sessionId: 'memSessionCamel'};
      const camelRes = await sendRawRequest(server.url, {
        method: 'PATCH',
        rawPath: '/apps/validApp/users/u1/memory',
        body: requestBody,
      });

      expect(camelRes.status).toBe(200);
      expect(JSON.parse(camelRes.body)).toEqual({});
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(addSpy.mock.calls[0]?.[0]?.id).toBe('memSessionCamel');

      await sessionService.createSession({
        appName: 'validApp',
        userId: 'u1',
        sessionId: 'memSessionSnake',
      });
      const snakeRes = await sendRawRequest(server.url, {
        method: 'PATCH',
        rawPath: '/apps/validApp/users/u1/memory',
        body: {session_id: 'memSessionSnake'},
      });

      expect(snakeRes.status).toBe(200);
      expect(JSON.parse(snakeRes.body)).toEqual({});
      expect(addSpy).toHaveBeenCalledTimes(2);
      expect(addSpy.mock.calls[1]?.[0]?.id).toBe('memSessionSnake');
    });

    it('returns 404 without calling addSessionToMemory when the session is missing', async () => {
      const addSpy = vi.spyOn(memoryService, 'addSessionToMemory');

      const res = await sendRawRequest(server.url, {
        method: 'PATCH',
        rawPath: '/apps/validApp/users/u1/memory',
        body: {sessionId: 'missingSession'},
      });

      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toEqual({
        error: 'Session not found: missingSession',
      });
      expect(addSpy).not.toHaveBeenCalled();
    });

    it.each([
      {name: 'missing body', body: undefined},
      {name: 'array body', body: ['memSession']},
      {name: 'missing sessionId', body: {}},
      {name: 'null sessionId', body: {sessionId: null}},
      {name: 'null session_id', body: {session_id: null}},
      {name: 'numeric sessionId', body: {sessionId: 42}},
      {name: 'empty sessionId', body: {sessionId: ''}},
      {name: 'blank sessionId', body: {sessionId: '   '}},
      {name: 'traversal sessionId', body: {sessionId: '../other'}},
    ])(
      'returns 400 for $name without calling session or memory services',
      async ({body}) => {
        const getSpy = vi.spyOn(sessionService, 'getSession');
        const addSpy = vi.spyOn(memoryService, 'addSessionToMemory');

        const res = await sendRawRequest(server.url, {
          method: 'PATCH',
          rawPath: '/apps/validApp/users/u1/memory',
          body,
        });

        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
        expect(getSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
      },
    );

    it.each([
      '/apps/..%2Fevil/users/u1/memory',
      '/apps/validApp/users/..%2Fevil/memory',
    ])(
      'returns 400 for invalid path segment at %s before session lookup',
      async (rawPath) => {
        const getSpy = vi.spyOn(sessionService, 'getSession');
        const addSpy = vi.spyOn(memoryService, 'addSessionToMemory');

        const res = await sendRawRequest(server.url, {
          method: 'PATCH',
          rawPath,
          body: {sessionId: 's1'},
        });

        expect(res.status).toBe(400);
        expect(JSON.parse(res.body)).toMatchObject({
          error: expect.any(String),
        });
        expect(getSpy).not.toHaveBeenCalled();
        expect(addSpy).not.toHaveBeenCalled();
      },
    );

    it('returns 500 when memoryService.addSessionToMemory rejects', async () => {
      await sessionService.createSession({
        appName: 'validApp',
        userId: 'u1',
        sessionId: 'failingMemSession',
      });
      vi.spyOn(memoryService, 'addSessionToMemory').mockRejectedValueOnce({
        message: 'memory backend down',
      });

      const res = await sendRawRequest(server.url, {
        method: 'PATCH',
        rawPath: '/apps/validApp/users/u1/memory',
        body: {sessionId: 'failingMemSession'},
      });

      expect(res.status).toBe(500);
      expect(JSON.parse(res.body)).toEqual({
        error: 'Failed to add session to memory: memory backend down',
      });
    });

    it('mounts PATCH /apps/:appName/users/:userId/memory when enableDevRoutes is false', async () => {
      const apiOnlySessionService = new InMemorySessionService();
      const apiOnlyMemoryService = new InMemoryMemoryService();
      const addSpy = vi.spyOn(apiOnlyMemoryService, 'addSessionToMemory');
      const apiOnlyServer = new AdkApiServer({
        agentLoader,
        sessionService: apiOnlySessionService,
        memoryService: apiOnlyMemoryService,
        enableDevRoutes: false,
      });
      await apiOnlyServer.start();
      try {
        await apiOnlySessionService.createSession({
          appName: 'validApp',
          userId: 'u1',
          sessionId: 'prodMemSession',
        });
        const res = await sendRawRequest(apiOnlyServer.url, {
          method: 'PATCH',
          rawPath: '/apps/validApp/users/u1/memory',
          body: {sessionId: 'prodMemSession'},
        });
        expect(res.status).toBe(200);
        expect(addSpy).toHaveBeenCalledTimes(1);
      } finally {
        await apiOnlyServer.stop();
      }
    });
  });

  describe('ServerOptions.extraPlugins', () => {
    class RecordingPlugin extends BasePlugin {
      readonly events: string[];

      constructor(name: string, events: string[]) {
        super(name);
        this.events = events;
      }

      override async beforeRunCallback(): Promise<undefined> {
        this.events.push(`before:${this.name}`);
        return undefined;
      }
    }

    it('loads BasePlugin instances and module specifiers for bare BaseAgent runners', async () => {
      const pluginDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'adk-server-extra-plugins-'),
      );
      const callsFile = path.join(pluginDir, 'plugin_calls.json');
      fs.writeFileSync(
        path.join(pluginDir, 'custom_plugin.mjs'),
        `
import * as fs from 'node:fs';
const SYM = Symbol.for('google.adk.basePlugin');
export class CustomFilePlugin {
  get [SYM]() { return true; }
  constructor() {
    this.name = 'customFilePlugin';
  }
  async onUserMessageCallback() {}
  async beforeRunCallback() {
    fs.writeFileSync(${JSON.stringify(callsFile)}, JSON.stringify(['ran']));
  }
  async onEventCallback() {}
  async afterRunCallback() {}
  async beforeAgentCallback() {}
  async afterAgentCallback() {}
}
`,
      );
      const instanceEvents: string[] = [];
      const instancePlugin = new RecordingPlugin(
        'instancePlugin',
        instanceEvents,
      );
      const pluginSessionService = new InMemorySessionService();
      const pluginServer = new AdkApiServer({
        agentsDir: pluginDir,
        agentLoader,
        sessionService: pluginSessionService,
        extraPlugins: [
          instancePlugin,
          '@google/adk#LoggingPlugin',
          './custom_plugin.mjs#CustomFilePlugin',
        ],
      });
      await pluginServer.start();
      try {
        await pluginSessionService.createSession({
          appName: 'validApp',
          userId: 'u1',
          sessionId: 'extraPluginSession',
        });
        const runRes = await sendRawRequest(pluginServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'validApp',
            userId: 'u1',
            sessionId: 'extraPluginSession',
            newMessage: {role: 'user', parts: [{text: 'hello'}]},
          },
        });
        expect(runRes.status).toBe(200);
        expect(instanceEvents).toEqual(['before:instancePlugin']);
        expect(JSON.parse(fs.readFileSync(callsFile, 'utf-8'))).toEqual([
          'ran',
        ]);
      } finally {
        await pluginServer.stop();
        fs.rmSync(pluginDir, {recursive: true, force: true});
      }
    });

    it('attaches extraPlugins alongside App.plugins without mutating App.plugins or duplicating on reload', async () => {
      const events: string[] = [];
      const appPlugin = new RecordingPlugin('appPlugin', events);
      const extraPlugin = new RecordingPlugin('extraPlugin', events);
      const appInstance = new App({
        name: 'pluginApp',
        rootAgent: new ReplyAgent('pluginAgent', 'ok'),
        plugins: [appPlugin],
      });
      const appLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([['pluginApp', appInstance]]),
      );
      const pluginSessionService = new InMemorySessionService();
      const pluginServer = new AdkApiServer({
        agentLoader: appLoader,
        sessionService: pluginSessionService,
        extraPlugins: [extraPlugin],
      });
      await pluginServer.start();
      try {
        await pluginSessionService.createSession({
          appName: 'pluginApp',
          userId: 'u1',
          sessionId: 'appPluginSession',
        });

        const firstRun = await sendRawRequest(pluginServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'pluginApp',
            userId: 'u1',
            sessionId: 'appPluginSession',
            newMessage: {role: 'user', parts: [{text: 'turn 1'}]},
          },
        });
        expect(firstRun.status).toBe(200);
        expect(events).toEqual(['before:appPlugin', 'before:extraPlugin']);
        expect(appInstance.plugins).toEqual([appPlugin]);

        events.length = 0;
        pluginServer.runnersToClean.add('pluginApp');
        const reloadedRun = await sendRawRequest(pluginServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'pluginApp',
            userId: 'u1',
            sessionId: 'appPluginSession',
            newMessage: {role: 'user', parts: [{text: 'turn 2'}]},
          },
        });
        expect(reloadedRun.status).toBe(200);
        expect(events).toEqual(['before:appPlugin', 'before:extraPlugin']);
        expect(appInstance.plugins).toEqual([appPlugin]);
      } finally {
        await pluginServer.stop();
      }
    });

    it('attaches extraPlugins when an App-branded object omits plugins', async () => {
      const events: string[] = [];
      const extraPlugin = new RecordingPlugin('extraWithoutAppPlugins', events);
      const appInstance = new App({
        name: 'omittedPluginsApp',
        rootAgent: new ReplyAgent('omittedPluginsAgent', 'ok'),
      });
      Reflect.deleteProperty(appInstance, 'plugins');
      const appLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['omittedPluginsApp', appInstance],
        ]),
      );
      const pluginSessionService = new InMemorySessionService();
      const pluginServer = new AdkApiServer({
        agentLoader: appLoader,
        sessionService: pluginSessionService,
        extraPlugins: [extraPlugin],
      });
      await pluginServer.start();
      try {
        await pluginSessionService.createSession({
          appName: 'omittedPluginsApp',
          userId: 'u1',
          sessionId: 'omittedPluginsSession',
        });

        const res = await sendRawRequest(pluginServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'omittedPluginsApp',
            userId: 'u1',
            sessionId: 'omittedPluginsSession',
            newMessage: {role: 'user', parts: [{text: 'hello'}]},
          },
        });

        expect(res.status).toBe(200);
        expect(events).toEqual(['before:extraWithoutAppPlugins']);
      } finally {
        await pluginServer.stop();
      }
    });

    it('drops colliding extraPlugins against App.plugins or duplicates without failing requests', async () => {
      const events: string[] = [];
      const appLogging = new LoggingPlugin();
      const customExtra = new RecordingPlugin('survivorExtra', events);
      const appInstance = new App({
        name: 'collisionApp',
        rootAgent: new ReplyAgent('collisionAgent', 'ok'),
        plugins: [appLogging],
      });
      const appLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['collisionApp', appInstance],
        ]),
      );
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});
      const pluginSessionService = new InMemorySessionService();
      const pluginServer = new AdkApiServer({
        agentLoader: appLoader,
        sessionService: pluginSessionService,
        extraPlugins: [
          '@google/adk#LoggingPlugin',
          '@google/adk#LoggingPlugin',
          customExtra,
          new RecordingPlugin('survivorExtra', events),
        ],
      });
      await pluginServer.start();
      try {
        await pluginSessionService.createSession({
          appName: 'collisionApp',
          userId: 'u1',
          sessionId: 'collisionSession',
        });

        const res = await sendRawRequest(pluginServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'collisionApp',
            userId: 'u1',
            sessionId: 'collisionSession',
            newMessage: {role: 'user', parts: [{text: 'hello'}]},
          },
        });

        expect(res.status).toBe(200);
        expect(events).toEqual(['before:survivorExtra']);
        expect(
          warnSpy.mock.calls.some((call) =>
            String(call[0]).includes("Skipping extra plugin 'logging_plugin'"),
          ),
        ).toBe(true);
        expect(
          warnSpy.mock.calls.some((call) =>
            String(call[0]).includes("Skipping extra plugin 'survivorExtra'"),
          ),
        ).toBe(true);
      } finally {
        await pluginServer.stop();
      }
    });

    it('serializes cold-start runner creation per appName when extraPlugins await loading', async () => {
      const toolset = new CountingToolset();
      const coldLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['coldApp', new ReplyAgent('coldAgent', 'ok', [toolset])],
        ]),
      );
      const coldSessionService = new InMemorySessionService();
      let loadCalls = 0;
      let notifyFirstEntered = () => {};
      const firstEntered = new Promise<void>((resolve) => {
        notifyFirstEntered = resolve;
      });
      let releaseGate = () => {};
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      loadExtraPluginsHook.current = async (actual, ...args) => {
        loadCalls += 1;
        notifyFirstEntered();
        await gate;
        return actual(...args);
      };

      const closeSpy = vi.spyOn(Runner.prototype, 'close');
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      const getAgentFileOriginal = coldLoader.getAgentFile.bind(coldLoader);
      let agentLoadCount = 0;
      let notifySecondAgentLoaded = () => {};
      const secondAgentLoaded = new Promise<void>((resolve) => {
        notifySecondAgentLoaded = resolve;
      });
      vi.spyOn(coldLoader, 'getAgentFile').mockImplementation(async (name) => {
        const handle = await getAgentFileOriginal(name);
        const origLoad = handle.load.bind(handle);
        return {
          ...handle,
          load: async () => {
            const loaded = await origLoad();
            agentLoadCount += 1;
            if (agentLoadCount === 2) {
              notifySecondAgentLoaded();
            }
            return loaded;
          },
        };
      });

      const coldServer = new AdkApiServer({
        agentLoader: coldLoader,
        sessionService: coldSessionService,
        extraPlugins: [new RecordingPlugin('coldPlugin', [])],
      });
      await coldServer.start();
      try {
        await coldSessionService.createSession({
          appName: 'coldApp',
          userId: 'u1',
          sessionId: 'coldSession',
        });

        const req1 = sendRawRequest(coldServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'coldApp',
            userId: 'u1',
            sessionId: 'coldSession',
            newMessage: {role: 'user', parts: [{text: 'first'}]},
          },
        });
        await firstEntered;

        let req2Settled = false;
        const req2 = sendRawRequest(coldServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'coldApp',
            userId: 'u1',
            sessionId: 'coldSession',
            newMessage: {role: 'user', parts: [{text: 'second'}]},
          },
        }).then((res) => {
          req2Settled = true;
          return res;
        });

        await secondAgentLoaded;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(req2Settled).toBe(false);
        expect(loadCalls).toBe(1);

        releaseGate();
        const [res1, res2] = await Promise.all([req1, req2]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(loadCalls).toBe(1);
        expect(runAsyncSpy.mock.contexts).toHaveLength(2);
        expect(runAsyncSpy.mock.contexts[0]).toBe(runAsyncSpy.mock.contexts[1]);
        // Each /run turn closes its toolset once without closing the cached runner.
        expect(toolset.closeCalls).toBe(2);
        expect(closeSpy).not.toHaveBeenCalled();

        await coldServer.stop();
        expect(toolset.closeCalls).toBe(3);
        expect(closeSpy).toHaveBeenCalledTimes(1);
        expect(closeSpy.mock.contexts).toEqual([runAsyncSpy.mock.contexts[0]]);
      } finally {
        releaseGate();
        await coldServer.stop();
      }
    });

    it('serializes reload runner creation so concurrent requests never receive a stale runner', async () => {
      const toolset = new CountingToolset();
      const reloadLoader = new MapAgentLoader(
        new Map<string, adk.RunnableRoot | App>([
          ['reloadRaceApp', new ReplyAgent('reloadRaceAgent', 'ok', [toolset])],
        ]),
      );
      const reloadSessionService = new InMemorySessionService();
      let loadCalls = 0;
      let notifyReloadEntered = () => {};
      const reloadEntered = new Promise<void>((resolve) => {
        notifyReloadEntered = resolve;
      });
      let releaseReloadGate = () => {};
      const reloadGate = new Promise<void>((resolve) => {
        releaseReloadGate = resolve;
      });

      loadExtraPluginsHook.current = async (actual, ...args) => {
        loadCalls += 1;
        if (loadCalls === 2) {
          notifyReloadEntered();
          await reloadGate;
        }
        return actual(...args);
      };

      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      const getAgentFileOriginal = reloadLoader.getAgentFile.bind(reloadLoader);
      let agentLoadCount = 0;
      let notifyThirdAgentLoaded = () => {};
      const thirdAgentLoaded = new Promise<void>((resolve) => {
        notifyThirdAgentLoaded = resolve;
      });
      vi.spyOn(reloadLoader, 'getAgentFile').mockImplementation(
        async (name) => {
          const handle = await getAgentFileOriginal(name);
          const origLoad = handle.load.bind(handle);
          return {
            ...handle,
            load: async () => {
              const loaded = await origLoad();
              agentLoadCount += 1;
              if (agentLoadCount === 3) {
                notifyThirdAgentLoaded();
              }
              return loaded;
            },
          };
        },
      );

      const reloadServer = new AdkApiServer({
        agentLoader: reloadLoader,
        sessionService: reloadSessionService,
        extraPlugins: [new RecordingPlugin('reloadPlugin', [])],
      });
      await reloadServer.start();
      try {
        await reloadSessionService.createSession({
          appName: 'reloadRaceApp',
          userId: 'u1',
          sessionId: 'reloadSession',
        });

        const warmRes = await sendRawRequest(reloadServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'reloadRaceApp',
            userId: 'u1',
            sessionId: 'reloadSession',
            newMessage: {role: 'user', parts: [{text: 'warm'}]},
          },
        });
        expect(warmRes.status).toBe(200);
        expect(toolset.closeCalls).toBe(1);
        const staleRunner = runAsyncSpy.mock.contexts[0];

        reloadServer.runnersToClean.add('reloadRaceApp');
        const reloadReq1 = sendRawRequest(reloadServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'reloadRaceApp',
            userId: 'u1',
            sessionId: 'reloadSession',
            newMessage: {role: 'user', parts: [{text: 'reload 1'}]},
          },
        });
        await reloadEntered;
        // runnersToClean was already deleted by reloadReq1 before awaiting loadExtraPlugins.
        expect(reloadServer.runnersToClean.has('reloadRaceApp')).toBe(false);

        let req2Settled = false;
        const reloadReq2 = sendRawRequest(reloadServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'reloadRaceApp',
            userId: 'u1',
            sessionId: 'reloadSession',
            newMessage: {role: 'user', parts: [{text: 'reload 2'}]},
          },
        }).then((res) => {
          req2Settled = true;
          return res;
        });

        await thirdAgentLoaded;
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(req2Settled).toBe(false);

        releaseReloadGate();
        const [res1, res2] = await Promise.all([reloadReq1, reloadReq2]);

        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(loadCalls).toBe(2);
        expect(runAsyncSpy.mock.contexts).toHaveLength(3);
        const reloadedRunner1 = runAsyncSpy.mock.contexts[1];
        const reloadedRunner2 = runAsyncSpy.mock.contexts[2];
        expect(reloadedRunner1).not.toBe(staleRunner);
        expect(reloadedRunner2).toBe(reloadedRunner1);
        // Warm turn (1) + retiring staleRunner (+1) + two reloaded turns (+2) = 4.
        expect(toolset.closeCalls).toBe(4);
      } finally {
        releaseReloadGate();
        await reloadServer.stop();
      }
    });

    it('serves concurrent cache hits immediately without waiting for retired runner cleanup', async () => {
      let blockClose = false;
      let notifyRetireCloseStarted = () => {};
      const retireCloseStarted = new Promise<void>((resolve) => {
        notifyRetireCloseStarted = resolve;
      });
      let releaseRetireClose = () => {};
      const retireCloseGate = new Promise<void>((resolve) => {
        releaseRetireClose = resolve;
      });

      class BlockingRetireToolset extends BaseToolset {
        override async getTools(): Promise<adk.BaseTool[]> {
          return [];
        }

        override async close(): Promise<void> {
          if (blockClose) {
            notifyRetireCloseStarted();
            await retireCloseGate;
          }
        }
      }

      let activeAgent = new ReplyAgent('slowRetireAgent', 'warm-ok', [
        new BlockingRetireToolset(),
      ]);
      const slowRetireLoader = new MapAgentLoader(new Map());
      vi.spyOn(slowRetireLoader, 'listAgents').mockResolvedValue([
        'slowRetireApp',
      ]);
      vi.spyOn(slowRetireLoader, 'getAgentFile').mockImplementation(
        async () => ({
          async load() {
            return activeAgent;
          },
          retain() {
            return {async [Symbol.asyncDispose]() {}};
          },
          async [Symbol.asyncDispose]() {},
        }),
      );

      const slowSessionService = new InMemorySessionService();
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      const slowServer = new AdkApiServer({
        agentLoader: slowRetireLoader,
        sessionService: slowSessionService,
      });
      await slowServer.start();
      try {
        await slowSessionService.createSession({
          appName: 'slowRetireApp',
          userId: 'u1',
          sessionId: 'slowRetireSession',
        });

        const warmRes = await sendRawRequest(slowServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'slowRetireApp',
            userId: 'u1',
            sessionId: 'slowRetireSession',
            newMessage: {role: 'user', parts: [{text: 'warm'}]},
          },
        });
        expect(warmRes.status).toBe(200);

        blockClose = true;
        activeAgent = new ReplyAgent('slowRetireAgent', 'reloaded-ok');

        let req1Settled = false;
        const req1 = sendRawRequest(slowServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'slowRetireApp',
            userId: 'u1',
            sessionId: 'slowRetireSession',
            newMessage: {role: 'user', parts: [{text: 'reload 1'}]},
          },
        }).then((res) => {
          req1Settled = true;
          return res;
        });

        await retireCloseStarted;

        const res2 = await sendRawRequest(slowServer.url, {
          method: 'POST',
          rawPath: '/run',
          body: {
            appName: 'slowRetireApp',
            userId: 'u1',
            sessionId: 'slowRetireSession',
            newMessage: {role: 'user', parts: [{text: 'concurrent hit'}]},
          },
        });
        expect(res2.status).toBe(200);
        expect(req1Settled).toBe(false);

        releaseRetireClose();
        const res1 = await req1;
        expect(res1.status).toBe(200);
        expect(runAsyncSpy.mock.contexts).toHaveLength(3);
        expect(runAsyncSpy.mock.contexts[1]).toBe(runAsyncSpy.mock.contexts[2]);
      } finally {
        releaseRetireClose();
        await slowServer.stop();
      }
    });
  });
});

describe('path_validation_utils', () => {
  describe('validateUrlPrefix', () => {
    it('normalizes valid root-relative prefixes and treats empty values as undefined', () => {
      expect(validateUrlPrefix(undefined)).toBeUndefined();
      expect(validateUrlPrefix('')).toBeUndefined();
      expect(validateUrlPrefix('/')).toBeUndefined();
      expect(validateUrlPrefix(' /adk ')).toBe('/adk');
      expect(validateUrlPrefix('/adk/')).toBe('/adk');
      expect(validateUrlPrefix('/nested/adk/')).toBe('/nested/adk');
      expect(validateUrlPrefix('/adk%20v1')).toBe('/adk%20v1');
      expect(validateUrlPrefix('/caf%C3%A9')).toBe('/caf%C3%A9');
      expect(validateUrlPrefix('/api_v1.2-beta~1')).toBe('/api_v1.2-beta~1');
    });

    it('rejects non-root-relative, unsafe, traversal, or unencoded prefix values', () => {
      for (const invalid of [
        123,
        '/adk\r\n',
        '   ',
        'https://example.com/adk',
        '//evil.com',
        '/adk?a=1',
        '/adk%ff',
        '/adk/.',
        '/adk/%2e%2e/evil',
        '/adk/%2fv1',
        '/adk/%5cv1',
        '/adk/%00v1',
      ]) {
        expect(() => validateUrlPrefix(invalid)).toThrow(InputValidationError);
      }
    });
  });
});
