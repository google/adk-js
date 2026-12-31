/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AGENT_CARD_PATH} from '@a2a-js/sdk';
import * as adk from '@google/adk';
import {
  type AdkRequestAuthenticator,
  type App,
  type AuthenticatedCaller,
  BaseAgent,
  type Event,
  InMemoryArtifactService,
  InMemoryMemoryService,
  InMemorySessionService,
  type InvocationContext,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  Runner,
  createEvent,
} from '@google/adk';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {AdkApiClient} from '../../src/server/adk_api_client.js';
import {
  A2A_AUTH_TOKEN_ENV_VAR,
  AUTH_TOKEN_ENV_VAR,
  AdkApiServer,
  type ServerOptions,
} from '../../src/server/adk_api_server.js';
import {
  WWW_AUTHENTICATE_BEARER_HEADER,
  createServiceOnlyMiddleware,
  isA2aRequestPath,
  isPublicA2aAgentCardRequest,
  isPublicServerRoute,
  isValidAuthenticatedCaller,
} from '../../src/server/server_auth_middleware.js';
import {
  type AgentFileHandle,
  BaseAgentLoader,
} from '../../src/utils/base_agent_loader.js';
import {AdkLogger} from '../../src/utils/logger.js';

class StaticReplyAgent extends BaseAgent {
  constructor(name = 'authTestAgent') {
    super({name});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'auth-ok'}]},
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

class MapAgentLoader extends BaseAgentLoader {
  constructor(private readonly entries: Map<string, adk.RunnableRoot | App>) {
    super();
  }

  override async listAgents(): Promise<string[]> {
    return [...this.entries.keys()].sort();
  }

  override async getAgentFile(agentName: string): Promise<AgentFileHandle> {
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

function sendRawHttp(
  baseUrl: string,
  options: {
    method?: string;
    rawPath: string;
    headers?: http.OutgoingHttpHeaders;
    body?: unknown;
  },
): Promise<{
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}> {
  const target = new URL(baseUrl);
  const payload =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: options.rawPath,
        method: options.method ?? 'GET',
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload),
              }
            : {}),
          ...options.headers,
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
          });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

function sendA2aJsonRpc(
  baseUrl: string,
  rpcPath: string,
  headers: Record<string, string> = {},
): Promise<globalThis.Response> {
  return fetch(`${baseUrl}${rpcPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 'rpc-auth-test',
      method: 'message/send',
      params: {
        message: {
          kind: 'message',
          messageId: 'msg-auth-test',
          role: 'user',
          parts: [{kind: 'text', text: 'hello'}],
        },
      },
    }),
  });
}

function sendA2aRest(
  baseUrl: string,
  restPath: string,
  headers: Record<string, string> = {},
): Promise<globalThis.Response> {
  return fetch(`${baseUrl}${restPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: JSON.stringify({
      message: {
        messageId: 'msg-rest-auth-test',
        role: 'ROLE_USER',
        parts: [{text: 'hello'}],
      },
    }),
  });
}

