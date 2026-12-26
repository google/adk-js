/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  EVAL_CLIENT_LABEL,
  getClientLabels,
  runWithClientLabel,
  version,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AsyncLocalStorage as ShimAsyncLocalStorage} from '../../src/utils/async_hooks_shim.js';
import {
  getTrackingHeaders,
  mergeTrackingHeaders,
  parseUserAgent,
  runWithDefaultClientLabel,
} from '../../src/utils/client_labels.js';
import {logger} from '../../src/utils/logger.js';

describe('client_labels', () => {
  describe('parseUserAgent', () => {
    it('should parse Chrome UA', () => {
      const ua =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36';
      expect(parseUserAgent(ua)).toBe('Chrome/123.0.0.0');
    });

    it('should parse Chrome iOS UA', () => {
      const ua =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/123.0.6312.52 Mobile/15E148 Safari/604.1';
      expect(parseUserAgent(ua)).toBe('Chrome/123.0.6312.52');
    });

    it('should parse Firefox UA', () => {
      const ua =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:123.0) Gecko/20100101 Firefox/123.0';
      expect(parseUserAgent(ua)).toBe('Firefox/123.0');
    });

    it('should parse Firefox iOS UA', () => {
      const ua =
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/123.0 Mobile/15E148 Safari/605.1.15';
      expect(parseUserAgent(ua)).toBe('Firefox/123.0');
    });

    it('should parse Edge UA', () => {
      const ua =
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36 Edg/123.0.0.0';
      expect(parseUserAgent(ua)).toBe('Edge/123.0.0.0');
    });

    it('should parse Safari UA', () => {
      const ua =
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.3 Safari/605.1.15';
      expect(parseUserAgent(ua)).toBe('Safari/17.3');
    });

    it('should fallback to Browser for unknown UA', () => {
      expect(parseUserAgent('Unknown UA')).toBe('Browser');
      expect(parseUserAgent('')).toBe('Browser');
    });
  });

  describe('getClientLabels', () => {
    const originalEnv = process.env;

    beforeEach(() => {
      process.env = {...originalEnv};
    });

    afterEach(() => {
      process.env = originalEnv;
      vi.restoreAllMocks();
    });

    it('should return an array of label strings', () => {
      const labels = getClientLabels();
      expect(Array.isArray(labels)).toBe(true);
      expect(labels.length).toBeGreaterThan(0);
    });

    it('should include google-adk label with version', () => {
      const labels = getClientLabels();
      const adkLabel = labels.find((l) => l.startsWith('google-adk/'));
      expect(adkLabel).toBeDefined();
    });

    it('should include gl-typescript language label', () => {
      const labels = getClientLabels();
      const langLabel = labels.find((l) => l.startsWith('gl-typescript/'));
      expect(langLabel).toBeDefined();
    });

    it('should include agent engine telemetry tag when env variable is set', () => {
      process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID'] = 'my-engine-id';
      const labels = getClientLabels();
      const adkLabel = labels.find((l) => l.startsWith('google-adk/'));
      expect(adkLabel).toContain('remote_reasoning_engine');
    });

    it('should not include agent engine telemetry tag when env variable is not set', () => {
      delete process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID'];
      const labels = getClientLabels();
      const adkLabel = labels.find((l) => l.startsWith('google-adk/'));
      expect(adkLabel).not.toContain('remote_reasoning_engine');
    });

    it('should omit agent engine telemetry tag when excludeRuntimeTag is true', () => {
      process.env['GOOGLE_CLOUD_AGENT_ENGINE_ID'] = 'my-engine-id';
      runWithClientLabel('my-context-label', () => {
        const excluded = getClientLabels({excludeRuntimeTag: true});
        const excludedAdkLabel = excluded.find((l) =>
          l.startsWith('google-adk/'),
        );
        expect(excludedAdkLabel).toBeDefined();
        expect(excludedAdkLabel).not.toContain('remote_reasoning_engine');
        expect(excluded).toContain('my-context-label');

        const included = getClientLabels({excludeRuntimeTag: false});
        const includedAdkLabel = included.find((l) =>
          l.startsWith('google-adk/'),
        );
        expect(includedAdkLabel).toContain('remote_reasoning_engine');
      });
    });

    it('should return exactly two labels in Node.js environment by default', () => {
      const labels = getClientLabels();
      expect(labels).toHaveLength(2);
    });
  });

  describe('EVAL_CLIENT_LABEL', () => {
    it('exports the expected eval client label with the package version', () => {
      expect(EVAL_CLIENT_LABEL).toBe(`google-adk-eval/${version}`);
    });
  });

  describe('runWithClientLabel', () => {
    it('should append custom label in context', () => {
      const customLabel = 'my-custom-label';
      runWithClientLabel(customLabel, () => {
        const labels = getClientLabels();
        expect(labels).toContain(customLabel);
        expect(labels).toHaveLength(3);
      });
    });

    it('should clean up custom label after callback', () => {
      const customLabel = 'my-custom-label';
      runWithClientLabel(customLabel, () => {
        // inside
      });
      const labels = getClientLabels();
      expect(labels).not.toContain(customLabel);
      expect(labels).toHaveLength(2);
    });

    it('should propagate label across async hops', async () => {
      const customLabel = 'async-label';
      await runWithClientLabel(customLabel, async () => {
        expect(getClientLabels()).toContain(customLabel);

        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(getClientLabels()).toContain(customLabel);

        await Promise.resolve();
        expect(getClientLabels()).toContain(customLabel);
      });
    });

    it('should throw error for empty label', () => {
      expect(() => {
        runWithClientLabel('', () => {});
      }).toThrow('Client label must be a non-empty string.');

      expect(() => {
        runWithClientLabel('   ', () => {});
      }).toThrow('Client label must be a non-empty string.');
    });

    it('overrides an outer label inside nested calls and restores it on exit', () => {
      runWithClientLabel('outer-label/1.0', () => {
        expect(getClientLabels()).toContain('outer-label/1.0');

        runWithClientLabel('inner-label/1.0', () => {
          const innerLabels = getClientLabels();
          expect(innerLabels).toContain('inner-label/1.0');
          expect(innerLabels).not.toContain('outer-label/1.0');
        });

        const restoredLabels = getClientLabels();
        expect(restoredLabels).toContain('outer-label/1.0');
        expect(restoredLabels).not.toContain('inner-label/1.0');
      });

      expect(getClientLabels()).toHaveLength(2);
    });
  });

  describe('runWithDefaultClientLabel', () => {
    it('applies the default label when none is active and removes it on exit', () => {
      runWithDefaultClientLabel('default-label/1.0', () => {
        expect(getClientLabels()).toContain('default-label/1.0');
      });

      expect(getClientLabels()).not.toContain('default-label/1.0');
    });

    it('preserves an active outer label instead of overwriting it', () => {
      runWithClientLabel('outer-label/1.0', () => {
        runWithDefaultClientLabel('default-label/1.0', () => {
          const labels = getClientLabels();
          expect(labels).toContain('outer-label/1.0');
          expect(labels).not.toContain('default-label/1.0');
        });

        expect(getClientLabels()).toContain('outer-label/1.0');
      });
    });
  });

  describe('tracking headers', () => {
    const adkValue = () => getClientLabels().join(' ');

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('getTrackingHeaders returns both headers with the client labels', () => {
      const headers = getTrackingHeaders();
      expect(headers).toEqual({
        'x-goog-api-client': adkValue(),
        'user-agent': adkValue(),
      });
      expect(Object.keys(headers)).toEqual(['x-goog-api-client', 'user-agent']);
      expect(headers['user-agent']).toMatch(/^google-adk\//);
    });

    it('getTrackingHeaders omits the runtime tag when excludeRuntimeTag is true', () => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'my-engine-id');
      runWithClientLabel('my-context-label', () => {
        const excluded = getTrackingHeaders({excludeRuntimeTag: true});
        expect(excluded['x-goog-api-client']).not.toContain(
          'remote_reasoning_engine',
        );
        expect(excluded['user-agent']).not.toContain('remote_reasoning_engine');
        expect(excluded['x-goog-api-client']).toContain('my-context-label');
        expect(excluded['user-agent']).toContain('my-context-label');

        const included = getTrackingHeaders({excludeRuntimeTag: false});
        expect(included['x-goog-api-client']).toContain(
          'remote_reasoning_engine',
        );
        expect(included['user-agent']).toContain('remote_reasoning_engine');
      });
    });

    it('adds the tracking headers when there are no caller headers', () => {
      const expected = {
        'x-goog-api-client': adkValue(),
        'user-agent': adkValue(),
      };
      expect(mergeTrackingHeaders()).toEqual(expected);
      expect(mergeTrackingHeaders({})).toEqual(expected);
    });

    it.each(['user-agent', 'User-Agent', 'USER-AGENT'])(
      'folds a caller %s onto the lower-case key after the ADK tokens',
      (name) => {
        const merged = mergeTrackingHeaders({[name]: 'my-app/1.0'});

        expect(Object.keys(merged).sort()).toEqual([
          'user-agent',
          'x-goog-api-client',
        ]);
        expect(merged['user-agent']).toMatch(/^google-adk\//);
        expect(merged['user-agent'].endsWith(' my-app/1.0')).toBe(true);
        expect(merged['user-agent']).toBe(`${adkValue()} my-app/1.0`);
        expect(merged['x-goog-api-client']).toBe(adkValue());
      },
    );

    it('folds a caller X-Goog-Api-Client onto the lower-case key', () => {
      const merged = mergeTrackingHeaders({'X-Goog-Api-Client': 'gl-other/2'});

      expect(merged).not.toHaveProperty('X-Goog-Api-Client');
      expect(merged['x-goog-api-client']).toBe(`${adkValue()} gl-other/2`);
      expect(merged['user-agent']).toBe(adkValue());
    });

    it('collects every casing of a tracking header in encounter order', () => {
      const merged = mergeTrackingHeaders({
        'User-Agent': 'first/1',
        'user-agent': 'second/2',
      });

      expect(merged).toEqual({
        'x-goog-api-client': adkValue(),
        'user-agent': `${adkValue()} first/1 second/2`,
      });
    });

    it('drops duplicate tokens', () => {
      const [adkToken] = getClientLabels();
      const merged = mergeTrackingHeaders({
        'User-Agent': `${adkToken} my-app/1.0   my-app/1.0`,
      });

      expect(merged['user-agent']).toBe(`${adkValue()} my-app/1.0`);
    });

    it('uses the ADK value when the caller value is empty', () => {
      expect(mergeTrackingHeaders({'user-agent': ''})['user-agent']).toBe(
        adkValue(),
      );
    });

    it('passes other headers through with their original spelling', () => {
      const merged = mergeTrackingHeaders({
        'Authorization': 'Bearer token',
        'X-Custom': 'value',
      });

      expect(merged).toEqual({
        'Authorization': 'Bearer token',
        'X-Custom': 'value',
        'x-goog-api-client': adkValue(),
        'user-agent': adkValue(),
      });
    });

    it('accepts a Headers object', () => {
      const merged = mergeTrackingHeaders(
        new Headers({'User-Agent': 'my-app/1.0', 'X-Custom': 'value'}),
      );

      expect(merged).toEqual({
        'x-custom': 'value',
        'x-goog-api-client': adkValue(),
        'user-agent': `${adkValue()} my-app/1.0`,
      });
    });

    it('keeps the comma that Headers puts between repeated values', () => {
      const headers = new Headers();
      headers.append('User-Agent', 'first/1');
      headers.append('User-Agent', 'second/2');

      expect(mergeTrackingHeaders(headers)['user-agent']).toBe(
        `${adkValue()} first/1, second/2`,
      );
    });

    it('accepts an array of header pairs', () => {
      const merged = mergeTrackingHeaders([
        ['User-Agent', 'my-app/1.0'],
        ['X-Custom', 'value'],
      ]);

      expect(merged).toEqual({
        'X-Custom': 'value',
        'x-goog-api-client': adkValue(),
        'user-agent': `${adkValue()} my-app/1.0`,
      });
    });

    it('preserves repeated non-tracking headers from header pairs', () => {
      const callerHeaders: Array<[string, string]> = [
        ['X-Custom', 'first'],
        ['X-Custom', 'second'],
      ];

      const merged = mergeTrackingHeaders(callerHeaders);

      expect(merged['X-Custom']).toBe(
        new Headers(callerHeaders).get('X-Custom'),
      );
    });

    it('matches repeated non-tracking header names case-insensitively', () => {
      const callerHeaders: Array<[string, string]> = [
        ['X-Custom', 'first'],
        ['x-custom', 'second'],
      ];

      const merged = mergeTrackingHeaders(callerHeaders);

      expect(merged['X-Custom']).toBe(
        new Headers(callerHeaders).get('X-Custom'),
      );
      expect(
        Object.keys(merged).filter((name) => name.toLowerCase() === 'x-custom'),
      ).toHaveLength(1);
    });

    it('uses Fetch cookie semantics for repeated mixed-case Cookie headers', () => {
      const callerHeaders: Array<[string, string]> = [
        ['Cookie', 'a=1'],
        ['cookie', 'b=2'],
      ];

      const merged = mergeTrackingHeaders(callerHeaders);

      expect(merged['Cookie']).toBe('a=1; b=2');
      expect(merged['Cookie']).toBe(new Headers(callerHeaders).get('cookie'));
      expect(
        Object.keys(merged).filter((name) => name.toLowerCase() === 'cookie'),
      ).toHaveLength(1);
    });

    it('preserves repeated mixed-case Set-Cookie headers from header pairs', () => {
      const callerHeaders: Array<[string, string]> = [
        ['Set-Cookie', 'a=1'],
        ['set-cookie', 'b=2'],
      ];

      const merged = mergeTrackingHeaders(callerHeaders);

      expect(merged['Set-Cookie']).toBe('a=1, b=2');
      expect(
        Object.keys(merged).filter(
          (name) => name.toLowerCase() === 'set-cookie',
        ),
      ).toHaveLength(1);
    });

    it('preserves repeated Set-Cookie headers from a Headers instance', () => {
      const headers = new Headers();
      headers.append('Set-Cookie', 'a=1');
      headers.append('Set-Cookie', 'b=2');

      const merged = mergeTrackingHeaders(headers);

      expect(merged['set-cookie']).toBe('a=1, b=2');
      expect(
        Object.keys(merged).filter(
          (name) => name.toLowerCase() === 'set-cookie',
        ),
      ).toHaveLength(1);
    });

    it('combines case-insensitive duplicate headers from a plain object record', () => {
      const callerHeaders = {
        'X-Custom': 'first',
        'x-custom': 'second',
      };

      const merged = mergeTrackingHeaders(callerHeaders);

      expect(merged['X-Custom']).toBe('first, second');
      expect(
        Object.keys(merged).filter((name) => name.toLowerCase() === 'x-custom'),
      ).toHaveLength(1);
    });

    it('does not mutate the input', () => {
      const input = {'User-Agent': 'my-app/1.0', 'X-Custom': 'value'};
      const pairs: Array<[string, string]> = [['User-Agent', 'my-app/1.0']];
      const headers = new Headers({'User-Agent': 'my-app/1.0'});

      const merged = mergeTrackingHeaders(input);
      mergeTrackingHeaders(pairs);
      mergeTrackingHeaders(headers);

      expect(merged).not.toBe(input);
      expect(input).toEqual({'User-Agent': 'my-app/1.0', 'X-Custom': 'value'});
      expect(pairs).toEqual([['User-Agent', 'my-app/1.0']]);
      expect(headers.get('user-agent')).toBe('my-app/1.0');
      expect(headers.has('x-goog-api-client')).toBe(false);
    });

    it('includes a runWithClientLabel label', () => {
      runWithClientLabel('my-label', () => {
        const merged = mergeTrackingHeaders({'User-Agent': 'my-app/1.0'});

        expect(merged['x-goog-api-client']).toContain('my-label');
        expect(merged['user-agent']).toContain('my-label');
        expect(merged['user-agent'].endsWith(' my-label my-app/1.0')).toBe(
          true,
        );
        expect(getTrackingHeaders()['user-agent']).toContain('my-label');
      });
    });

    it('builds the headers in a browser without throwing or warning', () => {
      const warnSpy = vi.spyOn(logger, 'warn');
      vi.stubGlobal('window', {
        navigator: {
          userAgent:
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36',
        },
      });

      const merged = mergeTrackingHeaders({'User-Agent': 'my-app/1.0'});

      expect(merged['x-goog-api-client']).toContain(
        'gl-typescript/Chrome/123.0.0.0',
      );
      expect(merged['user-agent']).toBe(
        `${merged['x-goog-api-client']} my-app/1.0`,
      );
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('merges custom base trackingHeaders case-insensitively without mutating inputs', () => {
      const customTrackingHeaders = {
        'User-Agent': 'custom-framework/1.0 shared/1.0',
        'X-Goog-Api-Client': 'custom-client/1.0',
      };
      const callerHeaders = {
        'user-agent': 'shared/1.0 caller-app/2.0',
        'x-goog-api-client': 'caller-client/2.0',
        'X-Custom': 'value',
      };

      const merged = mergeTrackingHeaders(callerHeaders, customTrackingHeaders);

      expect(merged).toEqual({
        'X-Custom': 'value',
        'user-agent': 'custom-framework/1.0 shared/1.0 caller-app/2.0',
        'x-goog-api-client': 'custom-client/1.0 caller-client/2.0',
      });
      expect(customTrackingHeaders).toEqual({
        'User-Agent': 'custom-framework/1.0 shared/1.0',
        'X-Goog-Api-Client': 'custom-client/1.0',
      });
      expect(callerHeaders).toEqual({
        'user-agent': 'shared/1.0 caller-app/2.0',
        'x-goog-api-client': 'caller-client/2.0',
        'X-Custom': 'value',
      });
    });
  });

  describe('async_hooks_shim AsyncLocalStorage', () => {
    it('scopes the store synchronously and restores it on return, nesting, or throw', () => {
      const storage = new ShimAsyncLocalStorage<string>();
      expect(storage.getStore()).toBeUndefined();

      const result = storage.run(
        'outer',
        (suffix: string) => {
          expect(storage.getStore()).toBe('outer');
          const nested = storage.run('inner', () => {
            expect(storage.getStore()).toBe('inner');
            return 'nested-ok';
          });
          expect(nested).toBe('nested-ok');
          expect(storage.getStore()).toBe('outer');
          return `done-${suffix}`;
        },
        'arg',
      );
      expect(result).toBe('done-arg');
      expect(storage.getStore()).toBeUndefined();

      expect(() =>
        storage.run('sync-throw', () => {
          expect(storage.getStore()).toBe('sync-throw');
          throw new Error('sync boom');
        }),
      ).toThrow('sync boom');
      expect(storage.getStore()).toBeUndefined();
    });

    it('does not leak the store across await to unrelated concurrent callers', async () => {
      const storage = new ShimAsyncLocalStorage<string>();

      let resolveFirst!: () => void;
      const firstGate = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      let resolveSecond!: () => void;
      const secondGate = new Promise<void>((resolve) => {
        resolveSecond = resolve;
      });

      const observed: Array<string | undefined> = [];

      const firstTask = storage.run('label-a', async () => {
        observed.push(storage.getStore());
        await firstGate;
        observed.push(storage.getStore());
      });

      // Immediately after firstTask suspends at await, the store is already restored.
      expect(storage.getStore()).toBeUndefined();

      const secondTask = storage.run('label-b', async () => {
        observed.push(storage.getStore());
        await secondGate;
        observed.push(storage.getStore());
      });

      expect(storage.getStore()).toBeUndefined();

      // Settle out of order (second before first) and verify no leakage or corruption.
      resolveSecond();
      await secondTask;
      expect(storage.getStore()).toBeUndefined();

      resolveFirst();
      await firstTask;
      expect(storage.getStore()).toBeUndefined();

      expect(observed).toEqual(['label-a', 'label-b', undefined, undefined]);
    });
  });
});
