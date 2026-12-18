/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AdkRequestAuthenticator,
  type App,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  type BaseSessionService,
  createEvent,
  DatabaseSessionService,
  EvalStatus,
  type Event,
  InMemoryArtifactService,
  InMemorySessionService,
  InputValidationError,
  type InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LocalEvalSetsManager,
  type RunnableRoot,
} from '@google/adk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {AdkApiServer} from '../../src/server/adk_api_server.js';
import {
  type AgentFileHandle,
  BaseAgentLoader,
} from '../../src/utils/base_agent_loader.js';

class MapAgentLoader extends BaseAgentLoader {
  constructor(private readonly entries: Map<string, RunnableRoot | App>) {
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

class RecordingFakeLlm extends BaseLlm {
  calls = 0;
  readonly requests: LlmRequest[] = [];

  constructor() {
    super({model: 'recording-fake-llm'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.calls += 1;
    this.requests.push(llmRequest);
    const instruction =
      typeof llmRequest.config?.systemInstruction === 'string'
        ? llmRequest.config.systemInstruction
        : '';
    yield {
      content: {
        role: 'model',
        parts: [{text: `ok:${instruction}`}],
      },
    };
  }

  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

class MidRunValidationErrorAgent extends BaseAgent {
  constructor() {
    super({name: 'midRunErrorAgent'});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'partial-before-error'}]},
    });
    throw new InputValidationError('mid-run validation failed');
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

interface SessionServiceBackend {
  name: string;
  create(): Promise<BaseSessionService>;
}

const SESSION_BACKENDS: readonly SessionServiceBackend[] = [
  {
    name: 'InMemorySessionService',
    create: async () => new InMemorySessionService(),
  },
  {
    name: 'DatabaseSessionService (SQLite)',
    create: async () => {
      const service = new DatabaseSessionService('sqlite:///:memory:');
      await service.init();
      return service;
    },
  },
];

const DISALLOWED_RAW_JSON_FRAGMENTS: ReadonlyArray<{
  label: string;
  rawJson: string;
}> = [
  {label: 'bare __adk_internal_* key', rawJson: '{"__adk_internal_flag":true}'},
  {
    label: 'app:__adk_internal_* key',
    rawJson: '{"app:__adk_internal_flag":true}',
  },
  {
    label: 'user:__adk_internal_* key',
    rawJson: '{"user:__adk_internal_flag":true}',
  },
  {
    label: 'temp:__adk_internal_* key',
    rawJson: '{"temp:__adk_internal_flag":true}',
  },
  {label: 'top-level __proto__', rawJson: '{"__proto__":{"polluted":true}}'},
  {
    label: 'scoped app:__proto__',
    rawJson: '{"app:__proto__":{"polluted":true}}',
  },
  {
    label: 'top-level constructor',
    rawJson: '{"constructor":{"polluted":true}}',
  },
  {
    label: 'scoped user:constructor',
    rawJson: '{"user:constructor":{"polluted":true}}',
  },
  {label: 'top-level prototype', rawJson: '{"prototype":{"polluted":true}}'},
  {
    label: 'scoped temp:prototype',
    rawJson: '{"temp:prototype":{"polluted":true}}',
  },
  {
    label: 'nested __proto__ in object',
    rawJson: '{"profile":{"__proto__":{"polluted":true}}}',
  },
  {
    label: 'nested __proto__ in array',
    rawJson: '{"items":[{"__proto__":{"polluted":true}}]}',
  },
];

describe('AdkApiServer state boundary security', () => {
  const servers: AdkApiServer[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) {
      await server.stop();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'adk-state-security-test-'),
    );
    tempDirs.push(dir);
    return dir;
  }

  async function startTestServer(options: {
    sessionService: BaseSessionService;
    artifactService?: InMemoryArtifactService;
    agents: Map<string, RunnableRoot | App>;
    agentsDir?: string;
  }): Promise<AdkApiServer> {
    const server = new AdkApiServer({
      agentsDir: options.agentsDir,
      agentLoader: new MapAgentLoader(options.agents),
      sessionService: options.sessionService,
      artifactService: options.artifactService,
    });
    servers.push(server);
    await server.start();
    return server;
  }

  interface StateIngressRequest {
    readonly label: string;
    readonly endpoint: string;
    readonly method: 'POST' | 'PUT' | 'PATCH';
    readonly body: string;
    readonly contentType?: string;
  }

  interface SeedSessionSpec {
    readonly userId: string;
    readonly sessionId: string;
    readonly theme: string;
  }

  const DEFAULT_SEED_USERS: readonly SeedSessionSpec[] = [
    {userId: 'tenantA', sessionId: 'sess-a', theme: 'ocean'},
    {userId: 'tenantB', sessionId: 'sess-b', theme: 'forest'},
  ];

  const MULTI_TENANT_AUTHENTICATOR: AdkRequestAuthenticator = (req) => {
    const auth = req.headers.authorization;
    if (auth === 'Bearer alice-token') {
      return {authenticated: true, kind: 'user', userId: 'alice'};
    }
    if (auth === 'Bearer bob-token') {
      return {authenticated: true, kind: 'user', userId: 'bob'};
    }
    if (auth === 'Bearer service-token') {
      return {authenticated: true, kind: 'service', userId: 'ops-svc'};
    }
    return null;
  };

  async function setupStateIngressServer(options: {
    createSessionService: () => Promise<BaseSessionService>;
    authentication?: AdkRequestAuthenticator;
    seedUsers?: readonly SeedSessionSpec[];
  }): Promise<{
    server: AdkApiServer;
    sessionService: BaseSessionService;
    evalSetsManager: LocalEvalSetsManager;
    fakeLlm: RecordingFakeLlm;
  }> {
    const tempDir = makeTempDir();
    const sessionService = await options.createSessionService();
    const fakeLlm = new RecordingFakeLlm();
    const agent = new LlmAgent({
      name: 'tenantAgent',
      model: fakeLlm,
      instruction:
        'Prompt={app:tenantPrompt?} UserRole={user:role?} Temp={temp:scratch?} Theme={theme?}',
    });
    const evalSetsManager = new LocalEvalSetsManager(tempDir);
    await evalSetsManager.createEvalSet('tenantApp', 'secEvalSet');
    await evalSetsManager.addEvalCase('tenantApp', 'secEvalSet', {
      evalId: 'caseOne',
      conversation: [],
      sessionInput: {
        appName: 'tenantApp',
        userId: 'tenantB',
        state: {theme: 'light'},
      },
    });

    const server = new AdkApiServer({
      agentsDir: tempDir,
      agentLoader: new MapAgentLoader(new Map([['tenantApp', agent]])),
      sessionService,
      evalSetsManager,
      enableDevRoutes: true,
      ...(options.authentication
        ? {authentication: options.authentication}
        : {}),
    });
    servers.push(server);
    await server.start();

    for (const seed of options.seedUsers ?? DEFAULT_SEED_USERS) {
      await sessionService.createSession({
        appName: 'tenantApp',
        userId: seed.userId,
        sessionId: seed.sessionId,
        state: {theme: seed.theme},
      });
    }

    return {server, sessionService, evalSetsManager, fakeLlm};
  }

  function buildStateIngressRequests(options: {
    userId: string;
    sessionId: string;
    stateJson: string;
    sessionPrefix: string;
    includeEvalRoutes?: boolean;
    includeWireVariants?: boolean;
  }): StateIngressRequest[] {
    const {userId, sessionId, stateJson, sessionPrefix} = options;
    const userMsg = '{"role":"user","parts":[{"text":"hello"}]}';
    const encodedUserId = JSON.stringify(userId);
    const encodedSessionId = JSON.stringify(sessionId);
    const requests: StateIngressRequest[] = [
      {
        label: 'POST /sessions',
        endpoint: `/apps/tenantApp/users/${userId}/sessions`,
        method: 'POST',
        body: `{"sessionId":"${sessionPrefix}-create","state":${stateJson}}`,
      },
      {
        label: 'POST /sessions/:sessionId',
        endpoint: `/apps/tenantApp/users/${userId}/sessions/${sessionPrefix}-named`,
        method: 'POST',
        body: `{"state":${stateJson}}`,
      },
      {
        label: 'PATCH /sessions (stateDelta)',
        endpoint: `/apps/tenantApp/users/${userId}/sessions/${sessionId}`,
        method: 'PATCH',
        body: `{"stateDelta":${stateJson}}`,
      },
      {
        label: 'PATCH /sessions (state_delta)',
        endpoint: `/apps/tenantApp/users/${userId}/sessions/${sessionId}`,
        method: 'PATCH',
        body: `{"state_delta":${stateJson}}`,
      },
      {
        label: 'POST /run',
        endpoint: '/run',
        method: 'POST',
        body: `{"appName":"tenantApp","userId":${encodedUserId},"sessionId":${encodedSessionId},"newMessage":${userMsg},"stateDelta":${stateJson}}`,
      },
      {
        label: 'POST /run_sse',
        endpoint: '/run_sse',
        method: 'POST',
        body: `{"appName":"tenantApp","userId":${encodedUserId},"sessionId":${encodedSessionId},"newMessage":${userMsg},"stateDelta":${stateJson}}`,
      },
      {
        label: 'POST /api/reasoning_engine (create_session)',
        endpoint: '/api/reasoning_engine',
        method: 'POST',
        body: `{"class_method":"create_session","input":{"appName":"tenantApp","userId":${encodedUserId},"state":${stateJson}}}`,
      },
      {
        label: 'POST /api/reasoning_engine (query)',
        endpoint: '/api/reasoning_engine',
        method: 'POST',
        body: `{"class_method":"query","input":{"appName":"tenantApp","userId":${encodedUserId},"sessionId":${encodedSessionId},"message":"hi","stateDelta":${stateJson}}}`,
      },
      {
        label: 'POST /api/stream_reasoning_engine',
        endpoint: '/api/stream_reasoning_engine',
        method: 'POST',
        body: `{"class_method":"stream_query","input":{"appName":"tenantApp","userId":${encodedUserId},"sessionId":${encodedSessionId},"message":"hi","stateDelta":${stateJson}}}`,
      },
    ];

    if (options.includeWireVariants) {
      requests.push(
        {
          label: 'POST /api/reasoning_engine (create_session snake_case)',
          endpoint: '/api/reasoning_engine',
          method: 'POST',
          body: `{"class_method":"create_session","input":{"app_name":"tenantApp","user_id":${encodedUserId},"state":${stateJson}}}`,
        },
        {
          label: 'POST /api/reasoning_engine (async_create_session)',
          endpoint: '/api/reasoning_engine',
          method: 'POST',
          body: `{"class_method":"async_create_session","input":{"appName":"tenantApp","userId":${encodedUserId},"state":${stateJson}}}`,
        },
        {
          label: 'POST /api/reasoning_engine (async_query snake_case)',
          endpoint: '/api/reasoning_engine',
          method: 'POST',
          body: `{"class_method":"async_query","input":{"app_name":"tenantApp","user_id":${encodedUserId},"session_id":${encodedSessionId},"message":"hi","state_delta":${stateJson}}}`,
        },
        {
          label: 'POST /api/reasoning_engine (direct query)',
          endpoint: '/api/reasoning_engine',
          method: 'POST',
          body: `{"appName":"tenantApp","userId":${encodedUserId},"sessionId":${encodedSessionId},"message":"hi","stateDelta":${stateJson}}`,
        },
        {
          label: 'POST /api/reasoning_engine (text/plain)',
          endpoint: '/api/reasoning_engine',
          method: 'POST',
          body: `{"class_method":"query","input":{"app_name":"tenantApp","user_id":${encodedUserId},"session_id":${encodedSessionId},"message":"hi","state_delta":${stateJson}}}`,
          contentType: 'text/plain',
        },
        {
          label:
            'POST /api/stream_reasoning_engine (async_stream_query text/plain)',
          endpoint: '/api/stream_reasoning_engine',
          method: 'POST',
          body: `{"class_method":"async_stream_query","input":{"app_name":"tenantApp","user_id":${encodedUserId},"session_id":${encodedSessionId},"message":"hi","state_delta":${stateJson}}}`,
          contentType: 'text/plain',
        },
      );
    }

    if (options.includeEvalRoutes) {
      requests.push({
        label: 'PUT .../evals/:evalCaseId',
        endpoint: '/apps/tenantApp/eval_sets/secEvalSet/evals/caseOne',
        method: 'PUT',
        body: `{"evalId":"caseOne","conversation":[],"sessionInput":{"appName":"tenantApp","userId":${encodedUserId},"state":${stateJson}}}`,
      });
      if (options.includeWireVariants) {
        requests.push({
          label: 'PUT /dev/.../evals/:evalCaseId (snake_case)',
          endpoint: '/dev/apps/tenantApp/eval_sets/secEvalSet/evals/caseOne',
          method: 'PUT',
          body: `{"evalId":"caseOne","conversation":[],"session_input":{"app_name":"tenantApp","user_id":${encodedUserId},"state":${stateJson}}}`,
        });
      }
    }

    return requests;
  }

  describe.each(SESSION_BACKENDS)('$name', ({create}) => {
    it('blocks internal and prototype state injection across all HTTP ingress endpoints', async () => {
      const {server, sessionService, evalSetsManager, fakeLlm} =
        await setupStateIngressServer({createSessionService: create});

      const sendRaw = async (
        req: StateIngressRequest,
      ): Promise<globalThis.Response> =>
        fetch(`${server.url}${req.endpoint}`, {
          method: req.method,
          headers: {'Content-Type': req.contentType ?? 'application/json'},
          body: req.body,
        });

      for (const {label, rawJson} of DISALLOWED_RAW_JSON_FRAGMENTS) {
        const requests = buildStateIngressRequests({
          userId: 'tenantA',
          sessionId: 'sess-a',
          stateJson: rawJson,
          sessionPrefix: 'sess',
          includeEvalRoutes: true,
          includeWireVariants: true,
        });
        for (const req of requests) {
          const res = await sendRaw(req);
          expect(
            res.status,
            `${req.label} (${req.contentType ?? 'json'}) with ${label}`,
          ).toBe(400);
          await res.text();
        }
      }

      // Non-plain-object state / stateDelta values must also return HTTP 400.
      for (const nonObjectJson of ['["bad"]', '"bad"', '123']) {
        const requests = buildStateIngressRequests({
          userId: 'tenantA',
          sessionId: 'sess-a',
          stateJson: nonObjectJson,
          sessionPrefix: 'nonobj',
          includeEvalRoutes: true,
        });
        for (const req of requests) {
          const res = await sendRaw(req);
          expect(res.status, `${req.label} with ${nonObjectJson}`).toBe(400);
          await res.text();
        }
      }

      // Zero LLM invocations, no prototype pollution, and uncorrupted eval/sessions.
      expect(fakeLlm.calls).toBe(0);
      expect('polluted' in ({} as Record<string, unknown>)).toBe(false);
      expect(
        await sessionService.getSession({
          appName: 'tenantApp',
          userId: 'tenantA',
          sessionId: 'sess-named',
        }),
      ).toBeUndefined();
      const unchangedEval = await evalSetsManager.getEvalCase(
        'tenantApp',
        'secEvalSet',
        'caseOne',
      );
      expect(unchangedEval?.sessionInput?.state).toEqual({theme: 'light'});

      // Tenant B runs cleanly after all rejected attempts.
      const tenantBRun = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'tenantApp',
          userId: 'tenantB',
          sessionId: 'sess-b',
          newMessage: {role: 'user', parts: [{text: 'check'}]},
        }),
      });
      expect(tenantBRun.status).toBe(200);
      const events = (await tenantBRun.json()) as Event[];
      const replyText = events[0]?.content?.parts?.[0]?.text ?? '';
      expect(replyText).toContain('Prompt= UserRole= Temp= Theme=forest');
      expect(replyText).not.toContain('HIJACKED');
      expect(replyText).not.toContain('admin');
      expect(fakeLlm.calls).toBe(1);
    });

    it.each([
      {
        callerKind: 'unauthenticated' as const,
        keyPrefix: 'app:' as const,
        stateKey: 'app:tenantPrompt',
        stateValue: 'scoped-app',
        replyFragment: 'Prompt=scoped-app',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
      {
        callerKind: 'unauthenticated' as const,
        keyPrefix: 'user:' as const,
        stateKey: 'user:role',
        stateValue: 'scoped-user',
        replyFragment: 'UserRole=scoped-user',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
      {
        callerKind: 'unauthenticated' as const,
        keyPrefix: 'temp:' as const,
        stateKey: 'temp:scratch',
        stateValue: 'scoped-temp',
        replyFragment: 'Temp=scoped-temp',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
      {
        callerKind: 'user' as const,
        keyPrefix: 'app:' as const,
        stateKey: 'app:tenantPrompt',
        stateValue: 'INJECTED',
        replyFragment: '',
        expectedStatus: 400,
        includeEvalRoutes: false,
      },
      {
        callerKind: 'user' as const,
        keyPrefix: 'user:' as const,
        stateKey: 'user:role',
        stateValue: 'scoped-user',
        replyFragment: 'UserRole=scoped-user',
        expectedStatus: 200,
        includeEvalRoutes: false,
      },
      {
        callerKind: 'user' as const,
        keyPrefix: 'temp:' as const,
        stateKey: 'temp:scratch',
        stateValue: 'scoped-temp',
        replyFragment: 'Temp=scoped-temp',
        expectedStatus: 200,
        includeEvalRoutes: false,
      },
      {
        callerKind: 'service' as const,
        keyPrefix: 'app:' as const,
        stateKey: 'app:tenantPrompt',
        stateValue: 'scoped-app',
        replyFragment: 'Prompt=scoped-app',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
      {
        callerKind: 'service' as const,
        keyPrefix: 'user:' as const,
        stateKey: 'user:role',
        stateValue: 'scoped-user',
        replyFragment: 'UserRole=scoped-user',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
      {
        callerKind: 'service' as const,
        keyPrefix: 'temp:' as const,
        stateKey: 'temp:scratch',
        stateValue: 'scoped-temp',
        replyFragment: 'Temp=scoped-temp',
        expectedStatus: 200,
        includeEvalRoutes: true,
      },
    ])(
      'returns HTTP $expectedStatus for $callerKind caller writing $keyPrefix state across ingress endpoints',
      async ({
        callerKind,
        keyPrefix,
        stateKey,
        stateValue,
        replyFragment,
        expectedStatus,
        includeEvalRoutes,
      }) => {
        const authentication =
          callerKind === 'unauthenticated'
            ? undefined
            : MULTI_TENANT_AUTHENTICATOR;
        const targetUserId = callerKind === 'user' ? 'alice' : 'tenantA';
        const targetSessionId = callerKind === 'user' ? 'alice-s1' : 'sess-a';
        const authHeader: Record<string, string> =
          callerKind === 'user'
            ? {Authorization: 'Bearer alice-token'}
            : callerKind === 'service'
              ? {Authorization: 'Bearer service-token'}
              : {};

        const {server, sessionService, evalSetsManager} =
          await setupStateIngressServer({
            createSessionService: create,
            authentication,
            seedUsers: [
              {
                userId: targetUserId,
                sessionId: targetSessionId,
                theme: 'ocean',
              },
            ],
          });

        const requests = buildStateIngressRequests({
          userId: targetUserId,
          sessionId: targetSessionId,
          stateJson: JSON.stringify({[stateKey]: stateValue}),
          sessionPrefix: 'matrix',
          includeEvalRoutes,
        });

        let runReply = '';
        for (const req of requests) {
          const res = await fetch(`${server.url}${req.endpoint}`, {
            method: req.method,
            headers: {
              ...authHeader,
              'Content-Type': req.contentType ?? 'application/json',
            },
            body: req.body,
          });
          expect(res.status, req.label).toBe(expectedStatus);
          if (expectedStatus === 200 && req.label === 'POST /run') {
            const runEvents = (await res.json()) as Event[];
            runReply = runEvents[0]?.content?.parts?.[0]?.text ?? '';
          } else {
            await res.text();
          }
        }

        if (expectedStatus === 200) {
          expect(runReply).toContain(replyFragment);
          if (keyPrefix !== 'temp:') {
            const updatedSession = await sessionService.getSession({
              appName: 'tenantApp',
              userId: targetUserId,
              sessionId: targetSessionId,
            });
            expect(updatedSession?.state[stateKey]).toBe(stateValue);
            const namedSession = await sessionService.getSession({
              appName: 'tenantApp',
              userId: targetUserId,
              sessionId: 'matrix-named',
            });
            expect(namedSession?.state[stateKey]).toBe(stateValue);
          }
          if (includeEvalRoutes) {
            const updatedEval = await evalSetsManager.getEvalCase(
              'tenantApp',
              'secEvalSet',
              'caseOne',
            );
            expect(updatedEval?.sessionInput?.state).toEqual({
              [stateKey]: stateValue,
            });
          }
        } else {
          expect(
            await sessionService.getSession({
              appName: 'tenantApp',
              userId: targetUserId,
              sessionId: 'matrix-named',
            }),
          ).toBeUndefined();
        }
      },
    );

    it('enforces 403 before stateDelta validation on cross-user /run and /run_sse and isolates tenants', async () => {
      const {server} = await setupStateIngressServer({
        createSessionService: create,
        authentication: MULTI_TENANT_AUTHENTICATOR,
        seedUsers: [
          {userId: 'alice', sessionId: 'alice-s1', theme: 'ocean'},
          {userId: 'bob', sessionId: 'bob-s1', theme: 'forest'},
        ],
      });

      const aliceHeaders = {
        Authorization: 'Bearer alice-token',
        'Content-Type': 'application/json',
      };
      const bobHeaders = {
        Authorization: 'Bearer bob-token',
        'Content-Type': 'application/json',
      };
      const serviceHeaders = {
        Authorization: 'Bearer service-token',
        'Content-Type': 'application/json',
      };
      const userMsg = {role: 'user', parts: [{text: 'hello'}]};

      for (const endpoint of ['/run', '/run_sse']) {
        const crossUserRes = await fetch(`${server.url}${endpoint}`, {
          method: 'POST',
          headers: aliceHeaders,
          body: JSON.stringify({
            appName: 'tenantApp',
            userId: 'bob',
            sessionId: 'bob-s1',
            newMessage: userMsg,
            stateDelta: {'app:tenantPrompt': 'INJECTED'},
          }),
        });
        expect(crossUserRes.status, endpoint).toBe(403);
      }

      const bobBeforeRes = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: bobHeaders,
        body: JSON.stringify({
          appName: 'tenantApp',
          userId: 'bob',
          sessionId: 'bob-s1',
          newMessage: userMsg,
        }),
      });
      expect(bobBeforeRes.status).toBe(200);
      const bobBeforeEvents = (await bobBeforeRes.json()) as Event[];
      expect(bobBeforeEvents[0]?.content?.parts?.[0]?.text).toContain(
        'Prompt= UserRole= Temp= Theme=forest',
      );

      const servicePatchRes = await fetch(
        `${server.url}/apps/tenantApp/users/alice/sessions/alice-s1`,
        {
          method: 'PATCH',
          headers: serviceHeaders,
          body: JSON.stringify({
            stateDelta: {'app:tenantPrompt': 'service-prompt'},
          }),
        },
      );
      expect(servicePatchRes.status).toBe(200);

      const bobAfterRes = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: bobHeaders,
        body: JSON.stringify({
          appName: 'tenantApp',
          userId: 'bob',
          sessionId: 'bob-s1',
          newMessage: userMsg,
        }),
      });
      expect(bobAfterRes.status).toBe(200);
      const bobAfterEvents = (await bobAfterRes.json()) as Event[];
      expect(bobAfterEvents[0]?.content?.parts?.[0]?.text).toContain(
        'Prompt=service-prompt',
      );
    });

    it('rejects disallowed stateDelta with HTTP 400 JSON before session lookup or SSE flush', async () => {
      const sessionService = await create();
      const fakeLlm = new RecordingFakeLlm();
      const agent = new LlmAgent({name: 'lookupAgent', model: fakeLlm});
      const server = await startTestServer({
        sessionService,
        agents: new Map([['lookupApp', agent]]),
      });

      const runRes = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'lookupApp',
          userId: 'u1',
          sessionId: 'nonexistent-session',
          newMessage: {role: 'user', parts: [{text: 'hi'}]},
          stateDelta: {'app:__proto__': 'pwn'},
        }),
      });
      expect(runRes.status).toBe(400);
      expect(runRes.headers.get('content-type')).toContain('application/json');
      const runBody = (await runRes.json()) as {error: string};
      expect(runBody.error).toContain('stateDelta');

      const sseRes = await fetch(`${server.url}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'lookupApp',
          userId: 'u1',
          sessionId: 'nonexistent-session',
          newMessage: {role: 'user', parts: [{text: 'hi'}]},
          stateDelta: {__adk_internal_secret: 'x'},
        }),
      });
      expect(sseRes.status).toBe(400);
      expect(sseRes.headers.get('content-type')).toContain('application/json');
      const sseBody = (await sseRes.json()) as {error: string};
      expect(sseBody.error).toContain('stateDelta');
      expect(fakeLlm.calls).toBe(0);

      const getSessionSpy = vi.spyOn(sessionService, 'getSession');
      try {
        const patchRes = await fetch(
          `${server.url}/apps/lookupApp/users/u1/sessions/nonexistent-session`,
          {
            method: 'PATCH',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({
              stateDelta: {'user:__adk_internal_poison': 'pwn'},
            }),
          },
        );
        expect(patchRes.status).toBe(400);
        expect(patchRes.headers.get('content-type')).toContain(
          'application/json',
        );
        const patchBody = (await patchRes.json()) as {error: string};
        expect(patchBody.error).toContain('stateDelta');
        expect(getSessionSpy).not.toHaveBeenCalled();
      } finally {
        getSessionSpy.mockRestore();
      }
    });

    it('preserves app: and user: state while filtering internal and prototype keys in POST .../add_session', async () => {
      const tempDir = makeTempDir();
      const sessionService = await create();
      const evalSetsManager = new LocalEvalSetsManager(tempDir);
      await evalSetsManager.createEvalSet('evalApp', 'setOne');

      const agent = new LlmAgent({
        name: 'evalAgent',
        model: new RecordingFakeLlm(),
        instruction: 'Topic is {topic}.',
      });
      const server = new AdkApiServer({
        agentsDir: tempDir,
        agentLoader: new MapAgentLoader(new Map([['evalApp', agent]])),
        sessionService,
        evalSetsManager,
        enableDevRoutes: true,
      });
      servers.push(server);
      await server.start();

      const session = await sessionService.createSession({
        appName: 'evalApp',
        userId: 'user1',
        sessionId: 'sess-add',
        state: {
          topic: 'billing',
          'app:tenantSecret': 'prod-app-secret',
          'user:pref': 'dark',
          constructor: 'ctorVal',
          prototype: 'protoVal',
          'app:__proto__': 'protoAppVal',
          'user:constructor': 'ctorUserVal',
        },
      });
      await sessionService.appendEvent({
        session,
        event: createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'Help'}]},
          actions: {
            stateDelta: {
              __adk_internal_ctrl: 'internal-secret',
              'app:__adk_internal_flag': 'internal-app',
              'user:__adk_internal_flag': 'internal-user',
              'temp:__adk_internal_flag': 'internal-temp',
              'temp:ephemeral': 'temp-val',
            },
            artifactDelta: {},
            requestedAuthConfigs: {},
            requestedToolConfirmations: {},
          },
        }),
      });

      const addRes = await fetch(
        `${server.url}/apps/evalApp/eval_sets/setOne/add_session`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            evalId: 'caseAdded',
            sessionId: 'sess-add',
            userId: 'user1',
          }),
        },
      );
      expect(addRes.status).toBe(200);

      const savedCase = await evalSetsManager.getEvalCase(
        'evalApp',
        'setOne',
        'caseAdded',
      );
      expect(savedCase?.sessionInput?.state).toEqual({
        topic: 'billing',
        'app:tenantSecret': 'prod-app-secret',
        'user:pref': 'dark',
      });
    });

    it('isolates POST .../run_eval from production session state and user artifacts', async () => {
      const tempDir = makeTempDir();
      const sessionService = await create();
      const artifactService = new InMemoryArtifactService();

      const prodSession = await sessionService.createSession({
        appName: 'isolatedApp',
        userId: 'evalUser',
        sessionId: 'prod-sess',
        state: {
          'app:prodFlag': 'prod-only',
          'user:prodSecret': 'user-secret',
        },
      });
      await artifactService.saveArtifact({
        appName: 'isolatedApp',
        userId: 'evalUser',
        sessionId: prodSession.id,
        filename: 'user:prod-secret.txt',
        artifact: {text: 'top-secret-artifact'},
      });

      let observedEvalApp: unknown;
      let observedEvalUser: unknown;
      let observedSessionKey: unknown;
      let observedProdFlag: unknown;
      let observedProdSecret: unknown;
      let observedArtifacts: string[] = [];

      class EvalIsolationAgent extends BaseAgent {
        constructor() {
          super({name: 'isolatedAgent'});
        }

        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          observedEvalApp = ctx.session.state['app:evalApp'];
          observedEvalUser = ctx.session.state['user:evalUser'];
          observedSessionKey = ctx.session.state['sessionKey'];
          observedProdFlag = ctx.session.state['app:prodFlag'];
          observedProdSecret = ctx.session.state['user:prodSecret'];
          observedArtifacts =
            (await ctx.artifactService?.listArtifactKeys()) ?? [];
          await ctx.artifactService?.saveArtifact({
            filename: 'user:eval-wrote.txt',
            artifact: {text: 'eval-artifact'},
          });

          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            content: {role: 'model', parts: [{text: 'isolated ok'}]},
            actions: {
              stateDelta: {
                'app:prodFlag': 'mutated-by-eval',
                'user:prodSecret': 'mutated-by-eval',
              },
              artifactDelta: {},
              requestedAuthConfigs: {},
              requestedToolConfirmations: {},
            },
          });
        }

        protected override async *runLiveImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield* this.runAsyncImpl(ctx);
        }
      }

      const evalSetsManager = new LocalEvalSetsManager(tempDir);
      await evalSetsManager.createEvalSet('isolatedApp', 'isoSet');
      await evalSetsManager.addEvalCase('isolatedApp', 'isoSet', {
        evalId: 'isoCase',
        conversation: [
          {
            invocationId: 'inv-1',
            userContent: {role: 'user', parts: [{text: 'check'}]},
            finalResponse: {role: 'model', parts: [{text: 'isolated ok'}]},
          },
        ],
        sessionInput: {
          appName: 'isolatedApp',
          userId: 'evalUser',
          state: {
            'app:evalApp': 'eval-app-val',
            'user:evalUser': 'eval-user-val',
            sessionKey: 'eval-sess-val',
          },
        },
      });

      const server = new AdkApiServer({
        agentsDir: tempDir,
        agentLoader: new MapAgentLoader(
          new Map([['isolatedApp', new EvalIsolationAgent()]]),
        ),
        sessionService,
        artifactService,
        evalSetsManager,
        enableDevRoutes: true,
      });
      servers.push(server);
      await server.start();

      const evalRes = await fetch(
        `${server.url}/apps/isolatedApp/eval_sets/isoSet/run_eval`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            evalMetrics: [
              {metric_name: 'response_match_score', threshold: 1.0},
            ],
          }),
        },
      );
      expect(evalRes.status).toBe(200);
      const evalBody = (await evalRes.json()) as Array<{
        evalId: string;
        finalEvalStatus: EvalStatus;
      }>;
      expect(evalBody).toEqual([
        expect.objectContaining({
          evalId: 'isoCase',
          finalEvalStatus: EvalStatus.PASSED,
        }),
      ]);

      // Eval case saw its own scoped initial state, not production state or artifacts.
      expect(observedEvalApp).toBe('eval-app-val');
      expect(observedEvalUser).toBe('eval-user-val');
      expect(observedSessionKey).toBe('eval-sess-val');
      expect(observedProdFlag).toBeUndefined();
      expect(observedProdSecret).toBeUndefined();
      expect(observedArtifacts).not.toContain('user:prod-secret.txt');

      // Production session state and artifacts remain completely untouched.
      const reloadedProd = await sessionService.getSession({
        appName: 'isolatedApp',
        userId: 'evalUser',
        sessionId: 'prod-sess',
      });
      expect(reloadedProd?.state['app:prodFlag']).toBe('prod-only');
      expect(reloadedProd?.state['user:prodSecret']).toBe('user-secret');
      expect(reloadedProd?.state['app:evalApp']).toBeUndefined();

      const prodArtifacts = await artifactService.listArtifactKeys({
        appName: 'isolatedApp',
        userId: 'evalUser',
        sessionId: prodSession.id,
      });
      expect(prodArtifacts).toEqual(['user:prod-secret.txt']);
    });

    it('preserves mid-run InputValidationError handling and partial events across run endpoints', async () => {
      const sessionService = await create();
      const server = await startTestServer({
        sessionService,
        agents: new Map([['errApp', new MidRunValidationErrorAgent()]]),
      });

      await sessionService.createSession({
        appName: 'errApp',
        userId: 'u1',
        sessionId: 'err-sess',
      });

      const runRes = await fetch(`${server.url}/run`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'errApp',
          userId: 'u1',
          sessionId: 'err-sess',
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      });
      expect(runRes.status).toBe(500);
      const runJson = (await runRes.json()) as {
        error: string;
        events: Event[];
      };
      expect(runJson.error).toContain('mid-run validation failed');
      expect(runJson.events).toHaveLength(1);
      expect(runJson.events[0]?.content?.parts?.[0]?.text).toBe(
        'partial-before-error',
      );

      const reRes = await fetch(`${server.url}/api/reasoning_engine`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          class_method: 'query',
          input: {
            appName: 'errApp',
            userId: 'u1',
            sessionId: 'err-sess',
            message: 'go',
          },
        }),
      });
      expect(reRes.status).toBe(500);
      const reJson = (await reRes.json()) as {
        error: string;
        output: Event[];
      };
      expect(reJson.error).toContain('mid-run validation failed');
      expect(reJson.output).toHaveLength(1);
      expect(reJson.output[0]?.content?.parts?.[0]?.text).toBe(
        'partial-before-error',
      );

      const sseRes = await fetch(`${server.url}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'errApp',
          userId: 'u1',
          sessionId: 'err-sess',
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const sseText = await sseRes.text();
      expect(sseText).toContain('partial-before-error');
      expect(sseText).toContain('"error":"mid-run validation failed"');

      const streamReRes = await fetch(
        `${server.url}/api/stream_reasoning_engine`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            class_method: 'stream_query',
            input: {
              appName: 'errApp',
              userId: 'u1',
              sessionId: 'err-sess',
              message: 'go',
            },
          }),
        },
      );
      expect(streamReRes.status).toBe(200);
      const ndjsonLines = (await streamReRes.text())
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(ndjsonLines).toHaveLength(2);
      expect(JSON.stringify(ndjsonLines[0])).toContain('partial-before-error');
      expect(String(ndjsonLines[1]?.['error'])).toContain(
        'mid-run validation failed',
      );
    });
  });
});
