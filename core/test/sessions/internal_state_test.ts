/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  assertCallerAllowedStateKeys,
  InputValidationError,
  INTERNAL_STATE_PREFIX,
  internalStateKey,
  isCallerAllowedStateKey,
  isInternalStateKey,
  publicState,
  tempInternalStateKey,
  withoutInternalState,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../src/utils/logger.js';

function parseJson(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>;
}

describe('internal_state', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exports INTERNAL_STATE_PREFIX and key builders', () => {
    expect(INTERNAL_STATE_PREFIX).toBe('__adk_internal_');
    expect(internalStateKey('checkpoint')).toBe('__adk_internal_checkpoint');
    expect(tempInternalStateKey('scratch')).toBe('temp:__adk_internal_scratch');
  });

  describe('isInternalStateKey', () => {
    it.each([
      '__adk_internal_',
      '__adk_internal_token',
      'app:__adk_internal_flag',
      'user:__adk_internal_flag',
      'temp:__adk_internal_flag',
    ])('returns true for %s', (key) => {
      expect(isInternalStateKey(key)).toBe(true);
    });

    it.each([
      '',
      'normalKey',
      'app:normalKey',
      'user:normalKey',
      'temp:normalKey',
      'other:__adk_internal_flag',
      'app:user:__adk_internal_flag',
      'prefix__adk_internal_flag',
      'app:prefix__adk_internal_flag',
      '__adk_internal',
    ])('returns false for %s', (key) => {
      expect(isInternalStateKey(key)).toBe(false);
    });
  });

  describe('withoutInternalState', () => {
    it('strips bare and scoped internal keys without mutating the input', () => {
      const input: Record<string, unknown> = {
        keep: 'yes',
        'app:publicFlag': true,
        'user:lang': 'en',
        'temp:scratch': 1,
        __adk_internal_secret: 'hidden',
        'app:__adk_internal_appSecret': 'hidden',
        'user:__adk_internal_userSecret': 'hidden',
        'temp:__adk_internal_tempSecret': 'hidden',
      };

      const cleaned = withoutInternalState(input);

      expect(cleaned).toBeDefined();
      expect(Object.getPrototypeOf(cleaned)).toBeNull();
      expect(cleaned).toEqual({
        keep: 'yes',
        'app:publicFlag': true,
        'user:lang': 'en',
        'temp:scratch': 1,
      });
      expect(Object.hasOwn(input, '__adk_internal_secret')).toBe(true);
    });

    it('returns undefined for undefined and empty object for empty input', () => {
      expect(withoutInternalState(undefined)).toBeUndefined();
      const empty = withoutInternalState({});
      expect(empty).toEqual({});
      expect(Object.getPrototypeOf(empty)).toBeNull();
    });

    it('logs dropped keys with JSON.stringify and omits kept keys', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

      withoutInternalState({
        keepKey: 'v',
        'temp:__adk_internal_b': 2,
        __adk_internal_a: 1,
      });

      expect(debugSpy).toHaveBeenCalledOnce();
      const message = String(debugSpy.mock.calls[0]?.[0]);
      expect(message).toContain(
        JSON.stringify(['__adk_internal_a', 'temp:__adk_internal_b']),
      );
      expect(message).not.toContain('keepKey');
    });

    it('does not log when no keys are dropped', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});

      withoutInternalState({keep: 1});

      expect(debugSpy).not.toHaveBeenCalled();
    });

    it('bounds logged key previews when many internal keys are dropped', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const state: Record<string, unknown> = {keep: 'ok'};
      for (let i = 0; i < 25; i++) {
        state[`__adk_internal_k${String(i).padStart(2, '0')}`] = i;
      }

      const cleaned = withoutInternalState(state);

      expect(cleaned).toEqual({keep: 'ok'});
      expect(debugSpy).toHaveBeenCalledOnce();
      const message = String(debugSpy.mock.calls[0]?.[0]);
      expect(message).toContain('(+5 more, 25 total)');
      expect(message).toContain('__adk_internal_k00');
      expect(message).not.toContain('__adk_internal_k24');
    });

    it('keeps own __proto__ safely without polluting Object.prototype', () => {
      const input = parseJson(
        '{"__proto__":{"polluted":true},"__adk_internal_x":1,"ok":2}',
      );

      const cleaned = withoutInternalState(input);

      expect(cleaned).toBeDefined();
      if (!cleaned) {
        throw new Error('Expected withoutInternalState to return an object');
      }
      expect(Object.getPrototypeOf(cleaned)).toBeNull();
      expect(Object.hasOwn(cleaned, '__proto__')).toBe(true);
      expect(cleaned['__proto__']).toEqual({polluted: true});
      expect(cleaned['ok']).toBe(2);
      expect(Object.hasOwn(cleaned, '__adk_internal_x')).toBe(false);
      expect('polluted' in {}).toBe(false);
    });
  });

  describe('publicState', () => {
    it('strips bare and scoped internal keys and returns a plain object', () => {
      const input: Record<string, unknown> = {
        keep: 1,
        'app:shared': 'ok',
        'user:pref': 'dark',
        __adk_internal_a: 'secret',
        'app:__adk_internal_b': 'secret',
        'user:__adk_internal_c': 'secret',
        'temp:__adk_internal_d': 'secret',
      };

      const result = publicState(input);

      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(result).toEqual({
        keep: 1,
        'app:shared': 'ok',
        'user:pref': 'dark',
      });
      expect(Object.hasOwn(input, '__adk_internal_a')).toBe(true);
    });

    it('returns an empty plain object for undefined', () => {
      const result = publicState(undefined);
      expect(result).toEqual({});
      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    });

    it('emits zero logs during routine egress redaction', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      publicState({keep: 1, __adk_internal_secret: 'x'});

      expect(debugSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('preserves own __proto__ via Object.defineProperty without re-parenting', () => {
      const input = parseJson(
        '{"__proto__":{"polluted":true},"__adk_internal_x":1,"ok":2}',
      );

      const result = publicState(input);

      expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
      expect(Object.hasOwn(result, '__proto__')).toBe(true);
      expect(result['__proto__']).toEqual({polluted: true});
      expect(result['ok']).toBe(2);
      expect(Object.hasOwn(result, '__adk_internal_x')).toBe(false);
      expect('polluted' in {}).toBe(false);
    });
  });

  describe('isCallerAllowedStateKey', () => {
    it.each(['theme', 'userName', 'count_1', 'nested.key'])(
      'allows ordinary key %s',
      (key) => {
        expect(isCallerAllowedStateKey(key)).toBe(true);
      },
    );

    it.each([
      'app:key',
      'user:key',
      'temp:key',
      '__adk_internal_key',
      'app:__adk_internal_key',
      'user:__adk_internal_key',
      'temp:__adk_internal_key',
      '__proto__',
      'constructor',
      'prototype',
      'app:__proto__',
      'user:constructor',
      'temp:prototype',
    ])('rejects disallowed key %s', (key) => {
      expect(isCallerAllowedStateKey(key)).toBe(false);
    });
  });

  describe('assertCallerAllowedStateKeys', () => {
    it.each([
      ['undefined', undefined],
      ['null', null],
      ['array', ['a']],
      ['string', 'text'],
      ['number', 42],
      ['Date', new Date()],
      ['Map', new Map()],
      ['custom prototype', Object.create({inherited: true})],
    ])('rejects non-plain input (%s)', (_label, input) => {
      expect(() => assertCallerAllowedStateKeys(input, 'stateDelta')).toThrow(
        InputValidationError,
      );
      expect(() => assertCallerAllowedStateKeys(input, 'stateDelta')).toThrow(
        /stateDelta must be a plain object/,
      );
    });

    it('accepts plain objects, null-prototype objects, and benign nested keys', () => {
      const nullProto: Record<string, unknown> = Object.create(null);
      nullProto['theme'] = 'dark';

      expect(() => assertCallerAllowedStateKeys({}, 'state')).not.toThrow();
      expect(() =>
        assertCallerAllowedStateKeys(nullProto, 'state'),
      ).not.toThrow();
      expect(() =>
        assertCallerAllowedStateKeys(
          {
            nested: {
              constructor: 'ok',
              prototype: 'ok',
              'app:label': 'ok',
              'user:label': 'ok',
              __adk_internal_label: 'ok',
            },
            items: [{constructor: 'ok'}, 1, 'text', null],
          },
          'state',
        ),
      ).not.toThrow();
    });

    it.each([
      'app:tenant',
      'user:pref',
      'temp:scratch',
      '__adk_internal_flag',
      'app:__adk_internal_flag',
      'constructor',
      'prototype',
      'app:__proto__',
    ])('rejects disallowed top-level key %s', (key) => {
      const state: Record<string, unknown> = Object.create(null);
      state[key] = 'val';

      expect(() => assertCallerAllowedStateKeys(state, 'stateDelta')).toThrow(
        InputValidationError,
      );
      expect(() => assertCallerAllowedStateKeys(state, 'stateDelta')).toThrow(
        `stateDelta contains disallowed state key ${JSON.stringify(key)}.`,
      );
    });

    it('rejects enumerable and non-enumerable top-level __proto__', () => {
      const enumerableProto = parseJson('{"__proto__":{"isAdmin":true}}');
      expect(() =>
        assertCallerAllowedStateKeys(enumerableProto, 'state'),
      ).toThrow(InputValidationError);

      const nonEnumerableProto: Record<string, unknown> = {};
      Object.defineProperty(nonEnumerableProto, '__proto__', {
        value: {isAdmin: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys(nonEnumerableProto, 'state'),
      ).toThrow(InputValidationError);
    });

    it('recursively rejects nested own __proto__ in objects and arrays', () => {
      const nestedEnumerable = parseJson(
        '{"profile":{"__proto__":{"isAdmin":true}}}',
      );
      expect(() =>
        assertCallerAllowedStateKeys(nestedEnumerable, 'state'),
      ).toThrow(InputValidationError);

      const nestedNonEnumerable: Record<string, unknown> = {};
      Object.defineProperty(nestedNonEnumerable, '__proto__', {
        value: {isAdmin: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys({profile: nestedNonEnumerable}, 'state'),
      ).toThrow(InputValidationError);

      const inArray = {
        items: [1, [parseJson('{"__proto__":{"isAdmin":true}}')]],
      };
      expect(() => assertCallerAllowedStateKeys(inArray, 'state')).toThrow(
        InputValidationError,
      );

      const arrayWithOwnProto: unknown[] = [];
      Object.defineProperty(arrayWithOwnProto, '__proto__', {
        value: {isAdmin: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys({items: arrayWithOwnProto}, 'state'),
      ).toThrow(InputValidationError);
    });

    it('rejects nested own __proto__ on non-plain objects and sparse arrays', () => {
      const dateWithOwnProto = new Date();
      Object.defineProperty(dateWithOwnProto, '__proto__', {
        value: {isAdmin: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys({createdAt: dateWithOwnProto}, 'state'),
      ).toThrow(InputValidationError);

      const customProtoObj = Object.create({inherited: true}) as Record<
        string,
        unknown
      >;
      Object.defineProperty(customProtoObj, '__proto__', {
        value: {isAdmin: true},
        enumerable: true,
      });
      expect(() =>
        assertCallerAllowedStateKeys({custom: customProtoObj}, 'state'),
      ).toThrow(InputValidationError);

      expect(() =>
        assertCallerAllowedStateKeys({createdAt: new Date()}, 'state'),
      ).not.toThrow();

      const sparseBad: unknown[] = [];
      sparseBad[10_000_000] = parseJson('{"__proto__":{"isAdmin":true}}');
      expect(() =>
        assertCallerAllowedStateKeys({items: sparseBad}, 'state'),
      ).toThrow(InputValidationError);

      const sparseClean: unknown[] = [];
      sparseClean[10_000_000] = {safe: true};
      expect(() =>
        assertCallerAllowedStateKeys({items: sparseClean}, 'state'),
      ).not.toThrow();

      const arrayWithExtraProp: unknown[] = [];
      Object.assign(arrayWithExtraProp, {
        extra: parseJson('{"__proto__":{"isAdmin":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys({items: arrayWithExtraProp}, 'state'),
      ).toThrow(InputValidationError);
    });

    it('handles cyclic objects and arrays without stack overflow', () => {
      const cyclicObj: Record<string, unknown> = {name: 'root'};
      cyclicObj['self'] = cyclicObj;
      expect(() =>
        assertCallerAllowedStateKeys(cyclicObj, 'state'),
      ).not.toThrow();

      const cyclicArr: unknown[] = [];
      cyclicArr.push(cyclicArr);
      expect(() =>
        assertCallerAllowedStateKeys({list: cyclicArr}, 'state'),
      ).not.toThrow();

      const cyclicWithProto: Record<string, unknown> = {
        bad: parseJson('{"__proto__":{"polluted":true}}'),
      };
      cyclicWithProto['self'] = cyclicWithProto;
      expect(() =>
        assertCallerAllowedStateKeys(cyclicWithProto, 'state'),
      ).toThrow(InputValidationError);
    });

    it('validates deeply nested objects and arrays without overflowing the call stack', () => {
      const depth = 15000;

      let deepObj: Record<string, unknown> = {leaf: 'ok'};
      for (let i = 0; i < depth; i++) {
        deepObj = {child: deepObj};
      }
      expect(() =>
        assertCallerAllowedStateKeys({root: deepObj}, 'state'),
      ).not.toThrow();

      let deepBadObj: Record<string, unknown> = parseJson(
        '{"__proto__":{"isAdmin":true}}',
      );
      for (let i = 0; i < depth; i++) {
        deepBadObj = {child: deepBadObj};
      }
      expect(() =>
        assertCallerAllowedStateKeys({root: deepBadObj}, 'state'),
      ).toThrow(InputValidationError);

      let deepArr: unknown[] = ['ok'];
      for (let i = 0; i < depth; i++) {
        deepArr = [deepArr];
      }
      expect(() =>
        assertCallerAllowedStateKeys({root: deepArr}, 'state'),
      ).not.toThrow();

      let deepBadArr: unknown[] = [parseJson('{"__proto__":{"isAdmin":true}}')];
      for (let i = 0; i < depth; i++) {
        deepBadArr = [deepBadArr];
      }
      expect(() =>
        assertCallerAllowedStateKeys({root: deepBadArr}, 'state'),
      ).toThrow(InputValidationError);
    });
  });
});