describe('server_auth_middleware', () => {
  it('validates AuthenticatedCaller shapes strictly', () => {
    expect(
      isValidAuthenticatedCaller({
        authenticated: true,
        kind: 'user',
        userId: 'alice',
      }),
    ).toBe(true);
    expect(
      isValidAuthenticatedCaller({
        authenticated: true,
        kind: 'service',
        userId: 'svc-1',
      }),
    ).toBe(true);

    for (const invalid of [
      null,
      undefined,
      'alice',
      [],
      {authenticated: false, kind: 'user', userId: 'alice'},
      {authenticated: true, kind: 'admin', userId: 'alice'},
      {authenticated: true, kind: 'user', userId: ''},
      {authenticated: true, kind: 'user', userId: '   '},
      {authenticated: true, kind: 'user', userId: 42},
    ]) {
      expect(isValidAuthenticatedCaller(invalid)).toBe(false);
    }
  });

  it('identifies A2A paths case-insensitively without matching unrelated prefixes', () => {
    expect(isA2aRequestPath('/a2a')).toBe(true);
    expect(isA2aRequestPath('/a2a/testApp/jsonrpc')).toBe(true);
    expect(isA2aRequestPath('/A2A/testApp/rest')).toBe(true);
    expect(isA2aRequestPath('/a2a_other')).toBe(false);
    expect(isA2aRequestPath('/apps/a2a')).toBe(false);
  });

  it.each([
    {
      method: 'GET',
      path: `/a2a/testApp/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/A2A/testApp/${AGENT_CARD_PATH.toUpperCase()}/`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/a2a/team/nestedApp/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/a2a/rest/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/a2a/jsonrpc/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/A2A/REST/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/a2a/%72est/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: true,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/${AGENT_CARD_PATH}`,
      a2aEnabled: false,
      expected: false,
    },
    {
      method: 'POST',
      path: `/a2a/testApp/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/rest/rest/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/jsonrpc/jsonrpc/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/rest/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/jsonrpc/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/%72est/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/%52est/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/%4Asonrpc/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/../${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/testApp/%2e%2e/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a//${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
    {
      method: 'GET',
      path: `/a2a/${AGENT_CARD_PATH}`,
      a2aEnabled: true,
      expected: false,
    },
  ])(
    'evaluates A2A agent-card exemption for $method $path (a2a=$a2aEnabled) as $expected',
    ({method, path: reqPath, a2aEnabled, expected}) => {
      expect(
        isPublicA2aAgentCardRequest({method, path: reqPath}, a2aEnabled),
      ).toBe(expected);
    },
  );

  it.each([
    {
      method: 'GET',
      path: '/health',
      serveDebugUI: true,
      a2a: false,
      expected: true,
    },
    {
      method: 'HEAD',
      path: '/health',
      serveDebugUI: true,
      a2a: false,
      expected: true,
    },
    {
      method: 'HEAD',
      path: '/health/',
      serveDebugUI: false,
      a2a: false,
      expected: true,
    },
    {
      method: 'POST',
      path: '/health',
      serveDebugUI: false,
      a2a: false,
      expected: false,
    },
    {
      method: 'GET',
      path: '/',
      serveDebugUI: false,
      a2a: false,
      expected: true,
    },
    {
      method: 'HEAD',
      path: '/',
      serveDebugUI: false,
      a2a: false,
      expected: true,
    },
    {
      method: 'GET',
      path: '/',
      serveDebugUI: true,
      a2a: false,
      expected: true,
    },
    {
      method: 'HEAD',
      path: '/',
      serveDebugUI: true,
      a2a: false,
      expected: true,
    },
    {
      method: 'POST',
      path: '/',
      serveDebugUI: true,
      a2a: false,
      expected: false,
    },
    {
      method: 'HEAD',
      path: '/dev-ui/main.js',
      serveDebugUI: true,
      a2a: false,
      expected: true,
    },
    {
      method: 'GET',
      path: '/dev-ui/../list-apps',
      serveDebugUI: true,
      a2a: false,
      expected: false,
    },
    {
      method: 'GET',
      path: '/dev-ui/%2e%2e/list-apps',
      serveDebugUI: true,
      a2a: false,
      expected: false,
    },
    {
      method: 'POST',
      path: '/dev-ui/index.html',
      serveDebugUI: true,
      a2a: false,
      expected: false,
    },
  ])(
    'evaluates public route $method $path (serveDebugUI=$serveDebugUI, a2a=$a2a) as $expected',
    ({method, path: reqPath, serveDebugUI, a2a, expected}) => {
      expect(
        isPublicServerRoute({method, path: reqPath}, {serveDebugUI, a2a}),
      ).toBe(expected);
    },
  );

  it('restricts routes wrapped with createServiceOnlyMiddleware to service callers', () => {
    let currentCaller: AuthenticatedCaller | undefined;
    const middleware = createServiceOnlyMiddleware(() => currentCaller);

    const invoke = () => {
      let status = 200;
      let jsonBody: unknown;
      let nextCalled = false;
      const res = {
        status(code: number) {
          status = code;
          return this;
        },
        json(payload: unknown) {
          jsonBody = payload;
          return this;
        },
      };
      middleware(
        {} as Parameters<typeof middleware>[0],
        res as Parameters<typeof middleware>[1],
        () => {
          nextCalled = true;
        },
      );
      return {status, jsonBody, nextCalled};
    };

    currentCaller = undefined;
    expect(invoke()).toEqual({
      status: 200,
      jsonBody: undefined,
      nextCalled: true,
    });

    currentCaller = {authenticated: true, kind: 'service', userId: 'svc'};
    expect(invoke()).toEqual({
      status: 200,
      jsonBody: undefined,
      nextCalled: true,
    });

    currentCaller = {authenticated: true, kind: 'user', userId: 'alice'};
    expect(invoke()).toEqual({
      status: 403,
      jsonBody: {error: 'Forbidden'},
      nextCalled: false,
    });
  });
});

describe('AdkApiServer authentication, authorization, and route gating', () => {
  const servers: AdkApiServer[] = [];
  const tempDirs: string[] = [];

  function makeTempDir(prefix = 'adk-auth-test-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  function createLoader(
    entries: Map<string, adk.RunnableRoot | App> = new Map([
      ['testApp', new StaticReplyAgent()],
    ]),
  ): MapAgentLoader {
    return new MapAgentLoader(entries);
  }

  async function startServer(options: Partial<ServerOptions> = {}): Promise<{
    server: AdkApiServer;
    sessionService: InMemorySessionService;
    artifactService: InMemoryArtifactService;
  }> {
    const sessionService =
      (options.sessionService as InMemorySessionService | undefined) ??
      new InMemorySessionService();
    const artifactService =
      (options.artifactService as InMemoryArtifactService | undefined) ??
      new InMemoryArtifactService();
    const server = new AdkApiServer({
      agentLoader: createLoader(),
      sessionService,
      artifactService,
      memoryService: new InMemoryMemoryService(),
      ...options,
    });
    servers.push(server);
    await server.start();
    return {server, sessionService, artifactService};
  }

  beforeEach(() => {
    vi.stubEnv(AUTH_TOKEN_ENV_VAR, undefined);
    vi.stubEnv(A2A_AUTH_TOKEN_ENV_VAR, undefined);
  });

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('non-loopback warning behavior and constructor validation', () => {
    function getSecurityWarnings(warnSpy: {
      mock: {calls: unknown[][]};
    }): string[] {
      return warnSpy.mock.calls
        .map((args) => args.map(String).join(' '))
        .filter((msg) => msg.includes('SECURITY WARNING'));
    }

    it.each(['0.0.0.0', '192.168.1.50', 'api.example.com'])(
      'constructs on non-loopback host %s without authentication and logs one SECURITY WARNING',
      (host) => {
        const warnSpy = vi
          .spyOn(AdkLogger.prototype, 'warn')
          .mockImplementation(() => {});

        const server = new AdkApiServer({host, agentLoader: createLoader()});
        expect(server).toBeDefined();
        const warnings = getSecurityWarnings(warnSpy);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(host);
      },
    );

    it('warns on non-loopback when a2a is true and only a2aAuthToken is set', () => {
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});

      const server = new AdkApiServer({
        host: '0.0.0.0',
        a2a: true,
        a2aAuthToken: 'a2a-only-secret',
        agentLoader: createLoader(),
      });
      expect(server).toBeDefined();
      const warnings = getSecurityWarnings(warnSpy);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('0.0.0.0');
    });

    it('constructs on non-loopback host without SECURITY WARNING when authToken, ADK_AUTH_TOKEN, or authentication is configured', () => {
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});

      expect(
        () =>
          new AdkApiServer({
            host: '0.0.0.0',
            authToken: 'secret-token',
            agentLoader: createLoader(),
          }),
      ).not.toThrow();

      expect(
        () =>
          new AdkApiServer({
            host: '0.0.0.0',
            authentication: () => ({
              authenticated: true,
              kind: 'service',
              userId: 'svc',
            }),
            agentLoader: createLoader(),
          }),
      ).not.toThrow();

      vi.stubEnv(AUTH_TOKEN_ENV_VAR, 'env-secret-token');
      expect(
        () =>
          new AdkApiServer({
            host: '0.0.0.0',
            agentLoader: createLoader(),
          }),
      ).not.toThrow();
      expect(getSecurityWarnings(warnSpy)).toHaveLength(0);
    });

    it.each(['localhost', '127.0.0.1', '::1'])(
      'constructs on loopback host %s without authentication or SECURITY WARNING',
      (host) => {
        const warnSpy = vi
          .spyOn(AdkLogger.prototype, 'warn')
          .mockImplementation(() => {});

        expect(
          () => new AdkApiServer({host, agentLoader: createLoader()}),
        ).not.toThrow();
        expect(getSecurityWarnings(warnSpy)).toHaveLength(0);
      },
    );

    it('validates authentication, authToken, ADK_AUTH_TOKEN, and a2aAuthToken options', () => {
      expect(() =>
        Reflect.construct(AdkApiServer, [
          {
            authentication: 'not-a-fn',
            agentLoader: createLoader(),
          },
        ]),
      ).toThrow(TypeError);

      expect(
        () =>
          new AdkApiServer({
            authentication: () => null,
            authToken: 'token',
            agentLoader: createLoader(),
          }),
      ).toThrow(/cannot specify both authentication and authToken/);

      for (const badToken of ['', '   ', 'bad token', 'bad\ntoken', 'café']) {
        expect(
          () =>
            new AdkApiServer({
              authToken: badToken,
              agentLoader: createLoader(),
            }),
        ).toThrow();
        expect(
          () =>
            new AdkApiServer({
              a2aAuthToken: badToken,
              agentLoader: createLoader(),
            }),
        ).toThrow();
      }

      vi.stubEnv(AUTH_TOKEN_ENV_VAR, '   ');
      expect(() => new AdkApiServer({agentLoader: createLoader()})).toThrow();

      // Exported-but-empty ADK_AUTH_TOKEN is treated as unset.
      vi.stubEnv(AUTH_TOKEN_ENV_VAR, '');
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});
      expect(
        () => new AdkApiServer({agentLoader: createLoader()}),
      ).not.toThrow();
      expect(getSecurityWarnings(warnSpy)).toHaveLength(0);

      expect(
        () => new AdkApiServer({host: '0.0.0.0', agentLoader: createLoader()}),
      ).not.toThrow();
      const nonLoopbackWarnings = getSecurityWarnings(warnSpy);
      expect(nonLoopbackWarnings).toHaveLength(1);
      expect(nonLoopbackWarnings[0]).toContain('0.0.0.0');
    });

    it('starts live on 0.0.0.0 with a2a: true across unauthenticated, a2aAuthToken-only, and authToken modes', async () => {
      const warnSpy = vi
        .spyOn(AdkLogger.prototype, 'warn')
        .mockImplementation(() => {});

      const {server: unauthServer} = await startServer({
        host: '0.0.0.0',
        a2a: true,
      });
      const unauthBase = `http://127.0.0.1:${new URL(unauthServer.url).port}`;
      expect(getSecurityWarnings(warnSpy)).toHaveLength(1);
      expect((await fetch(`${unauthBase}/version`)).status).toBe(200);
      expect(
        (await fetch(`${unauthBase}/a2a/testApp/${AGENT_CARD_PATH}`)).status,
      ).toBe(200);
      expect(
        (await sendA2aJsonRpc(unauthBase, '/a2a/testApp/jsonrpc')).status,
      ).toBe(200);

      warnSpy.mockClear();

      const {server: a2aOnlyServer} = await startServer({
        host: '0.0.0.0',
        a2a: true,
        a2aAuthToken: 'a2a-live-secret',
      });
      const a2aOnlyBase = `http://127.0.0.1:${new URL(a2aOnlyServer.url).port}`;
      expect(getSecurityWarnings(warnSpy)).toHaveLength(1);
      expect((await fetch(`${a2aOnlyBase}/version`)).status).toBe(200);
      expect(
        (await sendA2aJsonRpc(a2aOnlyBase, '/a2a/testApp/jsonrpc')).status,
      ).toBe(401);
      expect(
        (
          await sendA2aJsonRpc(a2aOnlyBase, '/a2a/testApp/jsonrpc', {
            Authorization: 'Bearer a2a-live-secret',
          })
        ).status,
      ).toBe(200);

      warnSpy.mockClear();

      const {server: authedServer} = await startServer({
        host: '0.0.0.0',
        a2a: true,
        authToken: 'http-live-secret',
      });
      const authedBase = `http://127.0.0.1:${new URL(authedServer.url).port}`;
      expect(getSecurityWarnings(warnSpy)).toHaveLength(0);
      expect((await fetch(`${authedBase}/version`)).status).toBe(401);
      expect(
        (
          await fetch(`${authedBase}/version`, {
            headers: {Authorization: 'Bearer http-live-secret'},
          })
        ).status,
      ).toBe(200);
      expect(
        (await sendA2aJsonRpc(authedBase, '/a2a/testApp/jsonrpc')).status,
      ).toBe(401);
      expect(
        (
          await sendA2aJsonRpc(authedBase, '/a2a/testApp/jsonrpc', {
            Authorization: 'Bearer http-live-secret',
          })
        ).status,
      ).toBe(200);
    });

    it('applies precedence authentication > explicit authToken > ADK_AUTH_TOKEN', async () => {
      vi.stubEnv(AUTH_TOKEN_ENV_VAR, 'env-token');

      const {server: customAuthServer} = await startServer({
        authentication: (req) =>
          req.headers['x-custom-auth'] === 'pass'
            ? {authenticated: true, kind: 'service', userId: 'custom-svc'}
            : null,
      });

      const envRejected = await fetch(`${customAuthServer.url}/version`, {
        headers: {Authorization: 'Bearer env-token'},
      });
      expect(envRejected.status).toBe(401);

      const customAccepted = await fetch(`${customAuthServer.url}/version`, {
        headers: {'x-custom-auth': 'pass'},
      });
      expect(customAccepted.status).toBe(200);

      const {server: explicitTokenServer} = await startServer({
        authToken: 'explicit-token',
      });
      expect(
        (
          await fetch(`${explicitTokenServer.url}/version`, {
            headers: {Authorization: 'Bearer env-token'},
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await fetch(`${explicitTokenServer.url}/version`, {
            headers: {Authorization: 'Bearer explicit-token'},
          })
        ).status,
      ).toBe(200);
    });
  });

  describe('unified HTTP and A2A authentication', () => {
    const SECRET = 'unified-shared-secret';

    it('rejects unauthenticated requests across all protected HTTP and A2A routes with 401 and WWW-Authenticate', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const {server, sessionService} = await startServer({
        authToken: SECRET,
        a2a: true,
        allowOrigins: 'http://localhost:4200',
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'sess-1',
      });

      const protectedRequests: Array<{
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {method: 'GET', path: '/version'},
        {method: 'GET', path: '/list-apps'},
        {method: 'GET', path: '/list-apps?detailed=true'},
        {method: 'GET', path: '/apps/testApp/users/alice/sessions'},
        {method: 'POST', path: '/apps/testApp/users/alice/sessions', body: {}},
        {method: 'GET', path: '/apps/testApp/users/alice/sessions/sess-1'},
        {
          method: 'PATCH',
          path: '/apps/testApp/users/alice/sessions/sess-1',
          body: {stateDelta: {theme: 'dark'}},
        },
        {method: 'DELETE', path: '/apps/testApp/users/alice/sessions/sess-1'},
        {
          method: 'GET',
          path: '/apps/testApp/users/alice/sessions/sess-1/artifacts',
        },
        {
          method: 'POST',
          path: '/apps/testApp/users/alice/sessions/sess-1/artifacts',
          body: {filename: 'report.txt', artifact: {text: 'hello'}},
        },
        {
          method: 'PATCH',
          path: '/apps/testApp/users/alice/memory',
          body: {sessionId: 'sess-1'},
        },
        {
          method: 'POST',
          path: '/run',
          body: {
            appName: 'testApp',
            userId: 'alice',
            sessionId: 'sess-1',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          },
        },
        {
          method: 'POST',
          path: '/run_sse',
          body: {
            appName: 'testApp',
            userId: 'alice',
            sessionId: 'sess-1',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          },
        },
        {
          method: 'POST',
          path: '/api/reasoning_engine',
          body: {input: {appName: 'testApp', userId: 'alice', message: 'hi'}},
        },
        {
          method: 'POST',
          path: '/api/stream_reasoning_engine',
          body: {input: {appName: 'testApp', userId: 'alice', message: 'hi'}},
        },
      ];

      for (const reqSpec of protectedRequests) {
        const res = await fetch(`${server.url}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: {
            Origin: 'http://localhost:4200',
            ...(reqSpec.body !== undefined
              ? {'Content-Type': 'application/json'}
              : {}),
          },
          body:
            reqSpec.body !== undefined
              ? JSON.stringify(reqSpec.body)
              : undefined,
        });
        expect(res.status, `${reqSpec.method} ${reqSpec.path}`).toBe(401);
        expect(res.headers.get('www-authenticate')).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
        expect(res.headers.get('access-control-allow-origin')).toBe(
          'http://localhost:4200',
        );
        expect(await res.json()).toEqual({error: 'Unauthorized'});
      }

      // A2A JSON-RPC, REST, and uppercase /A2A paths must all return 401 (never 500).
      for (const rpcPath of ['/a2a/testApp/jsonrpc', '/A2A/testApp/jsonrpc']) {
        const unauthRpc = await sendA2aJsonRpc(server.url, rpcPath);
        expect(unauthRpc.status, rpcPath).toBe(401);
        expect(unauthRpc.headers.get('www-authenticate')).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
        expect(await unauthRpc.json()).toEqual({error: 'Unauthorized'});

        const wrongRpc = await sendA2aJsonRpc(server.url, rpcPath, {
          Authorization: 'Bearer wrong-token',
        });
        expect(wrongRpc.status, `${rpcPath} wrong token`).toBe(401);
      }

      for (const restPath of [
        '/a2a/testApp/rest/v1/message:send',
        '/A2A/testApp/rest/v1/message:send',
      ]) {
        const unauthRest = await sendA2aRest(server.url, restPath);
        expect(unauthRest.status, restPath).toBe(401);
        expect(unauthRest.headers.get('www-authenticate')).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
      }

      // Public exemptions succeed without credentials.
      expect((await fetch(`${server.url}/health`)).status).toBe(200);
      expect(
        (await fetch(`${server.url}/health`, {method: 'HEAD'})).status,
      ).toBe(200);
      expect((await fetch(`${server.url}/`)).status).toBe(200);
      expect(
        (await fetch(`${server.url}/a2a/testApp/${AGENT_CARD_PATH}`)).status,
      ).toBe(200);
      expect(
        (await fetch(`${server.url}/A2A/testApp/${AGENT_CARD_PATH}`)).status,
      ).toBe(200);

      // Agent-card bypass attempts must be rejected with 401.
      expect(
        (
          await fetch(`${server.url}/a2a/testApp/${AGENT_CARD_PATH}`, {
            method: 'POST',
          })
        ).status,
      ).toBe(401);
      expect(
        (await fetch(`${server.url}/a2a/testApp/rest/${AGENT_CARD_PATH}`))
          .status,
      ).toBe(401);
      expect(
        (
          await sendRawHttp(server.url, {
            rawPath: `/a2a/testApp/%52est/${AGENT_CARD_PATH}`,
          })
        ).status,
      ).toBe(401);

      // Valid bearer credentials succeed on HTTP and A2A routes.
      expect(
        (
          await fetch(`${server.url}/version`, {
            headers: {Authorization: `bearer ${SECRET}`},
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await sendA2aJsonRpc(server.url, '/a2a/testApp/jsonrpc', {
            Authorization: `Bearer ${SECRET}`,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await sendA2aRest(server.url, '/a2a/testApp/rest/v1/message:send', {
            Authorization: `Bearer ${SECRET}`,
          })
        ).status,
      ).toBe(201);
    });

    it('rejects /A2A agent-card paths with 401 when a2a is disabled', async () => {
      const {server} = await startServer({authToken: SECRET, a2a: false});

      const res = await fetch(`${server.url}/A2A/testApp/${AGENT_CARD_PATH}`);
      expect(res.status).toBe(401);
    });

    it('allows public agent-card discovery for agents named rest and jsonrpc while protecting their RPC endpoints', async () => {
      const {server} = await startServer({
        authToken: SECRET,
        a2a: true,
        agentLoader: createLoader(
          new Map([
            ['rest', new StaticReplyAgent()],
            ['jsonrpc', new StaticReplyAgent()],
          ]),
        ),
      });

      const restCardRes = await fetch(
        `${server.url}/a2a/rest/${AGENT_CARD_PATH}`,
      );
      expect(restCardRes.status).toBe(200);
      const jsonRpcCardRes = await fetch(
        `${server.url}/a2a/jsonrpc/${AGENT_CARD_PATH}`,
      );
      expect(jsonRpcCardRes.status).toBe(200);

      expect(
        (await fetch(`${server.url}/a2a/rest/rest/${AGENT_CARD_PATH}`)).status,
      ).toBe(401);
      expect(
        (await sendA2aJsonRpc(server.url, '/a2a/rest/jsonrpc')).status,
      ).toBe(401);
      expect(
        (await sendA2aRest(server.url, '/a2a/jsonrpc/rest/v1/message:send'))
          .status,
      ).toBe(401);

      expect(
        (
          await sendA2aJsonRpc(server.url, '/a2a/rest/jsonrpc', {
            Authorization: `Bearer ${SECRET}`,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await sendA2aRest(server.url, '/a2a/jsonrpc/rest/v1/message:send', {
            Authorization: `Bearer ${SECRET}`,
          })
        ).status,
      ).toBe(201);
    });

    it('redirects GET and HEAD / publicly while keeping /dev-ui static assets public and blocking traversal when serveDebugUI is true', async () => {
      const browserDir = path.resolve(__dirname, '../../browser');
      const createdBrowserDir = !fs.existsSync(browserDir);
      const fixtureName = `auth-ui-fixture-${process.pid}.html`;
      const fixturePath = path.join(browserDir, fixtureName);
      if (createdBrowserDir) {
        fs.mkdirSync(browserDir, {recursive: true});
      }
      fs.writeFileSync(fixturePath, '<html>ok</html>', 'utf-8');

      try {
        const {server} = await startServer({
          authToken: SECRET,
          serveDebugUI: true,
        });

        const getRootRes = await fetch(`${server.url}/`, {redirect: 'manual'});
        expect(getRootRes.status).toBe(302);
        expect(getRootRes.headers.get('location')).toBe('/dev-ui/');

        const headRootRes = await fetch(`${server.url}/`, {
          method: 'HEAD',
          redirect: 'manual',
        });
        expect(headRootRes.status).toBe(302);
        expect(headRootRes.headers.get('location')).toBe('/dev-ui/');

        expect((await fetch(`${server.url}/`, {method: 'POST'})).status).toBe(
          401,
        );
        expect((await fetch(`${server.url}/version`)).status).toBe(401);
        expect(
          (await fetch(`${server.url}/dev-ui/${fixtureName}`)).status,
        ).toBe(200);
        expect(
          (
            await fetch(
              `${server.url}/dev-ui/assets/config/runtime-config.json`,
            )
          ).status,
        ).toBe(200);
        expect((await fetch(`${server.url}/dev-ui/config`)).status).toBe(200);
        expect(
          (
            await fetch(`${server.url}/dev-ui/config`, {
              method: 'POST',
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await fetch(`${server.url}/dev-ui/${fixtureName}`, {
              method: 'HEAD',
            })
          ).status,
        ).toBe(200);
        expect(
          (
            await fetch(`${server.url}/dev-ui/${fixtureName}`, {
              method: 'POST',
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await sendRawHttp(server.url, {
              rawPath: '/dev-ui/../list-apps',
            })
          ).status,
        ).toBe(401);
        expect(
          (
            await sendRawHttp(server.url, {
              rawPath: '/dev-ui/%2e%2e/list-apps',
            })
          ).status,
        ).toBe(401);
      } finally {
        fs.rmSync(fixturePath, {force: true});
        if (createdBrowserDir) {
          try {
            fs.rmdirSync(browserDir);
          } catch {
            // Keep directory if another parallel test holds a fixture inside it.
          }
        }
      }
    });

    it('returns generic 401 without leaking errors when authenticator throws or returns invalid caller', async () => {
      let shouldThrow = true;
      let serializedCaller = '';
      const {server} = await startServer({
        authentication: () => {
          if (shouldThrow) {
            throw new Error('sensitive-internal-verifier-crash');
          }
          return JSON.parse(serializedCaller);
        },
      });

      const throwRes = await fetch(`${server.url}/version`);
      expect(throwRes.status).toBe(401);
      expect(throwRes.headers.get('www-authenticate')).toBe(
        WWW_AUTHENTICATE_BEARER_HEADER,
      );
      const throwText = await throwRes.text();
      expect(throwText).toBe('{"error":"Unauthorized"}');
      expect(throwText).not.toContain('sensitive-internal-verifier-crash');

      shouldThrow = false;
      for (const [label, payload] of [
        ['blank userId', '{"authenticated":true,"kind":"user","userId":"   "}'],
        [
          'unauthenticated flag',
          '{"authenticated":false,"kind":"service","userId":"svc"}',
        ],
        [
          'unknown kind',
          '{"authenticated":true,"kind":"admin","userId":"alice"}',
        ],
        ['non-object array', '[]'],
      ]) {
        serializedCaller = payload;
        const invalidRes = await fetch(`${server.url}/version`);
        expect(invalidRes.status, label).toBe(401);
      }
    });

    it('invokes primary authentication once per A2A RPC request via the WeakMap cache', async () => {
      const authSpy = vi.fn<AdkRequestAuthenticator>((req) =>
        req.headers.authorization === `Bearer ${SECRET}`
          ? {authenticated: true, kind: 'service', userId: 'svc-a2a'}
          : null,
      );
      const {server} = await startServer({
        authentication: authSpy,
        a2a: true,
      });

      const rpcRes = await sendA2aJsonRpc(server.url, '/a2a/testApp/jsonrpc', {
        Authorization: `Bearer ${SECRET}`,
      });
      expect(rpcRes.status).toBe(200);
      expect(authSpy).toHaveBeenCalledTimes(1);
    });

    it('preserves explicit a2aAuthToken compatibility standalone and alongside primary authToken', async () => {
      const {server: standaloneA2a} = await startServer({
        a2a: true,
        a2aAuthToken: 'a2a-only-secret',
      });
      expect((await fetch(`${standaloneA2a.url}/version`)).status).toBe(200);
      expect(
        (await sendA2aJsonRpc(standaloneA2a.url, '/a2a/testApp/jsonrpc'))
          .status,
      ).toBe(401);
      expect(
        (
          await sendA2aJsonRpc(standaloneA2a.url, '/a2a/testApp/jsonrpc', {
            Authorization: 'Bearer a2a-only-secret',
          })
        ).status,
      ).toBe(200);

      const {server: dualAuthServer} = await startServer({
        authToken: 'http-secret',
        a2a: true,
        a2aAuthToken: 'a2a-secret',
      });
      expect(
        (
          await fetch(`${dualAuthServer.url}/version`, {
            headers: {Authorization: 'Bearer http-secret'},
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${dualAuthServer.url}/version`, {
            headers: {Authorization: 'Bearer a2a-secret'},
          })
        ).status,
      ).toBe(401);
      expect(
        (
          await sendA2aJsonRpc(dualAuthServer.url, '/a2a/testApp/jsonrpc', {
            Authorization: 'Bearer a2a-secret',
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await sendA2aJsonRpc(dualAuthServer.url, '/A2A/testApp/jsonrpc', {
            Authorization: 'Bearer http-secret',
          })
        ).status,
      ).toBe(401);
    });
  });

  describe('caller-to-userId IDOR authorization and service-only endpoints', () => {
    const ALICE_TOKEN = 'alice-token';
    const BOB_TOKEN = 'bob-token';
    const SERVICE_TOKEN = 'service-token';

    function tokenMappedAuthenticator(): AdkRequestAuthenticator {
      return (req) => {
        const authHeader = req.headers.authorization;
        if (authHeader === `Bearer ${ALICE_TOKEN}`) {
          return {authenticated: true, kind: 'user', userId: 'alice'};
        }
        if (authHeader === `Bearer ${BOB_TOKEN}`) {
          return {authenticated: true, kind: 'user', userId: 'bob'};
        }
        if (authHeader === `Bearer ${SERVICE_TOKEN}`) {
          return {authenticated: true, kind: 'service', userId: 'ops-svc'};
        }
        return null;
      };
    }

    it('allows kind: user callers on their own resources and defaults omitted reasoning-engine userId to caller.userId', async () => {
      const agentsDir = makeTempDir('adk-auth-user-own-');
      const {server, sessionService, artifactService} = await startServer({
        agentsDir,
        enableDevRoutes: true,
        authentication: tokenMappedAuthenticator(),
      });
      const aliceHeaders = {Authorization: `Bearer ${ALICE_TOKEN}`};

      const createRes = await fetch(
        `${server.url}/apps/testApp/users/alice/sessions/alice-s1`,
        {
          method: 'POST',
          headers: {...aliceHeaders, 'Content-Type': 'application/json'},
          body: JSON.stringify({state: {theme: 'light'}}),
        },
      );
      expect(createRes.status).toBe(200);

      expect(
        (
          await fetch(`${server.url}/apps/testApp/users/alice/sessions`, {
            headers: aliceHeaders,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1`,
            {
              method: 'PATCH',
              headers: {...aliceHeaders, 'Content-Type': 'application/json'},
              body: JSON.stringify({stateDelta: {theme: 'dark'}}),
            },
          )
        ).status,
      ).toBe(200);

      const detailedRes = await fetch(`${server.url}/list-apps?detailed=true`, {
        headers: aliceHeaders,
      });
      expect(detailedRes.status).toBe(200);
      const artUrl = `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts`;
      const artRes = await fetch(artUrl, {
        method: 'POST',
        headers: {...aliceHeaders, 'Content-Type': 'application/json'},
        body: '{"filename":"up.txt","artifact":{"text":"ok"}}',
      });
      expect(artRes.status).toBe(200);

      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'alice-s1',
        filename: 'note.txt',
        artifact: {text: 'hello'},
      });
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts/note.txt`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts/note.txt/versions`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts/note.txt/versions/0`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);

      const runRes = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: {...aliceHeaders, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'alice',
          sessionId: 'alice-s1',
          newMessage: {role: 'user', parts: [{text: 'hi'}]},
        }),
      });
      expect(runRes.status).toBe(200);

      const sseRes = await fetch(`${server.url}/run_sse`, {
        method: 'POST',
        headers: {...aliceHeaders, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'testApp',
          userId: 'alice',
          sessionId: 'alice-s1',
          newMessage: {role: 'user', parts: [{text: 'hi sse'}]},
        }),
      });
      expect(sseRes.status).toBe(200);
      expect(await sseRes.text()).toContain('auth-ok');

      const sessionAfterRun = await sessionService.getSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'alice-s1',
      });
      const eventId = sessionAfterRun?.events[0]?.id;
      expect(eventId).toBeDefined();
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/events/${eventId}/graph`,
            {headers: aliceHeaders},
          )
        ).status,
      ).toBe(200);

      // Omitted userId on reasoning engine defaults to caller.userId ('alice'), not 'default-user'.
      const runAsyncSpy = vi.spyOn(Runner.prototype, 'runAsync');
      const reQueryRes = await fetch(`${server.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {...aliceHeaders, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          class_method: 'query',
          input: {session_id: 're-own-sess', message: 'hello'},
        }),
      });
      expect(reQueryRes.status).toBe(200);
      expect(runAsyncSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({userId: 'alice', sessionId: 're-own-sess'}),
      );
      expect(
        await sessionService.getSession({
          appName: 'testApp',
          userId: 'default-user',
          sessionId: 're-own-sess',
        }),
      ).toBeUndefined();
      expect(
        await sessionService.getSession({
          appName: 'testApp',
          userId: 'alice',
          sessionId: 're-own-sess',
        }),
      ).toBeDefined();

      const streamReRes = await fetch(
        `${server.url}/api/stream_reasoning_engine`,
        {
          method: 'POST',
          headers: {...aliceHeaders, 'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'stream_query',
            input: {session_id: 're-stream-own', message: 'hello'},
          }),
        },
      );
      expect(streamReRes.status).toBe(200);
      expect(await streamReRes.text()).toContain('auth-ok');
      expect(runAsyncSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({userId: 'alice', sessionId: 're-stream-own'}),
      );

      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1/artifacts/note.txt`,
            {method: 'DELETE', headers: aliceHeaders},
          )
        ).status,
      ).toBe(204);
      expect(
        (
          await fetch(
            `${server.url}/apps/testApp/users/alice/sessions/alice-s1`,
            {method: 'DELETE', headers: aliceHeaders},
          )
        ).status,
      ).toBe(204);
    });

    it('rejects every cross-user IDOR attempt with 403 and checks invalid userId with 400 first', async () => {
      const agentsDir = makeTempDir('adk-auth-idor-');
      const {server, sessionService, artifactService} = await startServer({
        agentsDir,
        enableDevRoutes: true,
        authentication: tokenMappedAuthenticator(),
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'bob',
        sessionId: 'bob-s1',
      });
      await artifactService.saveArtifact({
        appName: 'testApp',
        userId: 'bob',
        sessionId: 'bob-s1',
        filename: 'secret.txt',
        artifact: {text: 'bob-secret'},
      });

      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      const createSessionSpy = vi.spyOn(sessionService, 'createSession');
      const deleteSessionSpy = vi.spyOn(sessionService, 'deleteSession');
      const getOrCreateSpy = vi.spyOn(sessionService, 'getOrCreateSession');
      const appendEventSpy = vi.spyOn(sessionService, 'appendEvent');
      const aliceHeaders = {Authorization: `Bearer ${ALICE_TOKEN}`};

      const idorRequests: Array<{
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {method: 'GET', path: '/apps/testApp/users/bob/sessions'},
        {method: 'GET', path: '/apps/testApp/users/bob/sessions/bob-s1'},
        {
          method: 'PATCH',
          path: '/apps/testApp/users/bob/sessions/bob-s1',
          body: {stateDelta: {hijacked: true}},
        },
        {method: 'POST', path: '/apps/testApp/users/bob/sessions', body: {}},
        {
          method: 'POST',
          path: '/apps/testApp/users/bob/sessions/forged',
          body: {},
        },
        {method: 'DELETE', path: '/apps/testApp/users/bob/sessions/bob-s1'},
        {
          method: 'GET',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts',
        },
        {
          method: 'POST',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts',
          body: {filename: 'hijack.txt', artifact: {text: 'no'}},
        },
        {
          method: 'GET',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts/secret.txt',
        },
        {
          method: 'GET',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts/secret.txt/versions',
        },
        {
          method: 'GET',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts/secret.txt/versions/0',
        },
        {
          method: 'DELETE',
          path: '/apps/testApp/users/bob/sessions/bob-s1/artifacts/secret.txt',
        },
        {
          method: 'GET',
          path: '/apps/testApp/users/bob/sessions/bob-s1/events/evt-1/graph',
        },
        {
          method: 'POST',
          path: '/run',
          body: {
            appName: 'testApp',
            userId: 'bob',
            sessionId: 'bob-s1',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          },
        },
        {
          method: 'POST',
          path: '/run_sse',
          body: {
            appName: 'testApp',
            userId: 'bob',
            sessionId: 'bob-s1',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          },
        },
        ...[
          undefined,
          'create_session',
          'async_create_session',
          'get_session',
          'async_get_session',
          'list_sessions',
          'async_list_sessions',
          'delete_session',
          'async_delete_session',
          'query',
          'async_query',
          'stream_query',
          'async_stream_query',
        ].map((classMethod) => ({
          method: 'POST',
          path: '/api/reasoning_engine',
          body: {
            ...(classMethod !== undefined ? {class_method: classMethod} : {}),
            input: {
              appName: 'testApp',
              userId: 'bob',
              sessionId: 'bob-s1',
              message: 'hi',
            },
          },
        })),
        {
          method: 'POST',
          path: '/api/stream_reasoning_engine',
          body: {
            class_method: 'stream_query',
            input: {appName: 'testApp', userId: 'bob', message: 'hi'},
          },
        },
      ];

      for (const reqSpec of idorRequests) {
        const res = await fetch(`${server.url}${reqSpec.path}`, {
          method: reqSpec.method,
          headers: {
            ...aliceHeaders,
            ...(reqSpec.body !== undefined
              ? {'Content-Type': 'application/json'}
              : {}),
          },
          body:
            reqSpec.body !== undefined
              ? JSON.stringify(reqSpec.body)
              : undefined,
        });
        expect(
          res.status,
          `${reqSpec.method} ${reqSpec.path} ${JSON.stringify(reqSpec.body)}`,
        ).toBe(403);
        expect(res.headers.get('content-type')).toContain('application/json');
        expect(await res.json()).toEqual({error: 'Forbidden'});
      }

      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(createSessionSpy).not.toHaveBeenCalled();
      expect(deleteSessionSpy).not.toHaveBeenCalled();
      expect(getOrCreateSpy).not.toHaveBeenCalled();
      expect(appendEventSpy).not.toHaveBeenCalled();

      // Invalid/non-string/blank body userId returns 400 before 403.
      for (const badUserId of ['', '   ', 123, '../bob']) {
        for (const endpoint of ['/run', '/run_sse']) {
          const res = await fetch(`${server.url}${endpoint}`, {
            method: 'POST',
            headers: {...aliceHeaders, 'Content-Type': 'application/json'},
            body: JSON.stringify({
              appName: 'testApp',
              userId: badUserId,
              sessionId: 's1',
              newMessage: {role: 'user', parts: [{text: 'hi'}]},
            }),
          });
          expect(res.status, `${endpoint} ${JSON.stringify(badUserId)}`).toBe(
            400,
          );
        }
        for (const endpoint of [
          '/api/reasoning_engine',
          '/api/stream_reasoning_engine',
        ]) {
          const res = await fetch(`${server.url}${endpoint}`, {
            method: 'POST',
            headers: {...aliceHeaders, 'Content-Type': 'application/json'},
            body: JSON.stringify({
              class_method: 'query',
              input: {appName: 'testApp', userId: badUserId, message: 'hi'},
            }),
          });
          expect(res.status, `${endpoint} ${JSON.stringify(badUserId)}`).toBe(
            400,
          );
        }
      }
    });

    it('restricts app-wide debug, dev, and eval endpoints to kind: service callers', async () => {
      const agentsDir = makeTempDir('adk-auth-service-only-');
      const evalSetsManager = new LocalEvalSetsManager(agentsDir);
      const evalSetResultsManager = new LocalEvalSetResultsManager(agentsDir);
      await evalSetsManager.createEvalSet('testApp', 'setOne');
      const {server, sessionService} = await startServer({
        agentsDir,
        enableDevRoutes: true,
        evalSetsManager,
        evalSetResultsManager,
        authentication: tokenMappedAuthenticator(),
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'bob',
        sessionId: 'bob-s1',
      });

      const aliceHeaders = {Authorization: `Bearer ${ALICE_TOKEN}`};
      const serviceHeaders = {Authorization: `Bearer ${SERVICE_TOKEN}`};

      const serviceOnlyRoutes: Array<{
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {method: 'GET', path: '/debug/trace/evt-1'},
        {method: 'GET', path: '/dev/apps/testApp/debug/trace/evt-1'},
        {method: 'GET', path: '/debug/trace/session/sess-1'},
        {method: 'GET', path: '/dev/apps/testApp/debug/trace/session/sess-1'},
        {method: 'GET', path: '/dev/apps/testApp/build_graph'},
        {method: 'GET', path: '/dev/apps/testApp/build_graph_image'},
        {method: 'POST', path: '/apps/testApp/eval_sets/setTwo', body: {}},
        {method: 'POST', path: '/dev/apps/testApp/eval_sets/setTwo', body: {}},
        {method: 'GET', path: '/apps/testApp/eval_sets'},
        {method: 'GET', path: '/dev/apps/testApp/eval_sets'},
        {
          method: 'POST',
          path: '/apps/testApp/eval_sets/setOne/add_session',
          body: {evalId: 'case1', sessionId: 's1', userId: 'alice'},
        },
        {
          method: 'POST',
          path: '/dev/apps/testApp/eval_sets/setOne/add_session',
          body: {evalId: 'case1', sessionId: 's1', userId: 'bob'},
        },
        {method: 'GET', path: '/apps/testApp/eval_sets/setOne/evals'},
        {method: 'GET', path: '/dev/apps/testApp/eval_sets/setOne/evals'},
        {method: 'GET', path: '/apps/testApp/eval_sets/setOne/evals/case1'},
        {method: 'GET', path: '/dev/apps/testApp/eval_sets/setOne/evals/case1'},
        {
          method: 'PUT',
          path: '/apps/testApp/eval_sets/setOne/evals/case1',
          body: {evalId: 'case1', conversation: []},
        },
        {
          method: 'PUT',
          path: '/dev/apps/testApp/eval_sets/setOne/evals/case1',
          body: {evalId: 'case1', conversation: []},
        },
        {method: 'DELETE', path: '/apps/testApp/eval_sets/setOne/evals/case1'},
        {
          method: 'DELETE',
          path: '/dev/apps/testApp/eval_sets/setOne/evals/case1',
        },
        {
          method: 'POST',
          path: '/apps/testApp/eval_sets/setOne/run_eval',
          body: {},
        },
        {
          method: 'POST',
          path: '/dev/apps/testApp/eval_sets/setOne/run_eval',
          body: {},
        },
        {method: 'GET', path: '/apps/testApp/eval_results'},
        {method: 'GET', path: '/dev/apps/testApp/eval_results'},
        {method: 'GET', path: '/apps/testApp/eval_results/res1'},
        {method: 'GET', path: '/dev/apps/testApp/eval_results/res1'},
        {method: 'GET', path: '/apps/testApp/eval_metrics'},
        {method: 'GET', path: '/dev/apps/testApp/metrics-info'},
      ];

      for (const route of serviceOnlyRoutes) {
        const res = await fetch(`${server.url}${route.path}`, {
          method: route.method,
          headers: {
            ...aliceHeaders,
            ...(route.body !== undefined
              ? {'Content-Type': 'application/json'}
              : {}),
          },
          body:
            route.body !== undefined ? JSON.stringify(route.body) : undefined,
        });
        expect(res.status, `${route.method} ${route.path}`).toBe(403);
        expect(await res.json()).toEqual({error: 'Forbidden'});
      }

      // Service caller can access cross-user resources and dev/eval endpoints.
      expect(
        (
          await fetch(`${server.url}/apps/testApp/users/bob/sessions/bob-s1`, {
            headers: serviceHeaders,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${server.url}/apps/testApp/users/bob/sessions/bob-s1`, {
            method: 'PATCH',
            headers: {...serviceHeaders, 'Content-Type': 'application/json'},
            body: JSON.stringify({stateDelta: {updatedByService: true}}),
          })
        ).status,
      ).toBe(200);
      const svcArtUrl = `${server.url}/apps/testApp/users/bob/sessions/bob-s1/artifacts`;
      const svcArtRes = await fetch(svcArtUrl, {
        method: 'POST',
        headers: {...serviceHeaders, 'Content-Type': 'application/json'},
        body: '{"filename":"svc.txt","artifact":{"text":"ok"}}',
      });
      expect(svcArtRes.status).toBe(200);
      expect(
        (
          await fetch(`${server.url}/apps/testApp/eval_sets`, {
            headers: serviceHeaders,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${server.url}/dev/apps/testApp/build_graph`, {
            headers: serviceHeaders,
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await fetch(`${server.url}/apps/testApp/eval_metrics`, {
            headers: serviceHeaders,
          })
        ).status,
      ).toBe(200);

      // Service caller omitting userId on reasoning_engine still defaults to 'default-user'.
      const serviceReRes = await fetch(`${server.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {...serviceHeaders, 'Content-Type': 'application/json'},
        body: JSON.stringify({
          class_method: 'create_session',
          input: {session_id: 'svc-default-sess'},
        }),
      });
      expect(serviceReRes.status).toBe(200);
      expect(
        await sessionService.getSession({
          appName: 'testApp',
          userId: 'default-user',
          sessionId: 'svc-default-sess',
        }),
      ).toBeDefined();
    });

    it.each([
      ['email userId', 'alice@example.com', 'accounts.google.com:other'],
      [
        'IAP subject userId',
        'accounts.google.com:100200300',
        'alice@example.com',
      ],
    ])(
      'supports %s formats from OIDC and IAP authenticators across routes and blocks cross-user access',
      async (_label, callerUserId, otherUserId) => {
        const {server, sessionService} = await startServer({
          authentication: (req) =>
            req.headers.authorization === 'Bearer valid-user-token'
              ? {authenticated: true, kind: 'user', userId: callerUserId}
              : null,
        });
        const headers = {
          Authorization: 'Bearer valid-user-token',
          'Content-Type': 'application/json',
        };
        const encodedUserId = encodeURIComponent(callerUserId);

        const createRes = await fetch(
          `${server.url}/apps/testApp/users/${encodedUserId}/sessions/s-own`,
          {method: 'POST', headers, body: JSON.stringify({})},
        );
        expect(createRes.status).toBe(200);

        const runRes = await fetch(`${server.url}/run`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            appName: 'testApp',
            userId: callerUserId,
            sessionId: 's-own',
            newMessage: {role: 'user', parts: [{text: 'hi'}]},
          }),
        });
        expect(runRes.status).toBe(200);

        const reRes = await fetch(`${server.url}/api/reasoning_engine`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            class_method: 'create_session',
            input: {session_id: 's-re-own'},
          }),
        });
        expect(reRes.status).toBe(200);
        expect(
          await sessionService.getSession({
            appName: 'testApp',
            userId: callerUserId,
            sessionId: 's-re-own',
          }),
        ).toBeDefined();

        const idorSessionRes = await fetch(
          `${server.url}/apps/testApp/users/${encodeURIComponent(otherUserId)}/sessions`,
          {headers: {Authorization: 'Bearer valid-user-token'}},
        );
        expect(idorSessionRes.status).toBe(403);
      },
    );

    it('enforces caller-to-userId authorization on PATCH /apps/:appName/users/:userId/memory before session lookup', async () => {
      const memoryService = new InMemoryMemoryService();
      const addSpy = vi.spyOn(memoryService, 'addSessionToMemory');
      const {server, sessionService} = await startServer({
        memoryService,
        authentication: tokenMappedAuthenticator(),
      });
      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'alice-s1',
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'bob',
        sessionId: 'bob-s1',
      });

      const aliceHeaders = {
        Authorization: `Bearer ${ALICE_TOKEN}`,
        'Content-Type': 'application/json',
      };
      const serviceHeaders = {
        Authorization: `Bearer ${SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
      };

      const crossUserRes = await fetch(
        `${server.url}/apps/testApp/users/bob/memory`,
        {
          method: 'PATCH',
          headers: aliceHeaders,
          body: JSON.stringify({sessionId: 'bob-s1'}),
        },
      );
      expect(crossUserRes.status).toBe(403);
      expect(await crossUserRes.json()).toEqual({error: 'Forbidden'});
      expect(getSessionSpy).not.toHaveBeenCalled();
      expect(addSpy).not.toHaveBeenCalled();

      const ownUserRes = await fetch(
        `${server.url}/apps/testApp/users/alice/memory`,
        {
          method: 'PATCH',
          headers: aliceHeaders,
          body: JSON.stringify({sessionId: 'alice-s1'}),
        },
      );
      expect(ownUserRes.status).toBe(200);
      expect(addSpy).toHaveBeenCalledTimes(1);

      const serviceRes = await fetch(
        `${server.url}/apps/testApp/users/bob/memory`,
        {
          method: 'PATCH',
          headers: serviceHeaders,
          body: JSON.stringify({sessionId: 'bob-s1'}),
        },
      );
      expect(serviceRes.status).toBe(200);
      expect(addSpy).toHaveBeenCalledTimes(2);
    });
  });

  describe('enableDevRoutes and telemetry exporter gating', () => {
    it('disables all debug, dev, event-graph, and eval routes by default and when explicitly false', async () => {
      for (const opts of [
        {},
        {serveDebugUI: true, enableDevRoutes: false},
      ] satisfies Array<Partial<ServerOptions>>) {
        const {server} = await startServer({
          authToken: 'dev-route-secret',
          ...opts,
        });
        const headers = {Authorization: 'Bearer dev-route-secret'};

        const gatedRoutes: Array<{
          method: string;
          path: string;
          body?: unknown;
        }> = [
          {method: 'GET', path: '/debug/trace/evt-1'},
          {method: 'GET', path: '/dev/apps/testApp/debug/trace/evt-1'},
          {method: 'GET', path: '/debug/trace/session/s1'},
          {method: 'GET', path: '/dev/apps/testApp/debug/trace/session/s1'},
          {
            method: 'GET',
            path: '/apps/testApp/users/u1/sessions/s1/events/e1/graph',
          },
          {method: 'GET', path: '/dev/apps/testApp/build_graph'},
          {method: 'GET', path: '/dev/apps/testApp/build_graph_image'},
          {method: 'GET', path: '/apps/testApp/eval_sets'},
          {method: 'GET', path: '/dev/apps/testApp/eval_sets'},
          {method: 'POST', path: '/apps/testApp/eval_sets/s1', body: {}},
          {
            method: 'POST',
            path: '/apps/testApp/eval_sets/s1/add_session',
            body: {},
          },
          {method: 'GET', path: '/apps/testApp/eval_sets/s1/evals'},
          {method: 'GET', path: '/apps/testApp/eval_sets/s1/evals/c1'},
          {
            method: 'PUT',
            path: '/apps/testApp/eval_sets/s1/evals/c1',
            body: {},
          },
          {method: 'DELETE', path: '/apps/testApp/eval_sets/s1/evals/c1'},
          {
            method: 'POST',
            path: '/apps/testApp/eval_sets/s1/run_eval',
            body: {},
          },
          {method: 'GET', path: '/apps/testApp/eval_results'},
          {method: 'GET', path: '/dev/apps/testApp/eval_results'},
          {method: 'GET', path: '/apps/testApp/eval_results/r1'},
          {method: 'GET', path: '/apps/testApp/eval_metrics'},
          {method: 'GET', path: '/dev/apps/testApp/metrics-info'},
        ];

        for (const route of gatedRoutes) {
          const res = await fetch(`${server.url}${route.path}`, {
            method: route.method,
            headers: {
              ...headers,
              ...(route.body !== undefined
                ? {'Content-Type': 'application/json'}
                : {}),
            },
            body:
              route.body !== undefined ? JSON.stringify(route.body) : undefined,
          });
          expect(res.status, `${route.method} ${route.path}`).toBe(404);
        }
      }
    });

    it('defaults enableDevRoutes to true when serveDebugUI is true', async () => {
      const {server} = await startServer({
        serveDebugUI: true,
        authToken: 'ui-secret',
      });
      const res = await fetch(`${server.url}/dev/apps/testApp/build_graph`, {
        headers: {Authorization: 'Bearer ui-secret'},
      });
      expect(res.status).toBe(200);
    });

    it('gates /dev-ui/config and /dev-ui/assets/config/runtime-config.json behind serveDebugUI', async () => {
      const {server} = await startServer({
        serveDebugUI: false,
        authToken: 'ui-config-secret',
      });
      const headers = {Authorization: 'Bearer ui-config-secret'};

      for (const uiPath of [
        '/dev-ui/config',
        '/dev-ui/assets/config/runtime-config.json',
      ]) {
        expect((await fetch(`${server.url}${uiPath}`)).status, uiPath).toBe(
          401,
        );
        expect(
          (await fetch(`${server.url}${uiPath}`, {headers})).status,
          uiPath,
        ).toBe(404);
      }
    });

    it('gates hyphenated eval routes behind enableDevRoutes, authentication, and requireServiceCaller', async () => {
      const hyphenatedRoutes: Array<{
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {
          method: 'POST',
          path: '/apps/testApp/eval-sets',
          body: {evalSet: {evalSetId: 'setTwo', evalCases: []}},
        },
        {
          method: 'POST',
          path: '/dev/apps/testApp/eval-sets',
          body: {evalSet: {evalSetId: 'setTwo', evalCases: []}},
        },
        {method: 'GET', path: '/apps/testApp/eval-sets'},
        {method: 'GET', path: '/dev/apps/testApp/eval-sets'},
        {
          method: 'POST',
          path: '/apps/testApp/eval-sets/setOne/add-session',
          body: {evalId: 'case1', sessionId: 's1', userId: 'alice'},
        },
        {
          method: 'POST',
          path: '/dev/apps/testApp/eval-sets/setOne/add-session',
          body: {evalId: 'case1', sessionId: 'bob-s1', userId: 'bob'},
        },
        {method: 'GET', path: '/apps/testApp/eval-sets/setOne/eval-cases/c1'},
        {
          method: 'GET',
          path: '/dev/apps/testApp/eval-sets/setOne/eval-cases/c1',
        },
        {
          method: 'PUT',
          path: '/apps/testApp/eval-sets/setOne/eval-cases/c1',
          body: {evalId: 'c1', conversation: []},
        },
        {
          method: 'PUT',
          path: '/dev/apps/testApp/eval-sets/setOne/eval-cases/c1',
          body: {evalId: 'c1', conversation: []},
        },
        {
          method: 'DELETE',
          path: '/apps/testApp/eval-sets/setOne/eval-cases/c1',
        },
        {
          method: 'DELETE',
          path: '/dev/apps/testApp/eval-sets/setOne/eval-cases/c1',
        },
        {
          method: 'POST',
          path: '/apps/testApp/eval-sets/setOne/run',
          body: {},
        },
        {
          method: 'POST',
          path: '/dev/apps/testApp/eval-sets/setOne/run',
          body: {},
        },
        {method: 'GET', path: '/apps/testApp/eval-results'},
        {method: 'GET', path: '/dev/apps/testApp/eval-results'},
        {method: 'GET', path: '/apps/testApp/eval-results/r1'},
        {method: 'GET', path: '/dev/apps/testApp/eval-results/r1'},
        {method: 'GET', path: '/apps/testApp/metrics-info'},
        {method: 'GET', path: '/dev/apps/testApp/metrics-info'},
      ];

      for (const opts of [
        {},
        {serveDebugUI: true, enableDevRoutes: false},
      ] satisfies Array<Partial<ServerOptions>>) {
        const {server: disabledServer} = await startServer({
          authToken: 'dev-route-secret',
          ...opts,
        });
        for (const route of hyphenatedRoutes) {
          const res = await fetch(`${disabledServer.url}${route.path}`, {
            method: route.method,
            headers: {
              Authorization: 'Bearer dev-route-secret',
              ...(route.body !== undefined
                ? {'Content-Type': 'application/json'}
                : {}),
            },
            body:
              route.body !== undefined ? JSON.stringify(route.body) : undefined,
          });
          expect(res.status, `disabled ${route.method} ${route.path}`).toBe(
            404,
          );
        }
      }

      const agentsDir = makeTempDir('adk-auth-hyphenated-eval-');
      const evalSetsManager = new LocalEvalSetsManager(agentsDir);
      const evalSetResultsManager = new LocalEvalSetResultsManager(agentsDir);
      await evalSetsManager.createEvalSet('testApp', 'setOne');
      const userToken = 'user-tok';
      const serviceToken = 'svc-tok';
      const {server: authServer, sessionService} = await startServer({
        agentsDir,
        enableDevRoutes: true,
        evalSetsManager,
        evalSetResultsManager,
        authentication: (req) => {
          if (req.headers.authorization === `Bearer ${userToken}`) {
            return {authenticated: true, kind: 'user', userId: 'alice'};
          }
          if (req.headers.authorization === `Bearer ${serviceToken}`) {
            return {authenticated: true, kind: 'service', userId: 'ops-svc'};
          }
          return null;
        },
      });
      await sessionService.createSession({
        appName: 'testApp',
        userId: 'bob',
        sessionId: 'bob-s1',
      });

      for (const route of hyphenatedRoutes) {
        const unauthRes = await fetch(`${authServer.url}${route.path}`, {
          method: route.method,
          headers:
            route.body !== undefined
              ? {'Content-Type': 'application/json'}
              : undefined,
          body:
            route.body !== undefined ? JSON.stringify(route.body) : undefined,
        });
        expect(unauthRes.status, `unauth ${route.method} ${route.path}`).toBe(
          401,
        );
        expect(unauthRes.headers.get('www-authenticate')).toBe(
          WWW_AUTHENTICATE_BEARER_HEADER,
        );
        expect(await unauthRes.json()).toEqual({error: 'Unauthorized'});

        const userRes = await fetch(`${authServer.url}${route.path}`, {
          method: route.method,
          headers: {
            Authorization: `Bearer ${userToken}`,
            ...(route.body !== undefined
              ? {'Content-Type': 'application/json'}
              : {}),
          },
          body:
            route.body !== undefined ? JSON.stringify(route.body) : undefined,
        });
        expect(userRes.status, `user ${route.method} ${route.path}`).toBe(403);
        expect(await userRes.json()).toEqual({error: 'Forbidden'});
      }

      const serviceHeaders = {Authorization: `Bearer ${serviceToken}`};
      const createRes = await fetch(
        `${authServer.url}/apps/testApp/eval-sets`,
        {
          method: 'POST',
          headers: {...serviceHeaders, 'Content-Type': 'application/json'},
          body: JSON.stringify({
            evalSet: {evalSetId: 'serviceCreatedSet', evalCases: []},
          }),
        },
      );
      expect(createRes.status).toBe(200);

      const listSetsRes = await fetch(
        `${authServer.url}/apps/testApp/eval-sets`,
        {headers: serviceHeaders},
      );
      expect(listSetsRes.status).toBe(200);

      const addSessionRes = await fetch(
        `${authServer.url}/apps/testApp/eval-sets/setOne/add-session`,
        {
          method: 'POST',
          headers: {...serviceHeaders, 'Content-Type': 'application/json'},
          body: JSON.stringify({
            evalId: 'bobCase1',
            sessionId: 'bob-s1',
            userId: 'bob',
          }),
        },
      );
      expect(addSessionRes.status).toBe(200);

      const listResultsRes = await fetch(
        `${authServer.url}/apps/testApp/eval-results`,
        {headers: serviceHeaders},
      );
      expect(listResultsRes.status).toBe(200);

      const svcMetricsRes = await fetch(
        `${authServer.url}/apps/testApp/metrics-info`,
        {headers: serviceHeaders},
      );
      expect(svcMetricsRes.status).toBe(200);
    });

    it('registers in-memory span exporters in setupTelemetry only when enableDevRoutes is true', async () => {
      vi.stubEnv('OTEL_EXPORTER_OTLP_ENDPOINT', undefined);
      vi.stubEnv('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT', undefined);
      vi.stubEnv('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT', undefined);
      vi.stubEnv('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', undefined);
      const setOtelSpy = vi
        .spyOn(adk, 'maybeSetOtelProviders')
        .mockImplementation(() => {});

      await startServer({enableDevRoutes: false});
      expect(setOtelSpy).toHaveBeenCalledTimes(1);
      expect(setOtelSpy.mock.calls[0]?.[0]?.[0]?.spanProcessors).toEqual([]);

      setOtelSpy.mockClear();

      await startServer({enableDevRoutes: true});
      expect(setOtelSpy).toHaveBeenCalledTimes(1);
      expect(setOtelSpy.mock.calls[0]?.[0]?.[0]?.spanProcessors).toHaveLength(
        2,
      );
    });
  });

  describe('AdkApiClient end-to-end against authenticated AdkApiServer', () => {
    it('authenticates HTTP and SSE calls with authToken and rejects unauthenticated clients', async () => {
      const token = 'e2e-client-secret';
      const {server} = await startServer({authToken: token});

      const unauthedClient = new AdkApiClient({backendUrl: server.url});
      await expect(unauthedClient.listApps()).rejects.toThrow('Unauthorized');

      const wrongClient = new AdkApiClient({
        backendUrl: server.url,
        authToken: 'wrong-secret',
      });
      await expect(wrongClient.listApps()).rejects.toThrow('Unauthorized');
      await expect(
        wrongClient
          .runAsync({
            appName: 'testApp',
            userId: 'alice',
            sessionId: 's1',
            newMessage: 'hello',
          })
          .next(),
      ).rejects.toThrow('Unauthorized');

      const authedClient = new AdkApiClient({
        backendUrl: server.url,
        authToken: token,
      });
      expect(await authedClient.listApps()).toEqual(['testApp']);

      const created = await authedClient.createSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'e2e-sess',
      });
      expect(created.id).toBe('e2e-sess');

      const fetched = await authedClient.getSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'e2e-sess',
      });
      expect(fetched.id).toBe('e2e-sess');

      const events: Event[] = [];
      for await (const event of authedClient.runAsync({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'e2e-sess',
        newMessage: 'hello',
      })) {
        events.push(event);
      }
      expect(events).toHaveLength(1);
      expect(events[0]?.content?.parts?.[0]?.text).toBe('auth-ok');

      await authedClient.deleteSession({
        appName: 'testApp',
        userId: 'alice',
        sessionId: 'e2e-sess',
      });
    });
  });
});
