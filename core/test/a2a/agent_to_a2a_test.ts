/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentCard,
  type PushNotificationConfig,
  SecurityScheme,
  type Task,
} from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryPushNotificationStore,
  InMemoryTaskStore,
  type PushNotificationSender,
  PushNotificationStore,
  ServerCallContext,
  TaskStore,
} from '@a2a-js/sdk/server';
import {
  agentCardHandler,
  jsonRpcHandler,
  restHandler,
} from '@a2a-js/sdk/server/express';
import express from 'express';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {
  getA2AAgentCard,
  resolveAgentCard,
  SkillSecurity,
} from '../../src/a2a/agent_card.js';
import {A2AAgentExecutor} from '../../src/a2a/agent_executor.js';
import {A2aUserBuilder, toA2a} from '../../src/a2a/agent_to_a2a.js';
import {BaseAgent} from '../../src/agents/base_agent.js';
import {InvocationContext} from '../../src/agents/invocation_context.js';
import {InMemoryArtifactService} from '../../src/artifacts/in_memory_artifact_service.js';
import {InMemoryCredentialService} from '../../src/auth/credential_service/in_memory_credential_service.js';
import {toA2aUserBuilder} from '../../src/auth/server_auth.js';
import {Event} from '../../src/events/event.js';
import {InMemoryMemoryService} from '../../src/memory/in_memory_memory_service.js';
import {Runner} from '../../src/runner/runner.js';
import {BaseSessionService} from '../../src/sessions/base_session_service.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {logger} from '../../src/utils/logger.js';
import {START} from '../../src/workflow/base_node.js';
import {node} from '../../src/workflow/node.js';
import {Workflow} from '../../src/workflow/workflow.js';

class TestAgent extends BaseAgent {
  constructor() {
    super({name: 'test-agent'});
  }
  protected async *runAsyncImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

const lookupMock = vi.hoisted(() =>
  vi.fn<
    (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
  >(),
);

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

const mockApp = {
  use: vi.fn(),
};

interface MockExpress {
  (): typeof mockApp;
  urlencoded: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
}

vi.mock('express', () => {
  const expressMock = vi.fn(() => mockApp) as unknown as MockExpress;
  expressMock.urlencoded = vi.fn(() => 'urlencoded_middleware');
  expressMock.json = vi.fn(() => 'json_middleware');
  return {
    default: expressMock,
    urlencoded: expressMock.urlencoded,
    json: expressMock.json,
  };
});

vi.mock('@a2a-js/sdk/server/express', () => ({
  agentCardHandler: vi.fn(() => 'agentCardHandler'),
  restHandler: vi.fn(() => 'restHandler'),
  jsonRpcHandler: vi.fn(() => 'jsonRpcHandler'),
  UserBuilder: {noAuthentication: 'noAuthentication'},
}));

vi.mock('@a2a-js/sdk/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@a2a-js/sdk/server')>();
  return {
    ...actual,
    DefaultRequestHandler: vi.fn().mockImplementation(function () {
      return {};
    }),
    InMemoryTaskStore: vi.fn().mockImplementation(function () {
      return {};
    }),
  };
});

vi.mock('../../src/a2a/agent_executor.js', () => ({
  A2AAgentExecutor: vi.fn().mockImplementation(function () {
    return {};
  }),
}));

vi.mock('../../src/a2a/agent_card.js', () => ({
  getA2AAgentCard: vi.fn().mockResolvedValue({name: 'mocked_card'}),
  resolveAgentCard: vi.fn().mockResolvedValue({name: 'resolved_card'}),
}));

// toA2a forwards these to getA2AAgentCard even when neither was configured.
const NO_CARD_SECURITY = {
  securitySchemes: undefined,
  defaultSkillSecurity: undefined,
};

