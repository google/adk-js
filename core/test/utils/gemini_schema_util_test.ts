/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {
  openApiSchemaToGeminiSchema,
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
});

describe('toGeminiSchema $ref/$defs and oneOf', () => {
  it('resolves FastMCP $defs/$ref, oneOf, and typed const fields (issue #1504)', () => {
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
    expect(schema).not.toHaveProperty('$defs');
    expect(schema).not.toHaveProperty('definitions');
  });

  it('resolves Draft-07 definitions, nested $defs, array items $ref, and sibling reuse', () => {
    const input = {
      type: 'object',
      definitions: {
        LineItem: {
          type: 'object',
          properties: {
            sku: {type: 'string'},
            qty: {type: 'integer'},
          },
          required: ['sku', 'qty'],
        },
        Address: {
          type: 'object',
          description: 'Generic address',
          properties: {
            city: {type: 'string'},
          },
          required: ['city'],
        },
        Order: {
          type: 'object',
          properties: {
            shipping: {$ref: '#/definitions/Address'},
            billing: {
              $ref: '#/definitions/Address',
              description: 'Billing address',
            },
            items: {
              type: 'array',
              items: {$ref: '#/definitions/LineItem'},
            },
          },
          required: ['shipping', 'items'],
        },
      },
      properties: {
        order: {$ref: '#/definitions/Order'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        order: {
          type: Type.OBJECT,
          properties: {
            shipping: {
              type: Type.OBJECT,
              description: 'Generic address',
              properties: {city: {type: Type.STRING}},
              required: ['city'],
            },
            billing: {
              type: Type.OBJECT,
              description: 'Billing address',
              properties: {city: {type: Type.STRING}},
              required: ['city'],
            },
            items: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sku: {type: Type.STRING},
                  qty: {type: Type.INTEGER},
                },
                required: ['sku', 'qty'],
              },
            },
          },
          required: ['shipping', 'items'],
        },
      },
    });
  });

  it('resolves root-level $ref, local property JSON pointers, and RFC 6901 escapes', () => {
    const input = {
      $ref: '#/$defs/Root',
      $defs: {
        Root: {
          type: 'object',
          properties: {
            primary: {
              type: 'object',
              properties: {code: {type: 'string'}},
            },
            secondary: {$ref: '#/$defs/Root/properties/primary'},
            escaped: {$ref: '#/$defs/a~1b~0c'},
          },
        },
        'a/b~c': {
          type: 'boolean',
        },
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        primary: {
          type: Type.OBJECT,
          properties: {code: {type: Type.STRING}},
        },
        secondary: {
          type: Type.OBJECT,
          properties: {code: {type: Type.STRING}},
        },
        escaped: {
          type: Type.BOOLEAN,
        },
      },
    });
  });

  it('resolves sibling $ref inside a $ref node without false cycle detection', () => {
    const input = {
      type: 'object',
      $defs: {
        NodeBase: {
          type: 'object',
          properties: {
            id: {type: 'string'},
          },
        },
      },
      properties: {
        wrapper: {
          $ref: '#/$defs/NodeBase',
          properties: {
            child: {$ref: '#/$defs/NodeBase'},
          },
        },
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        wrapper: {
          type: Type.OBJECT,
          properties: {
            child: {
              type: Type.OBJECT,
              properties: {
                id: {type: Type.STRING},
              },
            },
          },
        },
      },
    });
  });

  it('preserves object properties literally named $defs or definitions', () => {
    const input = {
      type: 'object',
      $defs: {
        Tag: {type: 'string'},
      },
      properties: {
        definitions: {type: 'array', items: {$ref: '#/$defs/Tag'}},
        $defs: {$ref: '#/$defs/Tag'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        definitions: {type: Type.ARRAY, items: {type: Type.STRING}},
        $defs: {type: Type.STRING},
      },
    });
  });

  it('handles nullable oneOf, oneOf with $ref, and null-only oneOf', () => {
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

  it('handles typed const values alongside const-only schemas', () => {
    const input = {
      type: 'object',
      properties: {
        kind: {const: 'cat', type: 'string'},
        version: {const: 2, type: 'integer'},
        flag: {const: true, type: 'boolean'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        kind: {type: Type.STRING, enum: ['cat']},
        version: {type: Type.INTEGER, enum: ['2']},
        flag: {type: Type.BOOLEAN, enum: ['true']},
      },
    });
  });

  it('terminates on circular $ref schemas and falls back to empty OBJECT', () => {
    const input = {
      type: 'object',
      $defs: {
        Node: {
          type: 'object',
          properties: {
            label: {type: 'string'},
            next: {$ref: '#/$defs/Node'},
            children: {type: 'array', items: {$ref: '#/$defs/Node'}},
          },
          required: ['label'],
        },
        A: {$ref: '#/$defs/B'},
        B: {$ref: '#/$defs/A'},
      },
      properties: {
        head: {$ref: '#/$defs/Node'},
        mutual: {$ref: '#/$defs/A'},
        rootRef: {$ref: '#'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        head: {
          type: Type.OBJECT,
          properties: {
            label: {type: Type.STRING},
            next: {type: Type.OBJECT, properties: {}},
            children: {
              type: Type.ARRAY,
              items: {type: Type.OBJECT, properties: {}},
            },
          },
          required: ['label'],
        },
        mutual: {type: Type.OBJECT, properties: {}},
        rootRef: {
          type: Type.OBJECT,
          properties: {
            head: {
              type: Type.OBJECT,
              properties: {
                label: {type: Type.STRING},
                next: {type: Type.OBJECT, properties: {}},
                children: {
                  type: Type.ARRAY,
                  items: {type: Type.OBJECT, properties: {}},
                },
              },
              required: ['label'],
            },
            mutual: {type: Type.OBJECT, properties: {}},
            rootRef: {type: Type.OBJECT, properties: {}},
          },
        },
      },
    });
  });

  it('falls back to empty OBJECT on unresolvable, external, malformed, or prototype $ref', () => {
    const input = {
      type: 'object',
      $defs: {
        Real: {type: 'string'},
      },
      properties: {
        missingDef: {$ref: '#/$defs/Missing'},
        externalRef: {$ref: 'https://example.com/Real'},
        malformedPercent: {$ref: '#/$defs/%ZZ'},
        protoRef: {$ref: '#/__proto__'},
        ctorRef: {$ref: '#/constructor'},
        toStringRef: {$ref: '#/toString'},
      },
    };

    const schema = toGeminiSchema(input as unknown as MCPToolSchema);

    expect(schema).toEqual({
      type: Type.OBJECT,
      properties: {
        missingDef: {type: Type.OBJECT, properties: {}},
        externalRef: {type: Type.OBJECT, properties: {}},
        malformedPercent: {type: Type.OBJECT, properties: {}},
        protoRef: {type: Type.OBJECT, properties: {}},
        ctorRef: {type: Type.OBJECT, properties: {}},
        toStringRef: {type: Type.OBJECT, properties: {}},
      },
    });
  });

  it('does not mutate the caller input schema', () => {
    const input = {
      $defs: {
        Address: {
          type: 'object',
          properties: {street: {type: 'string'}},
          required: ['street'],
        },
        Cat: {
          type: 'object',
          properties: {kind: {const: 'cat', type: 'string'}},
        },
        Dog: {
          type: 'object',
          properties: {kind: {const: 'dog', type: 'string'}},
        },
      },
      properties: {
        address: {$ref: '#/$defs/Address', description: 'Home'},
        pet: {
          oneOf: [{$ref: '#/$defs/Cat'}, {$ref: '#/$defs/Dog'}],
        },
        tags: {items: {type: 'string'}},
      },
    };
    const snapshot = structuredClone(input);

    toGeminiSchema(input as unknown as MCPToolSchema);

    expect(input).toEqual(snapshot);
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
});
