/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Behavior,
  FunctionResponseScheduling,
  Schema,
  Type,
} from '@google/genai';
import {beforeEach, describe, expect, it, vi} from 'vitest';

import {Context, FunctionTool, isFunctionTool} from '@google/adk';
import {z as z3} from 'zod/v3';
import {z as z4} from 'zod/v4';

import {
  ActiveStreamingTool,
  buildFunctionDeclarationForLangchain,
  buildFunctionDeclarationForParamsForCrewai,
  buildFunctionDeclarationUtil,
  createSession,
  functionsExportedForTestingOnly,
  GoogleLLMVariant,
  InvocationContext,
  LiveRequestQueue,
  LlmAgent,
  PluginManager,
  Session,
} from '@google/adk';

/** The declaration a tool with the given response schema shows to the model. */
function responseDeclaration(response: z3.ZodType | z4.ZodType | Schema) {
  return new FunctionTool({
    name: 'bounded',
    description: 'Returns bounded data.',
    response,
    execute: () => ['a', 'b'],
  })._getDeclaration().response;
}

describe('FunctionTool', () => {
  let emptyContext: Context;
  beforeEach(() => {
    emptyContext = {} as Context;
  });

  describe('isFunctionTool', () => {
    it('returns true for FunctionTool instances', () => {
      const tool = new FunctionTool({
        name: 'test',
        description: 'test',
        execute: () => {},
      });
      expect(isFunctionTool(tool)).toBe(true);
    });

    it('returns false for plain objects', () => {
      expect(isFunctionTool({})).toBe(false);
      expect(isFunctionTool({name: 'test'})).toBe(false);
    });

    it('returns false for null or undefined', () => {
      expect(isFunctionTool(null)).toBe(false);
      expect(isFunctionTool(undefined)).toBe(false);
    });
  });

  describe('customMetadata', () => {
    it('defaults customMetadata to undefined and forwards configured metadata to BaseTool', () => {
      const defaultTool = new FunctionTool({
        name: 'defaultMetaTool',
        description: 'Tool without custom metadata.',
        execute: () => 'ok',
      });
      expect(defaultTool.customMetadata).toBeUndefined();

      const metadataTool = new FunctionTool({
        name: 'configuredMetaTool',
        description: 'Tool with custom metadata.',
        customMetadata: {domain: 'billing', tier: 2},
        execute: () => 'ok',
      });
      expect(metadataTool.customMetadata).toEqual({domain: 'billing', tier: 2});
    });
  });

  describe('zod v3', () => {
    it('computes the correct declaration', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });

      const declaration = addTool._getDeclaration();
      expect(declaration.name).toEqual('add');
      expect(declaration.description).toEqual('Adds two numbers.');
      expect(declaration.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          a: {type: Type.NUMBER},
          b: {type: Type.NUMBER},
        },
        required: ['a', 'b'],
      });
    });

    it('works with named functions', async () => {
      async function add({a, b}: {a: number; b: number}) {
        return a + b;
      }

      const addTool = new FunctionTool({
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number(),
        }),
        execute: add,
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with lambda functions', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with a static method from a class', async () => {
      class Calculator {
        static add({a, b}: {a: number; b: number}) {
          return a + b;
        }
      }

      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number(),
        }),
        execute: Calculator.add,
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with an stateful instance method from an object', async () => {
      class Counter {
        count = 0;
        incrementBy({a}: {a: number}) {
          this.count += a;
          return this.count;
        }
      }

      const counter = new Counter();
      const addTool = new FunctionTool({
        name: 'incrementBy',
        description: 'Increments a counter by the given number.',
        parameters: z3.object({a: z3.number()}),
        execute: counter.incrementBy.bind(counter),
      });

      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(1);
      expect(counter.count).toEqual(1);

      const result2 = await addTool.runAsync({
        args: {a: 2},
        toolContext: emptyContext,
      });
      expect(result2).toEqual(3);
      expect(counter.count).toEqual(3);
    });

    it('works with default values', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number().default(2),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with optional values', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number().optional(),
        }),
        execute: async ({a, b}) => {
          return b ? a + b : a;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(1);

      const result2 = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result2).toEqual(3);
    });

    it('works with array values', async () => {
      const concatStringTool = new FunctionTool({
        name: 'concat_string',
        description: 'Concatenates an array of strings.',
        parameters: z3.object({
          strings: z3.array(z3.string()),
        }),
        execute: async ({strings}) => {
          return strings.join(',');
        },
      });
      const result = await concatStringTool.runAsync({
        args: {strings: ['a', 'b', 'c']},
        toolContext: emptyContext,
      });
      expect(result).toEqual('a,b,c');
    });

    it('infers types from zod schema without explicit annotations', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z3.object({
          a: z3.number(),
          b: z3.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('wraps errors from execute function', async () => {
      const tool = new FunctionTool({
        name: 'errorTool',
        description: 'Throws an error.',
        parameters: z4.object({}),
        execute: async () => {
          throw new Error('Test error');
        },
      });
      try {
        await tool.runAsync({
          args: {},
          toolContext: emptyContext,
        });
      } catch (e) {
        expect((e as Error).message).toContain(
          "Error in tool 'errorTool': Test error",
        );
      }
    });

    it('validates required, optional, and mixed nested object arguments in runAsync', async () => {
      const userSchema = z3.object({
        name: z3.string(),
        age: z3.number(),
        email: z3.string().nullable().optional(),
      });
      const preferencesSchema = z3.object({
        theme: z3.string().default('light'),
        notifications: z3.boolean().default(true),
      });

      const userTool = new FunctionTool({
        name: 'processUser',
        description: 'Processes a nested user object.',
        parameters: z3.object({user: userSchema}),
        execute: async ({user}) => ({
          name: user.name,
          age: user.age,
          email: user.email ?? null,
        }),
      });
      expect(
        await userTool.runAsync({
          args: {user: {name: 'Grace', age: 32}},
          toolContext: emptyContext,
        }),
      ).toEqual({name: 'Grace', age: 32, email: null});

      const mixedTool = new FunctionTool({
        name: 'updateUserSettings',
        description: 'Processes mixed scalar and nested object arguments.',
        parameters: z3.object({
          label: z3.string(),
          user: userSchema,
          preferences: preferencesSchema.nullable().optional(),
          count: z3.number().default(5),
        }),
        execute: ({label, user, preferences, count}) => ({
          label,
          userName: user.name,
          preferences,
          count,
        }),
      });
      expect(
        await mixedTool.runAsync({
          args: {
            label: 'profile',
            user: {name: 'Henry', age: 50},
            preferences: {},
          },
          toolContext: emptyContext,
        }),
      ).toEqual({
        label: 'profile',
        userName: 'Henry',
        preferences: {theme: 'light', notifications: true},
        count: 5,
      });

      expect(
        await mixedTool.runAsync({
          args: {
            label: 'profile',
            user: {name: 'Charlie', age: 35},
            preferences: null,
          },
          toolContext: emptyContext,
        }),
      ).toEqual({
        label: 'profile',
        userName: 'Charlie',
        preferences: null,
        count: 5,
      });

      await expect(
        userTool.runAsync({
          args: {user: 'invalidString'},
          toolContext: emptyContext,
        }),
      ).rejects.toThrow("Error in tool 'processUser':");
    });
  });

  describe('zod v4', () => {
    it('computes the correct declaration', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });

      const declaration = addTool._getDeclaration();
      expect(declaration.name).toEqual('add');
      expect(declaration.description).toEqual('Adds two numbers.');
      expect(declaration.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          a: {type: Type.NUMBER},
          b: {type: Type.NUMBER},
        },
        required: ['a', 'b'],
      });
    });

    it('works with named functions', async () => {
      async function add({a, b}: {a: number; b: number}) {
        return a + b;
      }

      const addTool = new FunctionTool({
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number(),
        }),
        execute: add,
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with lambda functions', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with a static method from a class', async () => {
      class Calculator {
        static add({a, b}: {a: number; b: number}) {
          return a + b;
        }
      }

      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number(),
        }),
        execute: Calculator.add,
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with an stateful instance method from an object', async () => {
      class Counter {
        count = 0;
        incrementBy({a}: {a: number}) {
          this.count += a;
          return this.count;
        }
      }

      const counter = new Counter();
      const addTool = new FunctionTool({
        name: 'incrementBy',
        description: 'Increments a counter by the given number.',
        parameters: z4.object({a: z4.number()}),
        execute: counter.incrementBy.bind(counter),
      });

      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(1);
      expect(counter.count).toEqual(1);

      const result2 = await addTool.runAsync({
        args: {a: 2},
        toolContext: emptyContext,
      });
      expect(result2).toEqual(3);
      expect(counter.count).toEqual(3);
    });

    it('works with default values', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number().default(2),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('works with optional values', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number().optional(),
        }),
        execute: async ({a, b}) => {
          return b ? a + b : a;
        },
      });
      const result = await addTool.runAsync({
        args: {a: 1},
        toolContext: emptyContext,
      });
      expect(result).toEqual(1);

      const result2 = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result2).toEqual(3);
    });

    it('works with array values', async () => {
      const concatStringTool = new FunctionTool({
        name: 'concat_string',
        description: 'Concatenates an array of strings.',
        parameters: z4.object({
          strings: z4.array(z4.string()),
        }),
        execute: async ({strings}) => {
          return strings.join(',');
        },
      });
      const result = await concatStringTool.runAsync({
        args: {strings: ['a', 'b', 'c']},
        toolContext: emptyContext,
      });
      expect(result).toEqual('a,b,c');
    });

    it('infers types from zod schema without explicit annotations', async () => {
      const addTool = new FunctionTool({
        name: 'add',
        description: 'Adds two numbers.',
        parameters: z4.object({
          a: z4.number(),
          b: z4.number(),
        }),
        execute: async ({a, b}) => {
          return a + b;
        },
      });

      const result = await addTool.runAsync({
        args: {a: 1, b: 2},
        toolContext: emptyContext,
      });
      expect(result).toEqual(3);
    });

    it('wraps errors from execute function', async () => {
      const tool = new FunctionTool({
        name: 'errorTool',
        description: 'Throws an error.',
        parameters: z4.object({}),
        execute: async () => {
          throw new Error('Test error');
        },
      });
      try {
        await tool.runAsync({
          args: {},
          toolContext: emptyContext,
        });
      } catch (e) {
        expect((e as Error).message).toContain(
          "Error in tool 'errorTool': Test error",
        );
      }
    });

    it('validates required, optional, and mixed nested object arguments in runAsync', async () => {
      const userSchema = z4.object({
        name: z4.string(),
        age: z4.number(),
        email: z4.string().nullable().optional(),
      });
      const preferencesSchema = z4.object({
        theme: z4.string().default('light'),
        notifications: z4.boolean().default(true),
      });

      const userTool = new FunctionTool({
        name: 'processUserV4',
        description: 'Processes a nested user object.',
        parameters: z4.object({user: userSchema}),
        execute: async ({user}) => ({
          name: user.name,
          age: user.age,
          email: user.email ?? null,
        }),
      });
      expect(
        await userTool.runAsync({
          args: {user: {name: 'Grace', age: 32}},
          toolContext: emptyContext,
        }),
      ).toEqual({name: 'Grace', age: 32, email: null});

      const mixedTool = new FunctionTool({
        name: 'updateUserSettingsV4',
        description: 'Processes mixed scalar and nested object arguments.',
        parameters: z4.object({
          label: z4.string(),
          user: userSchema,
          preferences: preferencesSchema.nullable().optional(),
          count: z4.number().default(5),
        }),
        execute: ({label, user, preferences, count}) => ({
          label,
          userName: user.name,
          preferences,
          count,
        }),
      });
      expect(
        await mixedTool.runAsync({
          args: {
            label: 'profile',
            user: {name: 'Henry', age: 50},
            preferences: {},
          },
          toolContext: emptyContext,
        }),
      ).toEqual({
        label: 'profile',
        userName: 'Henry',
        preferences: {theme: 'light', notifications: true},
        count: 5,
      });

      expect(
        await mixedTool.runAsync({
          args: {
            label: 'profile',
            user: {name: 'Charlie', age: 35},
            preferences: null,
          },
          toolContext: emptyContext,
        }),
      ).toEqual({
        label: 'profile',
        userName: 'Charlie',
        preferences: null,
        count: 5,
      });

      await expect(
        userTool.runAsync({
          args: {user: 'invalidString'},
          toolContext: emptyContext,
        }),
      ).rejects.toThrow("Error in tool 'processUserV4':");
    });
  });

  describe('response schema and _callLive', () => {
    it('includes response schema in _getDeclaration when configured', () => {
      const toolWithZodResponse = new FunctionTool({
        name: 'get_weather',
        description: 'Gets weather.',
        parameters: z4.object({city: z4.string()}),
        response: z4.object({
          temperature: z4.number(),
          condition: z4.string(),
        }),
        execute: async ({city}) => ({temperature: 22, condition: city}),
      });

      const decl = toolWithZodResponse._getDeclaration();
      expect(decl.response).toEqual({
        type: Type.OBJECT,
        properties: {
          temperature: {type: Type.NUMBER},
          condition: {type: Type.STRING},
        },
        required: ['temperature', 'condition'],
      });

      const toolWithoutResponse = new FunctionTool({
        name: 'ping',
        description: 'Pings.',
        execute: () => 'pong',
      });
      expect(toolWithoutResponse._getDeclaration().response).toBeUndefined();
    });

    describe.each([
      {
        version: 'Zod 3',
        boundedArray: z3.array(z3.string()).min(2).max(3),
        nestedArray: z3.array(z3.array(z3.string()).min(2)).max(4),
        nullableArray: z3.array(z3.string()).min(2).max(3).nullable(),
        union: z3.union([z3.array(z3.string()).min(2), z3.number()]),
        boundedString: z3.string().min(3).max(5),
        boundedNumber: z3.number().min(1).max(9),
        boundedObject: z3.object({
          tags: z3.array(z3.string()).min(1).max(10),
          name: z3.string().min(2),
          score: z3.number().min(0).max(100),
        }),
      },
      {
        version: 'Zod 4',
        boundedArray: z4.array(z4.string()).min(2).max(3),
        nestedArray: z4.array(z4.array(z4.string()).min(2)).max(4),
        nullableArray: z4.array(z4.string()).min(2).max(3).nullable(),
        union: z4.union([z4.array(z4.string()).min(2), z4.number()]),
        boundedString: z4.string().min(3).max(5),
        boundedNumber: z4.number().min(1).max(9),
        boundedObject: z4.object({
          tags: z4.array(z4.string()).min(1).max(10),
          name: z4.string().min(2),
          score: z4.number().min(0).max(100),
        }),
      },
    ])('$version response schema constraints', (cases) => {
      it('keeps root array bounds', () => {
        expect(responseDeclaration(cases.boundedArray)).toEqual({
          type: Type.ARRAY,
          items: {type: Type.STRING},
          minItems: '2',
          maxItems: '3',
        });
      });

      it('keeps nested array bounds', () => {
        expect(responseDeclaration(cases.nestedArray)).toEqual({
          type: Type.ARRAY,
          maxItems: '4',
          items: {
            type: Type.ARRAY,
            minItems: '2',
            items: {type: Type.STRING},
          },
        });
      });

      it('keeps the bounds of a nullable array', () => {
        expect(responseDeclaration(cases.nullableArray)).toEqual({
          type: Type.ARRAY,
          nullable: true,
          items: {type: Type.STRING},
          minItems: '2',
          maxItems: '3',
        });
      });

      it('keeps the bounds of an anyOf branch', () => {
        expect(responseDeclaration(cases.union)).toEqual({
          anyOf: [
            {type: Type.ARRAY, items: {type: Type.STRING}, minItems: '2'},
            {type: Type.NUMBER},
          ],
        });
      });

      it('keeps string length and number range bounds', () => {
        expect(responseDeclaration(cases.boundedString)).toEqual({
          type: Type.STRING,
          minLength: '3',
          maxLength: '5',
        });
        expect(responseDeclaration(cases.boundedNumber)).toEqual({
          type: Type.NUMBER,
          minimum: 1,
          maximum: 9,
        });
      });

      it('keeps the bounds of a Zod object response', () => {
        expect(responseDeclaration(cases.boundedObject)).toEqual({
          type: Type.OBJECT,
          properties: {
            tags: {
              type: Type.ARRAY,
              items: {type: Type.STRING},
              minItems: '1',
              maxItems: '10',
            },
            name: {type: Type.STRING, minLength: '2'},
            score: {type: Type.NUMBER, minimum: 0, maximum: 100},
          },
          required: ['tags', 'name', 'score'],
        });
      });
    });

    it('returns a directly supplied genai response schema unchanged', () => {
      const response: Schema = {
        type: Type.ARRAY,
        items: {type: Type.STRING},
        minItems: '2',
        maxItems: '3',
        description: 'Bounded items',
      };

      expect(responseDeclaration(response)).toBe(response);
    });

    describe.each([
      {
        version: 'Zod 3',
        voidSchema: z3.void(),
        undefinedSchema: z3.undefined(),
        optionalVoidSchema: z3.void().optional(),
        nullableVoidSchema: z3.void().nullable(),
        describedVoidSchema: z3.void().describe('No return payload'),
        describedUndefinedSchema: z3
          .undefined()
          .describe('Undefined return payload'),
        innerDescribedOptionalVoidSchema: z3
          .void()
          .describe('Inner void description')
          .optional(),
        outerDescribedOptionalVoidSchema: z3
          .void()
          .optional()
          .describe('Outer void description'),
        describedOptionalUndefinedSchema: z3
          .undefined()
          .describe('Optional undefined description')
          .optional(),
        nullSchema: z3.null(),
        describedNullSchema: z3.null().describe('Empty response payload'),
        anySchema: z3.any(),
        unknownSchema: z3.unknown(),
      },
      {
        version: 'Zod 4',
        voidSchema: z4.void(),
        undefinedSchema: z4.undefined(),
        optionalVoidSchema: z4.void().optional(),
        nullableVoidSchema: z4.void().nullable(),
        describedVoidSchema: z4.void().describe('No return payload'),
        describedUndefinedSchema: z4
          .undefined()
          .describe('Undefined return payload'),
        innerDescribedOptionalVoidSchema: z4
          .void()
          .describe('Inner void description')
          .optional(),
        outerDescribedOptionalVoidSchema: z4
          .void()
          .optional()
          .describe('Outer void description'),
        describedOptionalUndefinedSchema: z4
          .undefined()
          .describe('Optional undefined description')
          .optional(),
        nullSchema: z4.null(),
        describedNullSchema: z4.null().describe('Empty response payload'),
        anySchema: z4.any(),
        unknownSchema: z4.unknown(),
      },
    ])('$version void, null, and unconstrained response schemas', (cases) => {
      it('maps void, undefined, and null response schemas to Type.NULL', () => {
        expect(responseDeclaration(cases.voidSchema)).toEqual({
          type: Type.NULL,
        });
        expect(responseDeclaration(cases.undefinedSchema)).toEqual({
          type: Type.NULL,
        });
        expect(responseDeclaration(cases.optionalVoidSchema)).toEqual({
          type: Type.NULL,
        });
        expect(responseDeclaration(cases.nullableVoidSchema)).toEqual({
          type: Type.NULL,
        });
        expect(responseDeclaration(cases.describedVoidSchema)).toEqual({
          type: Type.NULL,
          description: 'No return payload',
        });
        expect(responseDeclaration(cases.describedUndefinedSchema)).toEqual({
          type: Type.NULL,
          description: 'Undefined return payload',
        });
        expect(
          responseDeclaration(cases.innerDescribedOptionalVoidSchema),
        ).toEqual({
          type: Type.NULL,
          description: 'Inner void description',
        });
        expect(
          responseDeclaration(cases.outerDescribedOptionalVoidSchema),
        ).toEqual({
          type: Type.NULL,
          description: 'Outer void description',
        });
        expect(
          responseDeclaration(cases.describedOptionalUndefinedSchema),
        ).toEqual({
          type: Type.NULL,
          description: 'Optional undefined description',
        });
        expect(responseDeclaration(cases.nullSchema)).toEqual({
          type: Type.NULL,
        });
        expect(responseDeclaration(cases.describedNullSchema)).toEqual({
          type: Type.NULL,
          description: 'Empty response payload',
        });

        const vertexVoidDecl = buildFunctionDeclarationUtil(
          true,
          'voidResponseFn',
          'Returns void on Vertex AI.',
          function voidResponseFn() {},
          {
            properties: {},
            response: cases.voidSchema,
          },
        );
        expect(vertexVoidDecl.response).toEqual({type: Type.NULL});

        const vertexDescribedVoidDecl = buildFunctionDeclarationUtil(
          true,
          'describedVoidResponseFn',
          'Returns described void on Vertex AI.',
          function describedVoidResponseFn() {},
          {
            properties: {},
            response: cases.innerDescribedOptionalVoidSchema,
          },
        );
        expect(vertexDescribedVoidDecl.response).toEqual({
          type: Type.NULL,
          description: 'Inner void description',
        });

        const vertexUndefinedDecl = buildFunctionDeclarationUtil(
          true,
          'undefinedResponseFn',
          'Returns undefined on Vertex AI.',
          function undefinedResponseFn() {},
          {
            properties: {},
            response: cases.undefinedSchema,
          },
        );
        expect(vertexUndefinedDecl.response).toEqual({type: Type.NULL});
      });

      it('maps any and unknown response schemas to Type.TYPE_UNSPECIFIED', () => {
        expect(responseDeclaration(cases.anySchema)).toEqual({
          type: Type.TYPE_UNSPECIFIED,
        });
        expect(responseDeclaration(cases.unknownSchema)).toEqual({
          type: Type.TYPE_UNSPECIFIED,
        });
      });
    });

    describe.each([
      {
        version: 'Zod 3',
        saveEditIdsParameters: z3.object({
          artifactKey: z3.string(),
          inputEditIds: z3.array(z3.string()).readonly(),
        }),
        stringResponse: z3.string(),
        listNamesParameters: z3.object({
          names: z3.array(z3.string()),
        }),
        readonlyArrayResponse: z3.array(z3.string()).readonly(),
      },
      {
        version: 'Zod 4',
        saveEditIdsParameters: z4.object({
          artifactKey: z4.string(),
          inputEditIds: z4.array(z4.string()).readonly(),
        }),
        stringResponse: z4.string(),
        listNamesParameters: z4.object({
          names: z4.array(z4.string()),
        }),
        readonlyArrayResponse: z4.array(z4.string()).readonly(),
      },
    ])('$version readonly array declarations', (cases) => {
      it('converts readonly array parameters and responses without emitting readOnly', () => {
        const parameterTool = new FunctionTool({
          name: 'saveEditIds',
          description: 'Saves readonly edit IDs for an artifact.',
          parameters: cases.saveEditIdsParameters,
          response: cases.stringResponse,
          execute: ({artifactKey, inputEditIds}) =>
            `Saved ${inputEditIds.length} edit IDs for ${artifactKey}`,
        });
        expect(parameterTool._getDeclaration().parameters).toEqual({
          type: Type.OBJECT,
          properties: {
            artifactKey: {type: Type.STRING},
            inputEditIds: {
              type: Type.ARRAY,
              items: {type: Type.STRING},
            },
          },
          required: ['artifactKey', 'inputEditIds'],
        });
        expect(parameterTool._getDeclaration().response).toEqual({
          type: Type.STRING,
        });

        const responseTool = new FunctionTool({
          name: 'listNames',
          description: 'Returns a readonly array of names.',
          parameters: cases.listNamesParameters,
          response: cases.readonlyArrayResponse,
          execute: ({names}) => names,
        });
        expect(responseTool._getDeclaration().response).toEqual({
          type: Type.ARRAY,
          items: {type: Type.STRING},
        });
      });
    });

    it('streams async generator items and injects inputStream in _callLive', async () => {
      const receivedStreams: unknown[] = [];
      const liveTool = new FunctionTool({
        name: 'live_stream_tool',
        description: 'Streams live chunks.',
        parameters: z4.object({
          prefix: z4.string(),
        }),
        execute: async function* (args: Record<string, unknown>) {
          receivedStreams.push(args['inputStream']);
          yield `${args['prefix']}-1`;
          yield `${args['prefix']}-2`;
        },
      });

      const fakeStream = {id: 'live-request-queue'};
      const callerArgs = {prefix: 'chunk'};
      const chunks: unknown[] = [];
      for await (const item of liveTool._callLive({
        args: callerArgs,
        toolContext: emptyContext,
        invocationContext: {
          activeStreamingTools: {
            live_stream_tool: {stream: fakeStream},
          },
        } as unknown as Context['invocationContext'],
      })) {
        chunks.push(item);
      }

      expect(chunks).toEqual(['chunk-1', 'chunk-2']);
      expect(receivedStreams).toEqual([fakeStream]);
      expect(callerArgs).toEqual({prefix: 'chunk'});
    });

    it('ignores inherited activeStreamingTools properties in _callLive', async () => {
      const receivedStreams: unknown[] = [];
      const liveTool = new FunctionTool({
        name: 'constructor',
        description: 'Checks own activeStreamingTools entries only.',
        parameters: {type: Type.OBJECT, properties: {}},
        execute: async function* (args) {
          receivedStreams.push(
            typeof args === 'object' && args !== null && 'inputStream' in args
              ? args.inputStream
              : undefined,
          );
          yield 'ok';
        },
      });

      const inheritedTools = Object.create({
        constructor: new ActiveStreamingTool({stream: new LiveRequestQueue()}),
      }) as Record<string, ActiveStreamingTool>;
      const invocationContext = new InvocationContext({
        invocationId: 'inv-live-proto',
        agent: new LlmAgent({name: 'testAgent', model: 'gemini-flash-latest'}),
        session: createSession({id: 'session-1', appName: 'testApp'}),
        pluginManager: new PluginManager(),
        activeStreamingTools: inheritedTools,
      });

      const chunks: unknown[] = [];
      for await (const item of liveTool._callLive({
        args: {},
        toolContext: new Context({invocationContext}),
        invocationContext,
      })) {
        chunks.push(item);
      }

      expect(chunks).toEqual(['ok']);
      expect(receivedStreams).toEqual([undefined]);
    });

    it('yields single resolved value and validates args in _callLive', async () => {
      const singleValueTool = new FunctionTool({
        name: 'single_live_tool',
        description: 'Returns single value.',
        parameters: z4.object({count: z4.number()}),
        execute: async ({count}) => count * 2,
      });

      const results: unknown[] = [];
      for await (const item of singleValueTool._callLive({
        args: {count: 5},
        toolContext: emptyContext,
        invocationContext: {} as unknown as Context['invocationContext'],
      })) {
        results.push(item);
      }
      expect(results).toEqual([10]);

      const invalidGenerator = singleValueTool._callLive({
        args: {count: 'not-a-number'},
        toolContext: emptyContext,
        invocationContext: {} as unknown as Context['invocationContext'],
      });
      await expect(invalidGenerator.next()).rejects.toThrow();
    });
  });

  describe('declaration building utilities', () => {
    it('maps a string parameter schema to Type.STRING', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'Simple function description',
        function simpleFunction() {},
        {
          properties: {
            input_str: {type: 'str'},
          },
          required: ['input_str'],
        },
      );
      expect(decl).toEqual({
        name: 'simple_function',
        description: 'Simple function description',
        parameters: {
          type: Type.OBJECT,
          properties: {input_str: {type: Type.STRING}},
          required: ['input_str'],
        },
      });
    });

    it('maps an integer parameter and returnType to Type.INTEGER', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'simple_function',
        'Int function',
        Object.assign(function simpleFunction() {}, {returnType: 'int'}),
        {
          properties: {
            input_str: {type: 'int'},
          },
          required: ['input_str'],
        },
      );
      expect(decl).toEqual({
        name: 'simple_function',
        description: 'Int function',
        parameters: {
          type: Type.OBJECT,
          properties: {input_str: {type: Type.INTEGER}},
          required: ['input_str'],
        },
        response: {type: Type.INTEGER},
      });
    });

    it('maps a float parameter and returnType to Type.NUMBER', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'simple_function',
        'Float function',
        Object.assign(function simpleFunction() {}, {returnType: 'float'}),
        {
          properties: {
            input_str: {type: 'float'},
          },
          required: ['input_str'],
        },
      );
      expect(decl).toEqual({
        name: 'simple_function',
        description: 'Float function',
        parameters: {
          type: Type.OBJECT,
          properties: {input_str: {type: Type.NUMBER}},
          required: ['input_str'],
        },
        response: {type: Type.NUMBER},
      });
    });

    it('maps a boolean parameter and returnType to Type.BOOLEAN', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'simple_function',
        'Bool function',
        Object.assign(function simpleFunction() {}, {returnType: 'bool'}),
        {
          properties: {
            input_str: {type: 'bool'},
          },
          required: ['input_str'],
        },
      );
      expect(decl).toEqual({
        name: 'simple_function',
        description: 'Bool function',
        parameters: {
          type: Type.OBJECT,
          properties: {input_str: {type: Type.BOOLEAN}},
          required: ['input_str'],
        },
        response: {type: Type.BOOLEAN},
      });
    });

    it('maps list and tuple parameters to Type.ARRAY with typed items', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'Array function',
        function simpleFunction() {},
        {
          properties: {
            input_str: {type: 'List', items: {type: 'str'}},
            tuple_items: {type: 'tuple', items: {type: 'int'}},
          },
          required: ['input_str', 'tuple_items'],
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input_str: {type: Type.ARRAY, items: {type: Type.STRING}},
          tuple_items: {type: Type.ARRAY, items: {type: Type.INTEGER}},
        },
        required: ['input_str', 'tuple_items'],
      });
    });

    it('maps object and any parameters to Type.OBJECT and Type.TYPE_UNSPECIFIED', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'Dict function',
        function simpleFunction() {},
        {
          properties: {
            input_str: {type: 'Dict'},
            any_val: {type: 'Any'},
          },
          required: ['input_str'],
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input_str: {type: Type.OBJECT},
          any_val: {type: Type.TYPE_UNSPECIFIED},
        },
        required: ['input_str'],
      });
    });

    it('maps inherited prototype keys in property types, anyOf branches, and returnType to Type.TYPE_UNSPECIFIED', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'prototypeTypeTool',
        'Maps inherited prototype keys to unspecified.',
        Object.assign(function prototypeTypeTool() {}, {
          returnType: 'constructor',
        }),
        {
          properties: {
            directProto: {type: 'constructor'},
            unionProto: {anyOf: [{type: 'toString'}]},
          },
        },
      );

      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          directProto: {type: Type.TYPE_UNSPECIFIED},
          unionProto: {
            type: Type.TYPE_UNSPECIFIED,
            anyOf: [{type: Type.TYPE_UNSPECIFIED}],
          },
        },
      });
      expect(decl.response).toEqual({type: Type.TYPE_UNSPECIFIED});
    });

    it('preserves own "__proto__" keys on anyOf branches without mutating property schema prototypes', () => {
      const schemaWithProtoBranch = JSON.parse(
        '{"properties":{"field":{"anyOf":[{"type":"string","__proto__":{"polluted":true}},{"type":"null"}]}}}',
      ) as Record<string, unknown>;

      const decl = buildFunctionDeclarationForParamsForCrewai(
        false,
        'protoAnyOfTool',
        'Strips anyOf without mutating prototypes.',
        function protoAnyOfTool() {},
        schemaWithProtoBranch,
      );

      const fieldSchema = decl.parameters?.properties?.['field'] as Record<
        string,
        unknown
      >;
      expect(Object.getPrototypeOf(fieldSchema)).toBe(Object.prototype);
      expect(Object.hasOwn(fieldSchema, '__proto__')).toBe(true);
      expect(fieldSchema['__proto__']).toEqual({polluted: true});
      expect('polluted' in fieldSchema).toBe(false);
      expect(fieldSchema['type']).toBe(Type.STRING);
    });

    it('maps a nested object schema input to Type.OBJECT', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'Object schema input',
        function simpleFunction() {},
        {
          properties: {
            input: {
              type: 'object',
              properties: {
                input_str: {type: 'str'},
              },
            },
          },
          required: ['input'],
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input: {
            type: Type.OBJECT,
            properties: {
              input_str: {type: Type.STRING},
            },
          },
        },
        required: ['input'],
      });
    });

    it('omits parameters when properties is empty', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'No parameters when empty',
        function simpleFunction() {},
        {properties: {}},
      );
      expect(decl).toEqual({
        name: 'simple_function',
        description: 'No parameters when empty',
      });
      expect(decl.parameters).toBeUndefined();
    });

    it('builds a standalone schema with unspecified response type for Vertex AI', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'SimpleFunction',
        'Standalone schema',
        function simpleFunction() {},
        {
          properties: {
            input_str: {type: 'string'},
          },
          required: ['input_str'],
        },
      );
      expect(decl).toEqual({
        name: 'SimpleFunction',
        description: 'Standalone schema',
        parameters: {
          type: Type.OBJECT,
          properties: {
            input_str: {type: Type.STRING},
          },
          required: ['input_str'],
        },
        response: {type: Type.TYPE_UNSPECIFIED},
      });
    });

    it('maps deeply nested object parameter schemas to Type.OBJECT', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'Nested object schema input',
        function simpleFunction() {},
        {
          properties: {
            input: {
              type: 'object',
              properties: {
                child: {
                  type: 'object',
                  properties: {
                    input_str: {type: 'str'},
                  },
                },
              },
            },
          },
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input: {
            type: Type.OBJECT,
            properties: {
              child: {
                type: Type.OBJECT,
                properties: {
                  input_str: {type: Type.STRING},
                },
              },
            },
          },
        },
      });
    });

    it('maps a custom schema with a nested child object', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'CustomInput',
        'Custom nested schema',
        undefined,
        {
          properties: {
            child: {
              type: 'object',
              properties: {
                input_str: {type: 'string'},
              },
            },
          },
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          child: {
            type: Type.OBJECT,
            properties: {
              input_str: {type: Type.STRING},
            },
          },
        },
      });
    });

    it('maps array schemas of strings and objects', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'List of strings and dicts',
        function simpleFunction() {},
        {
          properties: {
            input_str: {type: 'list', items: {type: 'str'}},
            input_dir: {type: 'list', items: {type: 'Dict'}},
          },
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input_str: {type: Type.ARRAY, items: {type: Type.STRING}},
          input_dir: {type: Type.ARRAY, items: {type: Type.OBJECT}},
        },
      });
    });

    it('maps an array of nested objects to Type.ARRAY with nested Type.OBJECT items', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'simple_function',
        'List of nested objects',
        function simpleFunction() {},
        {
          properties: {
            input_str: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  child: {
                    type: 'object',
                    properties: {
                      input_str: {type: 'string'},
                    },
                  },
                },
              },
            },
          },
        },
      );
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          input_str: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                child: {
                  type: Type.OBJECT,
                  properties: {
                    input_str: {type: Type.STRING},
                  },
                },
              },
            },
          },
        },
      });
    });

    it('normalizes nullable, default, title, and anyOf fields for CrewAI and LangChain schemas', () => {
      const crewaiSchema = {
        properties: {
          mandatory_str: {type: 'string', title: 'Mandatory'},
          nullable_int: {
            anyOf: [{type: 'integer'}, {type: 'null'}],
            default: null,
          },
          default_bool: {type: 'boolean', default: true},
        },
      };

      const geminiDecl = buildFunctionDeclarationForParamsForCrewai(
        false,
        'crew_tool',
        'Crew description',
        function run() {},
        crewaiSchema,
      );
      expect(geminiDecl).toEqual({
        name: 'crew_tool',
        description: 'Crew description',
        parameters: {
          type: Type.OBJECT,
          properties: {
            mandatory_str: {type: Type.STRING},
            nullable_int: {type: Type.INTEGER},
            default_bool: {type: Type.BOOLEAN},
          },
          required: ['mandatory_str'],
        },
      });
      expect(geminiDecl.response).toBeUndefined();

      const vertexDecl = buildFunctionDeclarationForLangchain(
        true,
        'lc_tool',
        'LC description',
        function _run() {},
        crewaiSchema.properties,
      );
      expect(vertexDecl.name).toBe('lc_tool');
      expect(vertexDecl.parameters?.required).toEqual(['mandatory_str']);
      expect(vertexDecl.parameters?.properties?.['nullable_int']).toEqual({
        type: Type.INTEGER,
        anyOf: [{type: Type.INTEGER}],
        nullable: true,
        default: null,
      });
      expect(vertexDecl.response).toEqual({type: Type.TYPE_UNSPECIFIED});
      expect(GoogleLLMVariant.VERTEX_AI).toBe('VERTEX_AI');
    });

    it('maps null parameter types to OBJECT with nullable true', () => {
      const vertexUtilDecl = buildFunctionDeclarationUtil(
        true,
        'nullParamFn',
        'Handles null parameter annotation',
        function nullParamFn() {},
        {
          properties: {
            nullStrParam: {type: 'null'},
            nullParam: {type: null},
          },
        },
      );
      expect(vertexUtilDecl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          nullStrParam: {type: Type.OBJECT, nullable: true},
          nullParam: {type: Type.OBJECT, nullable: true},
        },
      });

      const vertexLangchainDecl = buildFunctionDeclarationForLangchain(
        true,
        'lcNullFn',
        'LangChain null parameter',
        function lcNullFn() {},
        {
          nullParam: {type: null},
          requiredStr: {type: 'string'},
        },
      );
      expect(vertexLangchainDecl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          nullParam: {type: Type.OBJECT, nullable: true},
          requiredStr: {type: Type.STRING},
        },
        required: ['requiredStr'],
      });

      const geminiCrewaiDecl = buildFunctionDeclarationForParamsForCrewai(
        false,
        'crewNullFn',
        'CrewAI null parameter',
        function crewNullFn() {},
        {
          properties: {
            nullParam: {type: null},
            requiredStr: {type: 'string'},
          },
        },
      );
      expect(geminiCrewaiDecl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          nullParam: {type: Type.OBJECT},
          requiredStr: {type: Type.STRING},
        },
        required: ['requiredStr'],
      });
    });

    it('omits response schema on Gemini API when returnType and response are omitted', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'functionNoReturn',
        'A function with no return schema.',
        function functionNoReturn() {},
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
        },
      );
      expect(decl).toEqual({
        name: 'functionNoReturn',
        description: 'A function with no return schema.',
        parameters: {
          type: Type.OBJECT,
          properties: {param: {type: Type.STRING}},
          required: ['param'],
        },
      });
      expect(decl.response).toBeUndefined();
    });

    it('sets an unspecified response schema on Vertex AI when returnType and response are omitted', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'functionNoReturn',
        'A function with no return schema.',
        function functionNoReturn() {},
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
        },
      );
      expect(decl).toEqual({
        name: 'functionNoReturn',
        description: 'A function with no return schema.',
        parameters: {
          type: Type.OBJECT,
          properties: {param: {type: Type.STRING}},
          required: ['param'],
        },
        response: {type: Type.TYPE_UNSPECIFIED},
      });
    });

    it('sets a null response schema on Vertex AI when returnType or response is explicitly null or void', () => {
      const nullReturnTypeDecl = buildFunctionDeclarationUtil(
        true,
        'functionNullReturn',
        'A function that explicitly returns null.',
        Object.assign(function functionNullReturn() {}, {returnType: null}),
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
        },
      );
      expect(nullReturnTypeDecl.response).toEqual({type: Type.NULL});

      const voidReturnTypeDecl = buildFunctionDeclarationUtil(
        true,
        'functionVoidReturn',
        'A function that explicitly returns void.',
        function functionVoidReturn() {},
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
          returnType: 'void',
        },
      );
      expect(voidReturnTypeDecl.response).toEqual({type: Type.NULL});

      const nullResponseDecl = buildFunctionDeclarationUtil(
        true,
        'functionNullResponse',
        'A function with response set to null.',
        function functionNullResponse() {},
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
          response: null,
        },
      );
      expect(nullResponseDecl.response).toEqual({type: Type.NULL});
    });

    it('gives func.response and func.returnType precedence over beforeParamSchema values', () => {
      const funcResponseOverNullSchema = buildFunctionDeclarationUtil(
        true,
        'funcResponseWins',
        'Function response overrides schema null response.',
        Object.assign(function funcResponseWins() {}, {
          response: {type: Type.STRING},
        }),
        {
          properties: {},
          response: null,
        },
      );
      expect(funcResponseOverNullSchema.response).toEqual({type: Type.STRING});

      const funcNullResponseOverSchema = buildFunctionDeclarationUtil(
        true,
        'funcNullResponseWins',
        'Function null response overrides schema response.',
        Object.assign(function funcNullResponseWins() {}, {
          response: null,
        }),
        {
          properties: {},
          response: {type: Type.STRING},
        },
      );
      expect(funcNullResponseOverSchema.response).toEqual({type: Type.NULL});

      const funcReturnTypeOverNullSchema = buildFunctionDeclarationUtil(
        true,
        'funcReturnTypeWins',
        'Function returnType overrides schema null returnType.',
        Object.assign(function funcReturnTypeWins() {}, {
          returnType: 'string',
        }),
        {
          properties: {},
          returnType: null,
        },
      );
      expect(funcReturnTypeOverNullSchema.response).toEqual({
        type: Type.STRING,
      });

      const funcNullReturnTypeOverSchema = buildFunctionDeclarationUtil(
        true,
        'funcNullReturnTypeWins',
        'Function null returnType overrides schema returnType.',
        Object.assign(function funcNullReturnTypeWins() {}, {
          returnType: null,
        }),
        {
          properties: {},
          returnType: 'string',
        },
      );
      expect(funcNullReturnTypeOverSchema.response).toEqual({type: Type.NULL});
    });

    it('omits response schema on Gemini API when returnType or response is explicitly null or void', () => {
      const decl = buildFunctionDeclarationUtil(
        false,
        'functionNullReturn',
        'A function that explicitly returns null.',
        Object.assign(function functionNullReturn() {}, {returnType: null}),
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
          returnType: 'void',
          response: null,
        },
      );
      expect(decl.response).toBeUndefined();
    });

    it('sets string and object response schemas on Vertex AI for string and object return types', () => {
      const stringDecl = buildFunctionDeclarationUtil(
        true,
        'functionStringReturn',
        'A function that returns a string.',
        Object.assign(function functionStringReturn() {}, {
          returnType: 'string',
        }),
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
        },
      );
      expect(stringDecl.response).toEqual({type: Type.STRING});

      const objectDecl = buildFunctionDeclarationUtil(
        true,
        'functionObjectReturn',
        'A function that returns an object.',
        Object.assign(function functionObjectReturn() {}, {
          returnType: 'object',
        }),
        {
          properties: {
            param: {type: 'string'},
          },
          required: ['param'],
        },
      );
      expect(objectDecl.response).toEqual({type: Type.OBJECT});
    });

    it('builds a Vertex AI declaration for a parameterless function returning null without parameters', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'testFunction',
        'A test function with no parameters that returns null.',
        Object.assign(function testFunction() {}, {returnType: null}),
        {properties: {}},
      );
      expect(decl.name).toBe('testFunction');
      expect(decl.parameters).toBeUndefined();
      expect(decl.response).toEqual({type: Type.NULL});
    });

    it('sets an unspecified response schema on Vertex AI for a transfer_to_agent declaration', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'transfer_to_agent',
        'Transfer the question to another agent.',
        function transferToAgent() {},
        {
          properties: {
            agent_name: {type: 'string'},
          },
          required: ['agent_name'],
        },
      );
      expect(decl.name).toBe('transfer_to_agent');
      expect(decl.parameters).toEqual({
        type: Type.OBJECT,
        properties: {
          agent_name: {type: Type.STRING},
        },
        required: ['agent_name'],
      });
      expect(decl.response).toEqual({type: Type.TYPE_UNSPECIFIED});
    });

    it('maps any parameter and any returnType to Type.TYPE_UNSPECIFIED on Vertex AI', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'anyAnnotationFunction',
        'A function that uses any parameter and return annotations.',
        Object.assign(function anyAnnotationFunction() {}, {
          returnType: 'any',
        }),
        {
          properties: {
            param: {type: 'any'},
          },
          required: ['param'],
        },
      );
      expect(decl).toEqual({
        name: 'anyAnnotationFunction',
        description:
          'A function that uses any parameter and return annotations.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            param: {type: Type.TYPE_UNSPECIFIED},
          },
          required: ['param'],
        },
        response: {type: Type.TYPE_UNSPECIFIED},
      });
    });

    it('maps mixed string, integer, and any parameter types with string returnType on Vertex AI', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'mixedParamsFunction',
        'A function with mixed parameter types and a string return type.',
        Object.assign(function mixedParamsFunction() {}, {
          returnType: 'string',
        }),
        {
          properties: {
            stringParam: {type: 'string'},
            integerParam: {type: 'integer'},
            anyParam: {type: 'any'},
          },
          required: ['stringParam', 'integerParam', 'anyParam'],
        },
      );
      expect(decl).toEqual({
        name: 'mixedParamsFunction',
        description:
          'A function with mixed parameter types and a string return type.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            stringParam: {type: Type.STRING},
            integerParam: {type: Type.INTEGER},
            anyParam: {type: Type.TYPE_UNSPECIFIED},
          },
          required: ['stringParam', 'integerParam', 'anyParam'],
        },
        response: {type: Type.STRING},
      });
    });

    it('omits parameters and sets string response schema for a parameterless function on Vertex AI', () => {
      const decl = buildFunctionDeclarationUtil(
        true,
        'parameterlessStringFunction',
        'A function with no parameters that returns a string.',
        Object.assign(function parameterlessStringFunction() {}, {
          returnType: 'string',
        }),
        {properties: {}},
      );
      expect(decl).toEqual({
        name: 'parameterlessStringFunction',
        description: 'A function with no parameters that returns a string.',
        response: {type: Type.STRING},
      });
      expect(decl.parameters).toBeUndefined();
    });

    it('maps undefined returnType to Type.NULL on Vertex AI', () => {
      const funcReturnDecl = buildFunctionDeclarationUtil(
        true,
        'undefinedReturnFunction',
        'A function that explicitly returns undefined.',
        Object.assign(function undefinedReturnFunction() {}, {
          returnType: 'undefined',
        }),
        {properties: {}},
      );
      expect(funcReturnDecl.response).toEqual({type: Type.NULL});

      const schemaReturnDecl = buildFunctionDeclarationUtil(
        true,
        'undefinedSchemaReturnFunction',
        'A function whose schema returnType is undefined.',
        function undefinedSchemaReturnFunction() {},
        {
          properties: {},
          returnType: 'undefined',
        },
      );
      expect(schemaReturnDecl.response).toEqual({type: Type.NULL});
    });
  });

  describe('execution and mandatory parameter validation', () => {
    const {handleFunctionCallList} = functionsExportedForTestingOnly;

    const twoArgSchema = z4.object({
      arg1: z4.string(),
      arg2: z4.string(),
    });

    const fourArgSchema = z4.object({
      arg1: z4.string(),
      arg2: z4.string(),
      arg3: z4.string(),
      arg4: z4.string(),
    });

    function createTestInvocationContext(): InvocationContext {
      return new InvocationContext({
        invocationId: 'inv_func_tool_test',
        session: {} as Session,
        agent: new LlmAgent({name: 'test_agent', model: 'gemini-flash-latest'}),
        pluginManager: new PluginManager(),
      });
    }

    function functionForTestingWithNoArgs(): undefined {
      return undefined;
    }

    async function asyncFunctionForTestingWith1ArgAndToolContext(
      {arg1}: {arg1: string},
      toolContext?: Context,
    ): Promise<string> {
      expect(arg1).toBeTruthy();
      expect(toolContext).toBeDefined();
      return arg1;
    }

    async function asyncFunctionForTestingWith2ArgAndNoToolContext({
      arg1,
      arg2,
    }: {
      arg1: string;
      arg2: string;
    }): Promise<string> {
      expect(arg1).toBeTruthy();
      expect(arg2).toBeTruthy();
      return arg1;
    }

    class AsyncHandlerWith2ArgsAndNoToolContext {
      readonly prefix = '';

      async execute({
        arg1,
        arg2,
      }: {
        arg1: string;
        arg2: string;
      }): Promise<string> {
        expect(arg1).toBeTruthy();
        expect(arg2).toBeTruthy();
        return `${this.prefix}${arg1}`;
      }
    }

    function functionForTestingWith1ArgAndToolContext(
      {arg1}: {arg1: string},
      toolContext?: Context,
    ): string {
      expect(arg1).toBeTruthy();
      expect(toolContext).toBeDefined();
      return arg1;
    }

    class AsyncHandlerWith1ArgAndToolContext {
      readonly prefix = '';

      async execute(
        {arg1}: {arg1: string},
        toolContext?: Context,
      ): Promise<string> {
        expect(arg1).toBeTruthy();
        expect(toolContext).toBeDefined();
        return `${this.prefix}${arg1}`;
      }
    }

    function functionForTestingWith2ArgAndNoToolContext({
      arg1,
      arg2,
    }: {
      arg1: string;
      arg2: string;
    }): string {
      expect(arg1).toBeTruthy();
      expect(arg2).toBeTruthy();
      return arg1;
    }

    async function asyncFunctionForTestingWith4ArgAndNoToolContext(
      _args: z4.infer<typeof fourArgSchema>,
    ): Promise<void> {}

    function functionForTestingWith4ArgAndNoToolContext(
      _args: z4.infer<typeof fourArgSchema>,
    ): void {}

    it('initializes a FunctionTool with no arguments and rejects an empty tool name', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_no_args',
        description: 'Function for testing with no args.',
        execute: functionForTestingWithNoArgs,
      });
      expect(tool.name).toBe('function_for_testing_with_no_args');
      expect(tool.description).toBe('Function for testing with no args.');
      const result = await tool.runAsync({
        args: {},
        toolContext: emptyContext,
      });
      expect(result).toBeUndefined();

      expect(
        () =>
          new FunctionTool({
            description: 'Anonymous function without a name.',
            execute: (
              () => () =>
                'ok'
            )(),
          }),
      ).toThrow('Tool name cannot be empty');
    });

    it('runs an async function with toolContext', async () => {
      const tool = new FunctionTool({
        name: 'async_function_for_testing_with_1_arg_and_tool_context',
        description: 'Async function for testing with 1 arg and tool context.',
        parameters: z4.object({arg1: z4.string()}),
        execute: asyncFunctionForTestingWith1ArgAndToolContext,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('runs an async bound method with toolContext', async () => {
      const handler = new AsyncHandlerWith1ArgAndToolContext();
      const tool = new FunctionTool({
        name: 'AsyncHandlerWith1ArgAndToolContext',
        description: 'Async handler with 1 arg and tool context.',
        parameters: z4.object({arg1: z4.string()}),
        execute: handler.execute.bind(handler),
      });
      expect(tool.name).toBe('AsyncHandlerWith1ArgAndToolContext');
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('runs an async function without toolContext', async () => {
      const tool = new FunctionTool({
        name: 'async_function_for_testing_with_2_arg_and_no_tool_context',
        description:
          'Async function for testing with 2 args and no tool context.',
        parameters: twoArgSchema,
        execute: asyncFunctionForTestingWith2ArgAndNoToolContext,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1', arg2: 'test_value_2'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('runs an async handler without toolContext', async () => {
      const handler = new AsyncHandlerWith2ArgsAndNoToolContext();
      const executeFn = (args: {arg1: string; arg2: string}) =>
        handler.execute(args);
      Object.defineProperty(executeFn, 'name', {value: 'Async handler name'});
      const tool = new FunctionTool({
        description: 'Async handler doc',
        parameters: twoArgSchema,
        execute: executeFn,
      });
      expect(tool.name).toBe('Async handler name');
      expect(tool.description).toBe('Async handler doc');
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1', arg2: 'test_value_2'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('runs a synchronous function with toolContext', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_1_arg_and_tool_context',
        description: 'Function for testing with 1 arg and tool context.',
        parameters: z4.object({arg1: z4.string()}),
        execute: functionForTestingWith1ArgAndToolContext,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('runs a synchronous function without toolContext', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_2_arg_and_no_tool_context',
        description: 'Function for testing with 2 args and no tool context.',
        parameters: twoArgSchema,
        execute: functionForTestingWith2ArgAndNoToolContext,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1', arg2: 'test_value_2'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1');
    });

    it('rejects a synchronous function call when 1 required argument is missing', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_2_arg_and_no_tool_context',
        description: 'Function for testing with 2 args and no tool context.',
        parameters: twoArgSchema,
        execute: functionForTestingWith2ArgAndNoToolContext,
      });
      const args = {arg1: 'test_value_1'};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'function_for_testing_with_2_arg_and_no_tool_context':[\s\S]*arg2/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'function_for_testing_with_2_arg_and_no_tool_context':[\s\S]*arg2/,
        ),
      });
    });

    it('rejects an async function call when 1 required argument is missing', async () => {
      const tool = new FunctionTool({
        name: 'async_function_for_testing_with_2_arg_and_no_tool_context',
        description:
          'Async function for testing with 2 args and no tool context.',
        parameters: twoArgSchema,
        execute: asyncFunctionForTestingWith2ArgAndNoToolContext,
      });
      const args = {arg2: 'test_value_1'};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'async_function_for_testing_with_2_arg_and_no_tool_context':[\s\S]*arg1/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'async_function_for_testing_with_2_arg_and_no_tool_context':[\s\S]*arg1/,
        ),
      });
    });

    it('rejects a synchronous function call when 3 required arguments are missing', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_4_arg_and_no_tool_context',
        description: 'Function for testing with 4 args.',
        parameters: fourArgSchema,
        execute: functionForTestingWith4ArgAndNoToolContext,
      });
      const args = {arg2: 'test_value_1'};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg3[\s\S]*arg4/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg3[\s\S]*arg4/,
        ),
      });
    });

    it('rejects an async function call when 3 required arguments are missing', async () => {
      const tool = new FunctionTool({
        name: 'async_function_for_testing_with_4_arg_and_no_tool_context',
        description: 'Async function for testing with 4 args.',
        parameters: fourArgSchema,
        execute: asyncFunctionForTestingWith4ArgAndNoToolContext,
      });
      const args = {arg3: 'test_value_1'};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'async_function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg4/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'async_function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg4/,
        ),
      });
    });

    it('rejects a synchronous function call when all required arguments are missing', async () => {
      const tool = new FunctionTool({
        name: 'function_for_testing_with_4_arg_and_no_tool_context',
        description: 'Function for testing with 4 args.',
        parameters: fourArgSchema,
        execute: functionForTestingWith4ArgAndNoToolContext,
      });
      const args = {};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg3[\s\S]*arg4/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg3[\s\S]*arg4/,
        ),
      });
    });

    it('rejects an async function call when all required arguments are missing', async () => {
      const tool = new FunctionTool({
        name: 'async_function_for_testing_with_4_arg_and_no_tool_context',
        description: 'Async function for testing with 4 args.',
        parameters: fourArgSchema,
        execute: asyncFunctionForTestingWith4ArgAndNoToolContext,
      });
      const args = {};
      await expect(
        tool.runAsync({args, toolContext: emptyContext}),
      ).rejects.toThrow(
        /Error in tool 'async_function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg3[\s\S]*arg4/,
      );

      const event = await handleFunctionCallList({
        invocationContext: createTestInvocationContext(),
        functionCalls: [{id: 'call-1', name: tool.name, args}],
        toolsDict: {[tool.name]: tool},
        beforeToolCallbacks: [],
        afterToolCallbacks: [],
      });
      expect(event?.content?.parts?.[0]?.functionResponse?.response).toEqual({
        error: expect.stringMatching(
          /Error in tool 'async_function_for_testing_with_4_arg_and_no_tool_context':[\s\S]*arg1[\s\S]*arg2[\s\S]*arg3[\s\S]*arg4/,
        ),
      });
    });

    it('runs a synchronous function when optional arguments are omitted', async () => {
      const tool = new FunctionTool({
        name: 'func_with_optional_args',
        description: 'Sync function with optional args.',
        parameters: z4.object({
          arg1: z4.string(),
          arg2: z4.string().optional(),
          arg3: z4.string(),
          arg4: z4.string().optional(),
        }),
        execute: ({arg1, arg3}) => `${arg1},${arg3}`,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1', arg3: 'test_value_3'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1,test_value_3');
    });

    it('runs an async function when optional arguments are omitted', async () => {
      const tool = new FunctionTool({
        name: 'async_func_with_optional_args',
        description: 'Async function with optional args.',
        parameters: z4.object({
          arg1: z4.string(),
          arg2: z4.string().optional(),
          arg3: z4.string(),
          arg4: z4.string().optional(),
        }),
        execute: async ({arg1, arg3}) => `${arg1},${arg3}`,
      });
      const result = await tool.runAsync({
        args: {arg1: 'test_value_1', arg3: 'test_value_3'},
        toolContext: emptyContext,
      });
      expect(result).toBe('test_value_1,test_value_3');
    });

    it('preserves undefined and empty object return values in runAsync', async () => {
      const undefinedTool = new FunctionTool({
        name: 'function_returning_undefined',
        description: 'Function returning undefined.',
        execute: (): undefined => undefined,
      });
      const undefinedResult = await undefinedTool.runAsync({
        args: {},
        toolContext: emptyContext,
      });
      expect(undefinedResult).toBeUndefined();

      const emptyObjectTool = new FunctionTool({
        name: 'function_returning_empty_object',
        description: 'Function returning empty object.',
        execute: (): Record<string, string> => ({}),
      });
      const emptyObjectResult = await emptyObjectTool.runAsync({
        args: {},
        toolContext: emptyContext,
      });
      expect(emptyObjectResult).toEqual({});
    });

    it('filters out unexpected arguments such as parameters when running a function', async () => {
      let receivedArgs: Record<string, unknown> | undefined;
      const tool = new FunctionTool({
        name: 'sample_func',
        description: 'Sample function with one expected argument.',
        parameters: z4.object({
          expectedArg: z4.string(),
        }),
        execute: (args) => {
          receivedArgs = args;
          return {receivedArg: args.expectedArg};
        },
      });

      const result = await tool.runAsync({
        args: {expectedArg: 'hello', parameters: 'should_be_filtered'},
        toolContext: emptyContext,
      });

      expect(result).toEqual({receivedArg: 'hello'});
      expect(receivedArgs).toEqual({expectedArg: 'hello'});
      expect(receivedArgs).not.toHaveProperty('parameters');
    });

    it('filters out unexpected arguments and passes toolContext when running a function with toolContext', async () => {
      let receivedArgs: Record<string, unknown> | undefined;
      const tool = new FunctionTool({
        name: 'sample_func_with_context',
        description: 'Sample function receiving toolContext.',
        parameters: z4.object({
          expectedArg: z4.string(),
        }),
        execute: (args, toolContext) => {
          receivedArgs = args;
          return {
            receivedArg: args.expectedArg,
            contextPresent: Boolean(toolContext),
          };
        },
      });

      const toolContext = new Context({
        invocationContext: createTestInvocationContext(),
      });
      const result = await tool.runAsync({
        args: {expectedArg: 'world', parameters: 'should_also_be_filtered'},
        toolContext,
      });

      expect(result).toEqual({
        receivedArg: 'world',
        contextPresent: true,
      });
      expect(receivedArgs).toEqual({expectedArg: 'world'});
      expect(receivedArgs).not.toHaveProperty('parameters');
    });

    it('rethrows invocation cancellation unwrapped when abortSignal is aborted', async () => {
      const abortController = new AbortController();
      const abortReason = new DOMException('cancelled by caller', 'AbortError');
      const tool = new FunctionTool({
        name: 'abortableFunc',
        description: 'Cancels on abort',
        execute: async () => {
          abortController.abort(abortReason);
          throw abortReason;
        },
      });

      const baseContext = createTestInvocationContext();
      const toolContext = new Context({
        invocationContext: new InvocationContext({
          invocationId: baseContext.invocationId,
          agent: baseContext.agent,
          session: baseContext.session,
          pluginManager: baseContext.pluginManager,
          abortSignal: abortController.signal,
        }),
      });

      await expect(tool.runAsync({args: {}, toolContext})).rejects.toBe(
        abortReason,
      );
    });

    it('includes root-cause details via formatError and preserves error cause', async () => {
      const rootCause = new Error('connection reset');
      const outerError = new Error('request failed', {cause: rootCause});
      const tool = new FunctionTool({
        name: 'failingFunc',
        description: 'Throws nested cause error',
        execute: async () => {
          throw outerError;
        },
      });

      const toolContext = new Context({
        invocationContext: createTestInvocationContext(),
      });

      let caught: Error | undefined;
      try {
        await tool.runAsync({args: {}, toolContext});
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeInstanceOf(Error);
      expect(caught?.message).toBe(
        "Error in tool 'failingFunc': request failed: connection reset",
      );
      expect(caught?.cause).toBe(outerError);
    });

    it.each([false, true])(
      'closes async generator returned from _callLive across completion, rejection, and early break (awaited=%s)',
      async (isAwaited) => {
        const createSpyStream = (
          onSecondNext: () => Promise<IteratorResult<string, void>>,
        ) => {
          let step = 0;
          const returnSpy = vi.fn(async () => ({
            done: true as const,
            value: undefined,
          }));
          const generator: AsyncGenerator<string, void, void> = {
            next: async () => {
              step += 1;
              if (step === 1) {
                return {done: false, value: 'first'};
              }
              return onSecondNext();
            },
            return: returnSpy,
            throw: async (error?: unknown) => {
              throw error;
            },
            [Symbol.asyncIterator]() {
              return this;
            },
          };
          return {generator, returnSpy};
        };

        const invocationContext = createTestInvocationContext();
        const toolContext = new Context({invocationContext});

        const normalStream = createSpyStream(async () => ({
          done: true,
          value: undefined,
        }));
        const normalTool = new FunctionTool({
          name: 'closableNormalLiveTool',
          description: 'Closes custom AsyncGenerator on normal exhaustion.',
          execute: isAwaited
            ? async () => normalStream.generator
            : () => normalStream.generator,
        });
        const collected: unknown[] = [];
        for await (const item of normalTool._callLive({
          args: {},
          toolContext,
          invocationContext,
        })) {
          collected.push(item);
        }
        expect(collected).toEqual(['first']);
        expect(normalStream.returnSpy).toHaveBeenCalledTimes(1);

        const nextError = new Error('live stream failed');
        const rejectingStream = createSpyStream(async () => {
          throw nextError;
        });
        const rejectingTool = new FunctionTool({
          name: 'closableRejectingLiveTool',
          description: 'Closes custom AsyncGenerator when next() rejects.',
          execute: isAwaited
            ? async () => rejectingStream.generator
            : () => rejectingStream.generator,
        });
        await expect(async () => {
          for await (const _item of rejectingTool._callLive({
            args: {},
            toolContext,
            invocationContext,
          })) {
            // drain until next() rejects
          }
        }).rejects.toBe(nextError);
        expect(rejectingStream.returnSpy).toHaveBeenCalledTimes(1);

        const earlyExitStream = createSpyStream(async () => ({
          done: false,
          value: 'second',
        }));
        const earlyExitTool = new FunctionTool({
          name: 'closableBreakLiveTool',
          description: 'Closes custom AsyncGenerator on early consumer break.',
          execute: isAwaited
            ? async () => earlyExitStream.generator
            : () => earlyExitStream.generator,
        });
        for await (const item of earlyExitTool._callLive({
          args: {},
          toolContext,
          invocationContext,
        })) {
          expect(item).toBe('first');
          break;
        }
        expect(earlyExitStream.returnSpy).toHaveBeenCalledTimes(1);
      },
    );
  });

  describe('Live API behavior and responseScheduling options', () => {
    it('stores behavior and responseScheduling without adding live-only behavior to _getDeclaration()', () => {
      const nonBlockingTool = new FunctionTool({
        name: 'end_call',
        description: 'Ends the call.',
        execute: () => ({ended: true}),
        behavior: Behavior.NON_BLOCKING,
        responseScheduling: FunctionResponseScheduling.SILENT,
      });
      expect(nonBlockingTool.behavior).toBe(Behavior.NON_BLOCKING);
      expect(nonBlockingTool.responseScheduling).toBe(
        FunctionResponseScheduling.SILENT,
      );
      expect('behavior' in nonBlockingTool._getDeclaration()).toBe(false);

      const defaultTool = new FunctionTool({
        name: 'plain_tool',
        description: 'A regular tool.',
        execute: () => ({ok: true}),
      });
      expect(defaultTool.behavior).toBeUndefined();
      expect(defaultTool.responseScheduling).toBeUndefined();
      expect('behavior' in defaultTool._getDeclaration()).toBe(false);
    });
  });
});
