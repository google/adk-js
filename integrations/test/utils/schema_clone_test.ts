/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';

import {cloneSchemaRecord} from '../../src/utils/schema_clone.js';

describe('cloneSchemaRecord', () => {
  it('defines __proto__, constructor, and toString as own properties when falling back past non-clonable values', () => {
    const marker = Symbol('schemaMarker');
    const source: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":"ctor","toString":"str","properties":{"__proto__":{"type":"STRING"}}}',
    );
    source['validate'] = () => true;
    source['marker'] = marker;

    const cloned = cloneSchemaRecord(source);

    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
    expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(cloned, '__proto__')).toEqual({
      value: {polluted: true},
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in cloned).toBe(false);
    expect(Object.hasOwn(cloned, 'constructor')).toBe(true);
    expect(cloned['constructor']).toBe('ctor');
    expect(Object.hasOwn(cloned, 'toString')).toBe(true);
    expect(cloned['toString']).toBe('str');
    expect(Object.hasOwn(cloned, 'validate')).toBe(false);
    expect(Object.hasOwn(cloned, 'marker')).toBe(false);

    const properties = cloned['properties'];
    if (typeof properties !== 'object' || properties === null) {
      throw new Error('Expected cloned schema to include properties');
    }
    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(properties, '__proto__')).toEqual({
      value: {type: 'STRING'},
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('preserves cyclic __proto__ references when cloning schemas with functions', () => {
    const source: Record<string, unknown> = {
      validate: () => true,
    };
    Object.defineProperty(source, '__proto__', {
      value: source,
      enumerable: true,
      writable: true,
      configurable: true,
    });

    const cloned = cloneSchemaRecord(source);

    expect(Object.getPrototypeOf(cloned)).toBe(Object.prototype);
    expect(Object.hasOwn(cloned, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(cloned, '__proto__')?.value).toBe(
      cloned,
    );
  });
});
