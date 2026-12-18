/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FeatureName,
  FeatureStage,
  getFeatureConfig,
  isFeatureEnabled,
  overrideFeatureEnabled,
  registerFeature,
  withTemporaryFeatureOverride,
} from '@google/adk';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import type * as FeatureRegistryModule from '../../src/features/feature_registry.js';
import type {Logger} from '../../src/utils/logger.js';

describe('FeatureRegistry', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    process.env = {...originalEnv};
    // Reset overrides
    // We can't easily reset the internal modules without exposing a reset function,
    // but we can override back to undefined or known state using overrideFeatureEnabled
    // Actually withTemporaryFeatureOverride does clean up.
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.restoreAllMocks();
  });

  it('should get correct config for PROGRESSIVE_SSE_STREAMING', () => {
    const config = getFeatureConfig(FeatureName.PROGRESSIVE_SSE_STREAMING);
    expect(config).toBeDefined();
    expect(config?.stage).toBe(FeatureStage.EXPERIMENTAL);
    expect(config?.defaultOn).toBe(false);
  });

  it('should return defaultOn value when no overrides or env vars', () => {
    delete process.env.ADK_ENABLE_PROGRESSIVE_SSE_STREAMING;
    delete process.env.ADK_DISABLE_PROGRESSIVE_SSE_STREAMING;

    expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(false);
  });

  it('should respect ADK_DISABLE_ env var', () => {
    process.env.ADK_DISABLE_PROGRESSIVE_SSE_STREAMING = 'true';

    expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(false);
  });

  it('should respect ADK_ENABLE_ env var', () => {
    // Register a dummy feature that is default off
    const dummyName = 'DUMMY_FEATURE' as FeatureName;
    registerFeature(dummyName, {
      stage: FeatureStage.EXPERIMENTAL,
      defaultOn: false,
    });

    process.env.ADK_ENABLE_DUMMY_FEATURE = 'true';

    expect(isFeatureEnabled(dummyName)).toBe(true);
  });

  it('should respect programmatic overrides over env vars', () => {
    process.env.ADK_DISABLE_PROGRESSIVE_SSE_STREAMING = 'true';
    overrideFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING, true);

    expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(true);

    overrideFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING, undefined);
  });

  it('should throw error when checking unregistered feature', () => {
    expect(() => isFeatureEnabled('NON_EXISTENT' as FeatureName)).toThrowError(
      /is not registered/,
    );
  });

  it('should support temporary overrides', async () => {
    expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(false);

    await withTemporaryFeatureOverride(
      FeatureName.PROGRESSIVE_SSE_STREAMING,
      true,
      () => {
        expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(
          true,
        );
      },
    );

    // restored
    expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(false);
  });

  it('should support temporary overrides with promises', async () => {
    await withTemporaryFeatureOverride(
      FeatureName.PROGRESSIVE_SSE_STREAMING,
      true,
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(
          true,
        );
      },
    );
  });

  describe('ADK_ENABLE_* and ADK_DISABLE_* values', () => {
    beforeEach(() => {
      delete process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'];
      delete process.env['ADK_DISABLE_PROGRESSIVE_SSE_STREAMING'];
      delete process.env['ADK_ENABLE_COMPUTER_USE'];
      delete process.env['ADK_DISABLE_COMPUTER_USE'];
    });

    it.each(['1', 'true', 'TRUE', 'yes', 'on', ' On '])(
      'enables a default-off feature when ADK_ENABLE_* is %j',
      (value) => {
        process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'] = value;

        expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(
          true,
        );
      },
    );

    it.each(['1', 'true', 'TRUE', 'yes', 'on', ' On '])(
      'disables a default-on feature when ADK_DISABLE_* is %j',
      (value) => {
        process.env['ADK_DISABLE_COMPUTER_USE'] = value;

        expect(isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(false);
      },
    );

    it.each(['0', 'false', 'no', 'off', ''])(
      'keeps the registry default when ADK_ENABLE_* is %j',
      (value) => {
        process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'] = value;

        expect(isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING)).toBe(
          false,
        );
      },
    );

    it.each(['0', 'false', 'no', 'off', ''])(
      'keeps the registry default when ADK_DISABLE_* is %j',
      (value) => {
        process.env['ADK_DISABLE_COMPUTER_USE'] = value;

        expect(isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);
      },
    );
  });

  describe('experimental warning suppression', () => {
    const SUPPRESS_ENV_VAR = 'ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS';
    let registry: typeof FeatureRegistryModule;
    let warnSpy: MockInstance<Logger['warn']>;

    beforeEach(async () => {
      delete process.env[SUPPRESS_ENV_VAR];
      delete process.env['ADK_ENABLE_COMPUTER_USE'];
      delete process.env['ADK_DISABLE_COMPUTER_USE'];
      delete process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'];
      delete process.env['ADK_DISABLE_PROGRESSIVE_SSE_STREAMING'];
      // The registry warns once per module instance, so each test needs its
      // own copy of the registry and of the logger it warns to.
      vi.resetModules();
      const {logger} = await import('../../src/utils/logger.js');
      warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      registry = await import('../../src/features/feature_registry.js');
    });

    it('suppresses the experimental feature warning for truthy values and warns once after the variable is cleared', () => {
      for (const value of ['1', 'true', 'TRUE', 'yes', 'on', ' On ']) {
        process.env[SUPPRESS_ENV_VAR] = value;
        expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);
      }
      expect(warnSpy).not.toHaveBeenCalled();

      delete process.env[SUPPRESS_ENV_VAR];
      expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);
      expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        '[EXPERIMENTAL] feature COMPUTER_USE is enabled.',
      );
    });

    it('suppresses the warning for a feature enabled by ADK_ENABLE_* or by a programmatic override', () => {
      process.env[SUPPRESS_ENV_VAR] = '1';

      process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'] = 'true';
      expect(
        registry.isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING),
      ).toBe(true);

      delete process.env['ADK_ENABLE_PROGRESSIVE_SSE_STREAMING'];
      registry.overrideFeatureEnabled(
        FeatureName.PROGRESSIVE_SSE_STREAMING,
        true,
      );
      expect(
        registry.isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING),
      ).toBe(true);

      expect(warnSpy).not.toHaveBeenCalled();

      delete process.env[SUPPRESS_ENV_VAR];
      expect(
        registry.isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING),
      ).toBe(true);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        '[EXPERIMENTAL] feature PROGRESSIVE_SSE_STREAMING is enabled.',
      );
    });

    it('still warns for a work-in-progress feature while the variable is truthy', () => {
      process.env[SUPPRESS_ENV_VAR] = 'true';
      registry.registerFeature(FeatureName.COMPUTER_USE, {
        stage: FeatureStage.WIP,
        defaultOn: true,
      });

      expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);
      expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        '[WIP] feature COMPUTER_USE is enabled.',
      );
    });

    it.each(['false', 'False', '0', '', 'no', 'off'])(
      'still warns for an experimental feature when the variable is %j',
      (value) => {
        process.env[SUPPRESS_ENV_VAR] = value;

        expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);
        expect(registry.isFeatureEnabled(FeatureName.COMPUTER_USE)).toBe(true);

        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          '[EXPERIMENTAL] feature COMPUTER_USE is enabled.',
        );
      },
    );
  });

  describe('registry lookups and overrides', () => {
    const asFlag = (name: string): FeatureName => name as FeatureName;
    const prototypeKeys = [
      'constructor',
      'toString',
      '__proto__',
      'hasOwnProperty',
    ].map(asFlag);

    beforeEach(() => {
      for (const key of Object.keys(process.env)) {
        if (key.startsWith('ADK_ENABLE_') || key.startsWith('ADK_DISABLE_')) {
          delete process.env[key];
        }
      }
    });

    it('returns undefined from getFeatureConfig for unregistered and Object.prototype keys', () => {
      for (const key of [asFlag('UNKNOWN_FEATURE'), ...prototypeKeys]) {
        expect(getFeatureConfig(key)).toBeUndefined();
      }
    });

    it('throws is not registered for unregistered and Object.prototype keys on registry checks and overrides', async () => {
      for (const key of [asFlag('UNKNOWN_FEATURE'), ...prototypeKeys]) {
        expect(() => isFeatureEnabled(key)).toThrowError(/is not registered/);
        expect(() => overrideFeatureEnabled(key, true)).toThrowError(
          /is not registered/,
        );
        await expect(
          withTemporaryFeatureOverride(key, true, () => {}),
        ).rejects.toThrowError(/is not registered/);
      }
    });

    it('returns expected state without warning for disabled WIP/experimental and stable features', async () => {
      const {logger} = await import('../../src/utils/logger.js');
      const registry = await import('../../src/features/feature_registry.js');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const wipFlag = asFlag('DISABLED_WIP_REGISTRY_TEST');
      const stableFlag = asFlag('ENABLED_STABLE_REGISTRY_TEST');
      const stableConfig = {stage: FeatureStage.STABLE, defaultOn: true};
      registry.registerFeature(wipFlag, {
        stage: FeatureStage.WIP,
        defaultOn: false,
      });
      registry.registerFeature(stableFlag, stableConfig);

      expect(registry.getFeatureConfig(stableFlag)).toEqual(stableConfig);
      expect(registry.isFeatureEnabled(wipFlag)).toBe(false);
      expect(
        registry.isFeatureEnabled(FeatureName.PROGRESSIVE_SSE_STREAMING),
      ).toBe(false);
      expect(registry.isFeatureEnabled(stableFlag)).toBe(true);
      process.env[`ADK_DISABLE_${stableFlag}`] = 'true';
      expect(registry.isFeatureEnabled(stableFlag)).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('has a registered config for every FeatureName enum member', () => {
      for (const name of Object.values(FeatureName)) {
        expect(getFeatureConfig(name)).toBeDefined();
      }
    });

    it('registers JSON_SCHEMA_FOR_FUNC_DECL as STABLE with defaultOn true and honors disable env and overrides', async () => {
      delete process.env['ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS'];
      const {logger} = await import('../../src/utils/logger.js');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const registry = await import('../../src/features/feature_registry.js');

      expect(
        registry.getFeatureConfig(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL),
      ).toEqual({
        stage: FeatureStage.STABLE,
        defaultOn: true,
      });
      expect(
        registry.isFeatureEnabled(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL),
      ).toBe(true);
      expect(warnSpy).not.toHaveBeenCalled();

      process.env['ADK_DISABLE_JSON_SCHEMA_FOR_FUNC_DECL'] = '1';
      expect(
        registry.isFeatureEnabled(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL),
      ).toBe(false);

      await registry.withTemporaryFeatureOverride(
        FeatureName.JSON_SCHEMA_FOR_FUNC_DECL,
        true,
        () => {
          expect(
            registry.isFeatureEnabled(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL),
          ).toBe(true);
        },
      );
      expect(
        registry.isFeatureEnabled(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL),
      ).toBe(false);
    });
  });
});
