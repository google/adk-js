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
  LlmAgent,
  PluginManager,
  tempInternalStateKey,
} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {getConsolidateContextStateKeys} from '../../src/tools/consolidate_context_tool.js';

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

  it('computes unscoped keys when scope is empty and isolated keys for agentName and branch', () => {
    expect(getConsolidateContextStateKeys()).toEqual({
      flag: CONSOLIDATE_CONTEXT_KEY,
      detail: CONSOLIDATE_CONTEXT_DETAIL_KEY,
      invocationId: CONSOLIDATE_CONTEXT_INVOCATION_ID_KEY,
      functionCallId: CONSOLIDATE_CONTEXT_FUNCTION_CALL_ID_KEY,
    });

    const agentOnly = getConsolidateContextStateKeys({agentName: 'alpha'});
    const branchOnly = getConsolidateContextStateKeys({branch: 'root.alpha'});
    const bothA = getConsolidateContextStateKeys({
      agentName: 'alpha:v1',
      branch: 'root.alpha',
    });
    const bothB = getConsolidateContextStateKeys({
      agentName: 'alpha',
      branch: 'v1.root.alpha',
    });

    expect(agentOnly.flag).not.toBe(CONSOLIDATE_CONTEXT_KEY);
    expect(branchOnly.flag).not.toBe(CONSOLIDATE_CONTEXT_KEY);
    expect(agentOnly.flag).not.toBe(branchOnly.flag);
    expect(bothA.flag).not.toBe(bothB.flag);
    expect(bothA.detail).not.toBe(bothB.detail);
  });

  it('writes branch- and agent-scoped flags in runAsync when invoked from a named/branched context', async () => {
    const tool = new ConsolidateContextTool();
    const session = createSession({id: 'test-session', appName: 'test-app'});
    const agent = new LlmAgent({
      name: 'alpha_agent',
      model: 'gemini-2.5-flash',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-scoped-1',
      agent,
      branch: 'parallelRoot.alpha_agent',
      session,
      pluginManager: new PluginManager([]),
    });
    const toolContext = new Context({
      invocationContext,
      functionCallId: 'fc-scoped-1',
    });

    await tool.runAsync({args: {detail: 'Scoped detail'}, toolContext});

    const scopedKeys = getConsolidateContextStateKeys({
      agentName: 'alpha_agent',
      branch: 'parallelRoot.alpha_agent',
    });
    expect(toolContext.state.get(scopedKeys.flag)).toBe(true);
    expect(toolContext.state.get(scopedKeys.detail)).toBe('Scoped detail');
    expect(toolContext.state.get(scopedKeys.invocationId)).toBe('inv-scoped-1');
    expect(toolContext.state.get(scopedKeys.functionCallId)).toBe(
      'fc-scoped-1',
    );
    expect(toolContext.state.get(CONSOLIDATE_CONTEXT_KEY)).toBeUndefined();
  });
});
