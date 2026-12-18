/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  BaseTool,
  BaseToolset,
  createContextCacheConfig,
  createEvent,
  Event,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
} from '@google/adk';
import {describe, expect, it, vi} from 'vitest';

const TEST_USER_ID = 'test_user_id';
const TEST_MESSAGE = 'Hello, agent!';

class MockAgent extends BaseAgent {
  constructor(name = 'mock_agent') {
    super({name});
  }

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield createEvent({
      invocationId: context.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'Mock response'}]},
    });
  }

  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {}
}

describe('InMemoryRunner', () => {
  it('should initialize with required agent parameter', () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent});

    expect(runner.agent).toBe(agent);
    expect(runner.appName).toBe('InMemoryRunner');
  });

  it('should use custom appName when provided', () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent, appName: 'MyApp'});

    expect(runner.appName).toBe('MyApp');
  });

  it('should default appName to app.name when app is provided without appName, and prefer explicit appName when both are provided', () => {
    const agent = new MockAgent();
    const app = new App({name: 'AppFromInstance', rootAgent: agent});

    const defaultRunner = new InMemoryRunner({app});
    expect(defaultRunner.appName).toBe('AppFromInstance');

    const explicitRunner = new InMemoryRunner({
      app,
      appName: 'ExplicitOverride',
    });
    expect(explicitRunner.appName).toBe('ExplicitOverride');
  });

  it('should initialize with in-memory services', () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent});

    expect(runner.sessionService).toBeDefined();
    expect(runner.artifactService).toBeDefined();
    expect(runner.memoryService).toBeDefined();
  });

  it('should accept plugins', () => {
    const agent = new MockAgent();
    const plugin = new (class extends BasePlugin {
      constructor() {
        super('test_plugin');
      }
    })();

    const runner = new InMemoryRunner({agent, plugins: [plugin]});
    expect(runner.pluginManager).toBeDefined();
  });

  it('should default to empty plugins array', () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent});

    expect(runner.pluginManager).toBeDefined();
  });

  it('should run agent and yield events', async () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent});

    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: TEST_USER_ID,
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
    })) {
      events.push(event);
    }

    expect(events.length).toBeGreaterThan(0);
    const agentEvent = events.find((e) => e.author === 'mock_agent');
    expect(agentEvent).toBeDefined();
    expect(agentEvent?.content?.parts?.[0]?.text).toBe('Mock response');
  });

  it('should support multiple independent sessions', async () => {
    const agent = new MockAgent();
    const runner = new InMemoryRunner({agent});

    const session1 = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user_1',
    });
    const session2 = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: 'user_2',
    });

    expect(session1.id).not.toBe(session2.id);

    const events1: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user_1',
      sessionId: session1.id,
      newMessage: {role: 'user', parts: [{text: 'Hello from user 1'}]},
    })) {
      events1.push(event);
    }

    const events2: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'user_2',
      sessionId: session2.id,
      newMessage: {role: 'user', parts: [{text: 'Hello from user 2'}]},
    })) {
      events2.push(event);
    }

    expect(events1.length).toBeGreaterThan(0);
    expect(events2.length).toBeGreaterThan(0);
  });

  it('automatically closes stateful toolsets at the end of runAsync', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);

    class CustomToolset extends BaseToolset {
      constructor() {
        super([]);
      }
      async getTools(): Promise<BaseTool[]> {
        return [];
      }
      async close(): Promise<void> {
        await closeSpy();
      }
    }

    const toolset = new CustomToolset();
    const agent = new LlmAgent({
      name: 'llm_agent',
      tools: [toolset],
    });

    const runner = new InMemoryRunner({agent});

    const session = await runner.sessionService.createSession({
      appName: runner.appName,
      userId: TEST_USER_ID,
    });

    try {
      for await (const _ of runner.runAsync({
        userId: TEST_USER_ID,
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
      })) {
        // consume events
      }
    } catch (_e: unknown) {
      // Ignore any model-related errors because we only care that finally block closes the toolset!
    }

    expect(closeSpy).toHaveBeenCalled();
  });

  it('propagates contextCacheConfig from App or constructor option and prefers App', async () => {
    const capturedRequests: LlmRequest[] = [];

    class CapturingLlm extends BaseLlm {
      constructor() {
        super({model: 'gemini-flash-latest'});
      }

      override async *generateContentAsync(
        llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void, void> {
        capturedRequests.push(llmRequest);
        yield {
          content: {role: 'model', parts: [{text: 'cached reply'}]},
        };
      }

      override async connect(): Promise<BaseLlmConnection> {
        throw new Error('Live connection not used.');
      }
    }

    const directAgent = new LlmAgent({
      name: 'directCacheAgent',
      model: new CapturingLlm(),
    });
    const directRunner = new InMemoryRunner({
      agent: directAgent,
      contextCacheConfig: {ttlSeconds: 900, minTokens: 256},
    });
    expect(directRunner.contextCacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 900, minTokens: 256}),
    );

    const directSession = await directRunner.sessionService.createSession({
      appName: directRunner.appName,
      userId: TEST_USER_ID,
    });
    for await (const _ of directRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: directSession.id,
      newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
    })) {
      // consume events
    }
    expect(capturedRequests[0]?.cacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 900, minTokens: 256}),
    );

    const appAgent = new LlmAgent({
      name: 'appCacheAgent',
      model: new CapturingLlm(),
    });
    const app = new App({
      name: 'cachedInMemoryApp',
      rootAgent: appAgent,
      contextCacheConfig: {ttlSeconds: 3600, minTokens: 1024},
    });
    const appRunner = new InMemoryRunner({
      app,
      contextCacheConfig: {ttlSeconds: 60},
    });

    expect(appRunner.contextCacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 3600, minTokens: 1024}),
    );

    const appSession = await appRunner.sessionService.createSession({
      appName: appRunner.appName,
      userId: TEST_USER_ID,
    });
    for await (const _ of appRunner.runAsync({
      userId: TEST_USER_ID,
      sessionId: appSession.id,
      newMessage: {role: 'user', parts: [{text: TEST_MESSAGE}]},
    })) {
      // consume events
    }
    expect(capturedRequests[1]?.cacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 3600, minTokens: 1024}),
    );
  });

  it('closes reachable toolsets when disposed with await using', async () => {
    const closeSpy = vi.fn().mockResolvedValue(undefined);

    class DisposableToolset extends BaseToolset {
      constructor() {
        super([]);
      }
      override async getTools(): Promise<BaseTool[]> {
        return [];
      }
      override async close(): Promise<void> {
        await closeSpy();
      }
    }

    const agent = new LlmAgent({
      name: 'disposableInMemoryAgent',
      tools: [new DisposableToolset()],
    });

    {
      await using runner = new InMemoryRunner({agent});
      expect(runner.agent).toBe(agent);
      expect(closeSpy).not.toHaveBeenCalled();
    }

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('forwards pluginCloseTimeoutMs to Runner and PluginManager', () => {
    expect(
      () =>
        new InMemoryRunner({
          agent: new MockAgent('timeoutAgent'),
          pluginCloseTimeoutMs: 0,
        }),
    ).toThrow(RangeError);
  });
});
