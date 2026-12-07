/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseTool,
  BuiltInTool,
  Context,
  InMemorySessionService,
  InvocationContext,
  type LlmRequest,
  PluginManager,
  SequentialAgent,
} from '@google/adk';
import {type FunctionDeclaration, type Tool, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {logger} from '../../src/utils/logger.js';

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

  describe('consolidation and declaration invocation', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    class NamedTestingTool extends BaseTool {
      private readonly declaration?: FunctionDeclaration;

      constructor(name: string, declaration?: FunctionDeclaration) {
        super({name, description: `Description for ${name}`});
        this.declaration = declaration;
      }

      override _getDeclaration(): FunctionDeclaration | undefined {
        return this.declaration;
      }

      override async runAsync(): Promise<unknown> {
        return undefined;
      }
    }

    class StubBuiltInTool extends BuiltInTool {
      constructor(name: string) {
        super({name, description: `Built-in ${name}`});
      }

      protected override async applyBuiltInConfig(): Promise<void> {}
    }

    it('consolidates declarations from sequential calls into a single tool entry', async () => {
      const toolContext = await createToolContext();
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const firstTool = new NamedTestingTool('firstTool', {
        name: 'firstTool',
        description: 'First tool',
      });
      const secondTool = new NamedTestingTool('secondTool', {
        name: 'secondTool',
        description: 'Second tool',
      });
      const thirdTool = new NamedTestingTool('thirdTool', {
        name: 'thirdTool',
        description: 'Third tool',
      });

      await firstTool.processLlmRequest({toolContext, llmRequest});
      await secondTool.processLlmRequest({toolContext, llmRequest});
      await thirdTool.processLlmRequest({toolContext, llmRequest});

      expect(llmRequest.config?.tools).toHaveLength(1);
      const container = llmRequest.config?.tools?.[0] as Tool | undefined;
      expect(container?.functionDeclarations).toEqual([
        {name: 'firstTool', description: 'First tool'},
        {name: 'secondTool', description: 'Second tool'},
        {name: 'thirdTool', description: 'Third tool'},
      ]);
      expect(llmRequest.toolsDict['firstTool']).toBe(firstTool);
      expect(llmRequest.toolsDict['secondTool']).toBe(secondTool);
      expect(llmRequest.toolsDict['thirdTool']).toBe(thirdTool);
    });

    it('calls _getDeclaration once during normal registration', async () => {
      const toolContext = await createToolContext();
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const tool = new NamedTestingTool('lookupTool', {
        name: 'lookupTool',
        description: 'Looks up data',
      });
      const declarationSpy = vi.spyOn(tool, '_getDeclaration');

      await tool.processLlmRequest({toolContext, llmRequest});

      expect(declarationSpy).toHaveBeenCalledTimes(1);
      expect(llmRequest.toolsDict['lookupTool']).toBe(tool);
    });

    it('calls _getDeclaration once and logs no warning when displacing a BuiltInTool', async () => {
      const toolContext = await createToolContext();
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      const builtIn = new StubBuiltInTool('webSearch');
      await builtIn.processLlmRequest({toolContext, llmRequest});

      const localTool = new NamedTestingTool('webSearch', {
        name: 'webSearch',
        description: 'Local web search',
      });
      const declarationSpy = vi.spyOn(localTool, '_getDeclaration');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await localTool.processLlmRequest({toolContext, llmRequest});

      expect(declarationSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(llmRequest.toolsDict['webSearch']).toBe(localTool);
    });

    it('calls _getDeclaration once and skips inspecting toolsDict for a declarationless duplicate', async () => {
      const toolContext = await createToolContext();
      const existing = new NamedTestingTool('sharedTool', {
        name: 'sharedTool',
        description: 'Existing tool',
      });
      const inspectSpy = vi.fn();
      const backingTools: Record<string, BaseTool> = {sharedTool: existing};
      const llmRequest: LlmRequest = {
        contents: [],
        toolsDict: new Proxy(backingTools, {
          getOwnPropertyDescriptor(target, property) {
            inspectSpy(property);
            return Reflect.getOwnPropertyDescriptor(target, property);
          },
          get(target, property, receiver) {
            inspectSpy(property);
            return Reflect.get(target, property, receiver);
          },
        }),
        liveConnectConfig: {},
      };

      const declarationless = new NamedTestingTool('sharedTool');
      const declarationSpy = vi.spyOn(declarationless, '_getDeclaration');

      await expect(
        declarationless.processLlmRequest({toolContext, llmRequest}),
      ).resolves.toBeUndefined();
      expect(declarationSpy).toHaveBeenCalledTimes(1);
      expect(inspectSpy).not.toHaveBeenCalled();
      expect(backingTools['sharedTool']).toBe(existing);
    });
  });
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
