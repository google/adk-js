/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createSession,
  InvocationContext,
  isVertexAiSearchTool as isVertexAiSearchToolPublic,
  PluginManager,
} from '@google/adk';
import {GenerateContentConfig} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {Context} from '../../src/agents/context.js';
import {LlmRequest} from '../../src/models/llm_request.js';
import {
  isVertexAiSearchTool,
  VertexAiSearchTool,
  VertexAiSearchToolParams,
} from '../../src/tools/vertex_ai_search_tool.js';
import {logger} from '../../src/utils/logger.js';

interface TestTool {
  retrieval?: {
    vertexAiSearch?: {
      datastore?: string;
      dataStoreSpecs?: Array<{dataStore?: string}>;
      engine?: string;
      filter?: string;
      maxResults?: number;
    };
  };
}

/** The param combinations the constructor rejects at runtime. */
interface LooseVertexAiSearchToolParams {
  dataStoreId?: string;
  searchEngineId?: string;
  dataStoreSpecs?: Array<{dataStore?: string}>;
}

/**
 * `VertexAiSearchToolParams` is a discriminated union that makes the invalid
 * combinations below unrepresentable, but the constructor still validates them
 * at runtime, so these tests deliberately pass params the type would reject.
 */
function invalidParams(
  params: LooseVertexAiSearchToolParams,
): VertexAiSearchToolParams {
  return params as unknown as VertexAiSearchToolParams;
}

function makeLlmRequest(
  model: string,
  config?: GenerateContentConfig,
): LlmRequest {
  return {model, contents: [], toolsDict: {}, liveConnectConfig: {}, config};
}

