/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {BaseAgent} from '../../src/agents/base_agent.js';
import {
  type ContextCacheConfig,
  createContextCacheConfig,
} from '../../src/agents/context_cache_config.js';
import {InvocationContext} from '../../src/agents/invocation_context.js';
import {App, isApp, validateAppName} from '../../src/apps/app.js';
import {createResumabilityConfig} from '../../src/apps/resumability_config.js';
import {BasePlugin} from '../../src/plugins/base_plugin.js';
import {node} from '../../src/workflow/node.js';
import {Workflow} from '../../src/workflow/workflow.js';

class DummyAgent extends BaseAgent {
  constructor(name = 'dummy_agent') {
    super({name});
  }
  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
}

class DummyPlugin extends BasePlugin {
  constructor(name = 'dummy_plugin') {
    super(name);
  }
}

describe('validateAppName', () => {
  it('allows valid app names', () => {
    expect(() => validateAppName('my_app')).not.toThrow();
    expect(() => validateAppName('MyApp123-test')).not.toThrow();
    expect(() => validateAppName('A')).not.toThrow();
  });

  it('rejects names starting with numbers or invalid symbols', () => {
    expect(() => validateAppName('123app')).toThrow(
      /Invalid app name '123app'/,
    );
    expect(() => validateAppName('-app')).toThrow(/Invalid app name '-app'/);
    expect(() => validateAppName('my app')).toThrow(
      /Invalid app name 'my app'/,
    );
    expect(() => validateAppName('my/app')).toThrow(
      /Invalid app name 'my\/app'/,
    );
  });

  it("rejects 'user' as app name", () => {
    expect(() => validateAppName('user')).toThrow(
      /reserved for end-user input/,
    );
  });
});

