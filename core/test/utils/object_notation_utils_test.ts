/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  toCamelCase,
  toSnakeCase,
  toSnakeCaseKey,
} from '../../src/utils/object_notation_utils.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

describe('toCamelCase', () => {
  it('converts snake_case to camelCase', () => {
    const obj = {snake_case: 'value', another_key: 'another_value'};

    expect(toCamelCase(obj)).toEqual({
      snakeCase: 'value',
      anotherKey: 'another_value',
    });
  });

  it('preserves keys when specified', () => {
    const obj = {
      snake_case: {another_snake_case: 'value'},
      another_key: 'another_value',
    };

    expect(toCamelCase(obj, ['snake_case'])).toEqual({
      snakeCase: {another_snake_case: 'value'},
      anotherKey: 'another_value',
    });
  });

  it('handles nested objects', () => {
    const obj = {snake_case: {nested_key: 'nested_value'}};

    expect(toCamelCase(obj)).toEqual({snakeCase: {nestedKey: 'nested_value'}});
  });

  it('handles arrays', () => {
    const obj = {snake_case: [{nested_key: 'nested_value'}]};

    expect(toCamelCase(obj)).toEqual({
      snakeCase: [{nestedKey: 'nested_value'}],
    });
  });

  it('handles top-level arrays', () => {
    const obj = [{snake_case: 'value'}];
    expect(toCamelCase(obj)).toEqual([{snakeCase: 'value'}]);
  });

  it('preserves keys using dot notation', () => {
    const obj = {
      snake_case: {
        nested_key: {
          nested_nested_key: 'value',
        },
        another_nested: 'value',
      },
    };
    expect(toCamelCase(obj, ['snake_case.nested_key'])).toEqual({
      snakeCase: {
        nestedKey: {
          nested_nested_key: 'value',
        },
        anotherNested: 'value',
      },
    });
  });

  it('handles primitives', () => {
    expect(toCamelCase('string')).toBe('string');
    expect(toCamelCase(123)).toBe(123);
    expect(toCamelCase(null)).toBe(null);
    expect(toCamelCase(undefined)).toBe(undefined);
  });

  it('defines __proto__, constructor, and toString as own data properties', () => {
    const input: unknown = JSON.parse(
      '{"__proto__": {"polluted": true}, "constructor": {"nested_key": 1}, "toString": "ok"}',
    );
    const result = toCamelCase(input);
    if (!isRecord(result)) {
      throw new Error('Expected toCamelCase result to be an object');
    }

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '_Proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '_Proto__')).toEqual({
      value: {polluted: true},
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in result).toBe(false);
    expect(Object.hasOwn(result, 'constructor')).toBe(true);
    expect(result['constructor']).toEqual({nestedKey: 1});
    expect(Object.hasOwn(result, 'toString')).toBe(true);
    expect(result['toString']).toBe('ok');
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });
});

describe('toSnakeCase', () => {
  it('converts camelCase to snake_case', () => {
    const obj = {camelCase: 'value', anotherKey: 'another_value'};

    expect(toSnakeCase(obj)).toEqual({
      camel_case: 'value',
      another_key: 'another_value',
    });
  });

  it('preserves keys when specified', () => {
    const obj = {
      camelCase: {
        anotherCamelCase: 'anotherCamelCase',
      },
      anotherKey: 'another_value',
    };

    expect(toSnakeCase(obj, ['camelCase'])).toEqual({
      camel_case: {
        anotherCamelCase: 'anotherCamelCase',
      },
      another_key: 'another_value',
    });
  });

  it('handles nested objects', () => {
    const obj = {camelCase: {nestedKey: 'nested_value'}};

    expect(toSnakeCase(obj)).toEqual({
      camel_case: {nested_key: 'nested_value'},
    });
  });

  it('handles arrays', () => {
    const obj = {camelCase: [{nestedKey: 'nested_value'}]};

    expect(toSnakeCase(obj)).toEqual({
      camel_case: [{nested_key: 'nested_value'}],
    });
  });

  it('handles top-level arrays', () => {
    const obj = [{camelCase: 'value'}];
    expect(toSnakeCase(obj)).toEqual([{camel_case: 'value'}]);
  });

  it('preserves keys using dot notation', () => {
    const obj = {
      camelCase: {
        nestedKey: {
          nestedNestedKey: 'value',
        },
        anotherNested: 'value',
      },
    };
    expect(toSnakeCase(obj, ['camelCase.nestedKey'])).toEqual({
      camel_case: {
        nested_key: {
          nestedNestedKey: 'value',
        },
        another_nested: 'value',
      },
    });
  });

  it('handles primitives', () => {
    expect(toSnakeCase('string')).toBe('string');
    expect(toSnakeCase(123)).toBe(123);
    expect(toSnakeCase(null)).toBe(null);
    expect(toSnakeCase(undefined)).toBe(undefined);
  });

  it('defines __proto__, constructor, and toString as own properties without mutating prototypes', () => {
    const input: unknown = JSON.parse(
      '{"__proto__": {"polluted": true}, "constructor": {"nestedKey": 1}, "toString": "ok"}',
    );
    const result = toSnakeCase(input);
    if (!isRecord(result)) {
      throw new Error('Expected toSnakeCase result to be an object');
    }

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')).toEqual({
      value: {polluted: true},
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in result).toBe(false);
    expect(Object.hasOwn(result, 'constructor')).toBe(true);
    expect(result['constructor']).toEqual({nested_key: 1});
    expect(Object.hasOwn(result, 'to_string')).toBe(true);
    expect(result['to_string']).toBe('ok');
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('defines keys normalizing to __proto__ as own properties', () => {
    const input: unknown = JSON.parse('{"--proto--": {"polluted": true}}');
    const result = toSnakeCase(input);
    if (!isRecord(result)) {
      throw new Error('Expected toSnakeCase result to be an object');
    }

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual(
      {polluted: true},
    );
    expect('polluted' in result).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('defines preserved __proto__ keys as own properties without mutating prototypes', () => {
    const input: unknown = JSON.parse('{"__proto__": {"camelKey": true}}');
    const result = toSnakeCase(input, ['__proto__']);
    if (!isRecord(result)) {
      throw new Error('Expected toSnakeCase result to be an object');
    }

    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(Object.hasOwn(result, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(result, '__proto__')?.value).toEqual(
      {camelKey: true},
    );
    expect('camelKey' in result).toBe(false);
    expect(Object.hasOwn(Object.prototype, 'camelKey')).toBe(false);
  });
});

describe('toSnakeCaseKey', () => {
  it('converts camelCase, PascalCase, acronyms, and hyphenated keys to snake_case', () => {
    expect(toSnakeCaseKey('apiKey')).toBe('api_key');
    expect(toSnakeCaseKey('XApiKey')).toBe('x_api_key');
    expect(toSnakeCaseKey('X-Api-Key')).toBe('x_api_key');
    expect(toSnakeCaseKey('Proxy-Authorization')).toBe('proxy_authorization');
    expect(toSnakeCaseKey('user:apiKey')).toBe('user:api_key');
  });
});