describe('VertexAiSearchTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should throw error if neither dataStoreId nor searchEngineId is specified', () => {
    expect(() => new VertexAiSearchTool(invalidParams({}))).toThrowError(
      'Either dataStoreId or searchEngineId must be specified.',
    );
  });

  it('should throw error if both dataStoreId and searchEngineId are specified', () => {
    expect(
      () =>
        new VertexAiSearchTool(
          invalidParams({
            dataStoreId: 'ds',
            searchEngineId: 'se',
          }),
        ),
    ).toThrowError('Either dataStoreId or searchEngineId must be specified.');
  });

  it('should throw error if dataStoreSpecs is specified without searchEngineId', () => {
    expect(
      () =>
        new VertexAiSearchTool(
          invalidParams({
            dataStoreId: 'ds',
            dataStoreSpecs: [{dataStore: 'ds1'}],
          }),
        ),
    ).toThrowError(
      'searchEngineId must be specified if dataStoreSpecs is specified.',
    );
  });

  it('should initialize correctly with dataStoreId', () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    expect(tool.dataStoreId).toBe('ds');
    expect(tool.searchEngineId).toBeUndefined();
    expect(tool.dataStoreSpecs).toBeUndefined();
  });

  it('should initialize correctly with searchEngineId', () => {
    const tool = new VertexAiSearchTool({searchEngineId: 'se'});
    expect(tool.searchEngineId).toBe('se');
    expect(tool.dataStoreId).toBeUndefined();
    expect(tool.dataStoreSpecs).toBeUndefined();
  });

  it('should add vertexAiSearch config to llmRequest for Gemini model', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const tool = new VertexAiSearchTool({
      dataStoreId: 'ds',
      filter: 'f',
      maxResults: 10,
    });
    const llmRequest = makeLlmRequest('gemini-2.0-flash');
    const toolContext = {} as Context;

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(llmRequest.config?.tools).toHaveLength(1);
    expect(
      (llmRequest.config?.tools?.[0] as unknown as TestTool).retrieval
        ?.vertexAiSearch,
    ).toEqual({
      datastore: 'ds',
      dataStoreSpecs: undefined,
      engine: undefined,
      filter: 'f',
      maxResults: 10,
    });
    expect(debugSpy).toHaveBeenCalledWith(
      'Adding Vertex AI Search tool config to LLM request: ' +
        'datastore=ds, engine=undefined, filter=f, maxResults=10, dataStoreSpecs=undefined',
    );
  });

  it('should add vertexAiSearch config with dataStoreSpecs for path-based Gemini model', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const dataStoreSpecs = [
      {
        dataStore:
          'projects/my-project/locations/global/collections/default_collection/dataStores/ds-1',
      },
    ];
    const tool = new VertexAiSearchTool({
      searchEngineId:
        'projects/my-project/locations/global/collections/default_collection/engines/se-1',
      dataStoreSpecs,
      filter: 'status = "ACTIVE"',
      maxResults: 5,
    });
    const llmRequest = makeLlmRequest(
      'projects/my-project/locations/us-central1/publishers/google/models/gemini-2.5-flash',
    );
    const toolContext = {} as Context;

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(tool.dataStoreSpecs).toEqual(dataStoreSpecs);
    expect(llmRequest.config?.tools).toHaveLength(1);
    expect(
      (llmRequest.config?.tools?.[0] as unknown as TestTool).retrieval
        ?.vertexAiSearch,
    ).toEqual({
      datastore: undefined,
      dataStoreSpecs,
      engine:
        'projects/my-project/locations/global/collections/default_collection/engines/se-1',
      filter: 'status = "ACTIVE"',
      maxResults: 5,
    });
    expect(debugSpy).toHaveBeenCalledWith(
      'Adding Vertex AI Search tool config to LLM request: ' +
        'datastore=undefined, engine=projects/my-project/locations/global/collections/default_collection/engines/se-1, ' +
        'filter=status = "ACTIVE", maxResults=5, dataStoreSpecs=1 spec(s): [ds-1]',
    );
  });

  it('should throw error for Gemini 1.x if other tools are present and bypass is false', async () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    const llmRequest = makeLlmRequest('gemini-1.5-pro', {
      tools: [{functionDeclarations: []}],
    });
    const toolContext = {} as Context;

    await expect(
      tool.processLlmRequest({toolContext, llmRequest}),
    ).rejects.toThrowError(
      'Vertex AI search tool cannot be used with other tools in Gemini 1.x.',
    );
  });

  it('should throw error for path-based Gemini 1.x if other tools are present and bypass is false', async () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    const llmRequest = makeLlmRequest(
      'projects/test-proj/locations/us-central1/publishers/google/models/gemini-1.5-pro-preview',
      {
        tools: [
          {
            functionDeclarations: [
              {name: 'test_function', description: 'test'},
            ],
          },
        ],
      },
    );
    const toolContext = {} as Context;

    await expect(
      tool.processLlmRequest({toolContext, llmRequest}),
    ).rejects.toThrowError(
      'Vertex AI search tool cannot be used with other tools in Gemini 1.x.',
    );
  });

  it('should append vertexAiSearch config when Gemini 2+ model already has other tools', async () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    const existingTool = {
      functionDeclarations: [{name: 'test_function', description: 'test'}],
    };
    const llmRequest = makeLlmRequest('gemini-2.5-pro', {
      tools: [existingTool],
    });
    const toolContext = {} as Context;

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(llmRequest.config?.tools).toHaveLength(2);
    expect(llmRequest.config?.tools?.[0]).toEqual(existingTool);
    expect(
      (llmRequest.config?.tools?.[1] as unknown as TestTool).retrieval
        ?.vertexAiSearch,
    ).toEqual({
      datastore: 'ds',
      dataStoreSpecs: undefined,
      engine: undefined,
      filter: undefined,
      maxResults: undefined,
    });
  });

  it('should not throw error for Gemini 1.x if other tools are present and bypass is true', async () => {
    const tool = new VertexAiSearchTool({
      dataStoreId: 'ds',
      bypassMultiToolsLimit: true,
    });
    const llmRequest = makeLlmRequest('gemini-1.5-pro', {
      tools: [{functionDeclarations: []}],
    });
    const toolContext = {} as Context;

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(llmRequest.config?.tools).toHaveLength(2);
  });

  it('should throw error for non-Gemini model', async () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    const llmRequest = makeLlmRequest('claude-3');
    const toolContext = {} as Context;

    await expect(
      tool.processLlmRequest({toolContext, llmRequest}),
    ).rejects.toThrowError(
      'Vertex AI search tool is not supported for model claude-3',
    );
  });

  it('should throw error for path-based non-Gemini model', async () => {
    const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
    const nonGeminiPath =
      'projects/test-proj/locations/us-central1/publishers/google/models/claude-3-sonnet';
    const llmRequest = makeLlmRequest(nonGeminiPath);
    const toolContext = {} as Context;

    await expect(
      tool.processLlmRequest({toolContext, llmRequest}),
    ).rejects.toThrowError(
      `Vertex AI search tool is not supported for model ${nonGeminiPath}`,
    );
  });

  describe('with env override', () => {
    const originalEnv = process.env.ADK_DISABLE_GEMINI_MODEL_ID_CHECK;

    afterEach(() => {
      if (originalEnv === undefined) {
        delete process.env.ADK_DISABLE_GEMINI_MODEL_ID_CHECK;
      } else {
        process.env.ADK_DISABLE_GEMINI_MODEL_ID_CHECK = originalEnv;
      }
    });

    it('should bypass model check if ADK_DISABLE_GEMINI_MODEL_ID_CHECK is true', async () => {
      process.env.ADK_DISABLE_GEMINI_MODEL_ID_CHECK = 'true';
      const tool = new VertexAiSearchTool({dataStoreId: 'ds'});
      const llmRequest = makeLlmRequest('claude-3');
      const toolContext = {} as Context;

      await tool.processLlmRequest({toolContext, llmRequest});

      expect(llmRequest.config?.tools).toHaveLength(1);
    });
  });

  it('preserves filter on dataStoreSpecs entries', async () => {
    const dataStoreSpecs = [
      {
        dataStore:
          'projects/my-project/locations/global/collections/default_collection/dataStores/ds-1',
        filter: 'lang = "en"',
      },
    ];
    const tool = new VertexAiSearchTool({
      searchEngineId:
        'projects/my-project/locations/global/collections/default_collection/engines/se-1',
      dataStoreSpecs,
    });
    const llmRequest = makeLlmRequest('gemini-2.5-flash');
    const toolContext = {} as Context;

    await tool.processLlmRequest({toolContext, llmRequest});

    expect(llmRequest.config?.tools?.[0]).toEqual({
      retrieval: {
        vertexAiSearch: expect.objectContaining({dataStoreSpecs}),
      },
    });
  });

  it('preserves optional custom name and description and matches isVertexAiSearchTool', () => {
    const defaultTool = new VertexAiSearchTool({dataStoreId: 'ds'});
    expect(defaultTool.name).toBe('vertex_ai_search');
    expect(defaultTool.description).toBe('vertex_ai_search');
    expect(defaultTool.customName).toBeUndefined();
    expect(defaultTool.customDescription).toBeUndefined();
    expect(isVertexAiSearchTool(defaultTool)).toBe(true);
    expect(isVertexAiSearchToolPublic(defaultTool)).toBe(true);
    expect(isVertexAiSearchTool({name: 'vertex_ai_search'})).toBe(false);

    const customTool = new VertexAiSearchTool({
      dataStoreId: 'ds',
      bypassMultiToolsLimit: true,
      name: 'productSearch',
      description: 'Searches product documentation.',
    });
    expect(customTool.name).toBe('productSearch');
    expect(customTool.description).toBe('Searches product documentation.');
    expect(customTool.customName).toBe('productSearch');
    expect(customTool.customDescription).toBe(
      'Searches product documentation.',
    );
    expect(customTool.bypassMultiToolsLimit).toBe(true);
  });

  it('logs dataStoreSpecs as undefined when dataStoreSpecs is empty', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const engineId = 'projects/p/locations/l/collections/c/engines/test-engine';
    const tool = new VertexAiSearchTool({
      searchEngineId: engineId,
      dataStoreSpecs: [],
    });
    const toolContext = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-empty-specs',
        session: createSession({id: 'sess-1', appName: 'vertexSearchApp'}),
        pluginManager: new PluginManager(),
      }),
    });

    await tool.processLlmRequest({
      toolContext,
      llmRequest: makeLlmRequest('gemini-2.5-flash'),
    });

    expect(debugSpy).toHaveBeenCalledWith(
      `Adding Vertex AI Search tool config to LLM request: datastore=undefined, engine=${engineId}, filter=undefined, maxResults=undefined, dataStoreSpecs=undefined`,
    );
  });
});
