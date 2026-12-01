/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseTool,
  Context,
  InMemorySessionService,
  InvocationContext,
  LlmRequest,
  PluginManager,
  SequentialAgent,
} from '@google/adk';
import {FunctionDeclaration, Tool, Type} from '@google/genai';
import {describe, expect, it} from 'vitest';

class TestingTool extends BaseTool {
  private readonly declaration?: FunctionDeclaration;

  constructor(
    declaration?: FunctionDeclaration,
    customMetadata?: Record<string, unknown>,
  ) {
    super({
      name: 'test_tool',
      description: 'test_description',
      customMetadata,
    });
    this.declaration = declaration;
  }

  override _getDeclaration(): FunctionDeclaration | undefined {
    return this.declaration;
  }

  override async runAsync(): Promise<unknown> {
    return undefined;
  }
}

async function createToolContext(): Promise<Context> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'test_app',
    userId: 'test_user',
  });
  const agent = new SequentialAgent({name: 'test_agent'});
  const invocationContext = new InvocationContext({
    invocationId: 'invocation_id',
    agent,
    session,
    sessionService,
    pluginManager: new PluginManager(),
  });
  return new Context({invocationContext});
}

describe('BaseTool.processLlmRequest', () => {
  it('leaves the request config unset when the tool has no declaration', async () => {
    const tool = new TestingTool();
    const toolContext = await createToolContext();
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(llmRequest.config).toBeUndefined();
  });

  it('adds the tool declaration to the request config', async () => {
    const declaration: FunctionDeclaration = {
      name: 'test_tool',
      description: 'test_description',
      parameters: {
        type: Type.STRING,
        title: 'param_1',
      },
    };
    const tool = new TestingTool(declaration);
    const llmRequest: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    const toolContext = await createToolContext();

    await tool.processLlmRequest({toolContext, llmRequest});

    const firstTool = llmRequest.config?.tools?.[0] as Tool | undefined;
    expect(firstTool?.functionDeclarations).toEqual([declaration]);
  });

  it('appends a new function declarations entry after an existing built-in tool', async () => {
    const declaration: FunctionDeclaration = {
      name: 'test_tool',
      description: 'test_description',
      parameters: {
        type: Type.STRING,
        title: 'param_1',
      },
    };
    const tool = new TestingTool(declaration);
    const llmRequest: LlmRequest = {
      contents: [],
      config: {
        tools: [{googleSearch: {}}],
      },
      toolsDict: {},
      liveConnectConfig: {},
    };
    const toolContext = await createToolContext();

    await tool.processLlmRequest({toolContext, llmRequest});

    const secondTool = llmRequest.config?.tools?.[1] as Tool | undefined;
    expect(secondTool?.functionDeclarations).toEqual([declaration]);
  });

  it('adds the declaration to the existing function declarations entry next to a built-in tool', async () => {
    const declaration: FunctionDeclaration = {
      name: 'test_tool',
      description: 'test_description',
      parameters: {
        type: Type.STRING,
        title: 'param_1',
      },
    };
    const existingDeclaration: FunctionDeclaration = {
      name: 'existing_tool',
    };
    const tool = new TestingTool(declaration);
    const llmRequest: LlmRequest = {
      contents: [],
      config: {
        tools: [
          {googleSearch: {}},
          {functionDeclarations: [existingDeclaration]},
        ],
      },
      toolsDict: {},
      liveConnectConfig: {},
    };
    const toolContext = await createToolContext();

    await tool.processLlmRequest({toolContext, llmRequest});

    const secondTool = llmRequest.config?.tools?.[1] as Tool | undefined;
    expect(secondTool?.functionDeclarations?.[1]).toEqual(declaration);
  });

  it.each(['__proto__', 'constructor', 'toString'])(
    'registers a tool named %s as an own property and detects duplicates',
    async (name) => {
      class NamedTestingTool extends BaseTool {
        constructor() {
          super({name, description: `Tool named ${name}.`});
        }
        override _getDeclaration(): FunctionDeclaration {
          return {name, description: this.description};
        }
        override async runAsync(): Promise<unknown> {
          return undefined;
        }
      }

      const first = new NamedTestingTool();
      const duplicate = new NamedTestingTool();
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const toolContext = await createToolContext();

      await first.processLlmRequest({toolContext, llmRequest});

      expect(Object.getPrototypeOf(llmRequest.toolsDict)).toBe(
        Object.prototype,
      );
      expect(Object.hasOwn(llmRequest.toolsDict, name)).toBe(true);
      expect(Object.keys(llmRequest.toolsDict)).toContain(name);
      expect(llmRequest.toolsDict[name]).toBe(first);

      await expect(
        duplicate.processLlmRequest({toolContext, llmRequest}),
      ).rejects.toThrow(`Duplicate tool name: ${name}`);
    },
  );
});

describe('BaseTool.customMetadata', () => {
  it('defaults customMetadata to undefined when omitted from BaseToolParams', () => {
    const tool = new TestingTool();

    expect(tool.customMetadata).toBeUndefined();
  });

  it('stores caller-provided customMetadata and supports reading and updating it', () => {
    const tool = new TestingTool(undefined, {
      manifestVersion: '1.0',
      tags: ['search', 'internal'],
    });

    expect(tool.customMetadata).toEqual({
      manifestVersion: '1.0',
      tags: ['search', 'internal'],
    });

    tool.customMetadata = {manifestVersion: '2.0'};
    expect(tool.customMetadata).toEqual({manifestVersion: '2.0'});
  });
});
