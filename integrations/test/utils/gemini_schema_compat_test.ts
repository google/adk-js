/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  CrewaiTool,
  LangchainTool,
  type CrewaiSchemaLike,
  type LangchainToolLike,
} from '@google/adk-integrations';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {z as z3} from 'zod/v3';
import {z} from 'zod/v4';

import {normalizeSchemaForGemini} from '../../src/utils/gemini_schema_compat.js';

type Parameters = Record<string, unknown>;

function langchainParameters(schema: unknown): Parameters | undefined {
  const tool = new LangchainTool({
    tool: {
      name: 'lc',
      description: 'LangChain tool',
      schema,
      invoke: async () => 'ok',
    } as LangchainToolLike,
  });
  return tool._getDeclaration().parameters as Parameters | undefined;
}

function crewaiParameters(argsSchema: unknown): Parameters | undefined {
  const tool = new CrewaiTool({
    tool: {
      name: 'crew',
      description: 'CrewAI tool',
      argsSchema: argsSchema as CrewaiSchemaLike,
      run: async () => 'ok',
    },
  });
  return tool._getDeclaration().parameters as Parameters | undefined;
}

const adapters: [string, (schema: unknown) => Parameters | undefined][] = [
  ['LangchainTool', langchainParameters],
  ['CrewaiTool', crewaiParameters],
];

/** Keywords that are not fields of the Gemini Schema. */
const REJECTED_KEYWORDS = [
  'propertyNames',
  'const',
  'prefixItems',
  'additionalProperties',
  'exclusiveMinimum',
  '$schema',
];

function collectKeys(node: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectKeys(item, keys);
    }
  } else if (node !== null && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      keys.add(key);
      collectKeys(value, keys);
    }
  }
  return keys;
}

