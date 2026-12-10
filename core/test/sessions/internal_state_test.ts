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
import {runInNewContext} from 'node:vm';
import {afterEach, describe, expect, expectTypeOf, it, vi} from 'vitest';
import {
  isDangerousPrototypeKey,
  isProtoStateKey,
} from '../../src/sessions/internal_state.js';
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

  describe('isDangerousPrototypeKey', () => {
    it.each([
      '__proto__',
      'constructor',
      'prototype',
      'app:__proto__',
      'user:constructor',
      'temp:prototype',
    ])('returns true for %s', (key) => {
      expect(isDangerousPrototypeKey(key)).toBe(true);
    });

    it.each([
      '',
      'normalKey',
      'app:normalKey',
      'other:__proto__',
      'app:user:__proto__',
    ])('returns false for %s', (key) => {
      expect(isDangerousPrototypeKey(key)).toBe(false);
    });
  });

  describe('isProtoStateKey', () => {
    it.each(['__proto__', 'app:__proto__', 'user:__proto__', 'temp:__proto__'])(
      'returns true for %s',
      (key) => {
        expect(isProtoStateKey(key)).toBe(true);
      },
    );

    it.each([
      '',
      'normalKey',
      'app:normalKey',
      'constructor',
      'prototype',
      'app:constructor',
      'user:prototype',
      'temp:constructor',
      'other:__proto__',
      'app:user:__proto__',
    ])('returns false for %s', (key) => {
      expect(isProtoStateKey(key)).toBe(false);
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

    it('strips bare and scoped __proto__ keys alongside internal keys without mutating input or polluting Object.prototype', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const input = parseJson(
        '{"__proto__":{"polluted":true},"app:__proto__":{"polluted":true},"user:__proto__":{"polluted":true},"temp:__proto__":{"polluted":true},"__adk_internal_x":1,"ok":2}',
      );

      const cleaned = withoutInternalState(input);

      expect(cleaned).toBeDefined();
      if (!cleaned) {
        throw new Error('Expected withoutInternalState to return an object');
      }
      expect(Object.getPrototypeOf(cleaned)).toBeNull();
      expect(cleaned).toEqual({ok: 2});
      for (const droppedKey of [
        '__proto__',
        'app:__proto__',
        'user:__proto__',
        'temp:__proto__',
        '__adk_internal_x',
      ]) {
        expect(Object.hasOwn(cleaned, droppedKey)).toBe(false);
        expect(Object.hasOwn(input, droppedKey)).toBe(true);
      }
      expect('polluted' in {}).toBe(false);
      expect(debugSpy).toHaveBeenCalledOnce();
      const message = String(debugSpy.mock.calls[0]?.[0]);
      for (const droppedKey of [
        '__proto__',
        'app:__proto__',
        'user:__proto__',
        'temp:__proto__',
        '__adk_internal_x',
      ]) {
        expect(message).toContain(JSON.stringify(droppedKey));
      }
      expect(message).not.toContain('ok');
    });

    it('preserves bare and scoped constructor and prototype keys without logging', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const input: Record<string, unknown> = {
        constructor: 'sessionCtor',
        prototype: 'sessionProto',
        'app:constructor': 'appCtor',
        'user:prototype': 'userProto',
        'temp:constructor': 'tempCtor',
      };

      const cleaned = withoutInternalState(input);

      expect(cleaned).toBeDefined();
      if (!cleaned) {
        throw new Error('Expected withoutInternalState to return an object');
      }
      expect(Object.getPrototypeOf(cleaned)).toBeNull();
      expect(cleaned).toEqual(input);
      expect(debugSpy).not.toHaveBeenCalled();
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
    it.each([
      'theme',
      'userName',
      'count_1',
      'nested.key',
      'user:key',
      'temp:key',
    ])('allows ordinary, user:, and temp: key %s by default', (key) => {
      expect(isCallerAllowedStateKey(key)).toBe(true);
    });

    it('rejects app: key by default and allows it when allowAppState is true', () => {
      expect(isCallerAllowedStateKey('app:key')).toBe(false);
      expect(isCallerAllowedStateKey('app:key', {allowAppState: true})).toBe(
        true,
      );
    });

    it.each([
      '__adk_internal_key',
      'app:__adk_internal_key',
      'user:__adk_internal_key',
      'temp:__adk_internal_key',
      '__proto__',
      'constructor',
      'prototype',
      'app:__proto__',
      'app:constructor',
      'app:prototype',
      'user:__proto__',
      'user:constructor',
      'user:prototype',
      'temp:__proto__',
      'temp:constructor',
      'temp:prototype',
    ])('rejects disallowed key %s even when allowAppState is true', (key) => {
      expect(isCallerAllowedStateKey(key)).toBe(false);
      expect(isCallerAllowedStateKey(key, {allowAppState: true})).toBe(false);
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

    it('accepts user: and temp: scoped keys by default and rejects app: unless allowAppState is true', () => {
      expect(() =>
        assertCallerAllowedStateKeys(
          {
            'user:pref': 'dark',
            'temp:scratch': 'step-1',
          },
          'stateDelta',
        ),
      ).not.toThrow();

      expect(() =>
        assertCallerAllowedStateKeys({'app:tenant': 'acme'}, 'stateDelta'),
      ).toThrow(InputValidationError);

      expect(() =>
        assertCallerAllowedStateKeys(
          {
            'app:tenant': 'acme',
            'user:pref': 'dark',
            'temp:scratch': 'step-1',
          },
          'stateDelta',
          {allowAppState: true},
        ),
      ).not.toThrow();
    });

    it.each([
      '__adk_internal_flag',
      'app:__adk_internal_flag',
      'user:__adk_internal_flag',
      'temp:__adk_internal_flag',
      'constructor',
      'prototype',
      'app:__proto__',
      'user:constructor',
      'temp:prototype',
    ])('rejects disallowed top-level key %s', (key) => {
      const state: Record<string, unknown> = Object.create(null);
      state[key] = 'val';

      expect(() => assertCallerAllowedStateKeys(state, 'stateDelta')).toThrow(
        InputValidationError,
      );
      expect(() =>
        assertCallerAllowedStateKeys(state, 'stateDelta', {
          allowAppState: true,
        }),
      ).toThrow(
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

    it('rejects nested own __proto__ inside custom-prototype, class-instance, cross-realm, and spoofed-tag objects', () => {
      const customProto = Object.create({inherited: true}) as Record<
        string,
        unknown
      >;
      customProto['nested'] = parseJson('{"__proto__":{"polluted":true}}');
      expect(() =>
        assertCallerAllowedStateKeys({wrapper: customProto}, 'state'),
      ).toThrow(InputValidationError);

      class PayloadBox {
        readonly child: Record<string, unknown>;
        constructor(child: Record<string, unknown>) {
          this.child = child;
        }
      }
      expect(() =>
        assertCallerAllowedStateKeys(
          {box: new PayloadBox(parseJson('{"__proto__":{"polluted":true}}'))},
          'state',
        ),
      ).toThrow(InputValidationError);

      const crossRealmObj = runInNewContext(
        '({nested: JSON.parse(\'{"__proto__":{"polluted":true}}\')})',
      ) as unknown;
      expect(() =>
        assertCallerAllowedStateKeys({remote: crossRealmObj}, 'state'),
      ).toThrow(InputValidationError);

      const spoofedDate = Object.assign(Object.create({inherited: true}), {
        [Symbol.toStringTag]: 'Date',
        nested: parseJson('{"__proto__":{"polluted":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys({fakeDate: spoofedDate}, 'state'),
      ).toThrow(InputValidationError);

      for (const spoofedBuiltIn of [
        Object.create(Date.prototype) as Record<string, unknown>,
        Object.create(RegExp.prototype) as Record<string, unknown>,
        Object.create(Map.prototype) as Record<string, unknown>,
        Object.create(Set.prototype) as Record<string, unknown>,
        Object.create(Uint8Array.prototype) as Record<string, unknown>,
      ]) {
        spoofedBuiltIn['nested'] = parseJson('{"__proto__":{"polluted":true}}');
        expect(() =>
          assertCallerAllowedStateKeys({spoofed: spoofedBuiltIn}, 'state'),
        ).toThrow(InputValidationError);
      }

      const crossRealmRegExpProto = runInNewContext(
        'Object.assign(Object.create(null), {protoRef: RegExp.prototype})',
      ) as {protoRef: Record<string, unknown>};
      crossRealmRegExpProto.protoRef['nested'] = parseJson(
        '{"__proto__":{"polluted":true}}',
      );
      expect(() =>
        assertCallerAllowedStateKeys(
          {remoteProto: crossRealmRegExpProto.protoRef},
          'state',
        ),
      ).toThrow(InputValidationError);
    });

    it('skips child enumeration on typed arrays while traversing expando properties and Map/Set entries (including cross-realm)', () => {
      const largeBuf = Buffer.alloc(1024 * 1024);
      const largeUint8 = new Uint8Array(1024 * 1024);
      const crossRealmBuiltIns = runInNewContext(
        '({when: new Date(), pattern: /abc/g, map: new Map([["a", {ok: 1}]]), set: new Set(["a", {ok: 2}]), bytes: new Uint8Array(16), view: new DataView(new ArrayBuffer(16))})',
      ) as Record<string, unknown>;
      const valuesSpy = vi.spyOn(Object, 'values');

      expect(() =>
        assertCallerAllowedStateKeys(
          {
            buf: largeBuf,
            bytes: largeUint8,
            crossRealmBytes: crossRealmBuiltIns['bytes'],
          },
          'state',
        ),
      ).not.toThrow();

      // Object.values should only be called once for the top-level state object
      // and never for TypedArrays/Buffers.
      expect(valuesSpy).toHaveBeenCalledTimes(1);

      expect(() =>
        assertCallerAllowedStateKeys(
          {
            when: new Date(),
            pattern: /abc/,
            map: new Map([['a', 1]]),
            set: new Set(['a']),
            view: new DataView(new ArrayBuffer(4)),
            crossRealmWhen: crossRealmBuiltIns['when'],
            crossRealmPattern: crossRealmBuiltIns['pattern'],
            crossRealmMap: crossRealmBuiltIns['map'],
            crossRealmSet: crossRealmBuiltIns['set'],
            crossRealmView: crossRealmBuiltIns['view'],
          },
          'state',
        ),
      ).not.toThrow();

      const bufWithProto = Buffer.from('ok');
      Object.defineProperty(bufWithProto, '__proto__', {
        value: {polluted: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys({buf: bufWithProto}, 'state'),
      ).toThrow(InputValidationError);

      const uint8WithProto = new Uint8Array(4);
      Object.defineProperty(uint8WithProto, '__proto__', {
        value: {polluted: true},
        enumerable: false,
      });
      expect(() =>
        assertCallerAllowedStateKeys({bytes: uint8WithProto}, 'state'),
      ).toThrow(InputValidationError);

      for (const expandoTarget of [
        new Date(),
        /abc/,
        new Map(),
        new Set(),
        new DataView(new ArrayBuffer(4)),
        runInNewContext('new Date()') as object,
        runInNewContext('/abc/g') as object,
        runInNewContext('new DataView(new ArrayBuffer(4))') as object,
      ]) {
        Object.assign(expandoTarget, {
          nested: parseJson('{"__proto__":{"polluted":true}}'),
        });
        expect(() =>
          assertCallerAllowedStateKeys({target: expandoTarget}, 'state'),
        ).toThrow(InputValidationError);
      }

      const mapWithEvilValue = new Map<unknown, unknown>([
        ['ok', parseJson('{"__proto__":{"polluted":true}}')],
      ]);
      expect(() =>
        assertCallerAllowedStateKeys({map: mapWithEvilValue}, 'state'),
      ).toThrow(InputValidationError);

      const mapWithEvilKey = new Map<unknown, unknown>([
        [parseJson('{"__proto__":{"polluted":true}}'), 'ok'],
      ]);
      expect(() =>
        assertCallerAllowedStateKeys({map: mapWithEvilKey}, 'state'),
      ).toThrow(InputValidationError);

      const setWithEvilEntry = new Set<unknown>([
        parseJson('{"__proto__":{"polluted":true}}'),
      ]);
      expect(() =>
        assertCallerAllowedStateKeys({set: setWithEvilEntry}, 'state'),
      ).toThrow(InputValidationError);

      const crossRealmEvilMap = runInNewContext(
        'new Map([["k", JSON.parse(\'{"__proto__":{"polluted":true}}\')]])',
      ) as unknown;
      expect(() =>
        assertCallerAllowedStateKeys({remoteMap: crossRealmEvilMap}, 'state'),
      ).toThrow(InputValidationError);

      const crossRealmEvilSet = runInNewContext(
        'new Set([JSON.parse(\'{"__proto__":{"polluted":true}}\')])',
      ) as unknown;
      expect(() =>
        assertCallerAllowedStateKeys({remoteSet: crossRealmEvilSet}, 'state'),
      ).toThrow(InputValidationError);
    });

    it('rejects detached and out-of-bounds resizable DataView expando payloads', () => {
      const byteLengthGetter = Object.getOwnPropertyDescriptor(
        DataView.prototype,
        'byteLength',
      )?.get;
      if (!byteLengthGetter) {
        throw new Error('Expected DataView.prototype.byteLength getter');
      }

      const detachedBuf = new ArrayBuffer(8);
      const detachedDv = new DataView(detachedBuf);
      structuredClone(detachedBuf, {transfer: [detachedBuf]});
      expect(() => byteLengthGetter.call(detachedDv)).toThrow(TypeError);

      // Benign detached DataView passes while one with a nested __proto__ expando throws.
      expect(() =>
        assertCallerAllowedStateKeys({view: detachedDv}, 'state'),
      ).not.toThrow();

      Object.assign(detachedDv, {
        nested: parseJson('{"__proto__":{"polluted":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys({view: detachedDv}, 'state'),
      ).toThrow(InputValidationError);

      const crossRealmDetachedDv: object = runInNewContext(
        '(() => { const buf = new ArrayBuffer(8); const dv = new DataView(buf); buf.transfer(); return dv; })()',
      );
      expect(() => byteLengthGetter.call(crossRealmDetachedDv)).toThrow(
        TypeError,
      );
      Object.assign(crossRealmDetachedDv, {
        nested: parseJson('{"__proto__":{"polluted":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys(
          {remoteView: crossRealmDetachedDv},
          'state',
        ),
      ).toThrow(InputValidationError);

      const outOfBoundsDv: object = runInNewContext(
        '(() => { const buf = new HostArrayBuffer(16, {maxByteLength: 32}); const dv = new HostDataView(buf, 8, 8); buf.resize(4); return dv; })()',
        {HostArrayBuffer: ArrayBuffer, HostDataView: DataView},
      );
      expect(() => byteLengthGetter.call(outOfBoundsDv)).toThrow(TypeError);
      expect(() =>
        assertCallerAllowedStateKeys({view: outOfBoundsDv}, 'state'),
      ).not.toThrow();

      Object.assign(outOfBoundsDv, {
        nested: parseJson('{"__proto__":{"polluted":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys({view: outOfBoundsDv}, 'state'),
      ).toThrow(InputValidationError);

      const crossRealmOutOfBoundsDv: object = runInNewContext(
        '(() => { const buf = new ArrayBuffer(16, {maxByteLength: 32}); const dv = new DataView(buf, 8, 8); buf.resize(4); return dv; })()',
      );
      expect(() => byteLengthGetter.call(crossRealmOutOfBoundsDv)).toThrow(
        TypeError,
      );
      Object.assign(crossRealmOutOfBoundsDv, {
        nested: parseJson('{"__proto__":{"polluted":true}}'),
      });
      expect(() =>
        assertCallerAllowedStateKeys(
          {remoteView: crossRealmOutOfBoundsDv},
          'state',
        ),
      ).toThrow(InputValidationError);
    });

    it('narrows unknown state values to Record<string, unknown> on success', () => {
      const candidate: unknown = {theme: 'dark'};
      assertCallerAllowedStateKeys(candidate, 'stateDelta');
      expectTypeOf(candidate).toEqualTypeOf<Record<string, unknown>>();
      expect(candidate['theme']).toBe('dark');
    });
  });
});