describe('App', () => {
  it('creates an App with required options and checks isApp', () => {
    const rootAgent = new DummyAgent('root');
    const app = new App({
      name: 'test_app',
      rootAgent,
    });

    expect(app.name).toBe('test_app');
    expect(app.rootAgent).toBe(rootAgent);
    expect(app.plugins).toEqual([]);
    expect(isApp(app)).toBe(true);
    expect(isApp({})).toBe(false);
    expect(isApp(rootAgent)).toBe(false);
  });

  it('creates an App with plugins', () => {
    const rootAgent = new DummyAgent('root');
    const plugin = new DummyPlugin('p1');
    const app = new App({
      name: 'configured_app',
      rootAgent,
      plugins: [plugin],
    });

    expect(app.plugins).toEqual([plugin]);
  });

  it('throws if rootAgent is missing or not a BaseAgent', () => {
    expect(
      () =>
        new App({
          name: 'test_app',
          rootAgent: undefined as unknown as BaseAgent,
        }),
    ).toThrow('rootAgent must be provided.');
    expect(
      () =>
        new App({
          name: 'test_app',
          rootAgent: {name: 'fake'} as unknown as BaseAgent,
        }),
    ).toThrow(/expected a BaseAgent, a Workflow, or a node-like value/);
  });

  it('accepts a bare Workflow as the root and adapts it', () => {
    const workflow = new Workflow({
      name: 'wf',
      edges: [['START', node(() => 'done', {name: 'step'})]],
    });

    const app = new App({name: 'test_app', rootAgent: workflow});

    // Normalized at the boundary, so everything downstream of an App still
    // receives an agent.
    expect(app.rootAgent).toBeInstanceOf(Workflow);
    expect(app.rootAgent.name).toBe('wf');
  });

  it('creates an App with resumabilityConfig', () => {
    const rootAgent = new DummyAgent('root');
    const resumabilityConfig = createResumabilityConfig({isResumable: true});
    const app = new App({
      name: 'resumable_app',
      rootAgent,
      resumabilityConfig,
    });

    expect(app.resumabilityConfig).toBe(resumabilityConfig);
    expect(app.resumabilityConfig?.isResumable).toBe(true);
  });

  it('defaults contextCacheConfig to undefined when omitted or explicitly undefined', () => {
    const rootAgent = new DummyAgent('rootAgent');

    const omittedApp = new App({
      name: 'noCacheApp',
      rootAgent,
    });
    expect(omittedApp.contextCacheConfig).toBeUndefined();

    const explicitUndefinedApp = new App({
      name: 'explicitUndefinedCacheApp',
      rootAgent,
      contextCacheConfig: undefined,
    });
    expect(explicitUndefinedApp.contextCacheConfig).toBeUndefined();
  });

  it('preserves contextCacheConfig passed to App', () => {
    const rootAgent = new DummyAgent('rootAgent');
    const contextCacheConfig = createContextCacheConfig({
      cacheIntervals: 15,
      ttlSeconds: 3600,
      minTokens: 1024,
    });

    const app = new App({
      name: 'cachedApp',
      rootAgent,
      contextCacheConfig,
    });

    expect(app.contextCacheConfig).toBe(contextCacheConfig);
    expect(app.contextCacheConfig?.cacheIntervals).toBe(15);
    expect(app.contextCacheConfig?.ttlSeconds).toBe(3600);
    expect(app.contextCacheConfig?.minTokens).toBe(1024);
  });

  it('preserves default values from createContextCacheConfig', () => {
    const rootAgent = new DummyAgent('rootAgent');
    const contextCacheConfig = createContextCacheConfig();

    const app = new App({
      name: 'defaultCacheApp',
      rootAgent,
      contextCacheConfig,
    });

    expect(app.contextCacheConfig?.cacheIntervals).toBe(10);
    expect(app.contextCacheConfig?.ttlSeconds).toBe(1800);
    expect(app.contextCacheConfig?.minTokens).toBe(0);
  });

  it('creates an App with rootAgent, plugins, contextCacheConfig, and resumabilityConfig together', () => {
    const rootAgent = new DummyAgent('rootAgent');
    const plugin = new DummyPlugin('auditPlugin');
    const contextCacheConfig = createContextCacheConfig({
      cacheIntervals: 20,
      ttlSeconds: 7200,
      minTokens: 2048,
    });
    const resumabilityConfig = createResumabilityConfig({isResumable: true});

    const app = new App({
      name: 'fullApp',
      rootAgent,
      plugins: [plugin],
      contextCacheConfig,
      resumabilityConfig,
    });

    expect(app.name).toBe('fullApp');
    expect(app.rootAgent).toBe(rootAgent);
    expect(app.plugins).toEqual([plugin]);
    expect(app.contextCacheConfig).toBe(contextCacheConfig);
    expect(app.resumabilityConfig).toBe(resumabilityConfig);
    expect(app.resumabilityConfig?.isResumable).toBe(true);
  });

  it('preserves default resumabilityConfig values and treats resumabilityConfig as optional', () => {
    const rootAgent = new DummyAgent('rootAgent');

    const defaultResumableApp = new App({
      name: 'defaultResumableApp',
      rootAgent,
      resumabilityConfig: createResumabilityConfig(),
    });
    expect(defaultResumableApp.resumabilityConfig).toBeDefined();
    expect(defaultResumableApp.resumabilityConfig?.isResumable).toBe(false);

    const omittedApp = new App({
      name: 'noResumableApp',
      rootAgent,
    });
    expect(omittedApp.resumabilityConfig).toBeUndefined();

    const explicitUndefinedApp = new App({
      name: 'explicitUndefinedResumableApp',
      rootAgent,
      resumabilityConfig: undefined,
    });
    expect(explicitUndefinedApp.resumabilityConfig).toBeUndefined();
  });

  it.each<{label: string; config: ContextCacheConfig}>([
    {
      label: 'zero cacheIntervals',
      config: {cacheIntervals: 0, ttlSeconds: 1800, minTokens: 0},
    },
    {
      label: 'negative ttlSeconds',
      config: {cacheIntervals: 10, ttlSeconds: -1, minTokens: 0},
    },
    {
      label: 'fractional minTokens',
      config: {cacheIntervals: 10, ttlSeconds: 1800, minTokens: 1.5},
    },
    {
      label: 'NaN cacheIntervals',
      config: {cacheIntervals: Number.NaN, ttlSeconds: 1800, minTokens: 0},
    },
  ])(
    'throws RangeError when plain-object contextCacheConfig has $label',
    ({config}) => {
      const rootAgent = new DummyAgent('rootAgent');

      expect(
        () =>
          new App({
            name: 'invalidCacheApp',
            rootAgent,
            contextCacheConfig: config,
          }),
      ).toThrow(RangeError);
    },
  );
});
