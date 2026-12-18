/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendInstructions,
  BaseTool,
  Context,
  FunctionTool,
  GOOGLE_SEARCH,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  PluginManager,
} from '@google/adk';
import {type Content, type Tool, Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  appendTools,
  registerToolDeclaration,
  setOutputSchema,
  systemInstructionIncludes,
} from '../../src/models/llm_request.js';
import {logger} from '../../src/utils/logger.js';

function newRequest(): LlmRequest {
  return {contents: [], liveConnectConfig: {}, toolsDict: {}};
}

class DeclarationlessTool extends BaseTool {
  constructor() {
    super({name: 'no_declaration', description: 'Has no declaration.'});
  }

  async runAsync(): Promise<unknown> {
    return undefined;
  }
}

describe('appendInstructions', () => {
  it('joins the instructions with a blank line', () => {
    const request = newRequest();
    appendInstructions(request, ['first', 'second']);
    expect(request.config?.systemInstruction).toBe('first\n\nsecond');
  });

  it('appends to an existing system instruction after a blank line', () => {
    const request = newRequest();
    request.config = {systemInstruction: 'existing'};
    appendInstructions(request, ['added']);
    expect(request.config.systemInstruction).toBe('existing\n\nadded');
  });

  it('creates the config when it is missing', () => {
    const request = newRequest();
    expect(request.config).toBeUndefined();
    appendInstructions(request, ['only']);
    expect(request.config).toEqual({systemInstruction: 'only'});
  });

  it('extends a Content systemInstruction by appending a text part', () => {
    const request = newRequest();
    request.config = {
      systemInstruction: {
        role: 'system',
        parts: [{text: 'existing'}],
      },
    };
    appendInstructions(request, ['first', 'second']);
    expect(request.config.systemInstruction).toEqual({
      role: 'system',
      parts: [{text: 'existing'}, {text: 'first\n\nsecond'}],
    });
  });

  it('extends a Content systemInstruction when parts is undefined', () => {
    const request = newRequest();
    request.config = {
      systemInstruction: {
        role: 'system',
        parts: undefined,
      },
    };
    appendInstructions(request, ['added']);
    expect(request.config.systemInstruction).toEqual({
      role: 'system',
      parts: [{text: 'added'}],
    });
  });

  it('extends a Content systemInstruction with role only and omitted parts', () => {
    const request = newRequest();
    request.config = {
      systemInstruction: {
        role: 'system',
      },
    };
    appendInstructions(request, ['added']);
    expect(request.config.systemInstruction).toEqual({
      role: 'system',
      parts: [{text: 'added'}],
    });
  });

  it('extends a Part systemInstruction into a PartUnion array', () => {
    const request = newRequest();
    const existingPart = {text: 'existing part'};
    request.config = {systemInstruction: existingPart};
    appendInstructions(request, ['added']);
    expect(request.config.systemInstruction).toEqual([
      existingPart,
      {text: 'added'},
    ]);
  });

  it('extends a PartUnion[] systemInstruction by appending a text part', () => {
    const request = newRequest();
    request.config = {
      systemInstruction: ['first', {text: 'second'}],
    };
    appendInstructions(request, ['third', 'fourth']);
    expect(request.config.systemInstruction).toEqual([
      'first',
      {text: 'second'},
      {text: 'third\n\nfourth'},
    ]);
  });

  it('returns an empty array for string arrays and treats an empty array as a no-op', () => {
    const request = newRequest();
    expect(appendInstructions(request, [])).toEqual([]);
    expect(request.config).toBeUndefined();
    expect(request.contents).toEqual([]);

    expect(appendInstructions(request, ['First', 'Second'])).toEqual([]);
    expect(request.config?.systemInstruction).toBe('First\n\nSecond');
    expect(request.contents).toEqual([]);
  });

  it('throws TypeError for invalid instruction inputs', () => {
    const request = newRequest();
    for (const invalid of [
      'single string',
      123,
      ['valid string', 123],
      {instruction: 'test'},
      null,
      {role: 'user', parts: 'notAnArray'},
    ]) {
      expect(() =>
        Reflect.apply(appendInstructions, undefined, [request, invalid]),
      ).toThrow(TypeError);
    }

    for (const badPart of [null, undefined, 'rawText', 123, []]) {
      expect(() =>
        Reflect.apply(appendInstructions, undefined, [
          request,
          {role: 'user', parts: [badPart]},
        ]),
      ).toThrow(/Content\.parts elements must be Part objects/);
    }
  });

  it('extracts text parts from Content instructions regardless of role', () => {
    const request = newRequest();
    const content: Content = {
      role: 'system',
      parts: [{text: 'System instruction'}, {text: 'Additional system part'}],
    };

    const userContents = appendInstructions(request, content);

    expect(userContents).toEqual([]);
    expect(request.contents).toEqual([]);
    expect(request.config?.systemInstruction).toBe(
      'System instruction\n\nAdditional system part',
    );
  });

  it('treats Content instructions with omitted parts and empty text parts cleanly', () => {
    const request = newRequest();
    const withoutParts: Content = {role: 'user'};
    expect(appendInstructions(request, withoutParts)).toEqual([]);
    expect(request.config).toBeUndefined();
    expect(request.contents).toEqual([]);

    const withEmptyParts: Content = {
      role: 'user',
      parts: [
        {text: 'Valid text'},
        {text: ''},
        {text: undefined},
        {text: 'More valid text'},
      ],
    };
    expect(appendInstructions(request, withEmptyParts)).toEqual([]);
    expect(request.config?.systemInstruction).toBe(
      'Valid text\n\nMore valid text',
    );
  });

  it('mixes string array and multiple Content instructions onto systemInstruction', () => {
    const request = newRequest();
    const existingContent: Content = {
      role: 'user',
      parts: [{text: 'Existing content'}],
    };
    request.contents.push(existingContent);

    appendInstructions(request, ['String instruction']);
    appendInstructions(request, {
      role: 'user',
      parts: [{text: 'First content instruction'}],
    });
    appendInstructions(request, {
      role: 'user',
      parts: [{text: 'Second content instruction'}],
    });

    expect(request.contents).toEqual([existingContent]);
    expect(request.config?.systemInstruction).toBe(
      'String instruction\n\nFirst content instruction\n\nSecond content instruction',
    );
  });

  it('creates system instruction references and returns user contents for inlineData and fileData parts', () => {
    const request = newRequest();
    const mixedContent: Content = {
      role: 'user',
      parts: [
        {text: 'Analyze this:'},
        {
          inlineData: {
            data: 'dGVzdF9kYXRh',
            mimeType: 'image/png',
            displayName: 'test.png',
          },
        },
        {text: 'Focus on details.'},
        {
          fileData: {
            fileUri: 'files/doc123',
            mimeType: 'text/plain',
            displayName: 'document.txt',
          },
        },
      ],
    };

    const userContents = appendInstructions(request, mixedContent);

    expect(request.config?.systemInstruction).toBe(
      "Analyze this:\n\n[Reference to inline binary data: inline_data_0 ('test.png', type: image/png)]\n\nFocus on details.\n\n[Reference to file data: file_data_1 ('document.txt', URI: files/doc123, type: text/plain)]",
    );
    expect(userContents).toHaveLength(2);
    expect(userContents[0]).toEqual({
      role: 'user',
      parts: [
        {text: 'Referenced inline data: inline_data_0'},
        {
          inlineData: {
            data: 'dGVzdF9kYXRh',
            mimeType: 'image/png',
            displayName: 'test.png',
          },
        },
      ],
    });
    expect(userContents[1]).toEqual({
      role: 'user',
      parts: [
        {text: 'Referenced file data: file_data_1'},
        {
          fileData: {
            fileUri: 'files/doc123',
            mimeType: 'text/plain',
            displayName: 'document.txt',
          },
        },
      ],
    });
    expect(request.contents).toEqual(userContents);

    const onlyNonTextRequest = newRequest();
    onlyNonTextRequest.config = {systemInstruction: 'Initial'};
    const nonTextReturned = appendInstructions(onlyNonTextRequest, {
      role: 'user',
      parts: [{inlineData: {data: 'ZmlsZV9kYXRh', mimeType: 'text/plain'}}],
    });
    expect(onlyNonTextRequest.config.systemInstruction).toBe(
      'Initial\n\n[Reference to inline binary data: inline_data_0 (type: text/plain)]',
    );
    expect(nonTextReturned).toHaveLength(1);
    expect(nonTextReturned[0].parts?.[0]?.text).toBe(
      'Referenced inline data: inline_data_0',
    );
  });

  it('logs a warning and preserves unsupported runtime primitive systemInstruction values', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    try {
      for (const unsupported of [42, 0, false, Number.NaN]) {
        warnSpy.mockClear();
        const request = newRequest();
        request.config = {};
        Reflect.set(request.config, 'systemInstruction', unsupported);

        appendInstructions(request, {
          role: 'user',
          parts: [{text: 'Ignored'}],
        });
        appendInstructions(request, ['Ignored']);

        expect(
          Object.is(
            Reflect.get(request.config, 'systemInstruction'),
            unsupported,
          ),
        ).toBe(true);
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Cannot append to systemInstruction'),
        );
      }

      warnSpy.mockClear();
      const emptyRequest = newRequest();
      emptyRequest.config = {systemInstruction: ''};
      appendInstructions(emptyRequest, ['Replacement']);
      expect(emptyRequest.config.systemInstruction).toBe('Replacement');
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe('appendTools', () => {
  const weatherTool = new FunctionTool({
    name: 'get_weather',
    description: 'Returns the weather for a city.',
    parameters: {
      type: Type.OBJECT,
      properties: {city: {type: Type.STRING}},
    },
    execute: async () => ({forecast: 'sunny'}),
  });

  it('does nothing for an empty tool list', () => {
    const request = newRequest();
    appendTools(request, []);
    expect(request.config).toBeUndefined();
    expect(request.toolsDict).toEqual({});
  });

  it('adds one functionDeclarations tool and registers the tools by name', () => {
    const request = newRequest();
    appendTools(request, [weatherTool, new DeclarationlessTool()]);

    expect(request.config?.tools).toHaveLength(1);
    const declarations = request.config?.tools?.[0];
    expect(declarations).toEqual({
      functionDeclarations: [weatherTool._getDeclaration()],
    });
    expect(Object.keys(request.toolsDict)).toEqual(['get_weather']);
    expect(request.toolsDict['get_weather']).toBe(weatherTool);
  });

  it('leaves the config unchanged when no tool has a declaration', () => {
    const request = newRequest();
    appendTools(request, [new DeclarationlessTool()]);
    expect(request.config).toBeUndefined();
    expect(request.toolsDict).toEqual({});
  });

  it.each(['__proto__', 'constructor', 'toString'])(
    'registers a tool named %s as an own property without mutating the prototype',
    (name) => {
      const request = newRequest();
      const tool = new FunctionTool({
        name,
        description: `Tool named ${name}.`,
        parameters: {
          type: Type.OBJECT,
          properties: {value: {type: Type.STRING}},
        },
        execute: async () => ({ok: true}),
      });

      appendTools(request, [tool]);

      expect(Object.getPrototypeOf(request.toolsDict)).toBe(Object.prototype);
      expect(Object.hasOwn(request.toolsDict, name)).toBe(true);
      expect(Object.keys(request.toolsDict)).toContain(name);
      expect(request.toolsDict[name]).toBe(tool);
    },
  );

  describe('tool consolidation and duplicate handling', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function createNamedFunctionTool(name: string, description: string) {
      return new FunctionTool({
        name,
        description,
        parameters: {
          type: Type.OBJECT,
          properties: {query: {type: Type.STRING}},
        },
        execute: async () => ({ok: true}),
      });
    }

    const forecastTool = createNamedFunctionTool(
      'getWeather',
      'Returns the weather for a city.',
    );

    async function createToolContext(): Promise<Context> {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'user-1',
      });
      const agent = new LlmAgent({name: 'testAgent'});
      const invocationContext = new InvocationContext({
        invocationId: 'inv-1',
        agent,
        session,
        sessionService,
        pluginManager: new PluginManager(),
      });
      return new Context({invocationContext});
    }

    it('appends declarations into an existing functionDeclarations tool entry', () => {
      const request = newRequest();
      const existingDeclaration = {
        name: 'existingTool',
        description: 'Already configured.',
      };
      request.config = {
        tools: [{functionDeclarations: [existingDeclaration]}],
      };

      appendTools(request, [forecastTool]);

      expect(request.config.tools).toHaveLength(1);
      const firstEntry = request.config.tools?.[0] as Tool | undefined;
      expect(firstEntry?.functionDeclarations).toEqual([
        existingDeclaration,
        forecastTool._getDeclaration(),
      ]);
      expect(request.toolsDict['getWeather']).toBe(forecastTool);
    });

    it('appends declarations into an existing functionDeclarations entry after googleSearch', () => {
      const request = newRequest();
      const existingDeclaration = {
        name: 'existingTool',
        description: 'Already configured.',
      };
      request.config = {
        tools: [
          {googleSearch: {}},
          {functionDeclarations: [existingDeclaration]},
        ],
      };

      appendTools(request, [forecastTool]);

      expect(request.config.tools).toHaveLength(2);
      const secondEntry = request.config.tools?.[1] as Tool | undefined;
      expect(secondEntry?.functionDeclarations).toEqual([
        existingDeclaration,
        forecastTool._getDeclaration(),
      ]);
    });

    it('adds a new functionDeclarations entry after googleSearch when none exists', () => {
      const request = newRequest();
      request.config = {tools: [{googleSearch: {}}]};

      appendTools(request, [forecastTool]);

      expect(request.config.tools).toEqual([
        {googleSearch: {}},
        {functionDeclarations: [forecastTool._getDeclaration()]},
      ]);
    });

    it('skips undefined functionDeclarations entries while reusing empty functionDeclarations arrays', () => {
      const requestWithUndefined = newRequest();
      requestWithUndefined.config = {
        tools: [{functionDeclarations: undefined}],
      };

      appendTools(requestWithUndefined, [forecastTool]);

      expect(requestWithUndefined.config.tools).toEqual([
        {functionDeclarations: undefined},
        {functionDeclarations: [forecastTool._getDeclaration()]},
      ]);

      const requestWithEmptyArray = newRequest();
      requestWithEmptyArray.config = {tools: [{functionDeclarations: []}]};

      appendTools(requestWithEmptyArray, [forecastTool]);

      expect(requestWithEmptyArray.config.tools).toEqual([
        {functionDeclarations: [forecastTool._getDeclaration()]},
      ]);
    });

    it('consolidates declarations from multiple tools into a single tool entry', () => {
      const request = newRequest();
      const firstTool = createNamedFunctionTool('firstTool', 'First tool');
      const secondTool = createNamedFunctionTool('secondTool', 'Second tool');
      const thirdTool = createNamedFunctionTool('thirdTool', 'Third tool');

      appendTools(request, [firstTool, secondTool, thirdTool]);

      expect(request.config?.tools).toHaveLength(1);
      const entry = request.config?.tools?.[0] as Tool | undefined;
      expect(entry?.functionDeclarations).toEqual([
        firstTool._getDeclaration(),
        secondTool._getDeclaration(),
        thirdTool._getDeclaration(),
      ]);
      expect(Object.keys(request.toolsDict)).toEqual([
        'firstTool',
        'secondTool',
        'thirdTool',
      ]);
    });

    it('consolidates declarations across multiple sequential appendTools calls', () => {
      const request = newRequest();
      const firstTool = createNamedFunctionTool('firstTool', 'First tool');
      const secondTool = createNamedFunctionTool('secondTool', 'Second tool');
      const thirdTool = createNamedFunctionTool('thirdTool', 'Third tool');

      appendTools(request, [firstTool]);
      appendTools(request, [secondTool, thirdTool]);

      expect(request.config?.tools).toHaveLength(1);
      const entry = request.config?.tools?.[0] as Tool | undefined;
      expect(entry?.functionDeclarations).toEqual([
        firstTool._getDeclaration(),
        secondTool._getDeclaration(),
        thirdTool._getDeclaration(),
      ]);
      expect(request.toolsDict['firstTool']).toBe(firstTool);
      expect(request.toolsDict['secondTool']).toBe(secondTool);
      expect(request.toolsDict['thirdTool']).toBe(thirdTool);
    });

    it('logs a warning, updates toolsDict, and replaces the declaration when shadowing an existing function tool', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const request = newRequest();
      const original = createNamedFunctionTool('lookupItem', 'Original');
      const replacement = createNamedFunctionTool('lookupItem', 'Replacement');

      appendTools(request, [original]);
      appendTools(request, [replacement]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Duplicate tool name 'lookupItem'"),
      );
      expect(request.toolsDict['lookupItem']).toBe(replacement);
      const entry = request.config?.tools?.[0] as Tool | undefined;
      expect(entry?.functionDeclarations).toEqual([
        replacement._getDeclaration(),
      ]);
    });

    it('deduplicates shadowed declarations in place within a single appendTools call', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const request = newRequest();
      const original = createNamedFunctionTool('lookupItem', 'Original');
      const sibling = createNamedFunctionTool('otherTool', 'Other tool');
      const replacement = createNamedFunctionTool('lookupItem', 'Replacement');

      appendTools(request, [original, sibling, replacement]);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(request.toolsDict['lookupItem']).toBe(replacement);
      const entry = request.config?.tools?.[0] as Tool | undefined;
      expect(entry?.functionDeclarations).toEqual([
        replacement._getDeclaration(),
        sibling._getDeclaration(),
      ]);
    });

    it('registers and replaces a precomputed declaration via registerToolDeclaration', () => {
      const request = newRequest();
      const original = createNamedFunctionTool('lookupItem', 'Original');
      const replacement = createNamedFunctionTool('lookupItem', 'Replacement');
      const originalDeclaration = original._getDeclaration();
      const replacementDeclaration = replacement._getDeclaration();
      expect(originalDeclaration).toBeDefined();
      expect(replacementDeclaration).toBeDefined();
      if (!originalDeclaration || !replacementDeclaration) {
        return;
      }

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      registerToolDeclaration({
        llmRequest: request,
        tool: original,
        declaration: originalDeclaration,
      });
      registerToolDeclaration({
        llmRequest: request,
        tool: replacement,
        declaration: replacementDeclaration,
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(request.toolsDict['lookupItem']).toBe(replacement);
      const entry = request.config?.tools?.[0] as Tool | undefined;
      expect(entry?.functionDeclarations).toEqual([replacementDeclaration]);
    });

    it('displaces an in-model tool without logging a warning', async () => {
      const request: LlmRequest = {
        model: 'gemini-flash-latest',
        contents: [],
        liveConnectConfig: {},
        toolsDict: {},
      };
      const toolContext = await createToolContext();
      await GOOGLE_SEARCH.processLlmRequest({toolContext, llmRequest: request});

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const localSearch = createNamedFunctionTool(
        'google_search',
        'Local search override',
      );
      appendTools(request, [localSearch]);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(request.toolsDict['google_search']).toBe(localSearch);
    });

    it('matches the structure produced by sequential BaseTool.processLlmRequest calls', async () => {
      const toolContext = await createToolContext();
      const firstTool = createNamedFunctionTool('alphaTool', 'Alpha tool');
      const secondTool = createNamedFunctionTool('betaTool', 'Beta tool');
      const thirdTool = createNamedFunctionTool('gammaTool', 'Gamma tool');

      const requestFromAppend = newRequest();
      appendTools(requestFromAppend, [firstTool, secondTool, thirdTool]);

      const requestFromProcess = newRequest();
      await firstTool.processLlmRequest({
        toolContext,
        llmRequest: requestFromProcess,
      });
      await secondTool.processLlmRequest({
        toolContext,
        llmRequest: requestFromProcess,
      });
      await thirdTool.processLlmRequest({
        toolContext,
        llmRequest: requestFromProcess,
      });

      expect(requestFromAppend.config).toEqual(requestFromProcess.config);
      expect(Object.keys(requestFromAppend.toolsDict)).toEqual(
        Object.keys(requestFromProcess.toolsDict),
      );
    });
  });
});

