/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  experimental,
  FeatureName,
  FeatureStage,
  getFeatureConfig,
  registerFeature,
  stable,
  withTemporaryFeatureOverride,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../src/utils/logger.js';

const asFlag = (name: string): FeatureName => name as FeatureName;
const invokeUntyped = (fn: (...a: never[]) => unknown, ...a: unknown[]) =>
  (fn as (...args: unknown[]) => unknown)(...a);
const notEnabled = (flag: FeatureName) => `Feature ${flag} is not enabled.`;
const expWarn = (f: FeatureName) => `[EXPERIMENTAL] feature ${f} is enabled.`;
const ENV_RE =
  /^(ADK_(EN|DIS)ABLE_|ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS$)/;

describe('feature decorators', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (ENV_RE.test(key)) vi.stubEnv(key, undefined);
    }
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('throws before an experimental constructor runs when off by default', () => {
    const flag = asFlag('EXPERIMENTAL_CLASS_OFF');
    const body = vi.fn();
    @experimental(flag)
    class Widget {
      constructor() {
        body();
      }
    }
    const cfg = getFeatureConfig(flag);
    expect(cfg).toEqual({stage: FeatureStage.EXPERIMENTAL, defaultOn: false});
    expect(() => new Widget()).toThrow(notEnabled(flag));
    expect(body).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('constructs an experimental class enabled by ADK_ENABLE_* and warns once', () => {
    const flag = asFlag('EXPERIMENTAL_CLASS_ON');
    @experimental(flag)
    class Widget {
      static readonly kind = 'widget';
      constructor(readonly label: string) {}
    }
    vi.stubEnv(`ADK_ENABLE_${flag}`, 'true');
    const first = new Widget('one');
    expect(first).toBeInstanceOf(Widget);
    expect([Widget.name, Widget.kind]).toEqual(['Widget', 'widget']);
    expect([first.label, new Widget('two').label]).toEqual(['one', 'two']);
    expect(warnSpy.mock.calls).toEqual([[expWarn(flag)]]);
  });

  it('runs a pre-registered default-on experimental function and warns once', () => {
    const flag = asFlag('EXPERIMENTAL_FUNCTION_ON');
    const config = {stage: FeatureStage.EXPERIMENTAL, defaultOn: true};
    registerFeature(flag, config);
    const add = experimental(flag)(function add(a: number, b: number) {
      return a + b;
    });
    expect([add(2, 3), add(4, 6), add.name]).toEqual([5, 10, 'add']);
    expect(getFeatureConfig(flag)).toEqual(config);
    expect(warnSpy.mock.calls).toEqual([[expWarn(flag)]]);
  });

  it('throws before a default-on experimental function runs when ADK_DISABLE_* is set', () => {
    const flag = asFlag('EXPERIMENTAL_FUNCTION_OFF');
    registerFeature(flag, {stage: FeatureStage.EXPERIMENTAL, defaultOn: true});
    const body = vi.fn();
    const run = experimental(flag)(() => body());
    vi.stubEnv(`ADK_DISABLE_${flag}`, 'true');
    expect(() => run()).toThrow(notEnabled(flag));
    expect(body).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('gates instance and static methods while keeping receiver and name', async () => {
    const flag = asFlag('EXPERIMENTAL_METHODS');
    class Service {
      private readonly suffix = 'service';
      @experimental(flag)
      greet(name: string) {
        return `${name}:${this.suffix}`;
      }
      @experimental(flag)
      static build(prefix: string) {
        return `${prefix}:${this.name}`;
      }
    }
    const svc = new Service();
    expect(() => svc.greet('hi')).toThrow(notEnabled(flag));
    expect(() => Service.build('app')).toThrow(notEnabled(flag));
    await withTemporaryFeatureOverride(flag, true, () => {
      expect(svc.greet('hi')).toBe('hi:service');
      expect(Service.build('app')).toBe('app:Service');
      expect(svc.greet.name).toBe('greet');
    });
  });

  it('supports standard class and method decorator contexts', async () => {
    const flag = asFlag('EXPERIMENTAL_STANDARD_CONTEXT');
    class Widget {
      run() {
        return 'widget';
      }
    }
    const dec = experimental(flag);
    const base = {metadata: {}, addInitializer: () => {}};
    const Gated = dec(Widget, {...base, kind: 'class', name: 'Widget'});
    const run = dec(Widget.prototype.run, {
      ...base,
      kind: 'method',
      name: 'run',
      static: false,
      private: false,
      access: {has: () => true, get: (w: Widget) => w.run},
    });
    expect(() => new Gated()).toThrow(notEnabled(flag));
    expect(() => run.call(new Widget())).toThrow(notEnabled(flag));
    await withTemporaryFeatureOverride(flag, true, () => {
      const widget = new Gated();
      expect(widget).toBeInstanceOf(Widget);
      expect(run.call(widget)).toBe('widget');
    });
  });

  it('uses bare built-in FeatureName in errors, warnings, and suppression', async () => {
    const flag = FeatureName.PROGRESSIVE_SSE_STREAMING;
    const stream = experimental(flag)(() => 'streaming');
    expect(() => stream()).toThrow(notEnabled(flag));
    await withTemporaryFeatureOverride(flag, true, () => {
      vi.stubEnv('ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS', 'true');
      expect(stream()).toBe('streaming');
      expect(warnSpy).not.toHaveBeenCalled();
      vi.stubEnv('ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS', undefined);
      expect(stream()).toBe('streaming');
    });
    expect(warnSpy.mock.calls).toEqual([[expWarn(flag)]]);
  });

  it('constructs a stable class with no warning and disables via ADK_DISABLE_*', () => {
    const flag = asFlag('STABLE_CLASS');
    @stable(flag)
    class Widget {
      readonly label = 'widget';
    }
    const cfg = getFeatureConfig(flag);
    expect(cfg).toEqual({stage: FeatureStage.STABLE, defaultOn: true});
    expect(new Widget().label).toBe('widget');
    expect(warnSpy).not.toHaveBeenCalled();
    vi.stubEnv(`ADK_DISABLE_${flag}`, 'true');
    expect(() => new Widget()).toThrow(notEnabled(flag));
  });

  it('runs a stable function with no warning and disables via override', async () => {
    const flag = asFlag('STABLE_FUNCTION');
    const greet = stable(flag)((name: string) => `hello ${name}`);
    expect(greet('ada')).toBe('hello ada');
    expect(warnSpy).not.toHaveBeenCalled();
    await withTemporaryFeatureOverride(flag, false, () =>
      expect(() => greet('ada')).toThrow(notEnabled(flag)),
    );
  });

  it('gates subclasses and enforces stacked decorators', async () => {
    const [outer, inner] = [asFlag('STACKED_OUTER'), asFlag('STACKED_INNER')];
    @experimental(outer)
    @experimental(inner)
    class Base {}
    class Derived extends Base {}
    await withTemporaryFeatureOverride(outer, true, async () => {
      expect(() => new Derived()).toThrow(notEnabled(inner));
      await withTemporaryFeatureOverride(inner, true, () =>
        expect(new Derived()).toBeInstanceOf(Base),
      );
    });
    await withTemporaryFeatureOverride(inner, true, () =>
      expect(() => new Derived()).toThrow(notEnabled(outer)),
    );
  });

  it.each([
    {decorator: stable, registered: FeatureStage.EXPERIMENTAL},
    {decorator: experimental, registered: FeatureStage.STABLE},
    {decorator: experimental, registered: FeatureStage.WIP},
  ])(
    'throws when already registered as $registered and preserves config',
    ({decorator, registered}) => {
      const flag = asFlag(`MISMATCH_${registered.toUpperCase()}`);
      const config = {stage: registered, defaultOn: false};
      registerFeature(flag, config);
      const msg = `previously registered with stage '${registered}'.`;
      expect(() => decorator(flag)).toThrow(msg);
      expect(getFeatureConfig(flag)).toEqual(config);
    },
  );

  it.each([
    {decorator: experimental, stage: FeatureStage.EXPERIMENTAL},
    {decorator: stable, stage: FeatureStage.STABLE},
  ])(
    'throws a TypeError when @$stage has an invalid feature name or target',
    ({decorator, stage}) => {
      class Widget {}
      const err = (got: string) =>
        new TypeError(
          `@${stage} takes a FeatureName, e.g. @${stage}(FeatureName.MY_FEATURE); got ${got}. Did you apply it without arguments?`,
        );
      expect(() => invokeUntyped(decorator, Widget)).toThrow(err('function'));
      expect(() => decorator(asFlag(''))).toThrow(err('an empty string'));
      expect(() => decorator(asFlag('   '))).toThrow(err('an empty string'));
      expect(invokeUntyped(getFeatureConfig, Widget)).toBeUndefined();

      const decorate = decorator(asFlag(`BAD_TARGET_${stage.toUpperCase()}`));
      const targetMsg = `@${stage} can only be applied to classes, methods, or functions.`;
      for (const args of [
        [{}, 'prop'],
        [{}, 'size', {get: () => 1}],
        [{}, 'size', {value: 1}],
        [42],
        [42, {kind: 'class'}],
        [42, {kind: 'method'}],
        [() => 1, {kind: 'getter', name: 'size'}],
      ]) {
        expect(() => invokeUntyped(decorate, ...args)).toThrow(
          new TypeError(targetMsg),
        );
      }
    },
  );
});
