/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {genaiSchemaToJsonSchema} from '@google/adk';
import type {Schema} from '@google/genai';
import {describe, expect, it} from 'vitest';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

describe('genaiSchemaToJsonSchema', () => {
  it('defines __proto__, constructor, and toString top-level keys without mutating prototypes', () => {
    const input: Schema = JSON.parse(
      '{"type": "OBJECT", "__proto__": {"polluted": true}, "constructor": "ctor", "toString": "str"}',
    );

    const out = genaiSchemaToJsonSchema(input);

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.hasOwn(out, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')).toEqual({
      value: {polluted: true},
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in out).toBe(false);
    expect(Object.hasOwn(out, 'constructor')).toBe(true);
    expect(out['constructor']).toBe('ctor');
    expect(Object.hasOwn(out, 'toString')).toBe(true);
    expect(out['toString']).toBe('str');
    expect(out['type']).toBe('object');
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('defines __proto__, constructor, and toString property schemas without mutating prototypes', () => {
    const input: Schema = JSON.parse(
      '{"type": "OBJECT", "properties": {"__proto__": {"type": "OBJECT", "properties": {"polluted": {"type": "BOOLEAN"}}}, "constructor": {"type": "STRING"}, "toString": {"type": "NUMBER"}}}',
    );

    const out = genaiSchemaToJsonSchema(input);
    const properties = out['properties'];
    if (!isRecord(properties)) {
      throw new Error('Expected converted schema to include properties');
    }

    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(properties, '__proto__')).toEqual({
      value: {
        type: 'object',
        properties: {polluted: {type: 'boolean'}},
      },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in properties).toBe(false);
    expect(Object.hasOwn(properties, 'constructor')).toBe(true);
    expect(properties['constructor']).toEqual({type: 'string'});
    expect(Object.hasOwn(properties, 'toString')).toBe(true);
    expect(properties['toString']).toEqual({type: 'number'});
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it.each(['toString', 'constructor', '__proto__', 'valueOf'])(
    'omits type when schema.type is inherited Object.prototype key %s',
    (rawType) => {
      const plainInput: Schema = JSON.parse(JSON.stringify({type: rawType}));
      const plainOut = genaiSchemaToJsonSchema(plainInput);
      expect(Object.hasOwn(plainOut, 'type')).toBe(false);
      expect(plainOut['type']).toBeUndefined();

      const nullableInput: Schema = JSON.parse(
        JSON.stringify({type: rawType, nullable: true}),
      );
      const nullableOut = genaiSchemaToJsonSchema(nullableInput);
      expect(Object.hasOwn(nullableOut, 'type')).toBe(false);
      expect(nullableOut['type']).toBeUndefined();
    },
  );

  it('ignores inherited type and nullable properties from the prototype chain', () => {
    const inheritedBoth: Schema = Object.create({
      type: 'STRING',
      nullable: true,
    });
    expect(genaiSchemaToJsonSchema(inheritedBoth)).toEqual({});

    const inheritedNullable: Schema = Object.assign(
      Object.create({nullable: true}),
      {type: 'STRING'},
    );
    expect(genaiSchemaToJsonSchema(inheritedNullable)).toEqual({
      type: 'string',
    });

    const inheritedType: Schema = Object.assign(
      Object.create({type: 'STRING'}),
      {nullable: true},
    );
    expect(genaiSchemaToJsonSchema(inheritedType)).toEqual({});
  });
});

it('converts boolean enum literals without coercing string choices', () => {
  const schema: Schema = JSON.parse(
    '{"type":"OBJECT","properties":{"enabled":{"type":"BOOLEAN","enum":["false","true"]},"label":{"type":"STRING","enum":["false"]}}}',
  );
  expect(genaiSchemaToJsonSchema(schema)).toEqual({
    type: 'object',
    properties: {
      enabled: {type: 'boolean', enum: [false, true]},
      label: {type: 'string', enum: ['false']},
    },
  });
});
