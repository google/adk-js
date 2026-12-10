/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AgentCard, SecurityScheme, type Task, TaskState} from '@a2a-js/sdk';
import {
  DefaultRequestHandler,
  InMemoryTaskStore,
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

/** An interface of a mocked card, for the given A2A protocol version. */
function mockInterface(protocolVersion: string) {
  return {
    url: 'http://localhost:8000/jsonrpc',
    protocolBinding: 'JSONRPC',
    protocolVersion,
    tenant: '',
  };
}

vi.mock('../../src/a2a/agent_card.js', () => ({
  getA2AAgentCard: vi.fn().mockResolvedValue({
    name: 'mocked_card',
    supportedInterfaces: [mockInterface('1.0'), mockInterface('0.3')],
  }),
  resolveAgentCard: vi.fn().mockResolvedValue({
    name: 'resolved_card',
    supportedInterfaces: [mockInterface('1.0'), mockInterface('0.3')],
  }),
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

    // A2A v1.0 first, then v0.3 on the same URLs so the compatibility layer
    // answers v0.3 clients.
    expect(getA2AAgentCard).toHaveBeenCalledWith(
      agent,
      [
        {
          url: 'http://localhost:8000/jsonrpc',
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
          tenant: '',
        },
        {
          url: 'http://localhost:8000/rest',
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '1.0',
          tenant: '',
        },
        {
          url: 'http://localhost:8000/jsonrpc',
          protocolBinding: 'JSONRPC',
          protocolVersion: '0.3',
          tenant: '',
        },
        {
          url: 'http://localhost:8000/rest',
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '0.3',
          tenant: '',
        },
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

    expect(agentCardHandler).toHaveBeenCalledWith({
      agentCardProvider: expect.any(Object),
      legacyCompat: {enabled: true},
    });
    expect(restHandler).toHaveBeenCalledWith({
      requestHandler: expect.any(Object),
      userBuilder: 'noAuthentication',
      legacyCompat: {enabled: true},
    });
    expect(jsonRpcHandler).toHaveBeenCalledWith({
      requestHandler: expect.any(Object),
      userBuilder: 'noAuthentication',
      legacyCompat: {enabled: true},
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
        {
          url: 'https://custom-host:9000api/v1/jsonrpc',
          protocolBinding: 'JSONRPC',
          protocolVersion: '1.0',
          tenant: '',
        },
        {
          url: 'https://custom-host:9000api/v1/rest',
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '1.0',
          tenant: '',
        },
        {
          url: 'https://custom-host:9000api/v1/jsonrpc',
          protocolBinding: 'JSONRPC',
          protocolVersion: '0.3',
          tenant: '',
        },
        {
          url: 'https://custom-host:9000api/v1/rest',
          protocolBinding: 'HTTP+JSON',
          protocolVersion: '0.3',
          tenant: '',
        },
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
          {
            url: `${expectedBase}/jsonrpc`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: `${expectedBase}/rest`,
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: `${expectedBase}/jsonrpc`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '0.3',
            tenant: '',
          },
          {
            url: `${expectedBase}/rest`,
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '0.3',
            tenant: '',
          },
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

  it('turns the v0.3 compatibility layer off for a card that declares only v1.0', async () => {
    vi.mocked(resolveAgentCard).mockResolvedValueOnce({
      name: 'v1_only_card',
      supportedInterfaces: [mockInterface('1.0')],
    } as unknown as AgentCard);

    await toA2a(agent, {
      agentCard: 'path/to/card.json',
      allowUnauthenticated: true,
    });

    // With it on, the card endpoint would answer a request without an
    // A2A-Version header with an error: the card has no v0.3 interface to
    // build a v0.3 card from.
    const legacyCompat = {enabled: false};
    expect(agentCardHandler).toHaveBeenCalledWith(
      expect.objectContaining({legacyCompat}),
    );
    expect(restHandler).toHaveBeenCalledWith(
      expect.objectContaining({legacyCompat}),
    );
    expect(jsonRpcHandler).toHaveBeenCalledWith(
      expect.objectContaining({legacyCompat}),
    );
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
        legacyCompat: {enabled: true},
      });
      expect(jsonRpcHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: 'noAuthentication',
        legacyCompat: {enabled: true},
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
        legacyCompat: {enabled: true},
      });
      expect(jsonRpcHandler).toHaveBeenCalledWith({
        requestHandler: expect.any(Object),
        userBuilder: authenticator,
        legacyCompat: {enabled: true},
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
          {
            url: 'http://localhost:8000/jsonrpc',
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/jsonrpc',
            protocolBinding: 'JSONRPC',
            protocolVersion: '0.3',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '0.3',
            tenant: '',
          },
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
              protocolBinding: 'JSONRPC',
              protocolVersion: '1.0',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/analysis-agent/rest',
              protocolBinding: 'HTTP+JSON',
              protocolVersion: '1.0',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/analysis-agent/jsonrpc',
              protocolBinding: 'JSONRPC',
              protocolVersion: '0.3',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/analysis-agent/rest',
              protocolBinding: 'HTTP+JSON',
              protocolVersion: '0.3',
              tenant: '',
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
            {
              url: 'http://localhost:8000/jsonrpc',
              protocolBinding: 'JSONRPC',
              protocolVersion: '1.0',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/rest',
              protocolBinding: 'HTTP+JSON',
              protocolVersion: '1.0',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/jsonrpc',
              protocolBinding: 'JSONRPC',
              protocolVersion: '0.3',
              tenant: '',
            },
            {
              url: 'http://localhost:8000/rest',
              protocolBinding: 'HTTP+JSON',
              protocolVersion: '0.3',
              tenant: '',
            },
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
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/team/agent/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/team/agent/jsonrpc',
            protocolBinding: 'JSONRPC',
            protocolVersion: '0.3',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/team/agent/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '0.3',
            tenant: '',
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
          {
            url: `${expectedBase}/jsonrpc`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: `${expectedBase}/rest`,
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: `${expectedBase}/jsonrpc`,
            protocolBinding: 'JSONRPC',
            protocolVersion: '0.3',
            tenant: '',
          },
          {
            url: `${expectedBase}/rest`,
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '0.3',
            tenant: '',
          },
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
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {keepBusAliveStates: []},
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
        undefined,
        undefined,
        {keepBusAliveStates: []},
      );
    });

    it('forwards securitySchemes and defaultSkillSecurity to getA2AAgentCard', async () => {
      const securitySchemes: Record<string, SecurityScheme> = {
        api: {
          scheme: {
            $case: 'apiKeySecurityScheme',
            value: {description: '', location: 'header', name: 'X-Api-Key'},
          },
        },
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
          {
            url: 'http://localhost:8000/jsonrpc',
            protocolBinding: 'JSONRPC',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '1.0',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/jsonrpc',
            protocolBinding: 'JSONRPC',
            protocolVersion: '0.3',
            tenant: '',
          },
          {
            url: 'http://localhost:8000/rest',
            protocolBinding: 'HTTP+JSON',
            protocolVersion: '0.3',
            tenant: '',
          },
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
        id,
        contextId: `ctx-${id}`,
        artifacts: [],
        history: [],
        metadata: undefined,
        status: {
          state:
            state === 'working'
              ? TaskState.TASK_STATE_WORKING
              : TaskState.TASK_STATE_SUBMITTED,
          message: undefined,
          timestamp: undefined,
        },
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
          list: async () => {
            const tasks = Array.from(backingMap.values());
            return {
              tasks,
              nextPageToken: '',
              pageSize: 50,
              totalSize: tasks.length,
            };
          },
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
      const aliceCtx = new ServerCallContext({user: aliceUser});
      const bobCtx = new ServerCallContext({user: bobUser});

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
      const aliceCtx = new ServerCallContext({user: aliceUser});
      const bobCtx = new ServerCallContext({user: bobUser});
      const serviceCtx = new ServerCallContext({user: serviceUser});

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
      const unauthCtx = new ServerCallContext({
        user: {
          isAuthenticated: false,
          userName: '',
        },
      });
      const task = createFakeTask('task-unauth', 'submitted');

      await taskStore.save(task, unauthCtx);

      await expect(taskStore.load('task-unauth', unauthCtx)).resolves.toEqual(
        task,
      );
      await expect(
        taskStore.load(
          'task-unauth',
          undefined as unknown as ServerCallContext,
        ),
      ).resolves.toEqual(task);
    });

    it('enforces ownership for custom authenticated UserBuilders without a caller-kind marker', async () => {
      const {taskStore} = await buildWrappedDefaultTaskStore();
      const customAliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'custom-alice',
        },
      });
      const customBobCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'custom-bob',
        },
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
      const aliceCtx = new ServerCallContext({user: aliceUser});
      const serviceCtx = new ServerCallContext({user: serviceUser});
      const unauthCtx = new ServerCallContext({
        user: {
          isAuthenticated: false,
          userName: '',
        },
      });

      await taskStore.save(createFakeTask('task-alice', 'submitted'), aliceCtx);
      await taskStore.save(createFakeTask('task-svc', 'submitted'), serviceCtx);

      await expect(
        taskStore.load('task-alice', unauthCtx),
      ).resolves.toBeUndefined();
      await expect(
        taskStore.load('task-alice', undefined as unknown as ServerCallContext),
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
      const aliceCtx = new ServerCallContext({user: aliceUser});
      const serviceCtx = new ServerCallContext({user: serviceUser});
      const unauthCtx = new ServerCallContext({
        user: {
          isAuthenticated: false,
          userName: '',
        },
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
        const aliceCtx = new ServerCallContext({
          user: {
            isAuthenticated: true,
            userName: 'alice',
          },
        });
        const badUserCtx = new ServerCallContext({
          user: {
            isAuthenticated: true,
            userName,
          },
        });
        const unauthTask = createFakeTask('task-unowned', 'submitted');
        await taskStore.save(
          unauthTask,
          undefined as unknown as ServerCallContext,
        );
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

      const aliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'alice',
        },
      });
      const bobCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'bob',
        },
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

      const paddedAliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: '  alice  ',
        },
      });
      const trimmedAliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'alice',
        },
      });
      const bobCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'bob',
        },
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

      const aliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'alice',
        },
      });
      const bobCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'bob',
        },
      });
      const unauthCtx = new ServerCallContext({
        user: {
          isAuthenticated: false,
          userName: '',
        },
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

      const aliceCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'alice',
        },
      });
      const bobCtx = new ServerCallContext({
        user: {
          isAuthenticated: true,
          userName: 'bob',
        },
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

    it('isolates task listings per owner without leaking totalSize', async () => {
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
      const aliceCtx = new ServerCallContext({user: aliceUser});
      const bobCtx = new ServerCallContext({user: bobUser});
      const serviceCtx = new ServerCallContext({user: serviceUser});
      const unauthCtx = new ServerCallContext({
        user: {isAuthenticated: false, userName: ''},
      });

      const aliceTask = createFakeTask('task-alice', 'submitted');
      const bobTask = createFakeTask('task-bob', 'submitted');
      const unauthTask = createFakeTask('task-unauth', 'submitted');
      await taskStore.save(aliceTask, aliceCtx);
      await taskStore.save(bobTask, bobCtx);
      await taskStore.save(unauthTask, unauthCtx);

      const listParams = {
        tenant: '',
        contextId: '',
        status: TaskState.TASK_STATE_UNSPECIFIED,
        pageToken: '',
        statusTimestampAfter: undefined,
      };

      const aliceList = await taskStore.list(listParams, aliceCtx);
      expect(aliceList.tasks.map((t) => t.id)).toEqual(['task-alice']);
      expect(aliceList.totalSize).toBe(1);

      const bobList = await taskStore.list(listParams, bobCtx);
      expect(bobList.tasks.map((t) => t.id)).toEqual(['task-bob']);
      expect(bobList.totalSize).toBe(1);

      const unauthList = await taskStore.list(listParams, unauthCtx);
      expect(unauthList.tasks.map((t) => t.id)).toEqual(['task-unauth']);
      expect(unauthList.totalSize).toBe(1);

      const serviceList = await taskStore.list(listParams, serviceCtx);
      expect(serviceList.tasks.map((t) => t.id)).toEqual([
        'task-alice',
        'task-bob',
        'task-unauth',
      ]);
      expect(serviceList.totalSize).toBe(3);
    });
  });
});
