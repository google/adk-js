/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendInstructions,
  BaseTool,
  FunctionTool,
  LlmRequest,
} from '@google/adk';
import {Type} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {appendTools, setOutputSchema} from '../../src/models/llm_request.js';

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
