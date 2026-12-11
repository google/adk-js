/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  APIHubToolset,
  BaseAPIHubClient,
  Context,
  createSession,
  InvocationContext,
  LlmAgent,
  logger,
  OpenAPIToolset,
  PluginManager,
  tokenToSchemeCredential,
  ToolAuthHandler,
} from '@google/adk';
import {YAMLException} from 'js-yaml';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
});

const MOCK_SPEC = `
openapi: 3.0.0
info:
  version: 1.0.0
  title: Mock API
  description: Mock API Description
servers:
  - url: https://api.example.com
paths:
  /test:
    get:
      summary: Test GET endpoint
      operationId: testGet
      responses:
        '200':
          description: Successful response
`;

const NO_TITLE_SPEC = `
openapi: 3.0.0
info:
  version: 1.0.0
paths:
  /empty_desc_test:
    delete:
      summary: Test DELETE endpoint
      operationId: emptyDescTest
      responses:
        '200':
          description: Successful response
`;

const NO_DESCRIPTION_SPEC = `
openapi: 3.0.0
info:
  version: 1.0.0
  title: Empty Description API
paths:
  /empty_desc_test:
    delete:
      summary: Test DELETE endpoint
      operationId: emptyDescTest
      responses:
        '200':
          description: Successful response
`;

const TWO_TOOLS_SPEC = `
openapi: 3.0.0
info:
  version: 1.0.0
  title: Two Tools API
paths:
  /items:
    get:
      summary: List items
      operationId: listItems
      responses:
        '200':
          description: Successful response
    post:
      summary: Create item
      operationId: createItem
      responses:
        '200':
          description: Successful response
`;

function mockClient(spec: string) {
  const getSpecContent = vi.fn(async (_path: string) => spec);
  const client: BaseAPIHubClient = {getSpecContent};
  return {client, getSpecContent};
}

function createToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'invocation-1',
      agent: new LlmAgent({name: 'test_agent'}),
      session: createSession({id: 'session-1', appName: 'test_app'}),
      pluginManager: new PluginManager(),
    }),
  });
}

describe('APIHubToolset experimental warning', () => {
  beforeEach(() => {
    vi.stubEnv('ADK_SUPPRESS_EXPERIMENTAL_FEATURE_WARNINGS', undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('logs an experimental warning once when constructed', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const {client} = mockClient(MOCK_SPEC);

    new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      lazyLoadSpec: true,
    });
    new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      lazyLoadSpec: true,
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      'Class APIHubToolset is experimental and may change in the future.',
    );
  });
});

