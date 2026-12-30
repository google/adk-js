/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {
  dereferenceSchema,
  openApiSchemaToGeminiSchema,
  resolveJsonPointer,
  toGeminiSchema,
} from '../../src/utils/gemini_schema_util.js';

interface MCPToolSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

describe('toGeminiSchema', () => {
  it('converts a simple object schema with explicit type', () => {
    const input: MCPToolSchema = {
      type: 'object',
      properties: {
        name: {type: 'string'},
        age: {type: 'number'},
      },
      required: ['name'],
    };

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        name: {type: Type.STRING},
        age: {type: Type.NUMBER},
      },
      required: ['name'],
    });
  });

  it('infers OBJECT type from properties when type is missing', () => {
    const input = {
      properties: {
        name: {type: 'string'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        name: {type: Type.STRING},
      },
    });
  });

  it('infers ARRAY type from items when type is missing', () => {
    const input = {
      items: {type: 'string'},
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.STRING},
    });
  });

  it('handles optional types (anyOf with null) by picking the non-null type', () => {
    const input = {
      anyOf: [{type: 'string'}, {type: 'null'}],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    // Should resolve to STRING
    expect(schema).toEqual({
      type: Type.STRING,
      nullable: true,
    });
  });

  it('handles optional types (anyOf with null) reverse order', () => {
    const input = {
      anyOf: [{type: 'null'}, {type: 'string'}],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      nullable: true,
    });
  });

  it('keeps the description beside an optional anyOf', () => {
    // The shape Pydantic emits for an `Optional[str] = None` parameter.
    const input = {
      type: 'object',
      properties: {
        pageToken: {
          anyOf: [{type: 'string'}, {type: 'null'}],
          default: null,
          description: 'Token of the page to fetch.',
          title: 'Page Token',
        },
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema?.properties?.pageToken).toEqual({
      type: Type.STRING,
      description: 'Token of the page to fetch.',
      nullable: true,
    });
  });

  it('keeps the constraints beside an optional anyOf', () => {
    const input = {
      anyOf: [{type: 'array', items: {type: 'string'}}, {type: 'null'}],
      description: 'Tags to filter by.',
      maxItems: 3,
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.STRING},
      description: 'Tags to filter by.',
      maxItems: '3',
      nullable: true,
    });
  });

  it('prefers the description beside an optional anyOf over the branch', () => {
    const fromBranch = toGeminiSchema({
      anyOf: [{type: 'string', description: 'branch'}, {type: 'null'}],
    } as unknown as MCPToolSchema);
    expect(fromBranch?.description).toBe('branch');

    const fromParent = toGeminiSchema({
      anyOf: [{type: 'string', description: 'branch'}, {type: 'null'}],
      description: 'parent',
    } as unknown as MCPToolSchema);
    expect(fromParent?.description).toBe('parent');
  });

  it('handles anyOf with null only', () => {
    const input = {
      anyOf: [{type: 'null'}],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.NULL,
    });
  });

  it('handles nested complex schemas with missing types', () => {
    const input = {
      // Missing top-level type, inferred as OBJECT
      properties: {
        tags: {
          // Missing array type, inferred as ARRAY
          items: {type: 'string'},
        },
        metadata: {
          // Optional object via anyOf
          anyOf: [
            {
              properties: {created: {type: 'string'}},
            },
            {type: 'null'},
          ],
        },
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        tags: {
          type: Type.ARRAY,
          items: {type: Type.STRING},
        },
        metadata: {
          type: Type.OBJECT,
          properties: {
            created: {type: Type.STRING},
          },
          nullable: true,
        },
      },
    });
  });

  it('handles $ref by defaulting to OBJECT', () => {
    const input = {
      $ref: '#/definitions/MyType',
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {},
    });
  });

  it('handles array-typed type field with null – picks non-null type', () => {
    const input = {
      type: ['string', 'null'],
      description: 'an optional string',
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      description: 'an optional string',
      nullable: true,
    });
  });

  it('handles array-typed type field without null – picks the single non-null type', () => {
    const input = {
      type: ['integer'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.INTEGER,
      description: undefined,
    });
  });

  it('handles array-typed type field with case-insensitive NULL', () => {
    const input = {
      type: ['boolean', 'NULL'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.BOOLEAN,
      description: undefined,
      nullable: true,
    });
  });

  it('handles array-typed type field with reverse order', () => {
    const input = {
      type: ['null', 'boolean'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.BOOLEAN,
      description: undefined,
      nullable: true,
    });
  });

  it('handles array-typed type field with only null', () => {
    const input = {
      type: ['null'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.NULL,
      description: undefined,
    });
  });

  it('handles type null', () => {
    const input = {
      type: 'null',
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.NULL,
      description: undefined,
    });
  });

  it('handles empty items schema for arrays (e.g., items: {}) without crashing', () => {
    const input = {
      type: 'array',
      items: {}, // valid JSON Schema meaning "any", seen in AWS MCP server
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    // For empty items schema, items type becomes TYPE_UNSPECIFIED
    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.TYPE_UNSPECIFIED},
    });
  });

  it('handles TYPE_UNSPECIFIED when without type and without anyOf', () => {
    const input = {
      description: 'only description',
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.TYPE_UNSPECIFIED,
      description: 'only description',
    });
  });

  it('handles type array with multiple non-null types via anyOf', () => {
    const input = {
      type: ['string', 'integer', 'null'],
      description: 'multi-type field',
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      description: 'multi-type field',
      anyOf: [{type: Type.STRING}, {type: Type.INTEGER}, {type: Type.NULL}],
    });
  });

  it('handles type array with multiple non-null types in reverse order via anyOf', () => {
    const input = {
      type: ['null', 'integer', 'string'],
      description: 'multi-type field',
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      description: 'multi-type field',
      anyOf: [{type: Type.NULL}, {type: Type.INTEGER}, {type: Type.STRING}],
    });
  });

  it('handles type array with multiple non-null types without null', () => {
    const input = {
      type: ['string', 'integer'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      anyOf: [{type: Type.STRING}, {type: Type.INTEGER}],
    });
  });

  it('handles anyOf with multiple non-null types and null', () => {
    const input = {
      anyOf: [{type: 'string'}, {type: 'integer'}, {type: 'null'}],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      anyOf: [{type: Type.STRING}, {type: Type.INTEGER}, {type: Type.NULL}],
    });
  });

  it('handles enum-only schema (no type field) without crashing', () => {
    const input = {
      enum: ['red', 'green', 'blue'],
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      enum: ['red', 'green', 'blue'],
    });
  });

  it('handles enum-only schema with description', () => {
    const input = {
      description: 'A color value',
      enum: ['red', 'green', 'blue'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      description: 'A color value',
      enum: ['red', 'green', 'blue'],
    });
  });

  it('handles enum-only schema with mixed types (no type inferred)', () => {
    const input = {
      enum: ['red', 1, true],
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.TYPE_UNSPECIFIED,
      enum: ['red', '1', 'true'],
    });
  });

  it('handles enum with explicit type field', () => {
    const input = {
      type: 'string' as const,
      enum: ['asc', 'desc'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      enum: ['asc', 'desc'],
    });
  });

  it('drops a null member from a string-typed enum', () => {
    const input = {
      type: 'string' as const,
      enum: ['a', null],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      enum: ['a'],
    });
  });

  it('drops a null member from a nullable string enum', () => {
    const input = {
      type: ['string', 'null'],
      enum: ['a', null],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      nullable: true,
      enum: ['a'],
    });
  });

  it('drops a null enum member on a nested property', () => {
    const input = {
      type: 'object' as const,
      properties: {
        status: {type: 'string', enum: ['open', null]},
      },
    };

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        status: {type: Type.STRING, enum: ['open']},
      },
    });
  });

  it('yields an empty enum when every string enum member is null', () => {
    const input = {
      type: 'string' as const,
      enum: [null],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.STRING,
      enum: [],
    });
  });

  it('keeps stringified members on a non-string enum', () => {
    const input = {
      type: 'integer' as const,
      enum: [1, 2],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.INTEGER,
      enum: ['1', '2'],
    });
  });

  it('drops a null member from an integer-typed enum', () => {
    const input = {
      type: 'integer' as const,
      enum: [1, null],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.INTEGER,
      enum: ['1'],
    });
  });

  it('drops a null member from an enum with no declared type', () => {
    const input = {
      enum: ['a', null],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.TYPE_UNSPECIFIED,
      enum: ['a'],
    });
  });

  it('handles const-only schema with string value', () => {
    const input = {
      const: 'fixed-value',
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    // const is not a Gemini Schema field; type is inferred from the const value
    // and the value is forwarded as a single-element enum
    expect(schema).toEqual({
      type: Type.STRING,
      enum: ['fixed-value'],
    });
  });

  it('handles const-only schema with numeric value', () => {
    const input = {
      const: 42,
    };

    expect(() =>
      toGeminiSchema(input as unknown as MCPToolSchema),
    ).not.toThrow();

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.NUMBER,
      enum: ['42'],
    });
  });

  it('handles anyOf with multiple non-null object types', () => {
    const input = {
      anyOf: [
        {type: 'object', properties: {a: {type: 'string'}}},
        {type: 'string'},
      ],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      anyOf: [
        {type: Type.OBJECT, properties: {a: {type: Type.STRING}}},
        {type: Type.STRING},
      ],
    });
  });

  it('converts a boolean true branch inside anyOf to an object schema', () => {
    const input = {anyOf: [true]} as unknown as MCPToolSchema;

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({type: Type.OBJECT, properties: {}});
  });

  it('converts a boolean false branch inside anyOf to an object schema', () => {
    const input = {anyOf: [false]} as unknown as MCPToolSchema;

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({type: Type.OBJECT, properties: {}});
  });

  it('keeps an anyOf with a boolean branch nullable', () => {
    const input = {anyOf: [true, {type: 'null'}]} as unknown as MCPToolSchema;

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      nullable: true,
      properties: {},
    });
  });

  it('converts a boolean branch alongside a typed branch', () => {
    const input = {anyOf: [true, {type: 'string'}]} as unknown as MCPToolSchema;

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      anyOf: [{type: Type.OBJECT, properties: {}}, {type: Type.STRING}],
    });
  });

  it('converts every boolean branch of an all-boolean anyOf', () => {
    const input = {anyOf: [true, false]} as unknown as MCPToolSchema;

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      anyOf: [
        {type: Type.OBJECT, properties: {}},
        {type: Type.OBJECT, properties: {}},
      ],
    });
  });

  it('converts a boolean member of a type array', () => {
    const input = {type: [true]} as unknown as MCPToolSchema;

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({type: Type.OBJECT, properties: {}});
  });

  it('converts a boolean member alongside a named type', () => {
    const input = {type: [true, 'string']} as unknown as MCPToolSchema;

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      anyOf: [{type: Type.OBJECT, properties: {}}, {type: Type.STRING}],
    });
  });

  it('converts a boolean branch on a nested property', () => {
    const input: MCPToolSchema = {
      type: 'object',
      properties: {a: {anyOf: [true]}},
    };

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {a: {type: Type.OBJECT, properties: {}}},
    });
  });

  it('converts a boolean branch inside array items', () => {
    const input = {
      type: 'array',
      items: {anyOf: [true]},
    } as unknown as MCPToolSchema;

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.OBJECT, properties: {}},
    });
  });

  it('converts a boolean true property schema to an object schema', () => {
    const input: MCPToolSchema = {
      type: 'object',
      properties: {
        model: true,
      },
    };

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        model: {type: Type.OBJECT, properties: {}},
      },
    });
  });

  it('converts a boolean false property schema to an object schema without throwing', () => {
    const input: MCPToolSchema = {
      type: 'object',
      properties: {
        anything: false,
      },
    };

    expect(() => toGeminiSchema(input)).not.toThrow();

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        anything: {type: Type.OBJECT, properties: {}},
      },
    });
  });

  it('converts a boolean true schema nested in array item properties', () => {
    const input: MCPToolSchema = {
      type: 'object',
      properties: {
        title: {type: 'string'},
        data: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              datasourceUid: {type: 'string'},
              model: true,
              queryType: {type: 'string'},
              refId: {type: 'string'},
            },
          },
        },
      },
      required: ['title', 'data'],
    };

    const schema = toGeminiSchema(input);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING},
        data: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              datasourceUid: {type: Type.STRING},
              model: {type: Type.OBJECT, properties: {}},
              queryType: {type: Type.STRING},
              refId: {type: Type.STRING},
            },
          },
        },
      },
      required: ['title', 'data'],
    });
  });

  it('converts a boolean array items schema to an object schema', () => {
    const input = {
      type: 'array',
      items: true,
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.OBJECT, properties: {}},
    });
  });

  it('converts a boolean false array items schema to an object schema', () => {
    const input = {
      type: 'array',
      items: false,
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.OBJECT, properties: {}},
    });
  });

  it('converts a boolean schema in an anyOf branch to an object schema', () => {
    const input = {
      anyOf: [true, {type: 'string'}],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      anyOf: [{type: Type.OBJECT, properties: {}}, {type: Type.STRING}],
    });
  });

  it('defines __proto__, constructor, and toString properties without mutating prototypes', () => {
    const input: MCPToolSchema = JSON.parse(
      '{"type": "object", "properties": {"__proto__": {"type": "object", "properties": {"polluted": {"type": "boolean"}}}, "constructor": {"type": "string"}, "toString": {"type": "number"}}}',
    );

    const schema = toGeminiSchema(input);
    const properties = schema?.properties;
    if (!properties) {
      throw new Error('Expected converted schema to include properties');
    }

    expect(Object.getPrototypeOf(properties)).toBe(Object.prototype);
    expect(Object.hasOwn(properties, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(properties, '__proto__')).toEqual({
      value: {
        type: Type.OBJECT,
        properties: {polluted: {type: Type.BOOLEAN}},
      },
      writable: true,
      enumerable: true,
      configurable: true,
    });
    expect('polluted' in properties).toBe(false);
    expect(Object.hasOwn(properties, 'constructor')).toBe(true);
    expect(properties['constructor']).toEqual({type: Type.STRING});
    expect(Object.hasOwn(properties, 'toString')).toBe(true);
    expect(properties['toString']).toEqual({type: Type.NUMBER});
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('ignores inherited enumerable keys on properties', () => {
    const inheritedProto = {inheritedProp: {type: 'string'}};
    const properties: Record<string, unknown> = Object.create(inheritedProto);
    properties['ownProp'] = {type: 'number'};

    const schema = toGeminiSchema({type: 'object', properties});
    const convertedProperties = schema?.properties;
    if (!convertedProperties) {
      throw new Error('Expected converted schema to include properties');
    }

    expect(Object.keys(convertedProperties)).toEqual(['ownProp']);
    expect(Object.hasOwn(convertedProperties, 'inheritedProp')).toBe(false);
    expect(convertedProperties['ownProp']).toEqual({type: Type.NUMBER});
  });

  it('resolves nested $defs and $ref pointers while preserving sibling overrides', () => {
    const input = {
      $defs: {
        DeviceEnum: {
          enum: ['GLOBAL', 'desktop', 'mobile'],
          title: 'DeviceEnum',
          type: 'string',
        },
        DomainPayload: {
          properties: {
            adDomain: {
              description: 'List of one or many domains.',
              items: {type: 'string'},
              title: 'Addomain',
              type: 'array',
            },
            device: {
              $ref: '#/$defs/DeviceEnum',
              default: 'GLOBAL',
              description:
                'Filter by device. All devices are returned by default.',
            },
          },
          required: ['adDomain'],
          title: 'DomainPayload',
          type: 'object',
        },
      },
      properties: {payload: {$ref: '#/$defs/DomainPayload'}},
      required: ['payload'],
      title: 'queryDomainsArguments',
      type: 'object' as const,
    };
    const schema = toGeminiSchema(input);

    expect(schema?.type).toBe(Type.OBJECT);
    const payload = schema?.properties?.['payload'];
    expect(payload?.type).toBe(Type.OBJECT);
    expect(payload?.properties?.['adDomain']?.type).toBe(Type.ARRAY);
    expect(payload?.properties?.['adDomain']?.items?.type).toBe(Type.STRING);
    expect(payload?.properties?.['device']?.type).toBe(Type.STRING);
    expect(payload?.properties?.['device']?.enum).toEqual([
      'GLOBAL',
      'desktop',
      'mobile',
    ]);
    expect(payload?.properties?.['device']?.description).toBe(
      'Filter by device. All devices are returned by default.',
    );
    expect(payload?.required).toEqual(['adDomain']);
  });

  it('resolves Draft-07 definitions and gives $defs precedence over definitions', () => {
    const draft07Schema = toGeminiSchema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      definitions: {
        DeviceEnum: {
          enum: ['GLOBAL', 'desktop', 'mobile'],
          type: 'string',
        },
        DomainPayload: {
          properties: {
            adDomain: {
              items: {type: 'string'},
              type: 'array',
            },
            device: {
              $ref: '#/definitions/DeviceEnum',
              default: 'GLOBAL',
            },
          },
          required: ['adDomain'],
          type: 'object',
        },
      },
      properties: {payload: {$ref: '#/definitions/DomainPayload'}},
      required: ['payload'],
      type: 'object',
    });

    expect(draft07Schema?.type).toBe(Type.OBJECT);
    expect(draft07Schema?.properties?.['payload']?.type).toBe(Type.OBJECT);
    expect(
      draft07Schema?.properties?.['payload']?.properties?.['device']?.enum,
    ).toEqual(['GLOBAL', 'desktop', 'mobile']);

    const precedenceSchema = toGeminiSchema({
      type: 'object',
      definitions: {SharedValue: {type: 'integer'}},
      $defs: {SharedValue: {type: 'string'}},
      properties: {
        value: {$ref: '#/$defs/SharedValue'},
      },
    });
    expect(precedenceSchema?.properties?.['value']?.type).toBe(Type.STRING);
  });

  it('resolves JSON Pointers, sibling overrides, array indices, root refs, and fallback definitions', () => {
    const pointerSchema = toGeminiSchema({
      type: 'object',
      properties: {
        a: {$ref: '#/properties/b', description: 'override description'},
        b: {type: 'string', description: 'original description'},
        choice: {$ref: '#/properties/unionProp/anyOf/0'},
        unionProp: {anyOf: [{type: 'string'}, {type: 'integer'}]},
      },
    });
    expect(pointerSchema?.properties?.['a']?.type).toBe(Type.STRING);
    expect(pointerSchema?.properties?.['a']?.description).toBe(
      'override description',
    );
    expect(pointerSchema?.properties?.['choice']?.type).toBe(Type.STRING);

    const precedenceOverDefs = toGeminiSchema({
      type: 'object',
      $defs: {b: {type: 'integer'}},
      properties: {
        a: {$ref: '#/properties/b'},
        b: {type: 'string'},
      },
    });
    expect(precedenceOverDefs?.properties?.['a']?.type).toBe(Type.STRING);

    const rootRefSchema = toGeminiSchema({
      type: 'object',
      properties: {
        child: {$ref: '#'},
      },
    });
    expect(rootRefSchema?.type).toBe(Type.OBJECT);
    expect(
      rootRefSchema?.properties?.['child']?.properties?.['child']?.description,
    ).toContain('Circular ref to #');

    const fallbackComponents = toGeminiSchema({
      type: 'object',
      $defs: {Bar: {type: 'string'}},
      properties: {
        fromDefinitions: {$ref: '#/definitions/Bar'},
        fromComponents: {$ref: '#/components/schemas/Bar'},
      },
    });
    expect(fallbackComponents?.properties?.['fromDefinitions']?.type).toBe(
      Type.STRING,
    );
    expect(fallbackComponents?.properties?.['fromComponents']?.type).toBe(
      Type.STRING,
    );
  });

  it('breaks direct, multi-step, and pointer cycles while preserving reused non-circular refs', () => {
    const directCycle = toGeminiSchema({
      $defs: {
        Node: {
          type: 'object',
          properties: {
            name: {type: 'string'},
            parent: {$ref: '#/$defs/Node'},
          },
        },
      },
      properties: {tree: {$ref: '#/$defs/Node'}},
      type: 'object',
    });
    expect(directCycle?.properties?.['tree']?.properties?.['name']?.type).toBe(
      Type.STRING,
    );
    expect(
      directCycle?.properties?.['tree']?.properties?.['parent']?.type,
    ).toBe(Type.OBJECT);
    expect(
      directCycle?.properties?.['tree']?.properties?.['parent']?.description,
    ).toBe('Circular ref to Node');

    const multiStepCycle = toGeminiSchema({
      $defs: {
        Value: {
          anyOf: [{type: 'string'}, {$ref: '#/$defs/Struct'}],
        },
        Struct: {
          type: 'object',
          properties: {
            fields: {
              type: 'object',
              properties: {
                nestedValues: {
                  type: 'array',
                  items: {$ref: '#/$defs/Value'},
                },
              },
            },
          },
        },
      },
      properties: {root: {$ref: '#/$defs/Value'}},
      type: 'object',
    });
    const rootProp = multiStepCycle?.properties?.['root'];
    expect(rootProp?.anyOf).toHaveLength(2);
    expect(rootProp?.anyOf?.[0]?.type).toBe(Type.STRING);
    expect(
      rootProp?.anyOf?.[1]?.properties?.['fields']?.properties?.['nestedValues']
        ?.items?.type,
    ).toBe(Type.OBJECT);

    const pointerCycle = toGeminiSchema({
      type: 'object',
      properties: {
        a: {$ref: '#/properties/b'},
        b: {$ref: '#/properties/a'},
      },
    });
    expect(pointerCycle?.properties?.['a']?.description).toContain(
      'Circular ref',
    );

    const reusedNonCircular = toGeminiSchema({
      $defs: {
        CommonType: {type: 'string'},
        ObjectA: {
          type: 'object',
          properties: {propA: {$ref: '#/$defs/CommonType'}},
        },
        ObjectB: {
          type: 'object',
          properties: {propB: {$ref: '#/$defs/CommonType'}},
        },
      },
      properties: {
        a: {$ref: '#/$defs/ObjectA'},
        b: {$ref: '#/$defs/ObjectB'},
      },
      type: 'object',
    });
    expect(
      reusedNonCircular?.properties?.['a']?.properties?.['propA']?.type,
    ).toBe(Type.STRING);
    expect(
      reusedNonCircular?.properties?.['b']?.properties?.['propB']?.type,
    ).toBe(Type.STRING);
  });

  it('leaves non-object JSON Pointer targets and dangling refs unresolved without prototype leakage', () => {
    const nonObjectTarget = dereferenceSchema({
      type: 'object',
      $defs: {type: {type: 'number'}},
      properties: {
        a: {$ref: '#/properties/b/type'},
        b: {type: 'string'},
        protoRef: {$ref: '#/__proto__'},
        ctorRef: {$ref: '#/constructor'},
      },
    });
    const properties = nonObjectTarget['properties'] as Record<string, unknown>;
    expect(properties['a']).toEqual({$ref: '#/properties/b/type'});
    expect(properties['protoRef']).toEqual({$ref: '#/__proto__'});
    expect(properties['ctorRef']).toEqual({$ref: '#/constructor'});

    const withOwnProtoDef = JSON.parse(
      '{"type":"object","$defs":{"Node":{"type":"object","__proto__":{"polluted":true}}},"properties":{"node":{"$ref":"#/$defs/Node"}}}',
    ) as Record<string, unknown>;
    const dereferencedProto = dereferenceSchema(withOwnProtoDef);
    const nodeProp = (
      dereferencedProto['properties'] as Record<string, unknown>
    )['node'] as Record<string, unknown>;
    expect(Object.getPrototypeOf(nodeProp)).toBe(Object.prototype);
    expect(Object.hasOwn(nodeProp, '__proto__')).toBe(true);
    expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
  });

  it('rejects 25-level diamond $defs DAGs with InputValidationError across all entry points', () => {
    const defs: Record<string, unknown> = {
      L25: {type: 'string'},
    };
    for (let i = 24; i >= 0; i -= 1) {
      defs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const diamondSchema = {
      type: 'object' as const,
      $defs: defs,
      properties: {
        root: {$ref: '#/$defs/L0'},
      },
    };

    expect(() => dereferenceSchema(diamondSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(diamondSchema)).toThrow(InputValidationError);
    expect(() => openApiSchemaToGeminiSchema(diamondSchema)).toThrow(
      InputValidationError,
    );
  });

  it('skips root $defs and definitions traversal while keeping nested properties.$defs and properties.definitions', () => {
    const diamondDefs: Record<string, unknown> = {
      Tag: {type: 'string'},
      L25: {type: 'string'},
    };
    for (let i = 24; i >= 0; i -= 1) {
      diamondDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }

    const schemaWithUnreferencedDiamond = {
      type: 'object' as const,
      $defs: diamondDefs,
      definitions: {
        LegacyDiamond: {$ref: '#/$defs/L0'},
      },
      properties: {
        $defs: {$ref: '#/$defs/Tag'},
        definitions: {type: 'number'},
        self: {$ref: '#'},
      },
    };

    const dereferenced = dereferenceSchema(schemaWithUnreferencedDiamond);
    expect(Object.hasOwn(dereferenced, '$defs')).toBe(false);
    expect(Object.hasOwn(dereferenced, 'definitions')).toBe(false);
    const properties = dereferenced['properties'] as Record<string, unknown>;
    expect(properties['$defs']).toEqual({type: 'string'});
    expect(properties['definitions']).toEqual({type: 'number'});
    const selfProps = (properties['self'] as Record<string, unknown>)[
      'properties'
    ] as Record<string, unknown>;
    expect(selfProps['$defs']).toEqual({type: 'string'});
    expect((selfProps['self'] as Record<string, unknown>)['description']).toBe(
      'Circular ref to #',
    );
  });

  it('rejects deep $ref chains, deep nested schemas, and in-memory JS cycles while allowing moderate chains', () => {
    const deepDefs: Record<string, unknown> = {
      Node140: {type: 'string'},
    };
    for (let i = 139; i >= 0; i -= 1) {
      deepDefs[`Node${i}`] = {$ref: `#/$defs/Node${i + 1}`};
    }
    const deepRefSchema = {
      type: 'object' as const,
      $defs: deepDefs,
      properties: {value: {$ref: '#/$defs/Node0'}},
    };

    expect(() => dereferenceSchema(deepRefSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(deepRefSchema)).toThrow(InputValidationError);
    expect(() => openApiSchemaToGeminiSchema(deepRefSchema)).toThrow(
      InputValidationError,
    );

    let deepItemsSchema: Record<string, unknown> = {type: 'string'};
    for (let i = 0; i < 140; i += 1) {
      deepItemsSchema = {type: 'array', items: deepItemsSchema};
    }
    expect(() => dereferenceSchema(deepItemsSchema)).toThrow(
      InputValidationError,
    );

    const cyclicObject: Record<string, unknown> = {type: 'object'};
    cyclicObject['properties'] = {self: cyclicObject};
    expect(() => dereferenceSchema(cyclicObject)).toThrow(InputValidationError);

    const validDefs: Record<string, unknown> = {
      Leaf20: {type: 'string'},
    };
    for (let i = 19; i >= 0; i -= 1) {
      validDefs[`Leaf${i}`] = {$ref: `#/$defs/Leaf${i + 1}`};
    }
    const validChainResult = toGeminiSchema({
      type: 'object' as const,
      $defs: validDefs,
      properties: {value: {$ref: '#/$defs/Leaf0'}},
    });
    expect(validChainResult?.properties?.['value']?.type).toBe(Type.STRING);
  });

  it('restricts defs fallback to local fragment refs so external URIs do not match local $defs', () => {
    const dereferenced = dereferenceSchema({
      type: 'object',
      $defs: {
        User: {
          type: 'object',
          properties: {id: {type: 'string'}},
        },
      },
      properties: {
        externalUrl: {$ref: 'https://example.com/User'},
        externalFragment: {$ref: 'schemas.json#/$defs/User'},
        bareRef: {$ref: 'User'},
        localComponent: {$ref: '#/components/schemas/User'},
      },
    });
    const properties = dereferenced['properties'] as Record<string, unknown>;
    expect(properties['externalUrl']).toEqual({
      $ref: 'https://example.com/User',
    });
    expect(properties['externalFragment']).toEqual({
      $ref: 'schemas.json#/$defs/User',
    });
    expect(properties['bareRef']).toEqual({$ref: 'User'});
    expect(properties['localComponent']).toEqual({
      type: 'object',
      properties: {id: {type: 'string'}},
    });
  });

  it('rejects diamond and fan-out $ref expansions carrying large enums or data payloads', () => {
    const largeEnum = Array.from({length: 500}, (_, index) => `item-${index}`);
    const diamondDefs: Record<string, unknown> = {
      L10: {type: 'string', enum: largeEnum},
    };
    for (let i = 9; i >= 0; i -= 1) {
      diamondDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const diamondEnumSchema = {
      type: 'object' as const,
      $defs: diamondDefs,
      properties: {root: {$ref: '#/$defs/L0'}},
    };

    expect(() => dereferenceSchema(diamondEnumSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(diamondEnumSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(diamondEnumSchema)).toThrow(
      InputValidationError,
    );

    const fanOutProperties: Record<string, unknown> = {};
    for (let i = 0; i < 2_000; i += 1) {
      fanOutProperties[`field${i}`] = {$ref: '#/$defs/LargeEnum'};
    }
    const fanOutEnumSchema = {
      type: 'object' as const,
      $defs: {
        LargeEnum: {type: 'string', enum: largeEnum},
      },
      properties: fanOutProperties,
    };

    expect(() => dereferenceSchema(fanOutEnumSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(fanOutEnumSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(fanOutEnumSchema)).toThrow(
      InputValidationError,
    );

    const cyclicDefault: Record<string, unknown> = {};
    cyclicDefault['self'] = cyclicDefault;
    expect(() =>
      dereferenceSchema({
        type: 'object',
        $defs: {
          WithCyclicDefault: {
            type: 'object',
            default: cyclicDefault,
          },
        },
        properties: {item: {$ref: '#/$defs/WithCyclicDefault'}},
      }),
    ).toThrow(InputValidationError);

    const rootCyclicDefaultResult = dereferenceSchema({
      type: 'object',
      default: cyclicDefault,
      properties: {name: {type: 'string'}},
    });
    expect(rootCyclicDefaultResult['default']).toBe(cyclicDefault);
  });

  it('rejects wide primitive-key $defs expanded via fan-out refs or diamond DAGs', () => {
    const wideLeaf: Record<string, unknown> = {type: 'object'};
    for (let i = 0; i < 2_000; i += 1) {
      wideLeaf[`k${i}`] = i;
    }
    const wideFanOutProperties: Record<string, unknown> = {};
    for (let i = 0; i < 10; i += 1) {
      wideFanOutProperties[`f${i}`] = {$ref: '#/$defs/Big'};
    }
    const wideFanOutSchema = {
      type: 'object' as const,
      $defs: {Big: wideLeaf},
      properties: wideFanOutProperties,
    };

    expect(() => dereferenceSchema(wideFanOutSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(wideFanOutSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(wideFanOutSchema)).toThrow(
      InputValidationError,
    );

    const diamondLeaf: Record<string, unknown> = {type: 'object'};
    for (let i = 0; i < 50; i += 1) {
      diamondLeaf[`k${i}`] = i;
    }
    const wideDiamondDefs: Record<string, unknown> = {L10: diamondLeaf};
    for (let i = 9; i >= 0; i -= 1) {
      wideDiamondDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const wideDiamondSchema = {
      type: 'object' as const,
      $defs: wideDiamondDefs,
      properties: {root: {$ref: '#/$defs/L0'}},
    };

    expect(() => dereferenceSchema(wideDiamondSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(wideDiamondSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(wideDiamondSchema)).toThrow(
      InputValidationError,
    );

    const chainDefs: Record<string, unknown> = {
      End: {type: 'string'},
    };
    for (let i = 99; i >= 0; i -= 1) {
      chainDefs[`Step${i}`] = {
        $ref: i === 99 ? '#/$defs/End' : `#/$defs/Step${i + 1}`,
      };
    }
    const chainFanOutProperties: Record<string, unknown> = {};
    for (let i = 0; i < 150; i += 1) {
      chainFanOutProperties[`f${i}`] = {$ref: '#/$defs/Step0'};
    }
    expect(() =>
      dereferenceSchema({
        type: 'object',
        $defs: chainDefs,
        properties: chainFanOutProperties,
      }),
    ).toThrow(InputValidationError);
  });

  it('rejects wide $ref chains into cycles while allowing small cyclic chains', () => {
    const wideCycleDefs: Record<string, unknown> = {};
    const step0: Record<string, unknown> = {$ref: '#/$defs/Step1'};
    for (let i = 0; i < 4_900; i += 1) {
      step0[`k${i}`] = i;
    }
    wideCycleDefs['Step0'] = step0;
    for (let i = 1; i < 120; i += 1) {
      wideCycleDefs[`Step${i}`] = {
        $ref: i === 119 ? '#/$defs/Step0' : `#/$defs/Step${i + 1}`,
      };
    }
    const wideChainCycleSchema = {
      type: 'object' as const,
      $defs: wideCycleDefs,
      properties: {root: {$ref: '#/$defs/Step0'}},
    };

    const startWide = performance.now();
    expect(() => dereferenceSchema(wideChainCycleSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(wideChainCycleSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(wideChainCycleSchema)).toThrow(
      InputValidationError,
    );
    expect(performance.now() - startWide).toBeLessThan(1_000);

    const fanOutWideProperties: Record<string, unknown> = {};
    for (let i = 0; i < 40; i += 1) {
      fanOutWideProperties[`p${i}`] = {$ref: '#/$defs/Step0'};
    }
    const fanOutWideChainCycleSchema = {
      type: 'object' as const,
      $defs: wideCycleDefs,
      properties: fanOutWideProperties,
    };
    const startFanOut = performance.now();
    expect(() => dereferenceSchema(fanOutWideChainCycleSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(fanOutWideChainCycleSchema)).toThrow(
      InputValidationError,
    );
    expect(() =>
      openApiSchemaToGeminiSchema(fanOutWideChainCycleSchema),
    ).toThrow(InputValidationError);
    expect(performance.now() - startFanOut).toBeLessThan(1_000);

    const callerWideRef: Record<string, unknown> = {$ref: '#/$defs/Hop0'};
    for (let i = 0; i < 4_900; i += 1) {
      callerWideRef[`k${i}`] = i;
    }
    const bareCycleDefs: Record<string, unknown> = {};
    for (let i = 0; i < 120; i += 1) {
      bareCycleDefs[`Hop${i}`] = {
        $ref: i === 119 ? '#/$defs/Hop0' : `#/$defs/Hop${i + 1}`,
      };
    }
    expect(() =>
      dereferenceSchema({
        type: 'object',
        $defs: bareCycleDefs,
        properties: {root: callerWideRef},
      }),
    ).toThrow(InputValidationError);

    const overlappingDefs: Record<string, unknown> = {};
    for (let step = 0; step < 3; step += 1) {
      const def: Record<string, unknown> = {
        $ref: step === 2 ? '#/$defs/Overlap0' : `#/$defs/Overlap${step + 1}`,
      };
      for (let i = 0; i < 2_500; i += 1) {
        def[`k${i}`] = step;
      }
      overlappingDefs[`Overlap${step}`] = def;
    }
    expect(() =>
      dereferenceSchema({
        type: 'object',
        $defs: overlappingDefs,
        properties: {root: {$ref: '#/$defs/Overlap0'}},
      }),
    ).toThrow(InputValidationError);

    const smallCycleResult = dereferenceSchema({
      type: 'object',
      $defs: {
        Small0: {$ref: '#/$defs/Small1', description: 'step 0'},
        Small1: {$ref: '#/$defs/Small0', title: 'step 1'},
      },
      properties: {root: {$ref: '#/$defs/Small0'}},
    });
    expect(
      (smallCycleResult['properties'] as Record<string, unknown>)['root'],
    ).toEqual({
      type: 'object',
      description: 'Circular ref to Small0',
    });
  });

  it('converts large literal enums, many properties, and dangling refs without hitting expansion bounds', () => {
    const hugeEnum = Array.from({length: 10_005}, (_, index) => `c-${index}`);
    const largeEnumSchema = {
      type: 'object' as const,
      properties: {
        lang: {type: 'string', enum: hugeEnum},
      },
    };

    const dereferencedLargeEnum = dereferenceSchema(largeEnumSchema);
    expect(
      (
        (dereferencedLargeEnum['properties'] as Record<string, unknown>)[
          'lang'
        ] as Record<string, unknown>
      )['enum'],
    ).toHaveLength(10_005);

    const convertedMcpLargeEnum = toGeminiSchema(largeEnumSchema);
    expect(convertedMcpLargeEnum?.properties?.['lang']?.type).toBe(Type.STRING);
    expect(convertedMcpLargeEnum?.properties?.['lang']?.enum).toHaveLength(
      10_005,
    );

    const convertedOpenApiLargeEnum =
      openApiSchemaToGeminiSchema(largeEnumSchema);
    expect(convertedOpenApiLargeEnum?.properties?.['lang']?.type).toBe(
      Type.STRING,
    );
    expect(convertedOpenApiLargeEnum?.properties?.['lang']?.enum).toHaveLength(
      10_005,
    );

    const manySmallEnumsProps: Record<string, unknown> = {};
    for (let i = 0; i < 2_500; i += 1) {
      manySmallEnumsProps[`field${i}`] = {
        type: 'string',
        enum: ['a', 'b', 'c', 'd', 'e'],
      };
    }
    const manySmallEnumsResult = toGeminiSchema({
      type: 'object',
      properties: manySmallEnumsProps,
    });
    expect(manySmallEnumsResult?.properties?.['field2499']?.enum).toHaveLength(
      5,
    );

    const danglingWithHugeEnum = dereferenceSchema({
      type: 'object',
      properties: {
        externalWithHugeEnum: {
          $ref: 'https://example.com/external',
          enum: Array.from({length: 12_000}, (_, index) => `v-${index}`),
        },
      },
    });
    const externalProp = (
      danglingWithHugeEnum['properties'] as Record<string, unknown>
    )['externalWithHugeEnum'] as Record<string, unknown>;
    expect(externalProp['$ref']).toBe('https://example.com/external');
    expect(externalProp['enum']).toHaveLength(12_000);
  });

  it('allows large flat schemas with many primitive leaf keywords without exhausting the node budget', () => {
    const properties: Record<string, unknown> = {};
    for (let i = 0; i < 3_000; i += 1) {
      properties[`field${i}`] = {
        type: 'string',
        description: `Field ${i} description`,
        format: 'date-time',
        minLength: 1,
        maxLength: 64,
        nullable: true,
      };
    }
    const flatSchema = {
      type: 'object' as const,
      properties,
    };

    const convertedOpenApi = openApiSchemaToGeminiSchema(flatSchema);
    expect(convertedOpenApi?.type).toBe(Type.OBJECT);
    expect(convertedOpenApi?.properties?.['field2999']).toEqual({
      type: Type.STRING,
      description: 'Field 2999 description',
      format: 'date-time',
      minLength: '1',
      maxLength: '64',
      nullable: true,
    });

    const convertedMcp = toGeminiSchema(flatSchema);
    expect(convertedMcp?.type).toBe(Type.OBJECT);
    expect(convertedMcp?.properties?.['field0']?.type).toBe(Type.STRING);
  });

  it('bounds long unresolvable and deep-path JSON Pointers across diamond $defs DAGs', () => {
    const longUnresolvableRef = `#/${'x/'.repeat(50_000)}zz`;
    const tenLevelDefs: Record<string, unknown> = {
      D: {$ref: longUnresolvableRef},
      L10: {$ref: '#/$defs/D'},
    };
    for (let i = 9; i >= 0; i -= 1) {
      tenLevelDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const tenLevelSchema = {
      type: 'object' as const,
      $defs: tenLevelDefs,
      properties: {root: {$ref: '#/$defs/L0'}},
    };

    const startTenLevel = performance.now();
    const mcpResult = toGeminiSchema(tenLevelSchema);
    const openApiResult = openApiSchemaToGeminiSchema(tenLevelSchema);
    const elapsedTenLevelMs = performance.now() - startTenLevel;

    expect(mcpResult?.type).toBe(Type.OBJECT);
    expect(openApiResult?.type).toBe(Type.OBJECT);
    expect(elapsedTenLevelMs).toBeLessThan(1_000);

    const elevenLevelDefs: Record<string, unknown> = {
      D: {$ref: longUnresolvableRef},
      L11: {$ref: '#/$defs/D'},
    };
    for (let i = 10; i >= 0; i -= 1) {
      elevenLevelDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const elevenLevelSchema = {
      type: 'object' as const,
      $defs: elevenLevelDefs,
      properties: {root: {$ref: '#/$defs/L0'}},
    };

    const startElevenLevel = performance.now();
    expect(() => dereferenceSchema(elevenLevelSchema)).toThrow(
      InputValidationError,
    );
    expect(() => toGeminiSchema(elevenLevelSchema)).toThrow(
      InputValidationError,
    );
    expect(() => openApiSchemaToGeminiSchema(elevenLevelSchema)).toThrow(
      InputValidationError,
    );
    expect(performance.now() - startElevenLevel).toBeLessThan(1_000);

    const cyclicTarget: Record<string, unknown> = {};
    cyclicTarget['a'] = cyclicTarget;
    const memoizedDefs: Record<string, unknown> = {
      cycleHolder: {a: cyclicTarget},
      D: {$ref: `#/$defs/cycleHolder/${'a/'.repeat(50_000)}zz`},
      Encoded: {$ref: `#/${'%20'.repeat(50_000)}`},
      L9: {anyOf: [{$ref: '#/$defs/D'}, {$ref: '#/$defs/Encoded'}]},
    };
    for (let i = 8; i >= 0; i -= 1) {
      memoizedDefs[`L${i}`] = {
        anyOf: [{$ref: `#/$defs/L${i + 1}`}, {$ref: `#/$defs/L${i + 1}`}],
      };
    }
    const memoizedSchema = {
      type: 'object' as const,
      $defs: memoizedDefs,
      properties: {root: {$ref: '#/$defs/L0'}},
    };

    const startMemoized = performance.now();
    const memoizedResult = toGeminiSchema(memoizedSchema);
    const elapsedMemoizedMs = performance.now() - startMemoized;
    expect(memoizedResult?.type).toBe(Type.OBJECT);
    expect(elapsedMemoizedMs).toBeLessThan(1_000);
  });
});

describe('toGeminiSchema oneOf and typed const', () => {
  it('converts the FastMCP discriminated union from issue #1504', () => {
    const input = {
      type: 'object',
      $defs: {
        Address: {
          type: 'object',
          title: 'Address',
          properties: {
            street: {type: 'string'},
            city: {type: 'string'},
          },
          required: ['street', 'city'],
        },
        Cat: {
          type: 'object',
          properties: {
            kind: {const: 'cat', type: 'string'},
            lives: {type: 'integer'},
          },
          required: ['kind', 'lives'],
        },
        Dog: {
          type: 'object',
          properties: {
            kind: {const: 'dog', type: 'string'},
            good: {type: 'boolean'},
          },
          required: ['kind', 'good'],
        },
      },
      properties: {
        name: {type: 'string'},
        address: {$ref: '#/$defs/Address'},
        pet: {
          oneOf: [{$ref: '#/$defs/Cat'}, {$ref: '#/$defs/Dog'}],
          discriminator: {propertyName: 'kind'},
        },
      },
      required: ['name', 'address', 'pet'],
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        name: {type: Type.STRING},
        address: {
          type: Type.OBJECT,
          properties: {
            street: {type: Type.STRING},
            city: {type: Type.STRING},
          },
          required: ['street', 'city'],
        },
        pet: {
          anyOf: [
            {
              type: Type.OBJECT,
              properties: {
                kind: {type: Type.STRING, enum: ['cat']},
                lives: {type: Type.INTEGER},
              },
              required: ['kind', 'lives'],
            },
            {
              type: Type.OBJECT,
              properties: {
                kind: {type: Type.STRING, enum: ['dog']},
                good: {type: Type.BOOLEAN},
              },
              required: ['kind', 'good'],
            },
          ],
        },
      },
      required: ['name', 'address', 'pet'],
    });
  });

  it('converts a oneOf exactly like the equivalent anyOf', () => {
    const branches = [{type: 'string'}, {type: 'integer'}, {type: 'null'}];

    expect(
      toGeminiSchema({oneOf: branches} as unknown as MCPToolSchema),
    ).toEqual(toGeminiSchema({anyOf: branches} as unknown as MCPToolSchema));
  });

  it('handles nullable oneOf, oneOf with $ref, null-only oneOf, and oneOf next to anyOf', () => {
    const input = {
      type: 'object',
      $defs: {
        Address: {
          type: 'object',
          properties: {zip: {type: 'string'}},
          required: ['zip'],
        },
      },
      properties: {
        nickname: {oneOf: [{type: 'string'}, {type: 'null'}]},
        optionalAddress: {oneOf: [{$ref: '#/$defs/Address'}, {type: 'null'}]},
        onlyNull: {oneOf: [{type: 'null'}]},
        multiWithNull: {
          oneOf: [{type: 'string'}, {type: 'integer'}, {type: 'null'}],
        },
        combined: {
          anyOf: [{type: 'string'}],
          oneOf: [{type: 'boolean'}],
        },
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        nickname: {type: Type.STRING, nullable: true},
        optionalAddress: {
          type: Type.OBJECT,
          properties: {zip: {type: Type.STRING}},
          required: ['zip'],
          nullable: true,
        },
        onlyNull: {type: Type.NULL},
        multiWithNull: {
          anyOf: [{type: Type.STRING}, {type: Type.INTEGER}, {type: Type.NULL}],
        },
        combined: {
          anyOf: [{type: Type.STRING}, {type: Type.BOOLEAN}],
        },
      },
    });
  });

  it('forwards a const next to a declared type as a single-element enum', () => {
    const input = {
      type: 'object',
      properties: {
        kind: {const: 'cat', type: 'string'},
        version: {const: 2, type: 'integer'},
        flag: {const: true, type: 'boolean'},
        settings: {const: {mode: 'fast'}, type: 'object'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        kind: {type: Type.STRING, enum: ['cat']},
        version: {type: Type.INTEGER, enum: ['2']},
        flag: {type: Type.BOOLEAN, enum: ['true']},
        // Only primitive values can be offered as enum members.
        settings: {type: Type.OBJECT, properties: {}},
      },
    });
  });
});

describe('resolveJsonPointer', () => {
  it('resolves root pointers, escaped keys, and percent-encoded segments', () => {
    const root = {type: 'object', properties: {a: {type: 'string'}}};
    expect(resolveJsonPointer('#', root)).toEqual(root);

    const escapedRoot = {'a/b': {'c~d': {type: 'string'}}};
    expect(resolveJsonPointer('#/a~1b/c~0d', escapedRoot)).toEqual({
      type: 'string',
    });

    const encodedRoot = {'a b': {'c%d': {'e/f': {type: 'string'}}}};
    expect(resolveJsonPointer('#/a%20b/c%25d/e%2Ff', encodedRoot)).toEqual({
      type: 'string',
    });
    expect(resolveJsonPointer('#/%ZZ', encodedRoot)).toBeUndefined();
  });

  it('resolves valid array indices and rejects malformed, out-of-bounds, non-object, and prototype pointers', () => {
    const arrayRoot = {items: [{name: 'first'}, {name: 'second'}]};
    expect(resolveJsonPointer('#/items/0', arrayRoot)).toEqual({name: 'first'});
    expect(resolveJsonPointer('#/items/1', arrayRoot)).toEqual({
      name: 'second',
    });
    expect(resolveJsonPointer('#/items/01', arrayRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/items/-1', arrayRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/items/abc', arrayRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/items/2', arrayRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/items/²', arrayRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/items/١', arrayRoot)).toBeUndefined();

    const objectRoot = {type: 'object', properties: {a: {type: 'string'}}};
    expect(resolveJsonPointer('invalid', objectRoot)).toBeUndefined();
    expect(resolveJsonPointer('', objectRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/nonexistent', objectRoot)).toBeUndefined();
    expect(
      resolveJsonPointer('#/properties/a/type', objectRoot),
    ).toBeUndefined();
    expect(resolveJsonPointer('#/__proto__', objectRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/constructor', objectRoot)).toBeUndefined();
    expect(resolveJsonPointer('#/toString', objectRoot)).toBeUndefined();
  });
});

describe('toGeminiSchema constraint preservation', () => {
  it('keeps array bounds on the root and on nested arrays', () => {
    const schema = toGeminiSchema({
      type: 'array',
      maxItems: 4,
      items: {type: 'array', minItems: 2, items: {type: 'string'}},
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      maxItems: '4',
      items: {
        type: Type.ARRAY,
        minItems: '2',
        items: {type: Type.STRING},
      },
    });
  });

  it('keeps array bounds through a nullable anyOf branch', () => {
    const schema = toGeminiSchema({
      anyOf: [
        {type: 'array', minItems: 2, maxItems: 3, items: {type: 'string'}},
        {type: 'null'},
      ],
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      nullable: true,
      minItems: '2',
      maxItems: '3',
      items: {type: Type.STRING},
    });
  });

  it('keeps array bounds through a nullable type array', () => {
    const schema = toGeminiSchema({
      type: ['array', 'null'],
      minItems: 2,
      items: {type: 'string'},
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      nullable: true,
      minItems: '2',
      items: {type: Type.STRING},
    });
  });

  it('keeps the bounds of every anyOf branch', () => {
    const schema = toGeminiSchema({
      anyOf: [
        {type: 'array', minItems: 2, items: {type: 'string'}},
        {type: 'number', minimum: 1},
      ],
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      anyOf: [
        {type: Type.ARRAY, minItems: '2', items: {type: Type.STRING}},
        {type: Type.NUMBER, minimum: 1},
      ],
    });
  });

  it('keeps string length bounds and pattern', () => {
    const schema = toGeminiSchema({
      type: 'object',
      properties: {
        name: {type: 'string', minLength: 3, maxLength: 5, pattern: '^[a-z]+$'},
      },
      required: ['name'],
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          minLength: '3',
          maxLength: '5',
          pattern: '^[a-z]+$',
        },
      },
      required: ['name'],
    });
  });

  it('keeps numeric range bounds as numbers', () => {
    const schema = toGeminiSchema({
      type: 'object',
      properties: {age: {type: 'number', minimum: 1, maximum: 9}},
      required: ['age'],
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {age: {type: Type.NUMBER, minimum: 1, maximum: 9}},
      required: ['age'],
    });
  });

  it('keeps object property-count bounds as string counts', () => {
    const schema = toGeminiSchema({
      type: 'object',
      minProperties: 1,
      maxProperties: 3,
      properties: {name: {type: 'string'}},
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {name: {type: Type.STRING}},
      minProperties: '1',
      maxProperties: '3',
    });
  });

  it('normalizes string counts already in the genai dialect', () => {
    const schema = toGeminiSchema({
      type: 'array',
      minItems: '2',
      items: {type: 'string'},
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      minItems: '2',
      items: {type: Type.STRING},
    });
  });

  it('leaves an unbounded schema without constraint fields', () => {
    const schema = toGeminiSchema({
      type: 'array',
      items: {type: 'string'},
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.STRING},
    });
  });

  it('drops the generated pattern that only restates an email format', () => {
    const schema = toGeminiSchema({
      type: 'string',
      format: 'email',
      pattern: '^[^@]+@[^@]+$',
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({type: Type.STRING});
  });

  it('retains supported formats and drops unsupported formats in toGeminiSchema', () => {
    const schema = toGeminiSchema({
      type: 'object',
      properties: {
        int32Field: {type: 'integer', format: 'int32'},
        int64Field: {type: 'integer', format: 'int64'},
        unsignedInt: {type: 'integer', format: 'unsigned'},
        numInt32: {type: 'number', format: 'int32'},
        numInt64: {type: 'number', format: 'int64'},
        numFloat: {type: 'number', format: 'float'},
        numDouble: {type: 'number', format: 'double'},
        dateTimeStr: {type: 'string', format: 'date-time'},
        enumStr: {type: 'string', format: 'enum', enum: ['a', 'b']},
        dateStr: {type: 'string', format: 'date'},
        emailStr: {type: 'string', format: 'email'},
        nullableWithFormat: {type: ['string', 'null'], format: 'date-time'},
        untypedWithFormat: {format: 'date-time'},
        anyOfWithFormat: {
          anyOf: [{type: 'string', format: 'date-time'}, {type: 'null'}],
        },
      },
    } as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        int32Field: {type: Type.INTEGER, format: 'int32'},
        int64Field: {type: Type.INTEGER, format: 'int64'},
        unsignedInt: {type: Type.INTEGER},
        numInt32: {type: Type.NUMBER, format: 'int32'},
        numInt64: {type: Type.NUMBER, format: 'int64'},
        numFloat: {type: Type.NUMBER},
        numDouble: {type: Type.NUMBER},
        dateTimeStr: {type: Type.STRING, format: 'date-time'},
        enumStr: {type: Type.STRING, format: 'enum', enum: ['a', 'b']},
        dateStr: {type: Type.STRING},
        emailStr: {type: Type.STRING},
        nullableWithFormat: {
          type: Type.STRING,
          format: 'date-time',
          nullable: true,
        },
        anyOfWithFormat: {
          type: Type.STRING,
          format: 'date-time',
          nullable: true,
        },
        untypedWithFormat: {type: Type.TYPE_UNSPECIFIED},
      },
    });
  });
});

describe('openApiSchemaToGeminiSchema', () => {
  it('normalizes a nullable type array into the non-null type with nullable set', () => {
    const schema = openApiSchemaToGeminiSchema({type: ['string', 'null']});

    expect(schema).toEqual({
      type: Type.STRING,
      nullable: true,
    });
  });

  it('leaves the type unspecified when the schema declares an unrecognized type', () => {
    const schema = openApiSchemaToGeminiSchema({type: 'custom'});

    expect(schema?.type).toBe(Type.TYPE_UNSPECIFIED);
  });

  it('preserves int32 and int64 formats and drops unsupported formats on integer types', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        int32_field: {type: 'integer', format: 'int32'},
        int64_field: {type: 'integer', format: 'int64'},
        invalid_int_format: {type: 'integer', format: 'unsigned'},
      },
    });

    expect(schema?.properties?.['int32_field']?.format).toBe('int32');
    expect(schema?.properties?.['int64_field']?.format).toBe('int64');
    expect(schema?.properties?.['invalid_int_format']?.format).toBeUndefined();
  });

  it('preserves date-time and enum formats and drops unsupported formats on string types', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        datetime_field: {type: 'string', format: 'date-time'},
        enum_field: {
          type: 'string',
          format: 'enum',
          enum: ['a', 'b'],
        },
        date_field: {type: 'string', format: 'date'},
        email_field: {type: 'string', format: 'email'},
        byte_field: {type: 'string', format: 'byte'},
      },
    });

    expect(schema?.properties?.['datetime_field']?.format).toBe('date-time');
    expect(schema?.properties?.['enum_field']?.format).toBe('enum');
    expect(schema?.properties?.['date_field']?.format).toBeUndefined();
    expect(schema?.properties?.['email_field']?.format).toBeUndefined();
    expect(schema?.properties?.['byte_field']?.format).toBeUndefined();
  });

  it('preserves int32 and int64 formats and drops float and double on number types', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        float_field: {type: 'number', format: 'float'},
        double_field: {type: 'number', format: 'double'},
        int32_number: {type: 'number', format: 'int32'},
        int64_number: {type: 'number', format: 'int64'},
      },
    });

    expect(schema?.properties?.['float_field']?.format).toBeUndefined();
    expect(schema?.properties?.['double_field']?.format).toBeUndefined();
    expect(schema?.properties?.['int32_number']?.format).toBe('int32');
    expect(schema?.properties?.['int64_number']?.format).toBe('int64');
  });

  it('sanitizes formats inside nested object properties and array items', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: {
            date_str: {type: 'string', format: 'date'},
            int_field: {type: 'integer', format: 'int64'},
          },
        },
        array_field: {
          type: 'array',
          items: {type: 'string', format: 'uri'},
        },
      },
    });

    expect(
      schema?.properties?.['nested']?.properties?.['date_str']?.format,
    ).toBeUndefined();
    expect(
      schema?.properties?.['nested']?.properties?.['int_field']?.format,
    ).toBe('int64');
    expect(schema?.properties?.['array_field']?.items?.format).toBeUndefined();
  });

  it('sanitizes formats inside anyOf branches', () => {
    const schema = openApiSchemaToGeminiSchema({
      anyOf: [
        {type: 'string', format: 'email'},
        {type: 'integer', format: 'int32'},
        {type: 'string', format: 'date-time'},
      ],
    });

    expect(schema?.anyOf?.[0]?.format).toBeUndefined();
    expect(schema?.anyOf?.[1]?.format).toBe('int32');
    expect(schema?.anyOf?.[2]?.format).toBe('date-time');
  });

  it('preserves constraint fields and property names when converting OpenAPI schemas', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      minProperties: 1,
      maxProperties: 10,
      properties: {
        firstName: {type: 'string', minLength: 1, maxLength: 50},
        lastName: {type: 'string', minLength: 1, maxLength: 50},
      },
    });

    expect(schema?.minProperties).toBe('1');
    expect(schema?.maxProperties).toBe('10');
    expect(schema?.properties?.['firstName']?.minLength).toBe('1');
    expect(schema?.properties?.['firstName']?.maxLength).toBe('50');
  });

  it('stringifies count/length constraints while keeping minimum and maximum numeric', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      minProperties: 1,
      maxProperties: 5,
      properties: {
        tags: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          items: {type: 'string', minLength: 3, maxLength: 20},
        },
        score: {
          type: 'number',
          minimum: 0,
          maximum: 100,
        },
        snake_case_arr: {
          type: 'array',
          min_items: 1,
          max_items: '4',
          items: {type: 'string'},
        },
      },
    });

    expect(schema?.minProperties).toBe('1');
    expect(schema?.maxProperties).toBe('5');
    expect(schema?.properties?.['tags']?.minItems).toBe('2');
    expect(schema?.properties?.['tags']?.maxItems).toBe('8');
    expect(schema?.properties?.['tags']?.items?.minLength).toBe('3');
    expect(schema?.properties?.['tags']?.items?.maxLength).toBe('20');
    expect(schema?.properties?.['score']?.minimum).toBe(0);
    expect(schema?.properties?.['score']?.maximum).toBe(100);
    expect(schema?.properties?.['snake_case_arr']?.minItems).toBe('1');
    expect(schema?.properties?.['snake_case_arr']?.maxItems).toBe('4');
  });

  it('does not stringify non-finite numbers in stringified constraint fields', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'array',
      minItems: Infinity,
      maxItems: Number.NaN,
      items: {type: 'string'},
    });

    expect(typeof schema?.minItems).not.toBe('string');
    expect(typeof schema?.maxItems).not.toBe('string');
  });

  it('marks enum nullable when null is present and omits enum when only nullish entries exist', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['ACTIVE', 'PAUSED', null],
        },
        mixed: {
          type: 'string',
          enum: ['a', null, 42, undefined, true],
        },
        allNull: {
          type: 'string',
          enum: [null],
        },
        allNullish: {
          type: 'string',
          enum: [null, undefined],
        },
      },
    });

    expect(schema?.properties?.['status']).toEqual({
      type: Type.STRING,
      enum: ['ACTIVE', 'PAUSED'],
      nullable: true,
    });
    expect(schema?.properties?.['mixed']).toEqual({
      type: Type.STRING,
      enum: ['a', '42', 'true'],
      nullable: true,
    });
    expect(schema?.properties?.['allNull']).toEqual({
      type: Type.STRING,
      nullable: true,
    });
    expect(schema?.properties?.['allNullish']).toEqual({
      type: Type.STRING,
      nullable: true,
    });
  });

  it('converts items: true to object items and items: false to maxItems: "0"', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        allowAny: {type: 'array', items: true},
        allowNone: {type: 'array', items: false},
      },
    });

    expect(schema?.properties?.['allowAny']).toEqual({
      type: Type.ARRAY,
      items: {type: Type.OBJECT},
    });
    expect(schema?.properties?.['allowNone']).toEqual({
      type: Type.ARRAY,
      maxItems: '0',
    });
    expect(schema?.properties?.['allowNone']).not.toHaveProperty('items');
  });

  it('drops format on untyped schemas and keeps it on nullable type arrays', () => {
    const schema = openApiSchemaToGeminiSchema({
      format: 'date-time',
      properties: {
        field1: {format: 'int32'},
        nullableDateTime: {type: ['string', 'null'], format: 'date-time'},
        nullableUuid: {type: ['string', 'null'], format: 'uuid'},
      },
    });

    expect(schema?.format).toBeUndefined();
    expect(schema?.properties?.['field1']?.format).toBeUndefined();
    expect(schema?.properties?.['nullableDateTime']).toEqual({
      type: Type.STRING,
      format: 'date-time',
      nullable: true,
    });
    expect(schema?.properties?.['nullableUuid']?.format).toBeUndefined();
  });

  it('filters unrecognized keys and unsupported formats across top-level and nested properties', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      description: 'Test schema',
      properties: {
        valid_int: {type: 'integer', format: 'int32'},
        invalid_format_prop: {type: 'integer', format: 'unsigned'},
        valid_string: {type: 'string', format: 'date-time'},
        camelCaseKey: {type: 'string'},
        prop_with_extra_key: {
          type: 'boolean',
          unknownInternalKey: 'discard_this_value',
        },
      },
      required: ['valid_int'],
      additionalProperties: false,
      unknownTopLevelKey: 'discard_me_too',
    });

    expect(schema?.description).toBe('Test schema');
    expect(schema?.required).toEqual(['valid_int']);
    expect(schema).not.toHaveProperty('additionalProperties');
    expect(schema).not.toHaveProperty('unknownTopLevelKey');
    expect(schema?.properties?.['valid_int']).toEqual({
      type: Type.INTEGER,
      format: 'int32',
    });
    expect(schema?.properties?.['invalid_format_prop']).toEqual({
      type: Type.INTEGER,
    });
    expect(schema?.properties?.['valid_string']).toEqual({
      type: Type.STRING,
      format: 'date-time',
    });
    expect(schema?.properties?.['camelCaseKey']).toEqual({
      type: Type.STRING,
    });
    expect(schema?.properties?.['prop_with_extra_key']).toEqual({
      type: Type.BOOLEAN,
    });
  });

  it('converts nullable anyOf branches and drops title and default fields', () => {
    const schema = openApiSchemaToGeminiSchema({
      properties: {
        case_id: {
          description: 'The ID of the case.',
          title: 'Case Id',
          type: 'string',
        },
        next_page_token: {
          anyOf: [{type: 'string'}, {type: 'null'}],
          default: null,
          description: 'The nextPageToken to fetch the next page of results.',
          title: 'Next Page Token',
        },
      },
      required: ['case_id'],
      title: 'list_alerts_by_caseArguments',
      type: 'object',
    });

    expect(schema).toEqual({
      type: Type.OBJECT,
      required: ['case_id'],
      properties: {
        case_id: {
          type: Type.STRING,
          description: 'The ID of the case.',
        },
        next_page_token: {
          type: Type.STRING,
          nullable: true,
          description: 'The nextPageToken to fetch the next page of results.',
        },
      },
    });
  });

  it('folds oneOf into anyOf and strips null branches into nullable', () => {
    const schema = openApiSchemaToGeminiSchema({
      description: 'An id or a name.',
      oneOf: [
        {type: 'integer', format: 'int64'},
        {type: 'string'},
        {type: 'null'},
      ],
    });

    expect(schema).toEqual({
      description: 'An id or a name.',
      nullable: true,
      anyOf: [{type: Type.INTEGER, format: 'int64'}, {type: Type.STRING}],
    });
  });

  it('merges anyOf and oneOf branches on the same schema', () => {
    const schema = openApiSchemaToGeminiSchema({
      anyOf: [{type: 'string'}],
      one_of: [{type: 'boolean'}],
    });

    expect(schema).toEqual({
      anyOf: [{type: Type.STRING}, {type: Type.BOOLEAN}],
    });
  });

  it('collapses a oneOf with a single non-null branch into that branch', () => {
    const schema = openApiSchemaToGeminiSchema({
      oneOf: [{type: 'string', format: 'date-time'}, {type: 'null'}],
    });

    expect(schema).toEqual({
      type: Type.STRING,
      format: 'date-time',
      nullable: true,
    });
  });

  it('converts a nested anyOf inside a collapsed single branch', () => {
    const schema = openApiSchemaToGeminiSchema({
      anyOf: [{anyOf: [{type: 'string'}, {type: 'integer'}]}, {type: 'null'}],
    });

    expect(schema).toEqual({
      nullable: true,
      anyOf: [{type: Type.STRING}, {type: Type.INTEGER}],
    });
  });

  it('converts a nested oneOf inside a collapsed single branch', () => {
    const schema = openApiSchemaToGeminiSchema({
      description: 'An optional name.',
      oneOf: [{oneOf: [{type: 'string'}, {type: 'null'}]}, {type: 'null'}],
    });

    expect(schema).toEqual({
      description: 'An optional name.',
      type: Type.STRING,
      nullable: true,
    });
  });

  it('treats a union of only null branches as a nullable object', () => {
    const schema = openApiSchemaToGeminiSchema({anyOf: [{type: 'null'}]});

    expect(schema).toEqual({type: Type.OBJECT, nullable: true});
  });

  it('omits null-valued properties on top-level and nested object schemas', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: null,
    });

    expect(schema).toEqual({type: Type.OBJECT});
    expect(schema?.properties).toBeUndefined();
    expect(schema !== undefined && 'properties' in schema).toBe(false);

    const nestedSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        nested: {
          type: 'object',
          properties: null,
        },
      },
    });

    expect(nestedSchema).toEqual({
      type: Type.OBJECT,
      properties: {
        nested: {type: Type.OBJECT},
      },
    });
    const nestedProperty = nestedSchema?.properties?.['nested'];
    expect(nestedProperty?.properties).toBeUndefined();
    expect(nestedProperty !== undefined && 'properties' in nestedProperty).toBe(
      false,
    );
  });

  it('drops non-finite numbers for stringified constraint fields', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'array',
      items: {type: 'string'},
      minItems: Number.NaN,
      maxItems: Number.POSITIVE_INFINITY,
    });

    expect(schema).toEqual({
      type: Type.ARRAY,
      items: {type: Type.STRING},
    });
  });

  it('throws a TypeError when the schema is not a plain object', () => {
    expect(() => openApiSchemaToGeminiSchema(['not', 'an', 'object'])).toThrow(
      new TypeError('openApiSchema must be a plain object'),
    );
  });

  it('accepts null-prototype schema objects and rejects non-plain instances', () => {
    const nullProtoSchema = Object.create(null) as Record<string, unknown>;
    nullProtoSchema['type'] = 'string';
    expect(openApiSchemaToGeminiSchema(nullProtoSchema)).toEqual({
      type: Type.STRING,
    });

    expect(() => openApiSchemaToGeminiSchema(new Date())).toThrow(
      new TypeError('openApiSchema must be a plain object'),
    );

    class CustomSchema {
      type = 'object';
    }
    expect(() => openApiSchemaToGeminiSchema(new CustomSchema())).toThrow(
      new TypeError('openApiSchema must be a plain object'),
    );
  });

  it('resolves $defs and $ref while keeping properties literally named $defs and definitions', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      $defs: {
        Tag: {type: 'string'},
      },
      properties: {
        $defs: {type: 'number'},
        definitions: {type: 'string'},
        tag: {$ref: '#/$defs/Tag'},
      },
      required: ['tag'],
    });

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        $defs: {type: Type.NUMBER},
        definitions: {type: Type.STRING},
        tag: {type: Type.STRING},
      },
      required: ['tag'],
    });
  });

  it('resolves $ref pointers against the root schema rather than nested subschemas', () => {
    const danglingSubschemaPointer = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        x: {
          type: 'object',
          properties: {
            y: {type: 'integer'},
            z: {$ref: '#/properties/y'},
          },
        },
      },
    });

    expect(danglingSubschemaPointer).toEqual({
      type: Type.OBJECT,
      properties: {
        x: {
          type: Type.OBJECT,
          properties: {
            y: {type: Type.INTEGER},
            z: {type: Type.OBJECT},
          },
        },
      },
    });

    const rootPointer = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        x: {
          type: 'object',
          properties: {
            y: {type: 'integer'},
            z: {$ref: '#/properties/x/properties/y'},
          },
        },
      },
    });

    expect(rootPointer).toEqual({
      type: Type.OBJECT,
      properties: {
        x: {
          type: Type.OBJECT,
          properties: {
            y: {type: Type.INTEGER},
            z: {type: Type.INTEGER},
          },
        },
      },
    });
  });

  it('normalizes multi-type nullable arrays, standalone null, and snake-case any_of unions', () => {
    const schema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        nullableNumber: {type: ['null', 'integer']},
        multiTypesNullable: {type: ['string', 'null', 'integer']},
        onlyNull: {type: 'null'},
        nextPageToken: {
          any_of: [{type: 'string'}, {type: ['object', 'null']}],
          description: 'The nextPageToken to fetch the next page of results.',
          title: 'Next Page Token',
        },
      },
    });

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        nullableNumber: {type: Type.INTEGER, nullable: true},
        multiTypesNullable: {type: Type.STRING, nullable: true},
        onlyNull: {type: Type.OBJECT, nullable: true},
        nextPageToken: {
          description: 'The nextPageToken to fetch the next page of results.',
          anyOf: [{type: Type.STRING}, {type: Type.OBJECT, nullable: true}],
        },
      },
    });
  });
});
