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
import {
  BaseEventsSummarizer,
  isBaseEventsSummarizer,
} from '../../src/apps/base_events_summarizer.js';
import {
  createEventsCompactionConfig,
  type EventsCompactionConfig,
} from '../../src/apps/events_compaction_config.js';
import {createResumabilityConfig} from '../../src/apps/resumability_config.js';
import type {CompactedEvent} from '../../src/events/compacted_event.js';
import type {Event} from '../../src/events/event.js';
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

class DummyEventsSummarizer extends BaseEventsSummarizer {
  override async maybeSummarizeEvents(
    _events: readonly Event[],
  ): Promise<CompactedEvent | undefined> {
    return undefined;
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

  it.each<{label: string; name: string}>([
    {label: 'empty string', name: ''},
    {label: 'leading underscore', name: '_app'},
    {label: 'dot', name: 'my.app'},
    {label: 'backslash', name: 'my\\app'},
    {label: 'path traversal', name: '../app'},
    {label: 'punctuation', name: 'app!'},
    {label: 'trailing LF', name: 'app\n'},
    {label: 'trailing CRLF', name: 'app\r\n'},
  ])('rejects $label', ({name}) => {
    expect(() => validateAppName(name)).toThrow(/must start with a letter/);
  });

  it.each(['User', 'users', 'user-1', 'user1'])(
    "allows '%s' because only exact 'user' is reserved",
    (name) => {
      expect(() => validateAppName(name)).not.toThrow();
    },
  );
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

  it('rejects invalid app names on construction', () => {
    const rootAgent = new DummyAgent('root');

    expect(() => new App({name: '../escape', rootAgent})).toThrow(
      /Invalid app name/,
    );
  });

  it('accepts hyphenated app names on construction', () => {
    const rootAgent = new DummyAgent('root');
    const app = new App({name: 'valid-name', rootAgent});

    expect(app.name).toBe('valid-name');
  });

  it("rejects the reserved 'user' name on construction", () => {
    const rootAgent = new DummyAgent('root');

    expect(() => new App({name: 'user', rootAgent})).toThrow(
      /reserved for end-user input/,
    );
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
    expect(app.contextCacheConfig).toBeUndefined();
  });

  it('normalizes and freezes contextCacheConfig when provided', () => {
    const rootAgent = new DummyAgent('root');
    const app = new App({
      name: 'cachedApp',
      rootAgent,
      contextCacheConfig: {ttlSeconds: 600},
    });

    expect(app.contextCacheConfig).toEqual(
      createContextCacheConfig({ttlSeconds: 600}),
    );
    expect(Object.isFrozen(app.contextCacheConfig)).toBe(true);
  });

  it('rejects invalid contextCacheConfig options on App construction', () => {
    const rootAgent = new DummyAgent('root');

    expect(
      () =>
        new App({
          name: 'invalidCacheApp',
          rootAgent,
          contextCacheConfig: {ttlSeconds: 0},
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new App({
          name: 'invalidCacheKeyApp',
          rootAgent,
          contextCacheConfig: {
            ttl_seconds: 600,
          } as unknown as ContextCacheConfig,
        }),
    ).toThrow(/Unknown ContextCacheConfig option 'ttl_seconds'/);
  });

  it('defaults contextCacheConfig to undefined when omitted or explicitly undefined', () => {
    const rootAgent = new DummyAgent('root');
    const omittedApp = new App({name: 'noCacheApp', rootAgent});
    const explicitUndefinedApp = new App({
      name: 'explicitUndefinedCacheApp',
      rootAgent,
      contextCacheConfig: undefined,
    });

    expect(omittedApp.contextCacheConfig).toBeUndefined();
    expect(explicitUndefinedApp.contextCacheConfig).toBeUndefined();
  });

  it('preserves contextCacheConfig fields when configured with createContextCacheConfig', () => {
    const rootAgent = new DummyAgent('root');
    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 15,
      ttlSeconds: 3600,
      minTokens: 1024,
    });

    const app = new App({
      name: 'configuredCacheApp',
      rootAgent,
      contextCacheConfig: cacheConfig,
    });

    expect(app.contextCacheConfig).toBe(cacheConfig);
    expect(app.contextCacheConfig?.cacheIntervals).toBe(15);
    expect(app.contextCacheConfig?.ttlSeconds).toBe(3600);
    expect(app.contextCacheConfig?.minTokens).toBe(1024);
  });

  it('preserves createContextCacheConfig default values on App', () => {
    const rootAgent = new DummyAgent('root');
    const app = new App({
      name: 'defaultCacheApp',
      rootAgent,
      contextCacheConfig: createContextCacheConfig(),
    });

    expect(app.contextCacheConfig?.cacheIntervals).toBe(10);
    expect(app.contextCacheConfig?.ttlSeconds).toBe(1800);
    expect(app.contextCacheConfig?.minTokens).toBe(0);
  });

  it('creates an App with all components configured together', () => {
    const rootAgent = new DummyAgent('root');
    const plugin = new DummyPlugin('p1');
    const cacheConfig = createContextCacheConfig({
      cacheIntervals: 20,
      ttlSeconds: 7200,
      minTokens: 2048,
    });
    const resumabilityConfig = createResumabilityConfig({isResumable: true});

    const app = new App({
      name: 'fullTestApp',
      rootAgent,
      plugins: [plugin],
      contextCacheConfig: cacheConfig,
      resumabilityConfig,
    });

    expect(app.name).toBe('fullTestApp');
    expect(app.rootAgent).toBe(rootAgent);
    expect(app.plugins).toEqual([plugin]);
    expect(app.contextCacheConfig).toBe(cacheConfig);
    expect(app.resumabilityConfig).toBe(resumabilityConfig);
    expect(app.resumabilityConfig?.isResumable).toBe(true);
  });

  it('defaults resumabilityConfig to undefined when omitted or explicitly undefined', () => {
    const rootAgent = new DummyAgent('root');
    const omittedApp = new App({name: 'noResumabilityApp', rootAgent});
    const explicitUndefinedApp = new App({
      name: 'explicitUndefinedResumabilityApp',
      rootAgent,
      resumabilityConfig: undefined,
    });

    expect(omittedApp.resumabilityConfig).toBeUndefined();
    expect(explicitUndefinedApp.resumabilityConfig).toBeUndefined();
  });

  it('preserves default isResumable false from createResumabilityConfig on App', () => {
    const rootAgent = new DummyAgent('root');
    const app = new App({
      name: 'defaultResumabilityApp',
      rootAgent,
      resumabilityConfig: createResumabilityConfig(),
    });

    expect(app.resumabilityConfig).toBeDefined();
    expect(app.resumabilityConfig?.isResumable).toBe(false);
  });

  it.each<{label: string; config: ContextCacheConfig}>([
    {label: 'cacheIntervals below 1', config: {cacheIntervals: 0}},
    {label: 'cacheIntervals above 100', config: {cacheIntervals: 101}},
    {label: 'negative ttlSeconds', config: {ttlSeconds: -1}},
    {label: 'non-integer minTokens', config: {minTokens: 1.5}},
    {label: 'NaN cacheIntervals', config: {cacheIntervals: Number.NaN}},
  ])('throws RangeError when contextCacheConfig has $label', ({config}) => {
    const rootAgent = new DummyAgent('root');

    expect(
      () =>
        new App({
          name: 'invalidBoundsApp',
          rootAgent,
          contextCacheConfig: config,
        }),
    ).toThrow(RangeError);
  });

  it('defaults eventsCompactionConfig to undefined when omitted or explicitly undefined', () => {
    const rootAgent = new DummyAgent('root');
    const omittedApp = new App({name: 'noCompactionApp', rootAgent});
    const explicitUndefinedApp = new App({
      name: 'explicitUndefinedCompactionApp',
      rootAgent,
      eventsCompactionConfig: undefined,
    });

    expect(omittedApp.eventsCompactionConfig).toBeUndefined();
    expect(explicitUndefinedApp.eventsCompactionConfig).toBeUndefined();
  });

  it('normalizes, freezes, and reuses eventsCompactionConfig instances', () => {
    const rootAgent = new DummyAgent('root');
    const summarizer = new DummyEventsSummarizer();
    const compactionConfig = createEventsCompactionConfig({
      summarizer,
      compactionInterval: 3,
      overlapSize: 1,
    });

    const appFromNormalized = new App({
      name: 'normalizedCompactionApp',
      rootAgent,
      eventsCompactionConfig: compactionConfig,
    });
    const appFromRaw = new App({
      name: 'rawCompactionApp',
      rootAgent,
      eventsCompactionConfig: {
        compactionInterval: 4,
        overlapSize: 0,
      },
    });

    expect(isBaseEventsSummarizer(summarizer)).toBe(true);
    expect(appFromNormalized.eventsCompactionConfig).toBe(compactionConfig);
    expect(Object.isFrozen(appFromNormalized.eventsCompactionConfig)).toBe(
      true,
    );
    expect(appFromRaw.eventsCompactionConfig).toEqual({
      compactionInterval: 4,
      overlapSize: 0,
    });
    expect(Object.isFrozen(appFromRaw.eventsCompactionConfig)).toBe(true);
  });

  it.each<{label: string; config: EventsCompactionConfig}>([
    {
      label: 'zero compactionInterval',
      config: {compactionInterval: 0, overlapSize: 0},
    },
    {
      label: 'negative compactionInterval',
      config: {compactionInterval: -1, overlapSize: 0},
    },
    {
      label: 'fractional compactionInterval',
      config: {compactionInterval: 1.5, overlapSize: 0},
    },
    {
      label: 'NaN compactionInterval',
      config: {compactionInterval: Number.NaN, overlapSize: 0},
    },
    {
      label: 'Infinity compactionInterval',
      config: {compactionInterval: Number.POSITIVE_INFINITY, overlapSize: 0},
    },
    {
      label: 'negative overlapSize',
      config: {compactionInterval: 1, overlapSize: -1},
    },
    {
      label: 'fractional overlapSize',
      config: {compactionInterval: 1, overlapSize: 1.5},
    },
    {
      label: 'NaN overlapSize',
      config: {compactionInterval: 1, overlapSize: Number.NaN},
    },
    {
      label: 'Infinity overlapSize',
      config: {compactionInterval: 1, overlapSize: Number.POSITIVE_INFINITY},
    },
  ])('throws RangeError when eventsCompactionConfig has $label', ({config}) => {
    const rootAgent = new DummyAgent('root');

    expect(
      () =>
        new App({
          name: 'invalidCompactionBoundsApp',
          rootAgent,
          eventsCompactionConfig: config,
        }),
    ).toThrow(RangeError);
  });

  it('rejects non-plain-object, unknown-key, and invalid-summarizer eventsCompactionConfig values', () => {
    const callCreate = (value: unknown) =>
      Reflect.apply(createEventsCompactionConfig, undefined, [value]);

    expect(() => callCreate(null)).toThrow(TypeError);
    expect(() => callCreate([])).toThrow(TypeError);
    expect(() => callCreate('invalid')).toThrow(TypeError);
    expect(() => callCreate(new Date())).toThrow(TypeError);
    expect(() =>
      callCreate({
        compactionInterval: 2,
        overlapSize: 1,
        unknownOption: true,
      }),
    ).toThrow(/Unknown EventsCompactionConfig option 'unknownOption'/);
    expect(() =>
      callCreate({
        compactionInterval: 2,
        overlapSize: 1,
        summarizer: {maybeSummarizeEvents: async () => undefined},
      }),
    ).toThrow(TypeError);
  });
});