describe.each(adapters)('%s Gemini schema compatibility', (_name, declare) => {
  it('declares a z.record parameter without propertyNames', () => {
    const parameters = declare(
      z.object({labels: z.record(z.string(), z.string())}),
    );
    expect(parameters).toEqual({
      type: Type.OBJECT,
      properties: {labels: {type: Type.OBJECT}},
      required: ['labels'],
    });
  });

  it('declares a string z.literal as a single-value enum', () => {
    const parameters = declare(z.object({kind: z.literal('a')}));
    expect(parameters).toEqual({
      type: Type.OBJECT,
      properties: {kind: {type: Type.STRING, enum: ['a']}},
      required: ['kind'],
    });
  });

  it('declares numeric and boolean literals as string enum members', () => {
    const parameters = declare(
      z.object({n: z.literal(2), b: z.literal(true), z0: z.literal(0)}),
    );
    expect(parameters?.['properties']).toEqual({
      n: {type: Type.NUMBER, enum: ['2']},
      b: {type: Type.BOOLEAN, enum: ['true']},
      z0: {type: Type.NUMBER, enum: ['0']},
    });
  });

  it('declares a z.tuple as an array whose items are the union of its positions', () => {
    const parameters = declare(
      z.object({
        pair: z.tuple([z.string(), z.number()]),
        rest: z.tuple([z.string()]).rest(z.number()),
      }),
    );
    expect(parameters?.['properties']).toEqual({
      pair: {
        type: Type.ARRAY,
        minItems: 2,
        maxItems: 2,
        items: {anyOf: [{type: 'string'}, {type: 'number'}]},
      },
      rest: {
        type: Type.ARRAY,
        minItems: 1,
        items: {anyOf: [{type: 'string'}, {type: 'NUMBER'}]},
      },
    });
  });

  it('declares the literals inside a z.discriminatedUnion as enums', () => {
    const parameters = declare(
      z.object({
        shape: z.discriminatedUnion('k', [
          z.object({k: z.literal('x')}),
          z.object({k: z.literal('y')}),
        ]),
      }),
    );
    expect(parameters?.['properties']).toEqual({
      shape: {
        oneOf: [
          {
            type: 'object',
            properties: {k: {type: 'string', enum: ['x']}},
            required: ['k'],
          },
          {
            type: 'object',
            properties: {k: {type: 'string', enum: ['y']}},
            required: ['k'],
          },
        ],
      },
    });
  });

  it('normalizes records and literals nested in objects and arrays', () => {
    const parameters = declare(
      z.object({
        nested: z.object({inner: z.record(z.string(), z.literal('q'))}),
        list: z.array(z.record(z.string(), z.literal(3))),
      }),
    );
    const keys = collectKeys(parameters);
    for (const keyword of REJECTED_KEYWORDS) {
      expect(keys.has(keyword)).toBe(false);
    }
    expect(parameters?.['properties']).toEqual({
      nested: {
        type: Type.OBJECT,
        properties: {inner: {type: Type.OBJECT}},
        required: ['inner'],
      },
      list: {type: Type.ARRAY, items: {type: Type.OBJECT}},
    });
  });

  it('normalizes a nested type array into anyOf', () => {
    const parameters = declare(
      z.object({nested: z.object({v: z.union([z.string(), z.number()])})}),
    );
    expect(parameters?.['properties']).toEqual({
      nested: {
        type: Type.OBJECT,
        properties: {
          v: {anyOf: [{type: 'string'}, {type: 'number'}]},
        },
        required: ['v'],
      },
    });
  });

  it('normalizes nullable and union fields inside z.discriminatedUnion branches', () => {
    const parameters = declare(
      z.object({
        shape: z.discriminatedUnion('k', [
          z.object({
            k: z.literal('a'),
            note: z.string().nullable(),
            tags: z.array(z.string()).nullable(),
          }),
          z.object({
            k: z.literal('b'),
            val: z.union([z.string(), z.number()]),
            both: z.union([z.string(), z.number()]).nullable(),
          }),
        ]),
      }),
    );
    expect(parameters?.['properties']).toEqual({
      shape: {
        oneOf: [
          {
            type: 'object',
            properties: {
              k: {type: 'string', enum: ['a']},
              note: {nullable: true, type: 'string'},
              tags: {
                nullable: true,
                type: 'array',
                items: {type: 'string'},
              },
            },
            required: ['k', 'note', 'tags'],
          },
          {
            type: 'object',
            properties: {
              k: {type: 'string', enum: ['b']},
              val: {anyOf: [{type: 'string'}, {type: 'number'}]},
              both: {
                nullable: true,
                anyOf: [{type: 'string'}, {type: 'number'}],
              },
            },
            required: ['k', 'val', 'both'],
          },
        ],
      },
    });
  });

  it('normalizes a raw JSON Schema that uses const, prefixItems and boolean subschemas', () => {
    const parameters = declare({
      type: 'object',
      properties: {
        mode: {type: 'string', const: 'fast'},
        point: {type: 'array', prefixItems: [{type: 'number'}], items: false},
        free: true,
        list: {type: 'array', items: false},
        count: {type: 'integer', exclusiveMinimum: 0, minimum: 1},
      },
      required: ['mode', 'point', 'free', 'list', 'count'],
    });
    expect(parameters?.['properties']).toEqual({
      mode: {type: Type.STRING, enum: ['fast']},
      point: {type: Type.ARRAY, items: {type: 'number'}},
      free: {},
      list: {type: Type.ARRAY, items: {}},
      count: {type: Type.INTEGER, minimum: 1},
    });
  });

  it('normalizes a Zod v3 record and literal', () => {
    const parameters = declare(
      z3.object({
        labels: z3.record(z3.string()),
        kind: z3.literal('a'),
      }),
    );
    const keys = collectKeys(parameters);
    for (const keyword of REJECTED_KEYWORDS) {
      expect(keys.has(keyword)).toBe(false);
    }
    expect(
      (parameters?.['properties'] as Record<string, Record<string, unknown>>)[
        'kind'
      ]['enum'],
    ).toEqual(['a']);
  });

  it('leaves a plain object schema unchanged', () => {
    const parameters = declare(
      z.object({query: z.string().describe('Search query'), limit: z.number()}),
    );
    expect(parameters).toEqual({
      type: Type.OBJECT,
      properties: {
        query: {type: Type.STRING, description: 'Search query'},
        limit: {type: Type.NUMBER},
      },
      required: ['query', 'limit'],
    });
  });
});

