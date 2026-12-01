/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {z} from 'zod';
import {State, StateSchemaError} from '../../src/sessions/state.js';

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
});
