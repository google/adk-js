/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AgentTool,
  BaseTool,
  LlmAgent,
  RemoteA2AAgent,
  TransferToAgentTool,
  WebMCPTool,
} from '@google/adk';
import {type FunctionDeclaration, type Schema, Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {
  extractToolDeclarations,
  getToolOrigin,
} from '../../src/bigquery_analytics/tool_origin.js';

class DeclaredTool extends BaseTool {
  constructor(private readonly declaration: FunctionDeclaration) {
    super({name: declaration.name ?? 'tool', description: 'A tool.'});
  }

  override _getDeclaration(): FunctionDeclaration {
    return this.declaration;
  }

  override runAsync(): Promise<undefined> {
    return Promise.resolve(undefined);
  }
}

function remoteAgent(name: string): RemoteA2AAgent {
  // A prototype-only instance: tool origin checks the class, and reads nothing
  // but `name`.
  const agent = Object.create(RemoteA2AAgent.prototype) as RemoteA2AAgent;
  Object.defineProperty(agent, 'name', {value: name});
  return agent;
}

describe('getToolOrigin', () => {
  it('classifies a WebMCPTool as MCP', () => {
    const tool = new WebMCPTool({
      tool: {
        name: 'page_search',
        description: 'Search the page.',
        inputSchema: {type: 'object'},
        execute: () => Promise.resolve(''),
      },
    } as unknown as ConstructorParameters<typeof WebMCPTool>[0]);
    expect(getToolOrigin({tool})).toBe('MCP');
  });

  it('reads an inherited AgentTool agent', () => {
    const a2a = new AgentTool({
      agent: new LlmAgent({name: 'remote', model: 'gemini-2.5-flash'}),
    });
    Object.defineProperty(a2a, 'agent', {value: remoteAgent('remote')});
    const derived = Object.create(a2a) as AgentTool;
    expect(getToolOrigin({tool: derived})).toBe('A2A');
  });

  it('classifies TransferToAgentTool and subclasses by target agent', () => {
    class CustomTransferTool extends TransferToAgentTool {
      override readonly name = 'customTransfer';
    }
    const toolContext = {
      invocationContext: {
        agent: new LlmAgent({
          name: 'rootAgent',
          model: 'gemini-flash-latest',
          subAgents: [
            new LlmAgent({name: 'localAgent', model: 'gemini-flash-latest'}),
            remoteAgent('remoteAgent'),
          ],
        }),
      },
    };
    const tool = new TransferToAgentTool({
      agentNames: ['localAgent', 'remoteAgent'],
    });
    const customTool = new CustomTransferTool({agentNames: ['remoteAgent']});
    const originFor = (candidate: BaseTool, agentName: string) =>
      getToolOrigin({
        tool: candidate,
        toolArgs: {agent_name: agentName},
        toolContext,
      });

    expect(originFor(tool, 'localAgent')).toBe('TRANSFER_AGENT');
    expect(originFor(tool, 'remoteAgent')).toBe('TRANSFER_A2A');
    expect(originFor(customTool, 'remoteAgent')).toBe('TRANSFER_A2A');
  });
});

describe('extractToolDeclarations', () => {
  it('ends a self-referencing schema in a sentinel', () => {
    const node: Schema = {type: Type.OBJECT, properties: {}};
    node.properties = {child: node};
    node.items = node;
    const [entry] = extractToolDeclarations({
      tree: new DeclaredTool({name: 'tree', parameters: node}),
    });
    expect(entry?.parameters).toEqual({
      type: 'OBJECT',
      properties: {child: '[CIRCULAR_REFERENCE]'},
      items: '[CIRCULAR_REFERENCE]',
    });
  });

  it('bounds an over-deep schema', () => {
    let deep: Schema = {type: Type.STRING};
    for (let index = 0; index < 10_000; index += 1) {
      deep = {type: Type.ARRAY, items: deep};
    }
    const [entry] = extractToolDeclarations({
      deep: new DeclaredTool({name: 'deep', parameters: deep}),
    });
    expect(JSON.stringify(entry?.parameters)).toContain('[MAX_DEPTH_EXCEEDED]');
  });

  it('snake-cases PascalCase and acronym schema keys by word', () => {
    const [entry] = extractToolDeclarations({
      t: new DeclaredTool({
        name: 't',
        parameters: {
          type: Type.OBJECT,
          XMLName: 'x',
          anyOf: [{type: Type.STRING, maxLength: '3'}],
        } as Schema,
      }),
    });
    expect(entry?.parameters).toEqual({
      type: 'OBJECT',
      xml_name: 'x',
      any_of: [{type: 'STRING', max_length: '3'}],
    });
  });
});
