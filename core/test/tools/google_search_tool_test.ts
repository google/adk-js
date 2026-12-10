/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  GOOGLE_SEARCH,
  GoogleSearchTool,
  InvocationContext,
  isGoogleSearchTool,
  LlmAgent,
  LlmRequest,
  PluginManager,
} from '@google/adk';
import {Tool} from '@google/genai';
import {describe, expect, it} from 'vitest';

function makeRequest(model?: string, tools: Tool[] = []): LlmRequest {
  return {
    model,
    config: {tools},
    contents: [],
    toolsDict: {},
    liveConnectConfig: {},
  };
}

describe('GoogleSearchTool', () => {
  describe('processLlmRequest', () => {
    it('returns early when model is not set', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest(undefined);
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config?.tools).toEqual([]);
    });

    it('adds googleSearchRetrieval for Gemini 1.x model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest('gemini-1.5-pro');
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config!.tools).toEqual([{googleSearchRetrieval: {}}]);
    });

    it('adds googleSearchRetrieval for path-based Gemini 1.x model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest(
        'projects/test-proj/locations/us-central1/publishers/google/models/gemini-1.5-pro',
      );
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config!.tools).toEqual([{googleSearchRetrieval: {}}]);
    });

    it('throws when Gemini 1.x model already has other tools', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest('gemini-1.5-pro', [{functionDeclarations: []}]);
      await expect(
        tool.processLlmRequest({
          llmRequest: req,
          toolContext: {} as never,
        }),
      ).rejects.toThrow(
        'Google search tool can not be used with other tools in Gemini 1.x.',
      );
    });

    it('throws when path-based Gemini 1.x model already has other tools', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest(
        'projects/test-proj/locations/us-central1/publishers/google/models/gemini-1.5-pro-preview',
        [
          {
            functionDeclarations: [
              {name: 'test_function', description: 'test'},
            ],
          },
        ],
      );
      await expect(
        tool.processLlmRequest({
          llmRequest: req,
          toolContext: {} as never,
        }),
      ).rejects.toThrow(
        'Google search tool can not be used with other tools in Gemini 1.x.',
      );
    });

    it('adds googleSearch for Gemini 2+ model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest('gemini-2.0-flash');
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config!.tools).toEqual([{googleSearch: {}}]);
    });

    it('adds googleSearch for path-based Gemini 2+ model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest(
        'projects/test-proj/locations/us-central1/publishers/google/models/gemini-2.0-flash',
      );
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config!.tools).toEqual([{googleSearch: {}}]);
    });

    it('adds googleSearch for Gemini Live model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest('gemini-live-2.5-flash');
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config?.tools).toEqual([{googleSearch: {}}]);
    });

    it('appends googleSearch when Gemini 2+ model already has other tools', async () => {
      const tool = new GoogleSearchTool();
      const existingTool: Tool = {
        functionDeclarations: [{name: 'test_function', description: 'test'}],
      };
      const req = makeRequest('gemini-2.0-flash', [existingTool]);
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config?.tools).toEqual([existingTool, {googleSearch: {}}]);
    });

    it('throws for unsupported (non-Gemini) model', async () => {
      const tool = new GoogleSearchTool();
      const req = makeRequest('gpt-4');
      await expect(
        tool.processLlmRequest({
          llmRequest: req,
          toolContext: {} as never,
        }),
      ).rejects.toThrow('Google search tool is not supported for model gpt-4');
    });

    it('throws for path-based non-Gemini model', async () => {
      const tool = new GoogleSearchTool();
      const nonGeminiPath =
        'projects/test-proj/locations/us-central1/publishers/google/models/claude-3-sonnet';
      const req = makeRequest(nonGeminiPath);
      await expect(
        tool.processLlmRequest({
          llmRequest: req,
          toolContext: {} as never,
        }),
      ).rejects.toThrow(
        `Google search tool is not supported for model ${nonGeminiPath}`,
      );
    });

    it.each([
      'my-gemini-1.5-model',
      'custom-gemini-2.0-flash',
      'projects/test-proj/locations/us-central1/publishers/gemini/models/claude-3-sonnet',
    ])(
      'throws for model name %s containing gemini not at the start',
      async (model) => {
        const tool = new GoogleSearchTool();
        const req = makeRequest(model);
        await expect(
          tool.processLlmRequest({
            llmRequest: req,
            toolContext: {} as never,
          }),
        ).rejects.toThrow(
          `Google search tool is not supported for model ${model}`,
        );
      },
    );

    it('initializes config.tools when config is absent', async () => {
      const tool = new GoogleSearchTool();
      const req: LlmRequest = {
        model: 'gemini-2.0-flash',
        contents: [],
        toolsDict: {},
        liveConnectConfig: {},
      };
      await tool.processLlmRequest({
        llmRequest: req,
        toolContext: {} as never,
      });

      expect(req.config!.tools).toEqual([{googleSearch: {}}]);
    });
  });

  it('has a global instance GOOGLE_SEARCH', () => {
    expect(GOOGLE_SEARCH).toBeInstanceOf(GoogleSearchTool);
    expect(GOOGLE_SEARCH.bypassMultiToolsLimit).toBe(false);
    expect(isGoogleSearchTool(GOOGLE_SEARCH)).toBe(true);
    expect(isGoogleSearchTool(new GoogleSearchTool())).toBe(true);
    expect(isGoogleSearchTool({name: 'google_search'})).toBe(false);
  });

  it('allows multi-tool Gemini 1.x requests when bypassMultiToolsLimit is true', async () => {
    const tool = new GoogleSearchTool({bypassMultiToolsLimit: true});
    const req = makeRequest('gemini-1.5-pro', [
      {functionDeclarations: [{name: 'otherTool', description: 'other'}]},
    ]);
    const agent = new LlmAgent({
      name: 'googleSearchAgent',
      model: 'gemini-1.5-pro',
    });
    const toolContext = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-google-search',
        agent,
        session: createSession({id: 'sess-google-search', appName: 'test-app'}),
        pluginManager: new PluginManager(),
      }),
    });

    await tool.processLlmRequest({
      llmRequest: req,
      toolContext,
    });

    expect(tool.bypassMultiToolsLimit).toBe(true);
    expect(req.config?.tools).toHaveLength(2);
    expect(req.config?.tools?.[1]).toEqual({googleSearchRetrieval: {}});
  });
});