describe('toA2a', () => {
  let agent: TestAgent;

  beforeEach(() => {
    vi.clearAllMocks();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
    agent = new TestAgent();
  });

  it('creates an express app with JSON-only body parsing and handlers', async () => {
    const app = await toA2a(agent, {allowUnauthenticated: true});

    expect(express).toHaveBeenCalled();
    const expressMock = express as unknown as MockExpress;
    // `application/x-www-form-urlencoded` is CORS-safelisted, so parsing it
    // would make these endpoints reachable by a cross-origin form POST that
    // never triggers a preflight.
    expect(expressMock.urlencoded).not.toHaveBeenCalled();

    expect(expressMock.json).toHaveBeenCalledWith({limit: '50mb'});
    expect(app.use).toHaveBeenCalledWith('json_middleware');

    expect(getA2AAgentCard).toHaveBeenCalledWith(
      agent,
      [
        {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
        {url: 'http://localhost:8000/rest', transport: 'HTTP+JSON'},
      ],
      NO_CARD_SECURITY,
    );

    expect(A2AAgentExecutor).toHaveBeenCalledWith(
      expect.objectContaining({
        runner: expect.objectContaining({
          agent,
          appName: 'test-agent',
        }),
      }),
    );

    expect(DefaultRequestHandler).toHaveBeenCalled();

    expect(agentCardHandler).toHaveBeenCalled();
    expect(restHandler).toHaveBeenCalled();
    expect(jsonRpcHandler).toHaveBeenCalledWith({
      requestHandler: expect.any(Object),
      userBuilder: 'noAuthentication',
    });

    expect(app.use).toHaveBeenCalledWith(
      expect.stringContaining('agent-card.json'),
      'agentCardHandler',
    );
    expect(app.use).toHaveBeenCalledWith(
      '/rest',
      expect.any(Function),
      'restHandler',
    );
    expect(app.use).toHaveBeenCalledWith(
      '/jsonrpc',
      expect.any(Function),
      'jsonRpcHandler',
    );
  });

  it('should use custom options when provided', async () => {
    const customApp = {use: vi.fn()};
    const customRunner = {agent} as unknown as Runner;
    const customSessionService = {} as unknown as BaseSessionService;

    await toA2a(agent, {
      host: 'custom-host',
      port: 9000,
      protocol: 'https',
      basePath: 'api/v1',
      app: customApp as unknown as express.Application,
      runner: customRunner,
      sessionService: customSessionService,
      allowUnauthenticated: true,
    });

    expect(express).not.toHaveBeenCalled();
    expect(getA2AAgentCard).toHaveBeenCalledWith(
      agent,
      [
        {url: 'https://custom-host:9000api/v1/jsonrpc', transport: 'JSONRPC'},
        {url: 'https://custom-host:9000api/v1/rest', transport: 'HTTP+JSON'},
      ],
      NO_CARD_SECURITY,
    );

    expect(A2AAgentExecutor).toHaveBeenCalledWith(
      expect.objectContaining({
        runner: customRunner,
      }),
    );

    expect(customApp.use).toHaveBeenCalledWith(
      'api/v1/.well-known/agent-card.json',
      'agentCardHandler',
    );
    expect(customApp.use).toHaveBeenCalledWith(
      'api/v1/rest',
      expect.any(Function),
      'restHandler',
    );
    expect(customApp.use).toHaveBeenCalledWith(
      'api/v1/jsonrpc',
      expect.any(Function),
      'jsonRpcHandler',
    );
  });

  it.each([
    {
      label: 'https protocol with default host and port',
      options: {protocol: 'https'},
      expectedBase: 'https://localhost:8000',
    },
    {
      label: 'custom ws protocol with default host and port',
      options: {protocol: 'ws'},
      expectedBase: 'ws://localhost:8000',
    },
    {
      label: 'custom host, port, and https protocol',
      options: {host: 'example.com', port: 9000, protocol: 'https'},
      expectedBase: 'https://example.com:9000',
    },
    {
      label: 'custom api host, port 443, and https protocol',
      options: {host: 'api.example.com', port: 443, protocol: 'https'},
      expectedBase: 'https://api.example.com:443',
    },
  ])(
    'uses $label in the generated RPC URLs',
    async ({options, expectedBase}) => {
      await toA2a(agent, {...options, allowUnauthenticated: true});

      expect(getA2AAgentCard).toHaveBeenCalledWith(
        agent,
        [
          {url: `${expectedBase}/jsonrpc`, transport: 'JSONRPC'},
          {url: `${expectedBase}/rest`, transport: 'HTTP+JSON'},
        ],
        NO_CARD_SECURITY,
      );
    },
  );

  it('should resolve agentCard when provided as string', async () => {
    await toA2a(agent, {
      agentCard: 'path/to/card.json',
      allowUnauthenticated: true,
    });

    // Second argument is resolveAgentCardOptions, forwarded from
    // ToA2aOptions and undefined here since this call doesn't set it.
    expect(resolveAgentCard).toHaveBeenCalledWith(
      'path/to/card.json',
      undefined,
    );
    expect(getA2AAgentCard).not.toHaveBeenCalled();
  });

  it('should resolve agentCard when provided as object', async () => {
    const card = {name: 'provided_card'} as unknown as AgentCard;
    await toA2a(agent, {
      agentCard: card,
      allowUnauthenticated: true,
    });

    expect(resolveAgentCard).toHaveBeenCalledWith(card, undefined);
    expect(getA2AAgentCard).not.toHaveBeenCalled();
  });

  it('forwards resolveAgentCardOptions to resolveAgentCard when provided', async () => {
    await toA2a(agent, {
      agentCard: 'path/to/card.json',
      allowUnauthenticated: true,
      resolveAgentCardOptions: {allowCrossOriginRpc: true},
    });

    expect(resolveAgentCard).toHaveBeenCalledWith('path/to/card.json', {
      allowCrossOriginRpc: true,
    });
  });

  describe('authentication', () => {
    it('fails closed when no authentication is provided and access is not explicitly opened', async () => {
      await expect(toA2a(agent)).rejects.toThrow(/authenticat/i);

      // Nothing should be mounted when refusing to start.
      expect(restHandler).not.toHaveBeenCalled();
      expect(jsonRpcHandler).not.toHaveBeenCalled();
    });

    it('rejects allowUnauthenticated set to any non-true value', async () => {
      await expect(
        toA2a(agent, {
          allowUnauthenticated: false,
        }),
      ).rejects.toThrow(
        /refusing to mount the A2A server without authentication/i,
      );
    });

    it('warns and mounts with noAuthentication when allowUnauthenticated is true', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await toA2a(agent, {allowUnauthenticated: true});

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toMatch(/SECURITY WARNING/);
      expect(restHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: 'noAuthentication',
      });
      expect(jsonRpcHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: 'noAuthentication',
      });

      warnSpy.mockRestore();
    });

    it('wires the provided authenticator into both REST and JSON-RPC handlers', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const authenticator: A2aUserBuilder = vi.fn(async () => ({
        isAuthenticated: true,
        userName: 'alice',
      }));

      await toA2a(agent, {authentication: authenticator});

      // A provided authenticator is used verbatim and must not fall back to
      // noAuthentication, nor emit the insecure-mode warning.
      expect(restHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: authenticator,
      });
      expect(jsonRpcHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: authenticator,
      });
      expect(warnSpy).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });
  });

  describe('agent validation and workflow support', () => {
    it.each([
      {invalidAgent: undefined, typeName: 'undefined'},
      {invalidAgent: null, typeName: 'null'},
    ])(
      'throws TypeError when agent is $typeName',
      async ({invalidAgent, typeName}) => {
        await expect(
          toA2a(invalidAgent as unknown as BaseAgent, {
            allowUnauthenticated: true,
          }),
        ).rejects.toThrow(
          new TypeError(
            `toA2a requires a BaseAgent or Workflow, got ${typeName}.`,
          ),
        );
      },
    );

    it('throws TypeError when agent is not a BaseAgent or Workflow', async () => {
      await expect(
        toA2a('not an agent' as unknown as BaseAgent, {
          allowUnauthenticated: true,
        }),
      ).rejects.toThrow(/requires a BaseAgent or Workflow, got string/);
    });

    it('throws TypeError when agent is a bare FunctionNode', async () => {
      const fnNode = node(async (input: unknown) => `echo: ${String(input)}`, {
        name: 'echo_fn',
      });

      await expect(
        toA2a(fnNode as unknown as BaseAgent, {allowUnauthenticated: true}),
      ).rejects.toThrow(/requires a BaseAgent or Workflow, got FunctionNode/);
    });

    it('accepts a Workflow root', async () => {
      const workflow = new Workflow({
        name: 'pipe',
        edges: [[START, agent]],
      });

      const app = await toA2a(workflow, {allowUnauthenticated: true});

      expect(app).toBe(mockApp);
      expect(getA2AAgentCard).toHaveBeenCalledWith(
        workflow,
        [
          {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
          {url: 'http://localhost:8000/rest', transport: 'HTTP+JSON'},
        ],
        NO_CARD_SECURITY,
      );
    });
  });

  describe('rpcPath normalization, host/port edge cases, and runner services', () => {
    it.each(['analysis-agent', '/analysis-agent', '/analysis-agent/'])(
      'normalizes rpcPath %j to /analysis-agent',
      async (rpcPath) => {
        const customApp = {use: vi.fn()};

        await toA2a(agent, {
          rpcPath,
          app: customApp as unknown as express.Application,
          allowUnauthenticated: true,
        });

        expect(getA2AAgentCard).toHaveBeenCalledWith(
          agent,
          [
            {
              url: 'http://localhost:8000/analysis-agent/jsonrpc',
              transport: 'JSONRPC',
            },
            {
              url: 'http://localhost:8000/analysis-agent/rest',
              transport: 'HTTP+JSON',
            },
          ],
          NO_CARD_SECURITY,
        );
        expect(customApp.use).toHaveBeenCalledWith(
          '/analysis-agent/.well-known/agent-card.json',
          'agentCardHandler',
        );
        expect(customApp.use).toHaveBeenCalledWith(
          '/analysis-agent/rest',
          expect.any(Function),
          'restHandler',
        );
        expect(customApp.use).toHaveBeenCalledWith(
          '/analysis-agent/jsonrpc',
          expect.any(Function),
          'jsonRpcHandler',
        );
      },
    );

    it.each(['/', '//', '///'])(
      'collapses all-slash rpcPath %j to root mount',
      async (rpcPath) => {
        const customApp = {use: vi.fn()};

        await toA2a(agent, {
          rpcPath,
          app: customApp as unknown as express.Application,
          allowUnauthenticated: true,
        });

        expect(getA2AAgentCard).toHaveBeenCalledWith(
          agent,
          [
            {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
            {url: 'http://localhost:8000/rest', transport: 'HTTP+JSON'},
          ],
          NO_CARD_SECURITY,
        );
        expect(customApp.use).toHaveBeenCalledWith(
          '/.well-known/agent-card.json',
          'agentCardHandler',
        );
      },
    );

    it('preserves multi-segment rpcPath in the RPC URL and routes', async () => {
      const customApp = {use: vi.fn()};

      await toA2a(agent, {
        rpcPath: '/team/agent',
        app: customApp as unknown as express.Application,
        allowUnauthenticated: true,
      });

      expect(getA2AAgentCard).toHaveBeenCalledWith(
        agent,
        [
          {
            url: 'http://localhost:8000/team/agent/jsonrpc',
            transport: 'JSONRPC',
          },
          {
            url: 'http://localhost:8000/team/agent/rest',
            transport: 'HTTP+JSON',
          },
        ],
        NO_CARD_SECURITY,
      );
      expect(customApp.use).toHaveBeenCalledWith(
        '/team/agent/.well-known/agent-card.json',
        'agentCardHandler',
      );
    });

    it.each([
      {
        label: 'port 0',
        options: {port: 0},
        expectedBase: 'http://localhost:0',
      },
      {
        label: 'negative port',
        options: {port: -1},
        expectedBase: 'http://localhost:-1',
      },
      {
        label: 'port 65535',
        options: {port: 65535},
        expectedBase: 'http://localhost:65535',
      },
      {
        label: 'empty string host',
        options: {host: ''},
        expectedBase: 'http://:8000',
      },
      {
        label: 'hyphenated and dotted host',
        options: {host: 'test-host.example.com'},
        expectedBase: 'http://test-host.example.com:8000',
      },
      {
        label: 'IP address host',
        options: {host: '192.168.1.1'},
        expectedBase: 'http://192.168.1.1:8000',
      },
    ])('builds RPC URLs for $label', async ({options, expectedBase}) => {
      await toA2a(agent, {...options, allowUnauthenticated: true});

      expect(getA2AAgentCard).toHaveBeenCalledWith(
        agent,
        [
          {url: `${expectedBase}/jsonrpc`, transport: 'JSONRPC'},
          {url: `${expectedBase}/rest`, transport: 'HTTP+JSON'},
        ],
        NO_CARD_SECURITY,
      );
    });

    it('populates default InMemory services and uses the agent name as appName', async () => {
      await toA2a(agent, {allowUnauthenticated: true});

      const executorConfig = vi.mocked(A2AAgentExecutor).mock.calls[0]?.[0];
      const runnerConfig = executorConfig?.runner as {
        appName?: string;
        sessionService?: unknown;
        memoryService?: unknown;
        artifactService?: unknown;
        credentialService?: unknown;
      };
      expect(runnerConfig?.appName).toBe('test-agent');
      expect(runnerConfig?.sessionService).toBeInstanceOf(
        InMemorySessionService,
      );
      expect(runnerConfig?.memoryService).toBeInstanceOf(InMemoryMemoryService);
      expect(runnerConfig?.artifactService).toBeInstanceOf(
        InMemoryArtifactService,
      );
      expect(runnerConfig?.credentialService).toBeInstanceOf(
        InMemoryCredentialService,
      );
    });

    it('uses a custom taskStore without instantiating InMemoryTaskStore', async () => {
      const customTaskStore = {
        load: vi.fn(),
        save: vi.fn(),
      } as unknown as TaskStore;

      await toA2a(agent, {
        taskStore: customTaskStore,
        allowUnauthenticated: true,
      });

      expect(InMemoryTaskStore).not.toHaveBeenCalled();
      expect(DefaultRequestHandler).toHaveBeenCalledWith(
        expect.anything(),
        customTaskStore,
        expect.anything(),
      );
    });

    it('uses agentExecutorFactory and pushConfigStore when provided', async () => {
      const customExecutor = {} as unknown as A2AAgentExecutor;
      const agentExecutorFactory = vi.fn(() => customExecutor);
      const customPushStore = {
        save: vi.fn(),
        load: vi.fn(),
        delete: vi.fn(),
      } as unknown as PushNotificationStore;

      await toA2a(agent, {
        agentExecutorFactory,
        pushConfigStore: customPushStore,
        allowUnauthenticated: true,
      });

      expect(agentExecutorFactory).toHaveBeenCalledTimes(1);
      expect(A2AAgentExecutor).not.toHaveBeenCalled();
      expect(DefaultRequestHandler).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        customExecutor,
        undefined,
        customPushStore,
        undefined,
      );
    });

    it('forwards securitySchemes and defaultSkillSecurity to getA2AAgentCard', async () => {
      const securitySchemes: Record<string, SecurityScheme> = {
        api: {type: 'apiKey', in: 'header', name: 'X-Api-Key'},
      };
      const defaultSkillSecurity: SkillSecurity = [{api: []}];

      await toA2a(agent, {
        securitySchemes,
        defaultSkillSecurity,
        allowUnauthenticated: true,
      });

      expect(getA2AAgentCard).toHaveBeenCalledWith(
        agent,
        [
          {url: 'http://localhost:8000/jsonrpc', transport: 'JSONRPC'},
          {url: 'http://localhost:8000/rest', transport: 'HTTP+JSON'},
        ],
        {
          securitySchemes,
          defaultSkillSecurity,
        },
      );
    });

    it('logs a warning when both agentCard and a non-empty rpcPath are provided', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await toA2a(agent, {
          rpcPath: '/analysis-agent',
          agentCard: {name: 'provided_card'} as unknown as AgentCard,
          authentication: async () => ({
            isAuthenticated: true,
            userName: 'alice',
          }),
        });

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Both agentCard and rpcPath were provided'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('names basePath in the warning when agentCard and basePath are provided', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await toA2a(agent, {
          basePath: '/v1',
          agentCard: {name: 'provided_card'} as unknown as AgentCard,
          allowUnauthenticated: true,
        });

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'Both agentCard and basePath were provided; routes are mounted under "/v1"',
          ),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('does not warn about the mount path when an empty rpcPath overrides basePath', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        await toA2a(agent, {
          rpcPath: '/',
          basePath: '/v1',
          agentCard: {name: 'provided_card'} as unknown as AgentCard,
          allowUnauthenticated: true,
        });

        expect(warnSpy).not.toHaveBeenCalledWith(
          expect.stringContaining('Both agentCard and'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it.each([
      {
        label: 'securitySchemes',
        securityOptions: {
          securitySchemes: {
            api: {
              type: 'apiKey',
              in: 'header',
              name: 'X-Api-Key',
            } as SecurityScheme,
          },
        },
      },
      {
        label: 'defaultSkillSecurity',
        securityOptions: {
          defaultSkillSecurity: [{api: []}],
        },
      },
      {
        label: 'invalid defaultSkillSecurity',
        securityOptions: {
          defaultSkillSecurity: {invalid: 'shape'} as unknown as SkillSecurity,
        },
      },
    ])(
      'logs a warning and ignores $label when agentCard is provided',
      async ({securityOptions}) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          await toA2a(agent, {
            agentCard: {name: 'provided_card'} as unknown as AgentCard,
            ...securityOptions,
            authentication: async () => ({
              isAuthenticated: true,
              userName: 'alice',
            }),
          });

          expect(warnSpy).toHaveBeenCalledWith(
            expect.stringContaining(
              'Both agentCard and securitySchemes/defaultSkillSecurity were provided',
            ),
          );
          expect(getA2AAgentCard).not.toHaveBeenCalled();
        } finally {
          warnSpy.mockRestore();
        }
      },
    );

    it('propagates errors when resolving or building the agent card fails', async () => {
      vi.mocked(getA2AAgentCard).mockRejectedValueOnce(
        new Error('Build failed'),
      );

      await expect(toA2a(agent, {allowUnauthenticated: true})).rejects.toThrow(
        'Build failed',
      );
    });

    it('propagates errors when resolveAgentCard fails for an invalid agentCard', async () => {
      vi.mocked(resolveAgentCard).mockRejectedValueOnce(
        new Error('Failed to load agent card'),
      );

      await expect(
        toA2a(agent, {
          agentCard: '/invalid/agent-card.json',
          allowUnauthenticated: true,
        }),
      ).rejects.toThrow('Failed to load agent card');
      expect(getA2AAgentCard).not.toHaveBeenCalled();
    });
  });

  describe('default task store ownership isolation', () => {
    function createFakeTask(
      id: string,
      state: 'submitted' | 'working' = 'submitted',
    ): Task {
      return {
        kind: 'task',
        id,
        contextId: `ctx-${id}`,
        status: {state},
      };
    }

    async function buildWrappedDefaultTaskStore(): Promise<{
      taskStore: TaskStore;
      backingMap: Map<string, Task>;
    }> {
      const backingMap = new Map<string, Task>();
      vi.mocked(InMemoryTaskStore).mockImplementationOnce(function () {
        return {
          save: async (task: Task) => {
            backingMap.set(task.id, task);
          },
          load: async (taskId: string) => backingMap.get(taskId),
        } as unknown as InMemoryTaskStore;
      });

      await toA2a(agent, {
        authentication: toA2aUserBuilder(() => ({
          authenticated: true,
          kind: 'user',
          userId: 'alice',
        })),
      });

      const taskStore = vi.mocked(DefaultRequestHandler).mock.calls[0]?.[1];
      if (!taskStore) {
        throw new Error(
          'Expected DefaultRequestHandler to receive a TaskStore.',
        );
      }
      return {taskStore, backingMap};
    }

    it('isolates task reads and rejects cross-user overwrites for authenticated users', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const aliceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'alice',
      }))({} as express.Request);
      const bobUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'bob',
      }))({} as express.Request);
      const aliceCtx = new ServerCallContext(undefined, aliceUser);
      const bobCtx = new ServerCallContext(undefined, bobUser);

      const initialTask = createFakeTask('task-1', 'submitted');
      await taskStore.save(initialTask, aliceCtx);

      await expect(taskStore.load('task-1', aliceCtx)).resolves.toEqual(
        initialTask,
      );
      await expect(taskStore.load('task-1', bobCtx)).resolves.toBeUndefined();

      const bobOverwrite = createFakeTask('task-1', 'working');
      await expect(taskStore.save(bobOverwrite, bobCtx)).rejects.toThrow(
        /different user/i,
      );
      await expect(taskStore.load('task-1', aliceCtx)).resolves.toEqual(
        initialTask,
      );

      const aliceUpdate = createFakeTask('task-1', 'working');
      await taskStore.save(aliceUpdate, aliceCtx);
      await expect(taskStore.load('task-1', aliceCtx)).resolves.toEqual(
        aliceUpdate,
      );
    });

    it('bypasses ownership checks for service callers without changing recorded ownership', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const aliceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'alice',
      }))({} as express.Request);
      const bobUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'bob',
      }))({} as express.Request);
      const serviceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'service',
        userId: 'gateway-service',
      }))({} as express.Request);
      const aliceCtx = new ServerCallContext(undefined, aliceUser);
      const bobCtx = new ServerCallContext(undefined, bobUser);
      const serviceCtx = new ServerCallContext(undefined, serviceUser);

      const initialTask = createFakeTask('task-service', 'submitted');
      await taskStore.save(initialTask, aliceCtx);

      await expect(taskStore.load('task-service', serviceCtx)).resolves.toEqual(
        initialTask,
      );
      const serviceUpdated = createFakeTask('task-service', 'working');
      await taskStore.save(serviceUpdated, serviceCtx);

      await expect(taskStore.load('task-service', aliceCtx)).resolves.toEqual(
        serviceUpdated,
      );
      await expect(
        taskStore.load('task-service', bobCtx),
      ).resolves.toBeUndefined();
    });

    it('allows unauthenticated and missing contexts to access unauthenticated-created tasks', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const unauthCtx = new ServerCallContext(undefined, {
        isAuthenticated: false,
        userName: '',
      });
      const task = createFakeTask('task-unauth', 'submitted');

      await taskStore.save(task, unauthCtx);

      await expect(taskStore.load('task-unauth', unauthCtx)).resolves.toEqual(
        task,
      );
      await expect(taskStore.load('task-unauth', undefined)).resolves.toEqual(
        task,
      );
    });

    it('enforces ownership for custom authenticated UserBuilders without a caller-kind marker', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const customAliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'custom-alice',
      });
      const customBobCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'custom-bob',
      });
      const task = createFakeTask('task-custom', 'submitted');

      await taskStore.save(task, customAliceCtx);

      await expect(
        taskStore.load('task-custom', customAliceCtx),
      ).resolves.toEqual(task);
      await expect(
        taskStore.load('task-custom', customBobCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(createFakeTask('task-custom', 'working'), customBobCtx),
      ).rejects.toThrow(/different user/i);
    });

    it('denies unauthenticated callers access to tasks owned by users or services', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const aliceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'alice',
      }))({} as express.Request);
      const serviceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'service',
        userId: 'gateway-service',
      }))({} as express.Request);
      const aliceCtx = new ServerCallContext(undefined, aliceUser);
      const serviceCtx = new ServerCallContext(undefined, serviceUser);
      const unauthCtx = new ServerCallContext(undefined, {
        isAuthenticated: false,
        userName: '',
      });

      await taskStore.save(createFakeTask('task-alice', 'submitted'), aliceCtx);
      await taskStore.save(createFakeTask('task-svc', 'submitted'), serviceCtx);

      await expect(
        taskStore.load('task-alice', unauthCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.load('task-alice', undefined),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(createFakeTask('task-alice', 'working'), unauthCtx),
      ).rejects.toThrow(/unauthenticated/i);

      await expect(
        taskStore.load('task-svc', unauthCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(createFakeTask('task-svc', 'working'), unauthCtx),
      ).rejects.toThrow(/unauthenticated/i);
    });

    it('prevents end-users from loading or claiming service-owned or unauthenticated tasks', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const aliceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'user',
        userId: 'alice',
      }))({} as express.Request);
      const serviceUser = await toA2aUserBuilder(() => ({
        authenticated: true,
        kind: 'service',
        userId: 'gateway-service',
      }))({} as express.Request);
      const aliceCtx = new ServerCallContext(undefined, aliceUser);
      const serviceCtx = new ServerCallContext(undefined, serviceUser);
      const unauthCtx = new ServerCallContext(undefined, {
        isAuthenticated: false,
        userName: '',
      });

      const svcTask = createFakeTask('task-svc-owned', 'submitted');
      const unauthTask = createFakeTask('task-unauth-owned', 'submitted');
      await taskStore.save(svcTask, serviceCtx);
      await taskStore.save(unauthTask, unauthCtx);

      await expect(
        taskStore.load('task-svc-owned', aliceCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(createFakeTask('task-svc-owned', 'working'), aliceCtx),
      ).rejects.toThrow(/different user/i);
      await expect(
        taskStore.load('task-svc-owned', serviceCtx),
      ).resolves.toEqual(svcTask);

      await expect(
        taskStore.load('task-unauth-owned', aliceCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(
          createFakeTask('task-unauth-owned', 'working'),
          aliceCtx,
        ),
      ).rejects.toThrow(/different user/i);
      await expect(
        taskStore.load('task-unauth-owned', unauthCtx),
      ).resolves.toEqual(unauthTask);
    });

    it.each([
      {label: 'undefined userName', userName: undefined as unknown as string},
      {label: 'empty userName', userName: ''},
      {label: 'whitespace-only userName', userName: '   '},
    ])(
      'fails closed for authenticated custom UserBuilder with $label',
      async ({userName}) => {
        const {taskStore} = await buildWrappedDefaultTaskStore();
        const aliceCtx = new ServerCallContext(undefined, {
          isAuthenticated: true,
          userName: 'alice',
        });
        const badUserCtx = new ServerCallContext(undefined, {
          isAuthenticated: true,
          userName,
        });
        const unauthTask = createFakeTask('task-unowned', 'submitted');
        await taskStore.save(unauthTask, undefined);
        await taskStore.save(
          createFakeTask('task-owned', 'submitted'),
          aliceCtx,
        );

        await expect(
          taskStore.load('task-owned', badUserCtx),
        ).resolves.toBeUndefined();
        await expect(
          taskStore.load('task-unowned', badUserCtx),
        ).resolves.toBeUndefined();
        await expect(
          taskStore.save(createFakeTask('task-new', 'submitted'), badUserCtx),
        ).rejects.toThrow(/valid authenticated userName/i);
      },
    );

    it('rejects concurrent first-save races across users and rolls back failed first saves', async () => {
      const backingMap = new Map<string, Task>();
      let releaseFirstSave: () => void = () => {};
      const firstSaveGate = new Promise<void>((resolve) => {
        releaseFirstSave = resolve;
      });
      const delegateSave = vi
        .fn(async (task: Task) => {
          backingMap.set(task.id, task);
        })
        .mockImplementationOnce(async (task: Task) => {
          await firstSaveGate;
          backingMap.set(task.id, task);
        })
        .mockRejectedValueOnce(new Error('transient store failure'));

      vi.mocked(InMemoryTaskStore).mockImplementationOnce(function () {
        return {
          save: delegateSave,
          load: async (taskId: string) => backingMap.get(taskId),
        } as unknown as InMemoryTaskStore;
      });

      await toA2a(agent, {allowUnauthenticated: true});
      const taskStore = vi.mocked(DefaultRequestHandler).mock.calls[0]?.[1];
      if (!taskStore) {
        throw new Error(
          'Expected DefaultRequestHandler to receive a TaskStore.',
        );
      }

      const aliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'alice',
      });
      const bobCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'bob',
      });

      const firstSavePromise = taskStore.save(
        createFakeTask('task-race', 'submitted'),
        aliceCtx,
      );
      await expect(
        taskStore.save(createFakeTask('task-race', 'working'), bobCtx),
      ).rejects.toThrow(/different user/i);
      expect(delegateSave).toHaveBeenCalledTimes(1);

      releaseFirstSave();
      await firstSavePromise;
      await expect(
        taskStore.load('task-race', bobCtx),
      ).resolves.toBeUndefined();

      // Failed first save releases the claim so another caller can save later.
      await expect(
        taskStore.save(createFakeTask('task-fail', 'submitted'), aliceCtx),
      ).rejects.toThrow('transient store failure');
      const bobTask = createFakeTask('task-fail', 'submitted');
      await taskStore.save(bobTask, bobCtx);
      await expect(taskStore.load('task-fail', bobCtx)).resolves.toEqual(
        bobTask,
      );
    });

    it('trims authenticated userName and preserves ownership if a concurrent same-user save succeeds before the first fails', async () => {
      const backingMap = new Map<string, Task>();
      let rejectFirstSave: (err: Error) => void = () => {};
      const firstSaveGate = new Promise<void>((_resolve, reject) => {
        rejectFirstSave = reject;
      });
      const delegateSave = vi
        .fn(async (task: Task) => {
          backingMap.set(task.id, task);
        })
        .mockImplementationOnce(async () => {
          await firstSaveGate;
        });

      vi.mocked(InMemoryTaskStore).mockImplementationOnce(function () {
        return {
          save: delegateSave,
          load: async (taskId: string) => backingMap.get(taskId),
        } as unknown as InMemoryTaskStore;
      });

      await toA2a(agent, {allowUnauthenticated: true});
      const taskStore = vi.mocked(DefaultRequestHandler).mock.calls[0]?.[1];
      if (!taskStore) {
        throw new Error(
          'Expected DefaultRequestHandler to receive a TaskStore.',
        );
      }

      const paddedAliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: '  alice  ',
      });
      const trimmedAliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'alice',
      });
      const bobCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'bob',
      });

      const firstSave = taskStore.save(
        createFakeTask('task-concurrent-same', 'submitted'),
        paddedAliceCtx,
      );
      const secondTask = createFakeTask('task-concurrent-same', 'working');
      await taskStore.save(secondTask, trimmedAliceCtx);

      rejectFirstSave(new Error('first save failed late'));
      await expect(firstSave).rejects.toThrow('first save failed late');

      await expect(
        taskStore.load('task-concurrent-same', trimmedAliceCtx),
      ).resolves.toEqual(secondTask);
      await expect(
        taskStore.load('task-concurrent-same', bobCtx),
      ).resolves.toBeUndefined();
    });

    it('preserves ownership when the first concurrent same-owner save fails before the second succeeds', async () => {
      const backingMap = new Map<string, Task>();
      let rejectFirstSave: (err: Error) => void = () => {};
      let resolveSecondSave: () => void = () => {};
      const firstSaveGate = new Promise<void>((_resolve, reject) => {
        rejectFirstSave = reject;
      });
      const secondSaveGate = new Promise<void>((resolve) => {
        resolveSecondSave = resolve;
      });
      const delegateSave = vi
        .fn(async (task: Task) => {
          backingMap.set(task.id, task);
        })
        .mockImplementationOnce(async () => {
          await firstSaveGate;
        })
        .mockImplementationOnce(async (task: Task) => {
          await secondSaveGate;
          backingMap.set(task.id, task);
        });

      vi.mocked(InMemoryTaskStore).mockImplementationOnce(function () {
        return {
          save: delegateSave,
          load: async (taskId: string) => backingMap.get(taskId),
        } as unknown as InMemoryTaskStore;
      });

      await toA2a(agent, {allowUnauthenticated: true});
      const taskStore = vi.mocked(DefaultRequestHandler).mock.calls[0]?.[1];
      if (!taskStore) {
        throw new Error(
          'Expected DefaultRequestHandler to receive a TaskStore.',
        );
      }

      const aliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'alice',
      });
      const bobCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'bob',
      });
      const unauthCtx = new ServerCallContext(undefined, {
        isAuthenticated: false,
        userName: '',
      });

      const firstSave = taskStore.save(
        createFakeTask('task-fail-first', 'submitted'),
        aliceCtx,
      );
      const secondTask = createFakeTask('task-fail-first', 'working');
      const secondSave = taskStore.save(secondTask, aliceCtx);

      rejectFirstSave(new Error('first save failed early'));
      await expect(firstSave).rejects.toThrow('first save failed early');

      resolveSecondSave();
      await secondSave;

      await expect(
        taskStore.load('task-fail-first', aliceCtx),
      ).resolves.toEqual(secondTask);
      await expect(
        taskStore.load('task-fail-first', bobCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.load('task-fail-first', unauthCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.save(createFakeTask('task-fail-first', 'working'), bobCtx),
      ).rejects.toThrow(/different user/i);
    });

    it('releases ownership when all concurrent unsettled saves fail', async () => {
      const backingMap = new Map<string, Task>();
      let rejectFirstSave: (err: Error) => void = () => {};
      let rejectSecondSave: (err: Error) => void = () => {};
      const firstSaveGate = new Promise<void>((_resolve, reject) => {
        rejectFirstSave = reject;
      });
      const secondSaveGate = new Promise<void>((_resolve, reject) => {
        rejectSecondSave = reject;
      });
      const delegateSave = vi
        .fn(async (task: Task) => {
          backingMap.set(task.id, task);
        })
        .mockImplementationOnce(async () => {
          await firstSaveGate;
        })
        .mockImplementationOnce(async () => {
          await secondSaveGate;
        });

      vi.mocked(InMemoryTaskStore).mockImplementationOnce(function () {
        return {
          save: delegateSave,
          load: async (taskId: string) => backingMap.get(taskId),
        } as unknown as InMemoryTaskStore;
      });

      await toA2a(agent, {allowUnauthenticated: true});
      const taskStore = vi.mocked(DefaultRequestHandler).mock.calls[0]?.[1];
      if (!taskStore) {
        throw new Error(
          'Expected DefaultRequestHandler to receive a TaskStore.',
        );
      }

      const aliceCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'alice',
      });
      const bobCtx = new ServerCallContext(undefined, {
        isAuthenticated: true,
        userName: 'bob',
      });

      const firstSave = taskStore.save(
        createFakeTask('task-both-fail', 'submitted'),
        aliceCtx,
      );
      const secondSave = taskStore.save(
        createFakeTask('task-both-fail', 'working'),
        aliceCtx,
      );

      rejectFirstSave(new Error('first save failed'));
      await expect(firstSave).rejects.toThrow('first save failed');

      rejectSecondSave(new Error('second save failed'));
      await expect(secondSave).rejects.toThrow('second save failed');

      const bobTask = createFakeTask('task-both-fail', 'submitted');
      await taskStore.save(bobTask, bobCtx);
      await expect(taskStore.load('task-both-fail', bobCtx)).resolves.toEqual(
        bobTask,
      );
    });
  });

  describe('fileUriPolicy forwarding and validation', () => {
    it.each([null, 'allow', 123, {}])(
      'throws TypeError when fileUriPolicy is %j',
      async (invalidPolicy) => {
        await expect(
          toA2a(agent, {
            allowUnauthenticated: true,
            fileUriPolicy: invalidPolicy as unknown as () => boolean,
          }),
        ).rejects.toThrow(TypeError);
      },
    );

    it('forwards fileUriPolicy to the default A2AAgentExecutor', async () => {
      const policy = () => true;
      await toA2a(agent, {
        allowUnauthenticated: true,
        fileUriPolicy: policy,
      });

      expect(A2AAgentExecutor).toHaveBeenCalledWith(
        expect.objectContaining({
          fileUriPolicy: policy,
        }),
      );
    });

    it('logs a warning when both agentExecutorFactory and fileUriPolicy are provided', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const customExecutor = {} as unknown as A2AAgentExecutor;
        await toA2a(agent, {
          authentication: async () => ({
            isAuthenticated: true,
            userName: 'alice',
          }),
          agentExecutorFactory: () => customExecutor,
          fileUriPolicy: () => true,
        });

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(
            'Both agentExecutorFactory and fileUriPolicy were provided',
          ),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('push notification SSRF guard', () => {
    function buildTask(id = 'task-push-1'): Task {
      return {
        kind: 'task',
        id,
        contextId: 'ctx-push-1',
        status: {state: 'completed'},
      };
    }

    async function setupPushHandler(options: {
      cardCapabilities?: AgentCard['capabilities'];
      pushConfigStore?: PushNotificationStore;
      pushNotificationSender?: PushNotificationSender;
    }) {
      vi.mocked(getA2AAgentCard).mockResolvedValueOnce({
        name: 'push_card',
        capabilities: options.cardCapabilities,
      } as unknown as AgentCard);

      await toA2a(agent, {
        allowUnauthenticated: true,
        pushConfigStore: options.pushConfigStore,
        pushNotificationSender: options.pushNotificationSender,
      });

      const call = vi.mocked(DefaultRequestHandler).mock.calls[0];
      return {
        callLength: call?.length ?? 0,
        pushConfigStore: call?.[4],
        pushNotificationSender: call?.[5],
      };
    }

    it('does not attach a default push store or sender when pushNotifications is absent or false', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const absent = await setupPushHandler({cardCapabilities: {}});
        expect(absent.callLength).toBe(3);
        expect(absent.pushConfigStore).toBeUndefined();
        expect(absent.pushNotificationSender).toBeUndefined();

        vi.mocked(DefaultRequestHandler).mockClear();
        const disabled = await setupPushHandler({
          cardCapabilities: {pushNotifications: false},
        });
        expect(disabled.callLength).toBe(3);
        expect(disabled.pushConfigStore).toBeUndefined();
        expect(disabled.pushNotificationSender).toBeUndefined();

        vi.mocked(DefaultRequestHandler).mockClear();
        const storeOnly = {
          save: vi.fn(),
          load: vi.fn(),
          delete: vi.fn(),
        } as unknown as PushNotificationStore;
        const withStoreOnly = await setupPushHandler({
          cardCapabilities: {pushNotifications: false},
          pushConfigStore: storeOnly,
        });
        expect(withStoreOnly.pushConfigStore).toBe(storeOnly);
        expect(withStoreOnly.pushNotificationSender).toBeUndefined();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('attaches InMemoryPushNotificationStore and SSRF-checked sender when pushNotifications is true', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const defaultWired = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
        });
        expect(defaultWired.pushConfigStore).toBeInstanceOf(
          InMemoryPushNotificationStore,
        );
        expect(defaultWired.pushNotificationSender).toBeDefined();

        vi.mocked(DefaultRequestHandler).mockClear();
        const customStore = new InMemoryPushNotificationStore();
        const withCustomStore = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: customStore,
        });
        expect(withCustomStore.pushConfigStore).toBe(customStore);
        expect(withCustomStore.pushNotificationSender).toBeDefined();

        vi.mocked(DefaultRequestHandler).mockClear();
        const customSender: PushNotificationSender = {send: vi.fn()};
        const withCustomSender = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushNotificationSender: customSender,
        });
        expect(withCustomSender.pushConfigStore).toBeUndefined();
        expect(withCustomSender.pushNotificationSender).toBe(customSender);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it.each([
      {
        label: 'loopback IPv4',
        url: 'http://127.0.0.1:8080/hook',
      },
      {
        label: 'loopback hostname',
        url: 'http://localhost:8080/hook',
      },
      {
        label: 'cloud metadata IP',
        url: 'http://169.254.169.254/latest/meta-data/',
      },
      {
        label: 'cloud metadata hostname',
        url: 'http://metadata.google.internal/computeMetadata/v1/',
      },
      {
        label: 'private RFC1918 IP',
        url: 'https://10.0.0.5/webhook',
      },
      {
        label: 'non-HTTP scheme',
        url: 'file:///etc/passwd',
      },
      {
        label: 'embedded URL credentials',
        url: 'https://user:secret-token@webhook.example/hook?key=secret-query',
      },
    ])(
      'blocks $label push URL without calling fetch or rejecting',
      async ({url}) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
          const store = new InMemoryPushNotificationStore();
          await store.save('task-ssrf', {id: 'cfg-1', url});
          const {pushNotificationSender} = await setupPushHandler({
            cardCapabilities: {pushNotifications: true},
            pushConfigStore: store,
          });

          await expect(
            pushNotificationSender!.send(buildTask('task-ssrf')),
          ).resolves.toBeUndefined();
          await new Promise<void>((resolve) => setImmediate(resolve));

          expect(fetchSpy).not.toHaveBeenCalled();
          expect(unhandled).toEqual([]);
          const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(logged).not.toContain('secret-token');
          expect(logged).not.toContain('secret-query');
        } finally {
          process.off('unhandledRejection', onUnhandled);
          fetchSpy.mockRestore();
          warnSpy.mockRestore();
        }
      },
    );

    it('blocks hostname whose DNS resolves to a private IP without calling fetch', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      try {
        lookupMock.mockResolvedValue([{address: '10.1.2.3', family: 4}]);
        const store = new InMemoryPushNotificationStore();
        await store.save('task-dns-private', {
          id: 'cfg-1',
          url: 'https://rebind.example/hook',
        });
        const {pushNotificationSender} = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: store,
        });

        await expect(
          pushNotificationSender!.send(buildTask('task-dns-private')),
        ).resolves.toBeUndefined();

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Blocked or failed push notification'),
        );
      } finally {
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('sends push notification with redirect error and notification token for safe public URL', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, {status: 200}));
      try {
        lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
        const store = new InMemoryPushNotificationStore();
        const config: PushNotificationConfig = {
          id: 'cfg-public',
          url: 'https://webhook.example/notify?secret=hidden',
          token: 'notify-secret-token',
        };
        await store.save('task-public', config);
        const {pushNotificationSender} = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: store,
        });

        const task = buildTask('task-public');
        await expect(
          pushNotificationSender!.send(task),
        ).resolves.toBeUndefined();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://webhook.example/notify?secret=hidden',
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
            body: JSON.stringify(task),
            headers: {
              'Content-Type': 'application/json',
              'X-A2A-Notification-Token': 'notify-secret-token',
            },
          }),
        );
      } finally {
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it('never rejects when store.load fails, fetch rejects on redirect, or webhook returns non-2xx', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValueOnce(new TypeError('redirect error'))
        .mockResolvedValueOnce(new Response('bad gateway', {status: 502}));
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => unhandled.push(reason);
      process.on('unhandledRejection', onUnhandled);
      try {
        const failingStore: PushNotificationStore = {
          save: vi.fn(),
          delete: vi.fn(),
          load: vi
            .fn()
            .mockRejectedValueOnce(new Error('store down'))
            .mockResolvedValueOnce([
              {
                id: 'cfg-1',
                url: 'https://webhook.example/redirect?token=abc',
                token: 'secret-tok',
              },
            ])
            .mockResolvedValueOnce([
              {
                id: 'cfg-2',
                url: 'https://webhook.example/fail?token=xyz',
                token: 'secret-tok-2',
              },
            ]),
        };

        const {pushNotificationSender} = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: failingStore,
        });

        await expect(
          pushNotificationSender!.send(buildTask('task-store-fail')),
        ).resolves.toBeUndefined();
        await expect(
          pushNotificationSender!.send(buildTask('task-redirect-fail')),
        ).resolves.toBeUndefined();
        await expect(
          pushNotificationSender!.send(buildTask('task-http-502')),
        ).resolves.toBeUndefined();
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(unhandled).toEqual([]);
        const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
        expect(logged).not.toContain('secret-tok');
        expect(logged).not.toContain('token=abc');
        expect(logged).toContain('HTTP 502');
      } finally {
        process.off('unhandledRejection', onUnhandled);
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it.each(['true', 1])(
      'installs SafePushNotificationSender when capabilities.pushNotifications is truthy value %j',
      async (truthyFlag) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        try {
          const card = JSON.parse(
            JSON.stringify({
              name: 'push_truthy_card',
              capabilities: {pushNotifications: truthyFlag},
            }),
          ) as AgentCard;
          vi.mocked(getA2AAgentCard).mockResolvedValueOnce(card);

          await toA2a(agent, {allowUnauthenticated: true});

          const call = vi.mocked(DefaultRequestHandler).mock.calls[0];
          const pushConfigStore = call?.[4];
          const pushNotificationSender = call?.[5];
          expect(pushConfigStore).toBeInstanceOf(InMemoryPushNotificationStore);
          expect(pushNotificationSender).toBeDefined();
          if (!pushConfigStore || !pushNotificationSender) {
            throw new Error(
              'Expected DefaultRequestHandler to receive push store and sender.',
            );
          }

          await pushConfigStore.save('task-truthy', {
            id: 'cfg-1',
            url: 'http://127.0.0.1:8080/hook',
          });
          await expect(
            pushNotificationSender.send(buildTask('task-truthy')),
          ).resolves.toBeUndefined();
          expect(fetchSpy).not.toHaveBeenCalled();
        } finally {
          fetchSpy.mockRestore();
          warnSpy.mockRestore();
        }
      },
    );

    it('snapshots pushConfigs before queuing so store mutations do not affect an already queued batch', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      let resolveFirstFetchStarted: () => void = () => {};
      const firstFetchStarted = new Promise<void>((resolve) => {
        resolveFirstFetchStarted = resolve;
      });
      let releaseFirstFetch: () => void = () => {};
      const firstFetchGate = new Promise<void>((resolve) => {
        releaseFirstFetch = resolve;
      });

      let fetchCallCount = 0;
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => {
          fetchCallCount++;
          if (fetchCallCount === 1) {
            resolveFirstFetchStarted();
            await firstFetchGate;
          }
          return new Response(null, {status: 200});
        });

      const store = new InMemoryPushNotificationStore();
      let loadCount = 0;
      let resolveSecondLoad: () => void = () => {};
      const secondLoadDone = new Promise<void>((resolve) => {
        resolveSecondLoad = resolve;
      });
      const origLoad = store.load.bind(store);
      const loadSpy = vi
        .spyOn(store, 'load')
        .mockImplementation(async (taskId) => {
          const configs = await origLoad(taskId);
          loadCount++;
          if (loadCount === 2) {
            resolveSecondLoad();
          }
          return configs;
        });

      try {
        await store.save('task-snapshot', {
          id: 'cfg-1',
          url: 'https://93.184.216.34/one',
        });
        const {pushNotificationSender} = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: store,
        });
        if (!pushNotificationSender) {
          throw new Error('Expected pushNotificationSender to be defined.');
        }

        const send1 = pushNotificationSender.send(buildTask('task-snapshot'));
        await firstFetchStarted;

        const send2 = pushNotificationSender.send(buildTask('task-snapshot'));
        await secondLoadDone;
        await Promise.resolve();
        await Promise.resolve();

        // InMemoryPushNotificationStore.save mutates the array previously returned by load().
        await store.save('task-snapshot', {
          id: 'cfg-2',
          url: 'https://93.184.216.34/two',
        });

        releaseFirstFetch();
        await Promise.all([send1, send2]);

        expect(fetchSpy).toHaveBeenCalledTimes(2);
        expect(fetchSpy).toHaveBeenNthCalledWith(
          1,
          'https://93.184.216.34/one',
          expect.anything(),
        );
        expect(fetchSpy).toHaveBeenNthCalledWith(
          2,
          'https://93.184.216.34/one',
          expect.anything(),
        );
      } finally {
        loadSpy.mockRestore();
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });

    it.each([
      {label: 'CR/LF injection', token: 'secret-tok\r\nX-Injected: 1'},
      {label: 'LF', token: 'secret-tok\nline2'},
      {label: 'NUL byte', token: 'secret-tok\0end'},
      {label: 'DEL', token: 'secret-tok\x7fend'},
      {label: 'non-ByteString Unicode', token: 'secret-tok\u0100'},
      {label: 'non-string runtime value', token: 12345},
    ])(
      'blocks invalid pushConfig.token ($label) before calling fetch without leaking it',
      async ({token}) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockImplementation(async (_input, init) => {
            new Headers(init?.headers);
            return new Response(null, {status: 200});
          });
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on('unhandledRejection', onUnhandled);
        try {
          lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
          const store = new InMemoryPushNotificationStore();
          const config = JSON.parse(
            JSON.stringify({
              id: 'cfg-bad-token',
              url: 'https://webhook.example/hook',
              token,
            }),
          ) as PushNotificationConfig;
          await store.save('task-bad-token', config);
          const {pushNotificationSender} = await setupPushHandler({
            cardCapabilities: {pushNotifications: true},
            pushConfigStore: store,
          });
          if (!pushNotificationSender) {
            throw new Error('Expected pushNotificationSender to be defined.');
          }

          await expect(
            pushNotificationSender.send(buildTask('task-bad-token')),
          ).resolves.toBeUndefined();
          await new Promise<void>((resolve) => setImmediate(resolve));

          expect(fetchSpy).not.toHaveBeenCalled();
          expect(unhandled).toEqual([]);
          const logged = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
          expect(logged).toContain('invalid push notification token');
          expect(logged).not.toContain('secret-tok');
          expect(logged).not.toContain('X-Injected');
          expect(logged).not.toContain('12345');
        } finally {
          process.off('unhandledRejection', onUnhandled);
          fetchSpy.mockRestore();
          warnSpy.mockRestore();
        }
      },
    );

    it('sends POST without X-A2A-Notification-Token when token is empty string', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, {status: 200}));
      try {
        lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
        const store = new InMemoryPushNotificationStore();
        await store.save('task-empty-token', {
          id: 'cfg-empty-token',
          url: 'https://webhook.example/hook',
          token: '',
        });
        const {pushNotificationSender} = await setupPushHandler({
          cardCapabilities: {pushNotifications: true},
          pushConfigStore: store,
        });
        if (!pushNotificationSender) {
          throw new Error('Expected pushNotificationSender to be defined.');
        }

        const task = buildTask('task-empty-token');
        await expect(
          pushNotificationSender.send(task),
        ).resolves.toBeUndefined();

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy).toHaveBeenCalledWith(
          'https://webhook.example/hook',
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
            body: JSON.stringify(task),
            headers: {
              'Content-Type': 'application/json',
            },
          }),
        );
      } finally {
        fetchSpy.mockRestore();
        warnSpy.mockRestore();
      }
    });
  });
});