describe('normalizeSchemaForGemini', () => {
  it('turns a const into an enum without overriding an existing enum', () => {
    expect(normalizeSchemaForGemini({type: 'string', const: 'a'})).toEqual({
      type: 'string',
      enum: ['a'],
    });
    expect(
      normalizeSchemaForGemini({type: 'string', const: 'a', enum: ['a', 'b']}),
    ).toEqual({type: 'string', enum: ['a', 'b']});
  });

  it('drops a null const instead of declaring a null enum member', () => {
    expect(normalizeSchemaForGemini({type: 'null', const: null})).toEqual({
      type: 'null',
    });
  });

  it('uses the single position of a one-element tuple as items', () => {
    expect(
      normalizeSchemaForGemini({
        type: 'array',
        prefixItems: [{type: 'string'}],
        items: false,
      }),
    ).toEqual({type: 'array', items: {type: 'string'}});
  });

  it('keeps composition keywords and drops unknown keywords', () => {
    expect(
      normalizeSchemaForGemini({
        anyOf: [{type: 'string', pattern: '^a'}, {type: 'number'}],
        allOf: [{minimum: 1}],
        not: {type: 'boolean'},
        $comment: 'ignored',
        examples: ['a'],
      }),
    ).toEqual({
      anyOf: [{type: 'string', pattern: '^a'}, {type: 'number'}],
      allOf: [{minimum: 1}],
      not: {type: 'boolean'},
    });
  });

  it('does not treat default values as schemas and drops non-primitive enum members', () => {
    const value = {const: 'kept', propertyNames: true};
    expect(
      normalizeSchemaForGemini({
        type: 'object',
        default: value,
        enum: [value],
      }),
    ).toEqual({type: 'object', default: value});
  });

  it('normalizes type arrays inside oneOf, allOf, anyOf and not', () => {
    expect(
      normalizeSchemaForGemini({
        oneOf: [
          {type: ['string', 'null'], minLength: 1},
          {type: ['string', 'number']},
        ],
        allOf: [{type: ['integer', 'number', 'null']}],
        anyOf: [{type: ['boolean', 'null']}],
        not: {type: ['string', 'number']},
      }),
    ).toEqual({
      oneOf: [
        {nullable: true, type: 'string', minLength: 1},
        {anyOf: [{type: 'string'}, {type: 'number'}]},
      ],
      allOf: [{nullable: true, anyOf: [{type: 'integer'}, {type: 'number'}]}],
      anyOf: [{nullable: true, type: 'boolean'}],
      not: {anyOf: [{type: 'string'}, {type: 'number'}]},
    });
  });

  it('handles null-only type arrays and avoids clobbering existing anyOf', () => {
    expect(normalizeSchemaForGemini({type: ['null']})).toEqual({
      nullable: true,
    });
    expect(
      normalizeSchemaForGemini({
        type: ['string', 'string', 'null'],
      }),
    ).toEqual({
      nullable: true,
      type: 'string',
    });
    expect(
      normalizeSchemaForGemini({
        type: ['string', 'null'],
        anyOf: [{type: 'string', minLength: 1}],
      }),
    ).toEqual({
      nullable: true,
      anyOf: [{type: 'string', minLength: 1}],
    });
  });

  it('collapses null branches in anyOf while preserving sibling fields', () => {
    expect(
      normalizeSchemaForGemini({
        oneOf: [
          {
            type: 'object',
            properties: {
              meta: {
                description: 'Optional metadata',
                anyOf: [
                  {
                    type: 'object',
                    properties: {id: {type: 'string'}},
                    additionalProperties: false,
                  },
                  {type: 'null'},
                ],
              },
            },
          },
        ],
      }),
    ).toEqual({
      oneOf: [
        {
          type: 'object',
          properties: {
            meta: {
              description: 'Optional metadata',
              nullable: true,
              type: 'object',
              properties: {id: {type: 'string'}},
            },
          },
        },
      ],
    });
  });
});
