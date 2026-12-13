/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  InvocationContext,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';
import {
  isSetModelResponseTool,
  SET_MODEL_RESPONSE_TOOL_NAME,
  SetModelResponseTool,
} from '../../src/tools/set_model_response_tool.js';

function createTestToolContext(): Context {
  const session = createSession({
    id: 'set-model-response-session',
    appName: 'test-app',
    userId: 'test-user',
  });
  const agent = new LlmAgent({
    name: 'structuredAgent',
    model: 'gemini-2.5-flash',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-structured-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-structured-1',
  });
}

describe('SetModelResponseTool', () => {
  it('exposes guard, name, and rejects invalid schemas', () => {
    expect(SET_MODEL_RESPONSE_TOOL_NAME).toBe('set_model_response');
    expect(isSetModelResponseTool({})).toBe(false);

    // @ts-expect-error runtime guard rejects null outputSchema
    expect(() => new SetModelResponseTool(null)).toThrow(TypeError);
    // @ts-expect-error runtime guard rejects undefined outputSchema
    expect(() => new SetModelResponseTool(undefined)).toThrow(TypeError);

    for (const invalidSchema of [
      z4.void(),
      z4.undefined(),
      z4.never(),
      z4.void().describe('nothing'),
      z4.preprocess((val) => val, z4.void()),
      z3.void(),
      z3.undefined(),
      z3.never(),
    ]) {
      expect(() => new SetModelResponseTool(invalidSchema)).toThrow(TypeError);
    }
  });

  it('exposes flat object declarations and strips nullish fields', async () => {
    const tool = new SetModelResponseTool(
      z4.object({
        answer: z4.string(),
        confidence: z4.number().nullable(),
        optionalNote: z4.string().optional(),
        tags: z4.array(z4.string()).optional(),
      }),
    );

    expect(isSetModelResponseTool(tool)).toBe(true);
    expect(tool.wrapperKey).toBeUndefined();

    const declaration = tool._getDeclaration();
    expect(declaration.name).toBe('set_model_response');
    expect(declaration.parameters?.type).toBe(Type.OBJECT);
    expect(Object.keys(declaration.parameters?.properties ?? {})).toEqual([
      'answer',
      'confidence',
      'optionalNote',
      'tags',
    ]);

    const toolContext = createTestToolContext();
    const result = await tool.runAsync({
      args: {
        answer: 'verified',
        confidence: null,
        optionalNote: null,
        tags: undefined,
      },
      toolContext,
    });

    expect(result).toEqual({
      answer: 'verified',
      confidence: null,
    });
    expect(toolContext.actions.setModelResponse).toEqual({
      answer: 'verified',
      confidence: null,
    });
  });

  it('supports transforms, Dates, Zod v3, and JSON Schema $defs', async () => {
    const transformedTool = new SetModelResponseTool(
      z4
        .object({
          countText: z4.string(),
          createdAt: z4.date(),
        })
        .transform((val) => ({
          count: Number(val.countText),
          createdAt: val.createdAt,
        })),
    );
    expect(transformedTool.wrapperKey).toBeUndefined();

    const date = new Date('2026-06-01T12:00:00Z');
    const transformedCtx = createTestToolContext();
    const transformedResult = await transformedTool.runAsync({
      args: {countText: '42', createdAt: date},
      toolContext: transformedCtx,
    });
    expect(transformedResult).toEqual({count: 42, createdAt: date});
    expect(transformedCtx.actions.setModelResponse).toEqual({
      count: 42,
      createdAt: date,
    });

    const v3Tool = new SetModelResponseTool(
      z3.object({
        city: z3.string(),
        note: z3.string().optional(),
      }),
    );
    expect(v3Tool.wrapperKey).toBeUndefined();
    const v3Ctx = createTestToolContext();
    expect(
      await v3Tool.runAsync({
        args: {city: 'Zurich', note: null},
        toolContext: v3Ctx,
      }),
    ).toEqual({city: 'Zurich'});

    const jsonSchemaTool = new SetModelResponseTool({
      $defs: {
        Address: {
          type: 'object',
          properties: {
            street: {type: 'string'},
            apartment: {type: 'string'},
          },
          required: ['street'],
        },
      },
      type: 'object',
      properties: {
        home: {$ref: '#/$defs/Address'},
      },
      required: ['home'],
    });
    expect(jsonSchemaTool.wrapperKey).toBeUndefined();
    const jsonDecl = jsonSchemaTool._getDeclaration();
    expect(
      jsonDecl.parameters?.properties?.['home']?.properties?.['street']?.type,
    ).toBe(Type.STRING);

    const jsonCtx = createTestToolContext();
    const jsonResult = await jsonSchemaTool.runAsync({
      args: {home: {street: 'Main St', apartment: null}},
      toolContext: jsonCtx,
    });
    expect(jsonResult).toEqual({home: {street: 'Main St'}});
  });

  it('wraps array schemas under items across Zod and JSON schemas', async () => {
    const zodArrayTool = new SetModelResponseTool(
      z4.array(z4.object({id: z4.number(), label: z4.string().optional()})),
    );
    expect(zodArrayTool.wrapperKey).toBe('items');
    expect(zodArrayTool._getDeclaration().parameters?.required).toEqual([
      'items',
    ]);

    const ctx = createTestToolContext();
    const itemsResult = await zodArrayTool.runAsync({
      args: {
        items: [
          {id: 1, label: null},
          {id: 2, label: 'two'},
        ],
      },
      toolContext: ctx,
    });
    expect(itemsResult).toEqual([{id: 1}, {id: 2, label: 'two'}]);
    expect(ctx.actions.setModelResponse).toEqual([
      {id: 1},
      {id: 2, label: 'two'},
    ]);

    const genaiArrayTool = new SetModelResponseTool({
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {title: {type: Type.STRING}},
        required: ['title'],
      },
    });
    expect(genaiArrayTool.wrapperKey).toBe('items');
  });

  it('wraps primitives, unions, records, and scalar arrays under response while keeping record nulls and __proto__ safe', async () => {
    const recordTool = new SetModelResponseTool(
      z4.record(z4.string(), z4.number().nullable()),
    );
    expect(recordTool.wrapperKey).toBe('response');
    expect(recordTool._getDeclaration().parameters?.required).toEqual([
      'response',
    ]);

    const recordCtx = createTestToolContext();
    const payloadWithProto = JSON.parse(
      '{"response":{"score":null,"__proto__":123}}',
    ) as Record<string, unknown>;
    const recordResult = (await recordTool.runAsync({
      args: payloadWithProto,
      toolContext: recordCtx,
    })) as Record<string, unknown>;

    expect(recordResult['score']).toBeNull();
    expect(Object.getPrototypeOf(recordResult)).toBe(Object.prototype);
    expect('polluted' in ({} as Record<string, unknown>)).toBe(false);

    const declaredProtoTool = new SetModelResponseTool({
      type: 'object',
      properties: {
        score: {type: ['number', 'null']},
      },
      required: ['score'],
      additionalProperties: true,
    });
    expect(declaredProtoTool.wrapperKey).toBeUndefined();
    const protoSafeResult = (await declaredProtoTool.runAsync({
      args: JSON.parse('{"score":null,"__proto__":{"polluted":true}}'),
      toolContext: createTestToolContext(),
    })) as Record<string, unknown>;
    expect(protoSafeResult['score']).toBeNull();
    expect(Object.getPrototypeOf(protoSafeResult)).toBe(Object.prototype);
    expect('polluted' in ({} as Record<string, unknown>)).toBe(false);

    const primitiveArrayTool = new SetModelResponseTool(z4.array(z4.string()));
    expect(primitiveArrayTool.wrapperKey).toBe('response');
    const primCtx = createTestToolContext();
    expect(
      await primitiveArrayTool.runAsync({
        args: {response: ['a', 'b']},
        toolContext: primCtx,
      }),
    ).toEqual(['a', 'b']);
  });

  it('clears setModelResponse and returns retry guidance on error', async () => {
    const tool = new SetModelResponseTool(
      z4.object({
        answer: z4.string(),
        count: z4.number(),
      }),
    );

    const toolContext = createTestToolContext();
    toolContext.actions.setModelResponse = {answer: 'stale', count: 1};

    const result = (await tool.runAsync({
      args: {answer: 'missing-count'},
      toolContext,
    })) as {error: string};

    expect(toolContext.actions.setModelResponse).toBeUndefined();
    expect(result.error).toContain('Validation Error found:');
    expect(result.error).toContain('Recall the set_model_response function');
  });

  it('retains user properties named definitions, $defs, and $schema across declarations', async () => {
    const jsonSchemaTool = new SetModelResponseTool({
      type: 'object',
      definitions: {
        Tag: {type: 'string'},
      },
      properties: {
        definitions: {type: 'string'},
        $defs: {type: 'number'},
        $schema: {type: 'string'},
        tag: {$ref: '#/definitions/Tag'},
      },
      required: ['definitions', '$defs', '$schema', 'tag'],
    });
    const jsonDecl = jsonSchemaTool._getDeclaration();
    expect(Object.keys(jsonDecl.parameters?.properties ?? {})).toEqual([
      'definitions',
      '$defs',
      '$schema',
      'tag',
    ]);
    expect(jsonDecl.parameters?.properties?.['tag']?.type).toBe(Type.STRING);
    expect(jsonDecl.parameters?.required).toEqual([
      'definitions',
      '$defs',
      '$schema',
      'tag',
    ]);

    const jsonCtx = createTestToolContext();
    await expect(
      jsonSchemaTool.runAsync({
        args: {
          definitions: 'glossary',
          $defs: 3,
          $schema: 'custom',
          tag: 'v1',
        },
        toolContext: jsonCtx,
      }),
    ).resolves.toEqual({
      definitions: 'glossary',
      $defs: 3,
      $schema: 'custom',
      tag: 'v1',
    });

    const dateFallbackTool = new SetModelResponseTool(
      z4.object({
        definitions: z4.string(),
        createdAt: z4.date(),
      }),
    );
    const dateDecl = dateFallbackTool._getDeclaration();
    expect(Object.keys(dateDecl.parameters?.properties ?? {})).toEqual([
      'definitions',
      'createdAt',
    ]);
    expect(dateDecl.parameters?.required).toEqual(['definitions', 'createdAt']);

    const readonlyZodTool = new SetModelResponseTool(
      z4
        .object({
          definitions: z4.string(),
          $defs: z4.number(),
        })
        .readonly(),
    );
    const readonlyDecl = readonlyZodTool._getDeclaration();
    expect(Object.keys(readonlyDecl.parameters?.properties ?? {})).toEqual([
      'definitions',
      '$defs',
    ]);
  });
});
