/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  FINISH_TASK_SUCCESS_RESULT,
  FINISH_TASK_TOOL_NAME,
  FinishTaskTool,
  InvocationContext,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {Schema, Type} from '@google/genai';
import {describe, expect, it} from 'vitest';

function createToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'invocation-1',
      agent: new LlmAgent({name: 'testAgent'}),
      session: createSession({id: 'session-1', appName: 'testApp'}),
      pluginManager: new PluginManager(),
    }),
  });
}

describe('FinishTaskTool', () => {
  it('validates default required result field', async () => {
    const tool = new FinishTaskTool();
    const declaration = tool._getDeclaration();

    expect(declaration.name).toBe(FINISH_TASK_TOOL_NAME);
    expect(declaration.parameters?.required).toEqual(['result']);

    const missing = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });
    expect(missing).toEqual({
      error: expect.stringContaining('missing required parameters: result'),
    });

    const success = await tool.runAsync({
      args: {result: 'Done'},
      toolContext: createToolContext(),
    });
    expect(success).toBe(FINISH_TASK_SUCCESS_RESULT);
  });

  it('wraps and unwraps non-object output schemas using wrapperKey', async () => {
    const schema: Schema = {type: Type.STRING};
    const tool = new FinishTaskTool(schema);

    expect(tool.wrapperKey).toBe('result');
    expect(tool._getDeclaration().parameters).toEqual({
      type: Type.OBJECT,
      properties: {result: schema},
      required: ['result'],
    });

    const missing = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });
    expect(missing).toEqual({
      error: expect.stringContaining('missing required parameters: result'),
    });

    const success = await tool.runAsync({
      args: {result: 'wrapped-value'},
      toolContext: createToolContext(),
    });
    expect(success).toBe(FINISH_TASK_SUCCESS_RESULT);
    expect(tool.extractOutput({result: 'wrapped-value'})).toBe('wrapped-value');
  });

  it('rejects inherited prototype keys as missing required fields', async () => {
    const schema: Schema = {
      type: Type.OBJECT,
      properties: {
        constructor: {type: Type.STRING},
        toString: {type: Type.STRING},
      },
      required: ['constructor', 'toString'],
    };
    const tool = new FinishTaskTool(schema);

    const missingInherited = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });
    expect(missingInherited).toEqual({
      error: expect.stringContaining(
        'missing required parameters: constructor, toString',
      ),
    });

    const missingUndefinedOwn = await tool.runAsync({
      args: {constructor: undefined, toString: 'ok'},
      toolContext: createToolContext(),
    });
    expect(missingUndefinedOwn).toEqual({
      error: expect.stringContaining(
        'missing required parameters: constructor.',
      ),
    });

    const valid = await tool.runAsync({
      args: {constructor: 'custom', toString: 'ok'},
      toolContext: createToolContext(),
    });
    expect(valid).toBe(FINISH_TASK_SUCCESS_RESULT);
  });

  it('rejects array arguments that expose own length or index properties', async () => {
    const schema: Schema = {
      type: Type.OBJECT,
      properties: {
        length: {type: Type.INTEGER},
        '0': {type: Type.STRING},
      },
      required: ['length', '0'],
    };
    const tool = new FinishTaskTool(schema);

    const arrayArgs = JSON.parse('["item"]') as Record<string, unknown>;
    const result = await tool.runAsync({
      args: arrayArgs,
      toolContext: createToolContext(),
    });

    expect(result).toEqual({
      error: expect.stringContaining('missing required parameters: length, 0.'),
    });
  });

  it('rejects inherited, null, and array arguments when wrapperKey is set', async () => {
    const tool = new FinishTaskTool({type: Type.STRING});

    const inheritedArgs: Record<string, unknown> = Object.create({
      result: 'inherited-value',
    });
    expect(tool.extractOutput(inheritedArgs)).toBeUndefined();
    expect(
      await tool.runAsync({
        args: inheritedArgs,
        toolContext: createToolContext(),
      }),
    ).toEqual({
      error: expect.stringContaining('missing required parameters: result.'),
    });

    const nullArgs: Record<string, unknown> = JSON.parse('null');
    expect(tool.extractOutput(nullArgs)).toBeUndefined();
    expect(
      await tool.runAsync({
        args: nullArgs,
        toolContext: createToolContext(),
      }),
    ).toEqual({
      error: expect.stringContaining('missing required parameters: result.'),
    });

    const arrayArgs: Record<string, unknown> = Object.assign(
      JSON.parse('["item"]'),
      {result: 'array-value'},
    );
    expect(tool.extractOutput(arrayArgs)).toBeUndefined();
    expect(
      await tool.runAsync({
        args: arrayArgs,
        toolContext: createToolContext(),
      }),
    ).toEqual({
      error: expect.stringContaining('missing required parameters: result.'),
    });
  });
});
