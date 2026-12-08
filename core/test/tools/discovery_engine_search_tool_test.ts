/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  DiscoveryEngineSearchTool,
  InputValidationError,
  InvocationContext,
  isDiscoveryEngineSearchTool,
  isFunctionTool,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const getClientMock = vi.hoisted(() => vi.fn());
const googleAuthConstructor = vi.hoisted(() => vi.fn());

vi.mock('google-auth-library', () => ({
  GoogleAuth: vi.fn(function (options: unknown) {
    googleAuthConstructor(options);
    return {
      getClient: getClientMock,
    };
  }),
}));

function createToolContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'session-1',
    appName: 'test-app',
    userId: 'test-user',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    agent: new LlmAgent({name: 'searchAgent', model: 'gemini-flash-latest'}),
    session,
    pluginManager: new PluginManager([]),
    abortSignal,
  });
  return new Context({invocationContext, functionCallId: 'fc-1'});
}

describe('DiscoveryEngineSearchTool', () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset();
    googleAuthConstructor.mockClear();
    getClientMock.mockReset();
    getClientMock.mockResolvedValue({
      getRequestHeaders: vi
        .fn()
        .mockResolvedValue(new Headers({Authorization: 'Bearer fake-token'})),
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('initializes with dataStoreId and identifies instances via type guards', () => {
    const tool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
    });

    expect(tool.servingConfig).toBe(
      'test-data-store/servingConfigs/default_config',
    );
    expect(tool.dataStoreId).toBe('test-data-store');
    expect(tool.searchEngineId).toBeUndefined();
    expect(isDiscoveryEngineSearchTool(tool)).toBe(true);
    expect(isFunctionTool(tool)).toBe(true);
    expect(isDiscoveryEngineSearchTool({})).toBe(false);
    expect(isDiscoveryEngineSearchTool(null)).toBe(false);
  });

  it('initializes with searchEngineId', () => {
    const tool = new DiscoveryEngineSearchTool({
      searchEngineId: 'test-search-engine',
    });

    expect(tool.servingConfig).toBe(
      'test-search-engine/servingConfigs/default_config',
    );
    expect(tool.searchEngineId).toBe('test-search-engine');
    expect(tool.dataStoreId).toBeUndefined();
  });

  it('throws when neither or both resource IDs are specified or when an ID is blank', () => {
    expect(() => new DiscoveryEngineSearchTool({})).toThrow(
      'Either dataStoreId or searchEngineId must be specified.',
    );

    expect(
      () =>
        new DiscoveryEngineSearchTool({
          dataStoreId: 'test-data-store',
          searchEngineId: 'test-search-engine',
        }),
    ).toThrow('Either dataStoreId or searchEngineId must be specified.');

    expect(() => new DiscoveryEngineSearchTool({dataStoreId: ''})).toThrow(
      'Either dataStoreId or searchEngineId must be specified.',
    );

    expect(
      () => new DiscoveryEngineSearchTool({searchEngineId: '   '}),
    ).toThrow('Either dataStoreId or searchEngineId must be specified.');
  });

  it('throws when dataStoreSpecs is specified without searchEngineId', () => {
    expect(
      () =>
        new DiscoveryEngineSearchTool({
          dataStoreId: 'test-data-store',
          dataStoreSpecs: [{dataStore: 'ds-123'}],
        }),
    ).toThrow(
      'searchEngineId must be specified if dataStoreSpecs is specified.',
    );
  });

  it.each([
    'projects/test/locations/eu/collections/../dataStores/test-data-store',
    'projects/test/locations/eu/dataStores/store?q=1',
    'projects/test/locations/attacker.com#/collections/default/dataStores/ds',
    'projects/test/locations/foo_bar/collections/default/dataStores/ds',
    'projects/test/locations/-eu/collections/default/dataStores/ds',
    'projects/test/locations/eu-/collections/default/dataStores/ds',
    'projects/test/locations/attacker.com/collections/default/dataStores/ds',
  ])(
    'rejects invalid resource path or location segment %s with InputValidationError',
    (invalidId) => {
      expect(
        () => new DiscoveryEngineSearchTool({dataStoreId: invalidId}),
      ).toThrow(InputValidationError);
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid maxResults %s with RangeError',
    (invalidMaxResults) => {
      expect(
        () =>
          new DiscoveryEngineSearchTool({
            dataStoreId: 'test-data-store',
            maxResults: invalidMaxResults,
          }),
      ).toThrow(RangeError);
    },
  );

  it('executes chunk search via REST fetch with regional routing, filters, and structData.uri preference', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            {
              chunk: {
                documentMetadata: {
                  title: 'Test Title',
                  uri: 'gs://test-bucket/test-file',
                  structData: {
                    key1: 'value1',
                    uri: 'http://example.com',
                  },
                },
                content: 'Test Content',
              },
            },
            {
              chunk: {
                content: 'Content without metadata',
              },
            },
            {},
            null,
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const engineId =
      'projects/test-proj/locations/eu/collections/default_collection/engines/test-engine';
    const dataStoreSpecs = [
      {
        dataStore:
          'projects/test-proj/locations/eu/collections/default_collection/dataStores/ds-1',
        filter: 'lang: "en"',
      },
    ];
    const tool = new DiscoveryEngineSearchTool({
      searchEngineId: engineId,
      dataStoreSpecs,
      filter: 'status: "ACTIVE"',
      maxResults: 5,
    });

    const result = await tool.discoveryEngineSearch('test query');

    expect(result).toEqual({
      status: 'success',
      results: [
        {
          title: 'Test Title',
          url: 'http://example.com',
          content: 'Test Content',
        },
        {
          title: '',
          url: '',
          content: 'Content without metadata',
        },
      ],
    });

    expect(googleAuthConstructor).toHaveBeenCalledWith({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [requestUrl, requestInit] = fetchMock.mock.calls[0] ?? [];
    expect(requestUrl).toBe(
      `https://eu-discoveryengine.googleapis.com/v1beta/${engineId}/servingConfigs/default_config:search`,
    );
    expect(requestInit?.method).toBe('POST');
    expect(requestInit?.redirect).toBe('error');

    const headers = new Headers(requestInit?.headers);
    expect(headers.get('Authorization')).toBe('Bearer fake-token');
    expect(headers.get('Content-Type')).toBe('application/json');

    const parsedBody = JSON.parse(String(requestInit?.body)) as Record<
      string,
      unknown
    >;
    expect(parsedBody).toEqual({
      query: 'test query',
      contentSearchSpec: {
        searchResultMode: 'CHUNKS',
        chunkSpec: {
          numPreviousChunks: 0,
          numNextChunks: 0,
        },
      },
      dataStoreSpecs,
      filter: 'status: "ACTIVE"',
      pageSize: 5,
    });
  });

  it('targets the global Discovery Engine endpoint when location is global or omitted', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({results: []}), {status: 200}),
    );

    const globalId =
      'projects/test-proj/locations/global/collections/default_collection/dataStores/ds-global';
    const globalTool = new DiscoveryEngineSearchTool({dataStoreId: globalId});
    const emptyResult = await globalTool.discoveryEngineSearch('test query');

    expect(emptyResult).toEqual({status: 'success', results: []});
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://discoveryengine.googleapis.com/v1beta/${globalId}/servingConfigs/default_config:search`,
    );

    const bareTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
    });
    await bareTool.discoveryEngineSearch('test query');
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      'https://discoveryengine.googleapis.com/v1beta/test-data-store/servingConfigs/default_config:search',
    );
  });

  it('uses an injected searchClient when run via runAsync', async () => {
    const searchSpy = vi.fn().mockResolvedValue({
      results: [
        {
          chunk: {
            documentMetadata: {
              title: 'Injected Title',
              uri: 'https://example.org/doc',
            },
            content: 'Injected Content',
          },
        },
      ],
    });
    const tool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
      searchClient: {search: searchSpy},
    });

    const result = await tool.runAsync({
      args: {query: 'adk'},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({
      status: 'success',
      results: [
        {
          title: 'Injected Title',
          url: 'https://example.org/doc',
          content: 'Injected Content',
        },
      ],
    });
    expect(searchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        servingConfig: 'test-data-store/servingConfigs/default_config',
        query: 'adk',
        endpoint: 'https://discoveryengine.googleapis.com',
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns an error payload on HTTP and client failures', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('Permission denied', {status: 403}),
    );

    const restTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
    });
    const httpErrorResult = await restTool.discoveryEngineSearch('test query');

    expect(httpErrorResult).toEqual({
      status: 'error',
      error_message:
        'Discovery Engine search request failed with status 403: Permission denied',
    });

    const failingTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
      searchClient: {
        search: vi.fn().mockRejectedValue(new Error('API error')),
      },
    });
    const clientErrorResult =
      await failingTool.discoveryEngineSearch('test query');

    expect(clientErrorResult).toEqual({
      status: 'error',
      error_message: 'API error',
    });
  });

  it('rethrows cancellation errors when abortSignal aborts before or during search', async () => {
    const preAbortedController = new AbortController();
    const preAbortReason = new DOMException('cancelled early', 'AbortError');
    preAbortedController.abort(preAbortReason);

    const searchSpy = vi.fn();
    const tool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
      searchClient: {search: searchSpy},
    });

    await expect(
      tool.runAsync({
        args: {query: 'test'},
        toolContext: createToolContext(preAbortedController.signal),
      }),
    ).rejects.toBe(preAbortReason);
    expect(searchSpy).not.toHaveBeenCalled();

    const inFlightController = new AbortController();
    const inFlightReason = new DOMException('cancelled mid-call', 'AbortError');
    const inFlightTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
      searchClient: {
        search: vi.fn().mockImplementation(async ({abortSignal}) => {
          inFlightController.abort(inFlightReason);
          throw abortSignal?.reason;
        }),
      },
    });

    await expect(
      inFlightTool.runAsync({
        args: {query: 'test'},
        toolContext: createToolContext(inFlightController.signal),
      }),
    ).rejects.toBe(inFlightReason);
  });

  it('supports optional custom name and description overrides in metadata and declaration', () => {
    const defaultTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
    });
    expect(defaultTool.name).toBe('discovery_engine_search');
    expect(defaultTool.description).toBe(
      "Search through Vertex AI Search's discovery engine search API.",
    );

    const customTool = new DiscoveryEngineSearchTool({
      dataStoreId: 'test-data-store',
      name: 'enterpriseDocs',
      description: 'Search internal engineering docs.',
    });
    expect(customTool.name).toBe('enterpriseDocs');
    expect(customTool.description).toBe('Search internal engineering docs.');
    expect(customTool._getDeclaration()).toEqual(
      expect.objectContaining({
        name: 'enterpriseDocs',
        description: 'Search internal engineering docs.',
      }),
    );
  });
});
