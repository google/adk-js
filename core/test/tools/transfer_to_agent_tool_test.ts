/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  FunctionTool,
  InvocationContext,
  isFunctionTool,
  isTransferToAgentTool,
  PluginManager,
  TRANSFER_TO_AGENT_TOOL_NAME,
  TransferToAgentTool,
  type TransferToAgentToolOptions,
} from '@google/adk';
import {type FunctionDeclaration, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';

function createToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'inv-transfer-tool',
      session: createSession({
        id: 'sess-transfer-tool',
        appName: 'transferApp',
        userId: 'user-1',
      }),
      pluginManager: new PluginManager([]),
    }),
  });
}

describe('TransferToAgentTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds an enum constraint to agent_name in parameters', () => {
    const agentNames = ['agentA', 'agentB', 'agentC'];
    const options: TransferToAgentToolOptions = {agentNames};
    const tool = new TransferToAgentTool(options);

    const declaration = tool._getDeclaration();

    expect(declaration.name).toBe(TRANSFER_TO_AGENT_TOOL_NAME);
    expect(declaration.parameters?.type).toBe(Type.OBJECT);
    const agentNameSchema = declaration.parameters?.properties?.['agent_name'];
    expect(agentNameSchema?.type).toBe(Type.STRING);
    expect(agentNameSchema?.enum).toEqual(agentNames);
    expect(declaration.parameters?.required).toEqual(['agent_name']);
  });

  it.each([
    {label: 'a single agent name', agentNames: ['singleAgent']},
    {
      label: 'multiple agent names',
      agentNames: ['agent1', 'agent2', 'agent3', 'agent4', 'agent5'],
    },
    {label: 'an empty agentNames list', agentNames: []},
  ])('attaches enum values for $label', ({agentNames}) => {
    const tool = new TransferToAgentTool({agentNames});

    expect(
      tool._getDeclaration().parameters?.properties?.['agent_name']?.enum,
    ).toEqual(agentNames);
  });

  it('preserves the transfer tool description', () => {
    const declaration = new TransferToAgentTool({
      agentNames: ['agentA', 'agentB'],
    })._getDeclaration();

    expect(declaration.description).toContain(
      'Transfer the question to another agent',
    );
  });

  it('exposes only agent_name without toolContext', () => {
    const declaration = new TransferToAgentTool({
      agentNames: ['agentA'],
    })._getDeclaration();
    const properties = declaration.parameters?.properties ?? {};

    expect(Object.keys(properties)).toEqual(['agent_name']);
    expect(Object.hasOwn(properties, 'toolContext')).toBe(false);
    expect(Object.hasOwn(properties, 'tool_context')).toBe(false);
  });

  it('extends FunctionTool and matches isTransferToAgentTool', () => {
    const tool = new TransferToAgentTool({agentNames: ['agentA', 'agentB']});
    const plainTool = new FunctionTool({
      name: 'plainTool',
      description: 'Plain function tool.',
      execute: () => 'ok',
    });

    expect(isFunctionTool(tool)).toBe(true);
    expect(isTransferToAgentTool(tool)).toBe(true);
    expect(isTransferToAgentTool(plainTool)).toBe(false);
    expect(isTransferToAgentTool({})).toBe(false);
    expect(isTransferToAgentTool(null)).toBe(false);
  });

  it('adds an enum constraint to agent_name in parametersJsonSchema', () => {
    const agentNames = ['agentX', 'agentY', 'agentZ'];
    const agentNameSchema = {
      type: 'string',
      description: 'Agent name to transfer to',
    };
    const mockDeclaration: FunctionDeclaration = {
      name: TRANSFER_TO_AGENT_TOOL_NAME,
      parametersJsonSchema: {
        type: 'object',
        properties: {agent_name: agentNameSchema},
        required: ['agent_name'],
      },
    };
    vi.spyOn(FunctionTool.prototype, '_getDeclaration').mockReturnValue(
      mockDeclaration,
    );

    const declaration = new TransferToAgentTool({agentNames})._getDeclaration();

    expect(declaration.parameters).toBeUndefined();
    expect(declaration.parametersJsonSchema).toEqual({
      type: 'object',
      properties: {
        agent_name: {
          type: 'string',
          description: 'Agent name to transfer to',
          enum: agentNames,
        },
      },
      required: ['agent_name'],
    });
    expect(agentNameSchema).not.toHaveProperty('enum');
  });

  it('queues transferToAgent for valid targets and rejects invalid targets', async () => {
    const tool = new TransferToAgentTool({agentNames: ['agentA', 'agentB']});
    const toolContext = createToolContext();

    const result = await tool.runAsync({
      args: {agent_name: 'agentB'},
      toolContext,
    });
    expect(result).toBe('Transfer queued');
    expect(toolContext.actions.transferToAgent).toBe('agentB');

    const invalidContext = createToolContext();
    await expect(
      tool.runAsync({
        args: {agent_name: 'unknownAgent'},
        toolContext: invalidContext,
      }),
    ).rejects.toThrow("Agent 'unknownAgent' is not a valid transfer target.");
    expect(invalidContext.actions.transferToAgent).toBeUndefined();

    const emptyTargetTool = new TransferToAgentTool({agentNames: []});
    await expect(
      emptyTargetTool.runAsync({
        args: {agent_name: 'agentA'},
        toolContext: invalidContext,
      }),
    ).rejects.toThrow('Available agents: none.');
  });
});
