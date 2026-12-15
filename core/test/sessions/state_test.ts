/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, expectTypeOf, it} from 'vitest';
import {z} from 'zod';
import {State, StateSchemaError} from '../../src/sessions/state.js';
import {
  getDeltaWriteStamp,
  getStateWriteStamp,
} from '../../src/sessions/state_write_order.js';

describe('State', () => {
  describe('update', () => {
    it('preserves object references for delta and value', () => {
      const delta: Record<string, unknown> = {};
      const value: Record<string, unknown> = {};
      const state = new State(value, delta);

      const updates = {key: 'newValue'};
      state.update(updates);

      // Verify that the object passed to the constructor is mutated,
      // which confirms the reference was preserved.
      expect(delta['key']).toBe('newValue');
      expect(value['key']).toBe('newValue');

      // Verify state.get returns the updated value
      expect(state.get('key')).toBe('newValue');
    });

    it('handles multiple updates correctly', () => {
      const delta: Record<string, unknown> = {};
      const value: Record<string, unknown> = {};
      const state = new State(value, delta);

      state.update({key1: 'value1'});
      state.update({key2: 'value2', key1: 'value1_updated'});

      expect(delta['key1']).toBe('value1_updated');
      expect(delta['key2']).toBe('value2');
      expect(value['key1']).toBe('value1_updated');
      expect(value['key2']).toBe('value2');
    });
  });

  describe('own-key lookup', () => {
    const inheritedNames = [
      'toString',
      'constructor',
      'hasOwnProperty',
      '__proto__',
    ];

    it.each(inheritedNames)('has() is false for inherited %s', (name) => {
      expect(new State().has(name)).toBe(false);
    });

    it.each(inheritedNames)('get() misses inherited %s', (name) => {
      const state = new State();

      expect(state.get(name)).toBeUndefined();
      expect(state.get(name, 'x')).toBe('x');
    });

    it('finds a toString key that set() wrote', () => {
      const state = new State();

      state.set('toString', 'mine');

      expect(state.has('toString')).toBe(true);
      expect(state.get('toString')).toBe('mine');
    });

    it('finds a key held only in the initial value', () => {
      const state = new State({stored: 1});

      expect(state.has('stored')).toBe(true);
      expect(state.get('stored')).toBe(1);
    });

    it('finds a key held only in the delta', () => {
      const state = new State({}, {pending: 2});

      expect(state.has('pending')).toBe(true);
      expect(state.get('pending')).toBe(2);
    });

    it('prefers the delta over the stored value', () => {
      const state = new State({key: 'stored'}, {key: 'pending'});

      expect(state.get('key')).toBe('pending');
    });

    it('works on null-prototype maps', () => {
      const value: Record<string, unknown> = Object.create(null);
      value['key'] = 'v';
      const state = new State(value, Object.create(null));

      expect(state.has('key')).toBe(true);
      expect(state.get('key')).toBe('v');
      expect(state.has('toString')).toBe(false);
    });

    it('stores __proto__ as an own property in set() and update() without re-parenting plain maps', () => {
      const setValue: Record<string, unknown> = {};
      const setDelta: Record<string, unknown> = {};
      const setState = new State(setValue, setDelta);

      setState.set('__proto__', {polluted: true});

      expect(Object.getPrototypeOf(setValue)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(setDelta)).toBe(Object.prototype);
      expect(setValue['polluted']).toBeUndefined();
      expect(setDelta['polluted']).toBeUndefined();
      expect(Object.hasOwn(setValue, '__proto__')).toBe(true);
      expect(Object.hasOwn(setDelta, '__proto__')).toBe(true);
      expect(setState.get('__proto__')).toEqual({polluted: true});
      expect(Object.getPrototypeOf(setState.toRecord())).toBe(Object.prototype);

      const updateValue: Record<string, unknown> = {};
      const updateDelta: Record<string, unknown> = {};
      const updateState = new State(updateValue, updateDelta);
      const parsed = JSON.parse(
        '{"__proto__":{"polluted":true},"ok":1}',
      ) as Record<string, unknown>;

      updateState.update(parsed);

      expect(Object.getPrototypeOf(updateValue)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(updateDelta)).toBe(Object.prototype);
      expect(updateValue['polluted']).toBeUndefined();
      expect(updateDelta['polluted']).toBeUndefined();
      expect(Object.hasOwn(updateValue, '__proto__')).toBe(true);
      expect(Object.hasOwn(updateDelta, '__proto__')).toBe(true);
      expect(updateState.get('__proto__')).toEqual({polluted: true});
      expect(updateState.get('ok')).toBe(1);
    });
  });

  describe('schema validation', () => {
    const schema = z.object({
      count: z.number(),
    });

    it('exempts ADK-internal keys in set, update, and validateDelta', () => {
      const state = new State({}, {}, schema);

      expect(() =>
        state.set('__adk_internal_checkpoint', {step: 1}),
      ).not.toThrow();
      expect(() =>
        state.update({
          count: 2,
          __adk_internal_meta: 'ok',
          'temp:__adk_internal_scratch': true,
        }),
      ).not.toThrow();
      expect(() =>
        state.validateDelta({
          count: 3,
          __adk_internal_cursor: 'c1',
          'app:__adk_internal_flag': true,
          'user:__adk_internal_flag': false,
        }),
      ).not.toThrow();
      expect(state.get('__adk_internal_checkpoint')).toEqual({step: 1});
      expect(state.get('count')).toBe(2);
    });

    it('still throws StateSchemaError for undeclared non-internal keys and wrong types', () => {
      const state = new State({}, {}, schema);

      expect(() => state.set('undeclared', 'value')).toThrow(StateSchemaError);
      expect(() => state.set('count', 'notANumber')).toThrow(StateSchemaError);
      expect(() => state.update({undeclared: 1})).toThrow(StateSchemaError);
      expect(() => state.validateDelta({count: 'wrong'})).toThrow(
        StateSchemaError,
      );
    });
  });

  describe('__proto__ write hardening', () => {
    it('defines __proto__ as an own property in set() without mutating prototypes', () => {
      const value: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);

      state.set('__proto__', {polluted: true});

      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(delta)).toBe(Object.prototype);
      expect('polluted' in value).toBe(false);
      expect('polluted' in delta).toBe(false);
      expect(Object.hasOwn(value, '__proto__')).toBe(true);
      expect(Object.hasOwn(delta, '__proto__')).toBe(true);
      expect(state.get('__proto__')).toEqual({polluted: true});
    });

    it('defines __proto__ as an own property in update() without mutating prototypes', () => {
      const value: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);
      const parsedDelta: Record<string, unknown> = JSON.parse(
        '{"__proto__":{"polluted":true},"safe":"ok"}',
      );

      state.update(parsedDelta);

      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(delta)).toBe(Object.prototype);
      expect('polluted' in value).toBe(false);
      expect('polluted' in delta).toBe(false);
      expect(Object.hasOwn(value, '__proto__')).toBe(true);
      expect(Object.hasOwn(delta, '__proto__')).toBe(true);
      expect(state.get('__proto__')).toEqual({polluted: true});
      expect(state.get('safe')).toBe('ok');

      const record = state.toRecord();
      expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      expect('polluted' in record).toBe(false);
      expect(Object.hasOwn(record, '__proto__')).toBe(true);
    });
  });

  describe('setDefault', () => {
    it('returns an existing stored value without recording a delta or a write stamp', () => {
      const value: Record<string, unknown> = {color: 'blue'};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);

      expect(state.setDefault('color', 'red')).toBe('blue');

      expect(state.hasDelta()).toBe(false);
      expect(delta).toEqual({});
      expect(value).toEqual({color: 'blue'});
      expect(getStateWriteStamp(value, 'color')).toBeUndefined();
      expect(getDeltaWriteStamp(delta, 'color')).toBeUndefined();
    });

    it('prefers a pending delta value over the stored value and records no stamp', () => {
      const value: Record<string, unknown> = {color: 'stored'};
      const delta: Record<string, unknown> = {color: 'pending'};
      const state = new State(value, delta);

      expect(state.setDefault('color', 'red')).toBe('pending');

      expect(value).toEqual({color: 'stored'});
      expect(delta).toEqual({color: 'pending'});
      expect(getStateWriteStamp(value, 'color')).toBeUndefined();
      expect(getDeltaWriteStamp(delta, 'color')).toBeUndefined();
    });

    it.each([undefined, null, 0, false, ''])(
      'returns an own key that holds %j without overwriting it',
      (held) => {
        const value: Record<string, unknown> = {flag: held};
        const delta: Record<string, unknown> = {};
        const state = new State(value, delta);

        const result = state.setDefault('flag', 'replacement');

        expectTypeOf(result).toEqualTypeOf<string | undefined>();
        expect(result).toBe(held);
        expect(value['flag']).toBe(held);
        expect(state.hasDelta()).toBe(false);
        expect(delta).toEqual({});
      },
    );

    it('stores the default for a missing key in the value and the delta with equal stamps', () => {
      const value: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);

      expect(state.setDefault('color', 'red')).toBe('red');

      expect(value).toEqual({color: 'red'});
      expect(delta).toEqual({color: 'red'});
      expect(state.hasDelta()).toBe(true);
      const stateStamp = getStateWriteStamp(value, 'color');
      expect(stateStamp).toEqual(expect.any(Number));
      expect(getDeltaWriteStamp(delta, 'color')).toBe(stateStamp);
    });

    it('stores undefined as an own key when the default is omitted', () => {
      const value: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);

      expect(state.setDefault('color')).toBeUndefined();

      expect(Object.hasOwn(value, 'color')).toBe(true);
      expect(Object.hasOwn(delta, 'color')).toBe(true);
      expect(state.has('color')).toBe(true);
      expect(state.setDefault('color', 'red')).toBeUndefined();
    });

    it.each(['toString', 'constructor', 'hasOwnProperty', '__proto__'])(
      'stores the default for the inherited name %s once and then returns it',
      (name) => {
        const state = new State();

        expect(state.has(name)).toBe(false);
        expect(state.setDefault(name, 'first')).toBe('first');
        expect(state.has(name)).toBe(true);
        expect(state.setDefault(name, 'second')).toBe('first');
        expect(state.get(name)).toBe('first');
      },
    );

    it('stores an object default under __proto__ as an own property without mutating prototypes', () => {
      const value: Record<string, unknown> = {};
      const delta: Record<string, unknown> = {};
      const state = new State(value, delta);

      expect(state.setDefault('__proto__', {polluted: true})).toEqual({
        polluted: true,
      });

      expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(delta)).toBe(Object.prototype);
      expect(Object.hasOwn(value, '__proto__')).toBe(true);
      expect(Object.hasOwn(delta, '__proto__')).toBe(true);
      expect('polluted' in value).toBe(false);
      expect('polluted' in delta).toBe(false);
      expect(state.setDefault('__proto__', 'second')).toEqual({polluted: true});
    });

    describe('with a schema', () => {
      const schema = z.object({
        counter: z.number().positive(),
        label: z.string(),
      });

      it('throws StateSchemaError for a default that violates the schema and writes nothing', () => {
        const value: Record<string, unknown> = {};
        const delta: Record<string, unknown> = {};
        const state = new State(value, delta, schema);

        expect(() => state.setDefault('undeclared', 'x')).toThrow(
          StateSchemaError,
        );
        expect(() => state.setDefault('label', 123)).toThrow(StateSchemaError);

        expect(state.has('undeclared')).toBe(false);
        expect(state.has('label')).toBe(false);
        expect(value).toEqual({});
        expect(delta).toEqual({});
      });

      it('returns an existing value without validating the unused default', () => {
        const state = new State({counter: 5}, {}, schema);

        expect(state.setDefault('counter', -10)).toBe(5);
        expect(state.hasDelta()).toBe(false);
      });
    });
  });
});