describe('setOutputSchema', () => {
  it('sets the response schema and the JSON MIME type', () => {
    const request = newRequest();
    const schema = {
      type: Type.OBJECT,
      properties: {answer: {type: Type.STRING}},
    };
    setOutputSchema(request, schema);
    expect(request.config?.responseSchema).toBe(schema);
    expect(request.config?.responseMimeType).toBe('application/json');
  });
});

describe('systemInstructionIncludes', () => {
  it('returns false for nullish systemInstruction values', () => {
    expect(systemInstructionIncludes(undefined, 'needle')).toBe(false);
    expect(systemInstructionIncludes(null, 'needle')).toBe(false);
  });

  it('matches string systemInstruction values', () => {
    expect(systemInstructionIncludes('first\n\nneedle here', 'needle')).toBe(
      true,
    );
    expect(systemInstructionIncludes('something else', 'needle')).toBe(false);
  });

  it('matches PartUnion arrays containing strings and Part objects', () => {
    expect(
      systemInstructionIncludes(
        ['prefix', {text: 'contains needle'}],
        'needle',
      ),
    ).toBe(true);
    expect(
      systemInstructionIncludes(
        [
          'needle in string entry',
          {inlineData: {data: 'AA==', mimeType: 'text/plain'}},
        ],
        'needle',
      ),
    ).toBe(true);
    expect(
      systemInstructionIncludes(
        [
          'prefix',
          {text: 'other'},
          {inlineData: {data: 'AA==', mimeType: 'text/plain'}},
        ],
        'needle',
      ),
    ).toBe(false);
  });

  it('matches Content objects with parts and handles omitted parts', () => {
    expect(
      systemInstructionIncludes(
        {role: 'system', parts: [{text: 'prefix'}, {text: 'with needle'}]},
        'needle',
      ),
    ).toBe(true);
    expect(
      systemInstructionIncludes(
        {role: 'system', parts: [{text: 'other'}]},
        'needle',
      ),
    ).toBe(false);
    expect(systemInstructionIncludes({role: 'system'}, 'needle')).toBe(false);
  });

  it('matches single Part objects and ignores non-text parts', () => {
    expect(
      systemInstructionIncludes({text: 'single part needle'}, 'needle'),
    ).toBe(true);
    expect(systemInstructionIncludes({text: 'other'}, 'needle')).toBe(false);
    expect(
      systemInstructionIncludes({thoughtSignature: 'needle'}, 'needle'),
    ).toBe(false);
  });
});
