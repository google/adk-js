/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  ConsolidateContextTool,
  Context,
  createSession,
  InvocationContext,
  PluginManager,
} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';

const CONSOLIDATE_CONTEXT_KEY = tempInternalStateKey('consolidate_context');
const CONSOLIDATE_CONTEXT_DETAIL_KEY = tempInternalStateKey(
  'consolidate_context_detail',
);
const CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY = tempInternalStateKey(
  'consolidate_context_invocation_id',
);
const CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY = tempInternalStateKey(
  'consolidate_context_function_call_id',
);

describe('ConsolidateContextTool', () => {
  it('computes the correct declaration', () => {
    const tool = new ConsolidateContextTool();
    const declaration = tool._getDeclaration();

    expect(declaration?.name).toEqual('consolidate_context');
    expect(declaration?.description).toContain(
      'Requests context consolidation',
    );
    expect(declaration?.parameters?.type).toEqual(Type.OBJECT);
    expect(declaration?.parameters?.properties?.['detail']?.type).toEqual(
      Type.STRING,
    );
  });

  it('sets consolidate flags on runAsync', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});

    const result = (await tool.runAsync({
      args: {detail: 'Finished step 1'},
      toolContext,
    })) as {status: string; message: string};

    expect(result.status).toEqual('success');
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_KEY)).toBe(true);
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY)).toBe(
      'test-invocation',
    );
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY)).toEqual(
      'Finished step 1',
    );
    expect(toolContext.state.get('temp:consolidate_context')).toBeUndefined();
    expect(
      toolContext.state.get('temp:consolidate_context_detail'),
    ).toBeUndefined();
  });

  it('sets consolidate flags without detail on runAsync', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});

    const result = (await tool.runAsync({
      args: {},
      toolContext,
    })) as {status: string; message: string};

    expect(result.status).toEqual('success');
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_KEY)).toBe(true);
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY)).toBe(
      'test-invocation',
    );
    expect(
      toolContext.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
    ).toBeUndefined();
    expect(toolContext.state.get('temp:consolidate_context')).toBeUndefined();
    expect(
      toolContext.state.get('temp:consolidate_context_detail'),
    ).toBeUndefined();
  });

  it.each([
    ['number', 123],
    ['object', {text: 'injected'}],
    ['array', ['injected']],
    ['null', null],
  ])('ignores non-string detail argument (%s)', async (_label, detail) => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});

    await tool.runAsync({args: {detail}, toolContext});

    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_KEY)).toBe(true);
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY)).toBe(
      'test-invocation',
    );
    expect(
      toolContext.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
    ).toBeUndefined();
  });

  it('ignores prototype-inherited detail property on args', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({invocationContext});
    const inheritedArgs = Object.create({detail: 'inherited'}) as Record<
      string,
      unknown
    >;

    await tool.runAsync({args: inheritedArgs, toolContext});

    expect(
      toolContext.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
    ).toBeUndefined();
  });

  it('records functionCallId when present on toolContext', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-consolidate-1',
    });

    await tool.runAsync({args: {detail: 'Checkpoint'}, toolContext});

    expect(
      toolContext.state.get(CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY),
    ).toBe('fc-consolidate-1');
  });

  it('clears stale detail and functionCallId when omitted on a subsequent call', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const invocationContext = new InvocationContext({
      invocationId: 'test-invocation',
      agent: {} as BaseAgent,
      session,
      pluginManager: new PluginManager([]),
    });

    await tool.runAsync({
      args: {detail: 'Stale guidance'},
      toolContext: new Context({
        invocationContext,
        functionCallId: 'fc-first',
      }),
    });

    const secondContext = new Context({invocationContext});
    await tool.runAsync({args: {}, toolContext: secondContext});

    expect(secondContext.state.get(CONSOLIDATE_CONTEXT_KEY)).toBe(true);
    expect(
      secondContext.state.get(CONSOLIDATE_CONTEXT_DETAIL_KEY),
    ).toBeUndefined();
    expect(
      secondContext.state.get(CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY),
    ).toBeUndefined();
  });
});