describe('APIHubToolset', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('builds tools and fills the name and description from the spec', async () => {
    const {client, getSpecContent} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    const tools = await toolset.getTools();

    expect(getSpecContent).toHaveBeenCalledWith('test_resource');
    expect(toolset.name).toBe('mock_api');
    expect(toolset.description).toBe('Mock API Description');
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe('test_get');
  });

  it('returns an empty array when toolFilter matches no tools', async () => {
    const {client} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      toolFilter: ['missing_tool'],
    });

    expect(await toolset.getTools()).toEqual([]);
  });

  it('fetches the spec only on first use when loading lazily', async () => {
    const {client, getSpecContent} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      lazyLoadSpec: true,
    });

    expect(getSpecContent).not.toHaveBeenCalled();

    const tools = await toolset.getTools();

    expect(getSpecContent).toHaveBeenCalledTimes(1);
    expect(tools).toHaveLength(1);
    const cachedTools = await toolset.getTools();
    expect(cachedTools).toEqual(tools);
    expect(getSpecContent).toHaveBeenCalledTimes(1);
  });

  it('names the toolset unnamed when the spec has no title', async () => {
    const {client} = mockClient(NO_TITLE_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    await toolset.getTools();

    expect(toolset.name).toBe('unnamed');
  });

  it('leaves the description empty when the spec has none', async () => {
    const {client} = mockClient(NO_DESCRIPTION_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    await toolset.getTools();

    expect(toolset.name).toBe('empty_description_api');
    expect(toolset.description).toBe('');
  });

  it('keeps an explicit name and description', async () => {
    const {client} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      name: 'my_toolset',
      description: 'My description',
    });

    await toolset.getTools();

    expect(toolset.name).toBe('my_toolset');
    expect(toolset.description).toBe('My description');
  });

  it('applies the auth scheme and credential to every tool', async () => {
    const [authScheme, authCredential] = tokenToSchemeCredential(
      'apikey',
      'header',
      'X-API-Key',
      'secret-key',
    );
    const {client} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      authScheme,
      authCredential,
    });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: {get: () => 'application/json'},
      json: async () => ({}),
      text: async () => '{}',
    });
    globalThis.fetch = fetchMock;

    const [tool] = await toolset.getTools();
    await tool.runAsync({args: {}, toolContext: createToolContext()});

    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.example.com/test',
      expect.objectContaining({
        headers: expect.objectContaining({'X-API-Key': 'secret-key'}),
      }),
    );
  });

  it('returns no tools for an empty spec when loading lazily', async () => {
    const {client} = mockClient('');
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      lazyLoadSpec: true,
    });

    expect(await toolset.getTools()).toEqual([]);
  });

  it('rejects with a YAMLException for invalid YAML', async () => {
    const {client} = mockClient('{invalid yaml');
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    await expect(toolset.getTools()).rejects.toBeInstanceOf(YAMLException);
  });

  it('fetches the spec once, at construction, when loading eagerly', async () => {
    const {client, getSpecContent} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    expect(getSpecContent).toHaveBeenCalledTimes(1);

    await toolset.getTools();
    await toolset.getTools();

    expect(getSpecContent).toHaveBeenCalledTimes(1);
  });

  it('reports an eager fetch failure from getTools without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const failure = new Error('API Hub is unavailable');
      const client: BaseAPIHubClient = {
        getSpecContent: vi.fn().mockRejectedValue(failure),
      };
      const toolset = new APIHubToolset({
        apihubResourceName: 'test_resource',
        apihubClient: client,
      });

      // Give Node a chance to report the rejection before anything awaits it.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).not.toHaveBeenCalled();
      await expect(toolset.getTools()).rejects.toBe(failure);
      expect(client.getSpecContent).toHaveBeenCalledTimes(1);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('fetches again after a lazy fetch fails', async () => {
    const failure = new Error('API Hub is unavailable');
    const getSpecContent = vi
      .fn()
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: {getSpecContent},
      lazyLoadSpec: true,
    });

    await expect(toolset.getTools()).rejects.toBe(failure);
    expect(await toolset.getTools()).toHaveLength(1);
    expect(getSpecContent).toHaveBeenCalledTimes(2);
  });

  it('closes without error', async () => {
    const {client} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      lazyLoadSpec: true,
    });

    await expect(toolset.close()).resolves.toBeUndefined();
  });

  it('filters tools with a string[] toolFilter', async () => {
    const {client} = mockClient(TWO_TOOLS_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      toolFilter: ['list_items'],
    });

    const tools = await toolset.getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['list_items']);
  });

  it('filters tools with a ToolPredicate when called without a ReadonlyContext', async () => {
    const {client} = mockClient(TWO_TOOLS_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      toolFilter: (tool) => tool.name === 'create_item',
    });

    const tools = await toolset.getTools();

    expect(tools.map((tool) => tool.name)).toEqual(['create_item']);
  });

  it('filters tools with a ToolPredicate when called with a ReadonlyContext', async () => {
    const {client} = mockClient(TWO_TOOLS_SPEC);
    const context = createToolContext();
    const predicate = vi.fn(
      (tool, ctx) => ctx === context && tool.name === 'list_items',
    );
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
      toolFilter: predicate,
    });

    const tools = await toolset.getTools(context);

    expect(tools.map((tool) => tool.name)).toEqual(['list_items']);
    expect(predicate).toHaveBeenCalledTimes(2);
  });

  it('delegates close() to the underlying OpenAPIToolset when loaded', async () => {
    const closeSpy = vi.spyOn(OpenAPIToolset.prototype, 'close');
    const {client} = mockClient(MOCK_SPEC);
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    await toolset.getTools();
    await toolset.close();

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('closes without error when an eager spec fetch rejects', async () => {
    const client: BaseAPIHubClient = {
      getSpecContent: vi
        .fn()
        .mockRejectedValue(new Error('API Hub is unavailable')),
    };
    const toolset = new APIHubToolset({
      apihubResourceName: 'test_resource',
      apihubClient: client,
    });

    await expect(toolset.close()).resolves.toBeUndefined();
  });
});

describe('APIHubToolset SSRF and redirect protections', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  function specForServer(serverUrl: string): string {
    return `
openapi: 3.0.0
info:
  version: 1.0.0
  title: SSRF Spec
servers:
  - url: ${serverUrl}
paths:
  /test:
    get:
      operationId: testGet
      responses:
        '200':
          description: OK
`;
  }

  it.each([
    'http://127.0.0.1:8080',
    'http://localhost:8080',
    'http://[::1]:8080',
    'http://10.0.0.1',
    'http://169.254.169.254',
  ])('blocks %s by default before auth or fetch', async (serverUrl) => {
    const authSpy = vi.spyOn(ToolAuthHandler, 'fromToolContext');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const [authScheme, authCredential] = tokenToSchemeCredential(
      'apikey',
      'header',
      'X-API-Key',
      'secret-key',
    );
    const {client} = mockClient(specForServer(serverUrl));
    const toolset = new APIHubToolset({
      apihubResourceName: 'testResource',
      apihubClient: client,
      authScheme,
      authCredential,
    });

    const [tool] = await toolset.getTools();
    const result = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({
      error: expect.stringContaining('Tool test_get execution failed.'),
    });
    expect(authSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('blocks a hostname resolving to a non-global IP by default', async () => {
    lookupMock.mockResolvedValueOnce([{address: '10.0.0.1', family: 4}]);
    const authSpy = vi.spyOn(ToolAuthHandler, 'fromToolContext');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const {client} = mockClient(specForServer('https://internal.example.com'));
    const toolset = new APIHubToolset({
      apihubResourceName: 'testResource',
      apihubClient: client,
    });

    const [tool] = await toolset.getTools();
    const result = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({
      error: expect.stringContaining('Tool test_get execution failed.'),
    });
    expect(lookupMock).toHaveBeenCalledTimes(1);
    expect(authSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('allows loopback targets when allowPrivateNetworkAccess is true and passes redirect error', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ok: true}), {status: 200}),
      );
    const {client} = mockClient(specForServer('http://127.0.0.1:8080'));
    const toolset = new APIHubToolset({
      apihubResourceName: 'testResource',
      apihubClient: client,
      allowPrivateNetworkAccess: true,
    });

    const [tool] = await toolset.getTools();
    const result = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({ok: true});
    expect(lookupMock).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/test',
      expect.objectContaining({redirect: 'error'}),
    );
  });
});
