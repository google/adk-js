/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApiParameter,
  AuthCredential,
  AuthCredentialTypes,
  Context,
  createRestApiTool,
  createRestApiToolFromJson,
  createSession,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  OpenApiSpecParser,
  OperationParser,
  PluginManager,
  type ReadonlyContext,
  RestApiTool,
  ToolAuthHandler,
  version,
} from '@google/adk';
import {Type} from '@google/genai';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import * as http from 'node:http';
import {OpenAPIV3} from 'openapi-types';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  applyCredential,
  createApiKeyScheme,
} from '../../../src/tools/openapi_tool/auth/auth_helpers.js';
import {
  applyRequiredParameterDefaults,
  prepareRequestBody,
  prepareRequestParams,
} from '../../../src/tools/openapi_tool/rest_api_tool.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

const originalFetch = globalThis.fetch;

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
});

function createParityToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'invocation-1',
      agent: new LlmAgent({name: 'test_agent'}),
      session: createSession({id: 'session-1', appName: 'test_app'}),
      pluginManager: new PluginManager(),
    }),
  });
}

describe('RestApiTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should configure credential key', () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    tool.configureCredentialKey('my-credential-key');

    expect((tool as unknown as {credentialKey: string}).credentialKey).toBe(
      'my-credential-key',
    );
  });

  it('should apply headers from provider', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const headerProvider = vi
      .fn()
      .mockReturnValue({'X-Custom-Header': 'custom-value'});
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
      undefined,
      undefined,
      {headerProvider},
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    const mockContext = {};
    await tool.runAsync({
      args: {},
      toolContext: mockContext as unknown as Context,
    });

    expect(headerProvider).toHaveBeenCalledWith(mockContext);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({'X-Custom-Header': 'custom-value'}),
      }),
    );
  });

  it('should define "__proto__" keys from headerProvider as own properties without mutating headers prototype', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const providedHeaders = JSON.parse(
      '{"__proto__":"proto-value","X-Custom":"ok"}',
    ) as Record<string, string>;
    const tool = new RestApiTool(
      'testTool',
      'description',
      endpoint,
      operation,
      undefined,
      undefined,
      {headerProvider: () => providedHeaders},
    );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('ok', {status: 200}));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Record<
      string,
      unknown
    >;
    expect(Object.getPrototypeOf(sentHeaders)).toBe(Object.prototype);
    expect(Object.hasOwn(sentHeaders, '__proto__')).toBe(true);
    expect(sentHeaders['__proto__']).toBe('proto-value');
    expect(sentHeaders['X-Custom']).toBe('ok');

    const objectProtoHeaders = JSON.parse(
      '{"__proto__":{"polluted":true}}',
    ) as Record<string, string>;
    const objectProtoTool = new RestApiTool(
      'testToolObjProto',
      'description',
      endpoint,
      operation,
      undefined,
      undefined,
      {headerProvider: () => objectProtoHeaders},
    );
    await expect(
      objectProtoTool.runAsync({
        args: {},
        toolContext: createParityToolContext(),
      }),
    ).rejects.toThrow(InputValidationError);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect('polluted' in Object.prototype).toBe(false);
  });

  it('should tolerate headerProvider returning undefined or null', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const emptyList: Record<string, string>[] = [];
    const undefinedTool = new RestApiTool(
      'undefinedHeadersTool',
      'description',
      endpoint,
      operation,
      undefined,
      undefined,
      {headerProvider: () => emptyList[0]},
    );
    const nullTool = new RestApiTool(
      'nullHeadersTool',
      'description',
      endpoint,
      operation,
      undefined,
      undefined,
      {headerProvider: () => JSON.parse('null')},
    );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('ok', {status: 200}))
      .mockResolvedValueOnce(new Response('ok', {status: 200}));

    await expect(
      undefinedTool.runAsync({
        args: {},
        toolContext: createParityToolContext(),
      }),
    ).resolves.toEqual({text: 'ok'});
    await expect(
      nullTool.runAsync({
        args: {},
        toolContext: createParityToolContext(),
      }),
    ).resolves.toEqual({text: 'ok'});

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: undefinedHeadersTool)`,
    });
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: nullHeadersTool)`,
    });
  });

  it('should stringify object body', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    // Mock operationParser to return a body parameter
    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'body', originalName: 'body', paramLocation: 'body'},
    ];

    await tool.runAsync({
      args: {body: {foo: 'bar'}},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: JSON.stringify({foo: 'bar'}),
      }),
    );
  });

  it('should replace path parameters', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/users/{id}',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'id', originalName: 'id', paramLocation: 'path'},
    ];

    await tool.runAsync({
      args: {id: '123'},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      'http://api.example.com/users/123',
      expect.anything(),
    );
  });

  it('should stringify bodyData', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'user', originalName: 'user', paramLocation: 'body'},
    ];

    await tool.runAsync({
      args: {user: {name: 'Alice'}},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: JSON.stringify({user: {name: 'Alice'}}),
      }),
    );
  });

  it('should return pending if auth is pending', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    const mockAuthHandler = {
      prepareAuthCredentials: async () => ({state: 'pending'}),
    };
    vi.spyOn(ToolAuthHandler, 'fromToolContext').mockReturnValue(
      mockAuthHandler as unknown as ToolAuthHandler,
    );

    const result = await tool.runAsync({
      args: {},
      toolContext: {} as unknown as Context,
    });

    expect(result).toEqual({
      pending: true,
      message: 'Needs your authorization to access your data.',
    });
  });

  it('should add header parameters', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'x-trace-id', originalName: 'X-Trace-Id', paramLocation: 'header'},
    ];

    await tool.runAsync({
      args: {'x-trace-id': 'trace-123'},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({'X-Trace-Id': 'trace-123'}),
      }),
    );
  });

  it('should get declaration', () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    const mockSchema = {type: 'object', properties: {}};
    (
      tool as unknown as {operationParser: {getJsonSchema: () => unknown}}
    ).operationParser.getJsonSchema = () => mockSchema;

    const declaration = (
      tool as unknown as {_getDeclaration: () => unknown}
    )._getDeclaration();

    expect(declaration).toEqual({
      name: 'test_tool',
      description: 'description',
      parameters: {
        type: Type.OBJECT,
        properties: {},
      },
    });
  });

  it('should extract query parameters from path', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test?existing=param',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'new_param', originalName: 'new_param', paramLocation: 'query'},
    ];

    await tool.runAsync({
      args: {new_param: 'value'},
      toolContext: {} as unknown as Context,
    });

    // Verify URL contains both parameters
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('http://api.example.com/test'),
      expect.anything(),
    );
    const calledUrl = vi.mocked(globalThis.fetch).mock.calls[0][0];
    expect(calledUrl).toContain('existing=param');
    expect(calledUrl).toContain('new_param=value');
  });

  it('should handle application/x-www-form-urlencoded body', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {
      responses: {},
      requestBody: {
        content: {
          'application/x-www-form-urlencoded': {
            schema: {type: 'object'},
          },
        },
      },
    };
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'foo', originalName: 'foo', paramLocation: 'body'},
      {name: 'baz', originalName: 'baz', paramLocation: 'body'},
    ];

    await tool.runAsync({
      args: {foo: 'bar', baz: 'qux'},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.any(URLSearchParams),
      }),
    );
    const calledBody = vi.mocked(globalThis.fetch).mock.calls[0][1]?.body;
    if (!(calledBody instanceof URLSearchParams)) {
      expect.fail('the request body was not a URLSearchParams');
    }
    expect(calledBody.get('foo')).toBe('bar');
    expect(calledBody.get('baz')).toBe('qux');
  });

  it('should handle multipart/form-data body', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {
      responses: {},
      requestBody: {
        content: {
          'multipart/form-data': {
            schema: {type: 'object'},
          },
        },
      },
    };
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'foo', originalName: 'foo', paramLocation: 'body'},
      {name: 'file', originalName: 'file', paramLocation: 'body'},
    ];

    await tool.runAsync({
      args: {foo: 'bar', file: 'content'},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.any(FormData),
      }),
    );
    const calledBody = vi.mocked(globalThis.fetch).mock.calls[0][1]?.body;
    if (!(calledBody instanceof FormData)) {
      expect.fail('the request body was not a FormData');
    }
    expect(calledBody.get('foo')).toBe('bar');
    expect(calledBody.get('file')).toBe('content');
  });

  it('should send every JSON body property when one is named body', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/issues',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {
      operationId: 'createIssue',
      requestBody: {
        content: {
          'application/json': {
            schema: {
              type: 'object',
              properties: {title: {type: 'string'}, body: {type: 'string'}},
            },
          },
        },
      },
      responses: {},
    };
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    await tool.runAsync({
      args: {title: 'Bug', body: 'Steps'},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: JSON.stringify({title: 'Bug', body: 'Steps'}),
      }),
    );
  });

  it('should handle fetch error', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    // Propagates, matching the reference: `requests.request()` sits outside
    // the try (`rest_api_tool.py:465`).
    await expect(
      tool.runAsync({args: {}, toolContext: {} as unknown as Context}),
    ).rejects.toThrow('Network error');
  });

  it('should apply auth credentials to fetch request', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const authScheme: OpenAPIV3.SecuritySchemeObject = {
      type: 'apiKey',
      name: 'X-API-Key',
      in: 'header',
    };
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
      authScheme,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    const mockAuthHandler = {
      prepareAuthCredentials: async () => ({
        state: 'done',
        authCredential: {apiKey: 'secret_key'},
      }),
    };
    vi.spyOn(ToolAuthHandler, 'fromToolContext').mockReturnValue(
      mockAuthHandler as unknown as ToolAuthHandler,
    );

    await tool.runAsync({
      args: {},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({'X-API-Key': 'secret_key'}),
      }),
    );
  });

  it('should send no request for a basic auth credential', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const authScheme: OpenAPIV3.SecuritySchemeObject = {
      type: 'http',
      scheme: 'basic',
    };
    const authCredential: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'basic',
        credentials: {username: 'user', password: 'password'},
      },
    };
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
      authScheme,
      authCredential,
    );

    globalThis.fetch = vi.fn();

    await expect(
      tool.runAsync({
        args: {},
        toolContext: new Context({
          invocationContext: new InvocationContext({
            invocationId: 'invocation-1',
            agent: new LlmAgent({name: 'test_agent'}),
            session: createSession({id: 'session-1', appName: 'test_app'}),
            pluginManager: new PluginManager(),
          }),
        }),
      }),
    ).rejects.toThrow('Basic Authentication is not supported.');
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('applies the credential with the scheme the auth result carries', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
      {type: 'apiKey', name: 'X-Stale-Key', in: 'header'},
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    // The handler deep-copies the scheme, so the copy on the result is what it
    // prepared the credential against. Here the two disagree, which pins that
    // the result wins.
    const mockAuthHandler = {
      prepareAuthCredentials: async () => ({
        state: 'done',
        authScheme: {type: 'apiKey', name: 'X-Prepared-Key', in: 'header'},
        authCredential: {apiKey: 'secret_key'},
      }),
    };
    vi.spyOn(ToolAuthHandler, 'fromToolContext').mockReturnValue(
      mockAuthHandler as unknown as ToolAuthHandler,
    );

    await tool.runAsync({args: {}, toolContext: {} as unknown as Context});

    const init = vi.mocked(globalThis.fetch).mock.calls[0][1];
    expect(init?.headers).toEqual(
      expect.objectContaining({'X-Prepared-Key': 'secret_key'}),
    );
    expect(init?.headers).not.toHaveProperty('X-Stale-Key');
  });

  it('should fallback to JSON if no requestBody in spec', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    (
      tool as unknown as {operationParser: {getParameters: () => unknown[]}}
    ).operationParser.getParameters = () => [
      {name: 'body', originalName: 'body', paramLocation: 'body'},
    ];

    await tool.runAsync({
      args: {body: {foo: 'bar'}},
      toolContext: {} as unknown as Context,
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({'Content-Type': 'application/json'}),
        body: JSON.stringify({foo: 'bar'}),
      }),
    );
  });

  it('should return JSON response if content-type is application/json', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    const jsonResponse = {result: 'success'};
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {
        get: (name: string) =>
          name === 'content-type' ? 'application/json' : null,
      },
      text: async () => JSON.stringify(jsonResponse),
      json: async () => jsonResponse,
    });

    const result = await tool.runAsync({
      args: {},
      toolContext: {} as unknown as Context,
    });

    expect(result).toEqual(jsonResponse);
  });

  it('should configure auth scheme and credential via setters', async () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'GET',
    };
    const operation: OpenAPIV3.OperationObject = {responses: {}};
    const tool = new RestApiTool(
      'test_tool',
      'description',
      endpoint,
      operation,
    );

    const authScheme = {
      type: 'apiKey',
      name: 'X-API-Key',
      in: 'header',
    } as unknown as OpenAPIV3.SecuritySchemeObject;
    const authCredential = {apiKey: 'test-key'} as unknown as AuthCredential;

    tool.configureAuthScheme(authScheme);
    tool.configureAuthCredential(authCredential);

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    const mockAuthHandler = {
      prepareAuthCredentials: async () => ({
        state: 'done',
        authCredential,
      }),
    };
    const spy = vi
      .spyOn(ToolAuthHandler, 'fromToolContext')
      .mockReturnValue(mockAuthHandler as unknown as ToolAuthHandler);

    await tool.runAsync({
      args: {},
      toolContext: {} as unknown as Context,
    });

    expect(spy).toHaveBeenCalledWith(
      expect.anything(),
      authScheme,
      authCredential,
      expect.anything(),
    );
  });
});

describe('RestApiTool Utilities', () => {
  describe('createRestApiTool', () => {
    it('should successfully create a RestApiTool instance', () => {
      const endpoint = {
        baseUrl: 'http://api.example.com',
        path: '/test',
        method: 'GET',
      };
      const operation: OpenAPIV3.OperationObject = {responses: {}};
      const parsed = {
        name: 'test_tool',
        description: 'description',
        endpoint,
        operation,
      };

      const tool = createRestApiTool(parsed);
      expect(tool).toBeInstanceOf(RestApiTool);
      expect(tool.name).toBe('test_tool');
      expect(tool.description).toBe('description');
    });

    it('should give the tool the credential on the parsed operation', async () => {
      const authCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'parsed-operation-key',
      };
      const tool = createRestApiTool({
        name: 'credentialed_tool',
        description: 'description',
        endpoint: {
          baseUrl: 'http://api.example.com',
          path: '/test',
          method: 'GET',
        },
        operation: {responses: {}},
        authScheme: createApiKeyScheme('X-API-Key', 'header'),
        authCredential,
      });

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        headers: {get: () => 'text/plain'},
        text: async () => 'ok',
      });
      const spy = vi.spyOn(ToolAuthHandler, 'fromToolContext').mockReturnValue({
        prepareAuthCredentials: async () => ({state: 'done', authCredential}),
      } as unknown as ToolAuthHandler);

      await tool.runAsync({args: {}, toolContext: {} as unknown as Context});

      expect(spy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        authCredential,
        expect.anything(),
      );
    });
  });

  describe('prepareRequestParams', () => {
    it('should map query, path, and header parameters correctly', () => {
      const endpoint = {
        baseUrl: 'http://api.example.com',
        path: '/users/{userId}/posts',
        method: 'GET',
      };
      const parameters = [
        {
          name: 'user_id',
          originalName: 'userId',
          paramLocation: 'path',
          paramSchema: {},
          required: true,
        },
        {
          name: 'q',
          originalName: 'q',
          paramLocation: 'query',
          paramSchema: {},
          required: false,
        },
        {
          name: 'x_trace_id',
          originalName: 'X-Trace-Id',
          paramLocation: 'header',
          paramSchema: {},
          required: false,
        },
      ];
      const args = {
        user_id: '123',
        q: 'search query',
        x_trace_id: 'trace-456',
      };

      const result = prepareRequestParams(endpoint, parameters, args);

      expect(result.url).toBe(
        'http://api.example.com/users/123/posts?q=search+query',
      );
      expect(result.headers).toEqual({
        'X-Trace-Id': 'trace-456',
      });
    });

    it('should ignore arguments that are not in parameters spec', () => {
      const endpoint = {
        baseUrl: 'http://api.example.com',
        path: '/users/{userId}/posts',
        method: 'GET',
      };
      const parameters = [
        {
          name: 'user_id',
          originalName: 'userId',
          paramLocation: 'path',
          paramSchema: {},
          required: true,
        },
      ];
      const args = {
        user_id: '123',
        extra_arg: 'should be ignored',
      };

      const result = prepareRequestParams(endpoint, parameters, args);

      expect(result.url).toBe('http://api.example.com/users/123/posts');
      expect(result.headers).toEqual({});
    });

    describe('path parameter encoding', () => {
      const usersEndpoint = {
        baseUrl: 'http://api.example.com',
        path: '/v1/users/{user_id}',
        method: 'GET',
      };
      const userIdParameters: ApiParameter[] = [
        {
          name: 'user_id',
          originalName: 'user_id',
          paramLocation: 'path',
          paramSchema: {},
          required: true,
        },
      ];

      it('should percent-encode path traversal sequences in path parameter values', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: '../../admin/export',
        });

        expect(result.url).toBe(
          'http://api.example.com/v1/users/..%2F..%2Fadmin%2Fexport',
        );
        expect(new URL(result.url).pathname).toBe(
          '/v1/users/..%2F..%2Fadmin%2Fexport',
        );
      });

      it('should not let a path parameter value smuggle query parameters', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: 'x?role=admin&debug=true',
        });

        expect(result.url).toBe(
          'http://api.example.com/v1/users/x%3Frole%3Dadmin%26debug%3Dtrue',
        );
        expect(new URL(result.url).searchParams.get('role')).toBeNull();
        expect([...new URL(result.url).searchParams.keys()]).toEqual([]);
      });

      it('should not attach the credential to a traversed path', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: '../../admin/export',
        });

        const withKey = applyCredential(
          result.url,
          {},
          {authType: AuthCredentialTypes.API_KEY, apiKey: 'test-api-key'},
          createApiKeyScheme('key', 'query'),
        );

        expect(new URL(withKey).pathname).toBe(
          '/v1/users/..%2F..%2Fadmin%2Fexport',
        );
        expect(new URL(withKey).searchParams.get('key')).toBe('test-api-key');
      });

      it('should merge declared query parameters with an encoded path value', () => {
        const parameters: ApiParameter[] = [
          ...userIdParameters,
          {
            name: 'q',
            originalName: 'q',
            paramLocation: 'query',
            paramSchema: {},
            required: false,
          },
        ];

        const result = prepareRequestParams(usersEndpoint, parameters, {
          user_id: 'a/b',
          q: 'search term',
        });

        expect(result.url).toBe(
          'http://api.example.com/v1/users/a%2Fb?q=search+term',
        );
        expect(new URL(result.url).searchParams.get('q')).toBe('search term');
      });

      it('should reject a path parameter value that is a relative path segment', () => {
        expect(() =>
          prepareRequestParams(usersEndpoint, userIdParameters, {
            user_id: '..',
          }),
        ).toThrow(/relative path segments/);
      });

      it('should reject a single-dot path parameter value', () => {
        expect(() =>
          prepareRequestParams(usersEndpoint, userIdParameters, {
            user_id: '.',
          }),
        ).toThrow(
          "Invalid value for path parameter 'user_id': relative path " +
            "segments ('.' and '..') are not allowed.",
        );
      });

      it('should not substitute a path parameter into the base URL host', () => {
        const endpoint = {
          baseUrl: 'https://{region}.api.example.com',
          path: '/v1/data',
          method: 'GET',
        };
        const parameters: ApiParameter[] = [
          {
            name: 'region',
            originalName: 'region',
            paramLocation: 'path',
            paramSchema: {},
            required: true,
          },
        ];

        const result = prepareRequestParams(endpoint, parameters, {
          region: 'evil.attacker.com/',
        });

        expect(result.url).toBe('https://{region}.api.example.com/v1/data');
        expect(result.url).not.toContain('evil.attacker.com');
      });

      it('should keep a path parameter off a parsed spec\u2019s resolved host', () => {
        const spec: OpenAPIV3.Document = {
          openapi: '3.0.0',
          info: {title: 'Server API', version: '1.0.0'},
          servers: [
            {
              url: 'https://{region}.api.example.com',
              variables: {region: {default: 'us-central1'}},
            },
          ],
          paths: {
            '/v1/data': {
              get: {
                operationId: 'getData',
                parameters: [
                  {
                    name: 'region',
                    in: 'path',
                    required: true,
                    schema: {type: 'string'},
                  },
                ],
                responses: {},
              },
            },
          },
        };
        const parsed = new OpenApiSpecParser().parse(spec);

        const result = prepareRequestParams(
          parsed[0].endpoint,
          parsed[0].parameters,
          {region: 'evil.attacker.com/'},
        );

        expect(new URL(result.url).host).toBe('us-central1.api.example.com');
        expect(result.url).toBe('https://us-central1.api.example.com/v1/data');
      });

      it('should encode reserved characters in path parameter values', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: 'a b#c&d=e',
        });

        expect(result.url).toBe(
          'http://api.example.com/v1/users/a%20b%23c%26d%3De',
        );
      });

      it('should not expand dollar patterns from a path parameter value', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: 'a$&b',
        });

        expect(result.url).toBe('http://api.example.com/v1/users/a%24%26b');
      });

      it('should encode a space in a path parameter value', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: 'John Doe',
        });

        expect(result.url).toBe('http://api.example.com/v1/users/John%20Doe');
      });

      it('should encode non-ASCII characters in a path parameter value', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: 'café',
        });

        expect(result.url).toBe('http://api.example.com/v1/users/caf%C3%A9');
      });

      it('should round-trip a value made of reserved characters', () => {
        const value = "a/b?c#d&e=f%g$&h'i";

        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: value,
        });

        expect(result.url).toBe(
          'http://api.example.com/v1/users/' +
            "a%2Fb%3Fc%23d%26e%3Df%25g%24%26h'i",
        );
        const segment = new URL(result.url).pathname.split('/').pop();
        if (segment === undefined) expect.fail('the URL had no path segment');
        expect(decodeURIComponent(segment)).toBe(value);
      });

      it('should stringify non-string path parameter values', () => {
        expect(
          prepareRequestParams(usersEndpoint, userIdParameters, {user_id: 123})
            .url,
        ).toBe('http://api.example.com/v1/users/123');
        expect(
          prepareRequestParams(usersEndpoint, userIdParameters, {user_id: true})
            .url,
        ).toBe('http://api.example.com/v1/users/true');
      });

      it('should substitute every occurrence of a repeated path placeholder', () => {
        const endpoint = {
          baseUrl: 'http://api.example.com',
          path: '/a/{id}/b/{id}',
          method: 'GET',
        };
        const parameters: ApiParameter[] = [
          {
            name: 'id',
            originalName: 'id',
            paramLocation: 'path',
            paramSchema: {},
            required: true,
          },
        ];

        const result = prepareRequestParams(endpoint, parameters, {id: '7'});

        expect(result.url).toBe('http://api.example.com/a/7/b/7');
      });

      it('should leave a path placeholder literal when no argument is supplied', () => {
        const endpoint = {
          baseUrl: 'http://api.example.com',
          path: '/users/{userId}',
          method: 'GET',
        };

        const result = prepareRequestParams(endpoint, userIdParameters, {});

        expect(result.url).toBe('http://api.example.com/users/{userId}');
      });

      it('should not resolve a placeholder from Object.prototype', () => {
        const endpoint = {
          baseUrl: 'http://api.example.com',
          path: '/v1/{constructor}',
          method: 'GET',
        };

        const result = prepareRequestParams(endpoint, userIdParameters, {});

        expect(result.url).toBe('http://api.example.com/v1/{constructor}');
      });

      it('should percent-encode a percent sign in a path parameter value', () => {
        const result = prepareRequestParams(usersEndpoint, userIdParameters, {
          user_id: '%2e%2e',
        });

        expect(result.url).toBe('http://api.example.com/v1/users/%252e%252e');
        expect(new URL(result.url).pathname).toBe('/v1/users/%252e%252e');
      });
    });

    it('should store "__proto__" parameter names as own properties without prototype mutation', () => {
      const protoEndpoint = {
        baseUrl: 'https://api.example.com',
        path: '/items/{__proto__}',
        method: 'POST',
      };
      const parameters: ApiParameter[] = [
        {
          name: 'pathProto',
          originalName: '__proto__',
          paramLocation: 'path',
          paramSchema: {type: 'string'},
          required: true,
        },
        {
          name: 'headerProto',
          originalName: '__proto__',
          paramLocation: 'header',
          paramSchema: {type: 'string'},
          required: false,
        },
        {
          name: 'cookieProto',
          originalName: '__proto__',
          paramLocation: 'cookie',
          paramSchema: {type: 'string'},
          required: false,
        },
        {
          name: 'bodyProto',
          originalName: '__proto__',
          paramLocation: 'body',
          paramSchema: {type: 'object'},
          required: false,
        },
      ];

      const prepared = prepareRequestParams(protoEndpoint, parameters, {
        pathProto: 'item-1',
        headerProto: 'header-value',
        cookieProto: 'cookie-value',
        bodyProto: {admin: true},
      });

      expect(prepared.url).toBe('https://api.example.com/items/item-1');

      expect(Object.getPrototypeOf(prepared.headers)).toBe(Object.prototype);
      expect(Object.hasOwn(prepared.headers, '__proto__')).toBe(true);
      expect(prepared.headers['__proto__']).toBe('header-value');

      expect(Object.getPrototypeOf(prepared.cookies)).toBe(Object.prototype);
      expect(Object.hasOwn(prepared.cookies, '__proto__')).toBe(true);
      expect(prepared.cookies['__proto__']).toBe('cookie-value');

      expect(Object.getPrototypeOf(prepared.bodyData)).toBe(Object.prototype);
      expect(Object.hasOwn(prepared.bodyData, '__proto__')).toBe(true);
      expect('admin' in prepared.bodyData).toBe(false);
      expect(prepared.bodyData['__proto__']).toEqual({admin: true});

      const serializedBody = prepareRequestBody(
        {content: {'application/json': {schema: {type: 'object'}}}},
        prepared.body,
        prepared.bodyData,
        prepared.headers,
      );
      expect(serializedBody).toBe('{"__proto__":{"admin":true}}');
    });
  });

  describe('query parameter serialization', () => {
    const itemsEndpoint = {
      baseUrl: 'https://example.com',
      path: '/items',
      method: 'GET',
    };
    const queryParam = (name: string, paramSchema: object) => ({
      name,
      originalName: name,
      paramLocation: 'query',
      paramSchema,
      required: false,
    });
    const parameters = [
      queryParam('id', {type: 'array', items: {type: 'integer'}}),
      queryParam('filter', {type: 'object'}),
      queryParam('tag', {type: 'array', items: {type: 'string'}}),
    ];
    const queryOf = (args: Record<string, unknown>) =>
      new URL(prepareRequestParams(itemsEndpoint, parameters, args).url)
        .searchParams;

    it('repeats the key once per array element (form, explode: true)', () => {
      const result = prepareRequestParams(itemsEndpoint, parameters, {
        id: [1, 2, 3],
      });

      expect(result.url).toBe('https://example.com/items?id=1&id=2&id=3');
    });

    it('keeps array elements that contain reserved characters intact', () => {
      const query = queryOf({tag: ['a,b', 'c&d', 'e f']});

      expect(query.getAll('tag')).toEqual(['a,b', 'c&d', 'e f']);
    });

    it('sends falsy array elements but skips null and undefined ones', () => {
      const query = queryOf({id: [0, null, undefined, 2]});

      expect(query.getAll('id')).toEqual(['0', '2']);
    });

    it('sends nothing for an empty array', () => {
      const result = prepareRequestParams(itemsEndpoint, parameters, {id: []});

      expect(result.url).toBe('https://example.com/items');
    });

    it('JSON-encodes an object instead of "[object Object]"', () => {
      const query = queryOf({filter: {a: 1, b: ['x']}});

      expect(query.getAll('filter')).toEqual(['{"a":1,"b":["x"]}']);
    });

    it('JSON-encodes object elements of an array', () => {
      const query = queryOf({filter: [{a: 1}, {a: 2}]});

      expect(query.getAll('filter')).toEqual(['{"a":1}', '{"a":2}']);
    });

    it('still sends scalar values as before', () => {
      const result = prepareRequestParams(itemsEndpoint, parameters, {
        id: 7,
        tag: 'x',
      });

      expect(result.url).toBe('https://example.com/items?id=7&tag=x');
    });

    it('merges array parameters with query parameters from the path', () => {
      const result = prepareRequestParams(
        {...itemsEndpoint, path: '/items?v=2'},
        parameters,
        {id: [1, 2]},
      );

      expect(result.url).toBe('https://example.com/items?id=1&id=2&v=2');
    });
  });

  describe('path, header, and cookie parameter serialization', () => {
    const itemFilterEndpoint = {
      baseUrl: 'https://example.com',
      path: '/items/{item_filter}',
      method: 'GET',
    };
    const param = (name: string, paramLocation: string): ApiParameter => ({
      name,
      originalName: name,
      paramLocation,
      paramSchema: {},
      required: false,
    });
    const parameters: ApiParameter[] = [
      param('item_filter', 'path'),
      param('X-Page-Size', 'header'),
      param('page_size', 'cookie'),
    ];

    it.each([
      [50, '50', '50'],
      [1.5, '1.5', '1.5'],
      [true, 'true', 'true'],
      [false, 'false', 'false'],
      [['a', 'b', 3], 'a,b,3', 'a%2Cb%2C3'],
      [[true, false], 'true,false', 'true%2Cfalse'],
      [[1, null, undefined, true], '1,true', '1%2Ctrue'],
      [
        {a: 1, b: null, d: undefined, c: true},
        'a,1,c,true',
        'a%2C1%2Cc%2Ctrue',
      ],
      ['already-a-string', 'already-a-string', 'already-a-string'],
    ])(
      'serializes %j using OpenAPI simple style across path, header, and cookie',
      (value, expected, expectedPath) => {
        const result = prepareRequestParams(itemFilterEndpoint, parameters, {
          item_filter: value,
          'X-Page-Size': value,
          page_size: value,
        });

        expect(result.url).toBe(`https://example.com/items/${expectedPath}`);
        expect(result.headers['X-Page-Size']).toBe(expected);
        expect(result.cookies['page_size']).toBe(expected);
      },
    );

    it('omits null and undefined header, cookie, and path values', () => {
      const resultForNull = prepareRequestParams(
        itemFilterEndpoint,
        parameters,
        {
          item_filter: null,
          'X-Page-Size': null,
          page_size: null,
        },
      );

      expect(resultForNull.url).toBe('https://example.com/items/{item_filter}');
      expect(resultForNull.headers).toEqual({});
      expect(resultForNull.cookies).toEqual({});

      const resultForUndefined = prepareRequestParams(
        itemFilterEndpoint,
        parameters,
        {
          item_filter: undefined,
          'X-Page-Size': undefined,
          page_size: undefined,
        },
      );

      expect(resultForUndefined.url).toBe(
        'https://example.com/items/{item_filter}',
      );
      expect(resultForUndefined.headers).toEqual({});
      expect(resultForUndefined.cookies).toEqual({});
    });

    it('still rejects dot-segment path parameters after array serialization', () => {
      expect(() =>
        prepareRequestParams(itemFilterEndpoint, parameters, {
          item_filter: ['..', null],
        }),
      ).toThrow(/relative path segments/);
    });
  });

  describe('prepareRequestBody', () => {
    it('should format JSON body correctly', () => {
      const requestBody: OpenAPIV3.RequestBodyObject = {
        content: {
          'application/json': {
            schema: {type: 'object'},
          },
        },
      };
      const body = {foo: 'bar'};
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBe(JSON.stringify(body));
      expect(headers).toEqual({
        'Content-Type': 'application/json',
      });
    });

    it('should fallback to JSON if no requestBody in spec', () => {
      const body = {foo: 'bar'};
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(undefined, body, bodyData, headers);

      expect(result).toBe(JSON.stringify(body));
      expect(headers).toEqual({
        'Content-Type': 'application/json',
      });
    });

    it('should fallback to JSON and return string as is if finalData is string', () => {
      const body = 'plain text body';
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(undefined, body, bodyData, headers);

      expect(result).toBe(body);
      expect(headers).toEqual({
        'Content-Type': 'application/json',
      });
    });

    it('should handle unsupported mime type by returning undefined', () => {
      const requestBody: OpenAPIV3.RequestBodyObject = {
        content: {
          'image/png': {
            schema: {type: 'string', format: 'binary'},
          },
        },
      };
      const body = 'fake-binary-data';
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBeUndefined();
      expect(headers).toEqual({});
    });

    it('should handle application/json with string body correctly', () => {
      const requestBody: OpenAPIV3.RequestBodyObject = {
        content: {
          'application/json': {
            schema: {type: 'string'},
          },
        },
      };
      const body = 'string body';
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBe(body);
      expect(headers).toEqual({
        'Content-Type': 'application/json',
      });
    });

    it('should handle text/plain body correctly', () => {
      const requestBody: OpenAPIV3.RequestBodyObject = {
        content: {
          'text/plain': {
            schema: {type: 'string'},
          },
        },
      };
      const body = 'plain text';
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBe('plain text');
      expect(headers).toEqual({
        'Content-Type': 'text/plain',
      });
    });

    it('should fallback to JSON if requestBody has no content', () => {
      // An unresolved $ref is how a defined-but-contentless request body
      // actually reaches prepareRequestBody.
      const requestBody: OpenAPIV3.ReferenceObject = {
        $ref: '#/components/requestBodies/Pet',
      };
      const body = {foo: 'bar'};
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBe(JSON.stringify(body));
      expect(headers).toEqual({
        'Content-Type': 'application/json',
      });
    });

    it('should return undefined when content declares no mime types', () => {
      const requestBody: OpenAPIV3.RequestBodyObject = {content: {}};
      const body = {foo: 'bar'};
      const bodyData = {};
      const headers = {};

      const result = prepareRequestBody(requestBody, body, bodyData, headers);

      expect(result).toBeUndefined();
      expect(headers).toEqual({});
    });

    it('should ignore an inherited content property on requestBody', () => {
      const inheritedRequestBody = Object.create({
        content: {'text/plain': {schema: {type: 'string'}}},
      }) as OpenAPIV3.RequestBodyObject;
      const headers: Record<string, string> = {};

      const body = prepareRequestBody(
        inheritedRequestBody,
        undefined,
        {name: 'alpha'},
        headers,
      );

      expect(headers['Content-Type']).toBe('application/json');
      expect(body).toBe(JSON.stringify({name: 'alpha'}));
    });

    describe('form bodies', () => {
      const urlencoded: OpenAPIV3.RequestBodyObject = {
        content: {
          'application/x-www-form-urlencoded': {schema: {type: 'object'}},
        },
      };
      const multipart: OpenAPIV3.RequestBodyObject = {
        content: {'multipart/form-data': {schema: {type: 'object'}}},
      };

      const entriesOf = (form: FormData): Array<[string, string]> => {
        const entries: Array<[string, string]> = [];
        form.forEach((value, key) => entries.push([key, String(value)]));
        return entries;
      };

      it('should send an array as repeated keys in a urlencoded body', () => {
        const result = prepareRequestBody(
          urlencoded,
          undefined,
          {tags: ['a', 'b'], n: 5},
          {},
        ) as URLSearchParams;

        expect(result.toString()).toBe('tags=a&tags=b&n=5');
        expect(result.getAll('tags')).toEqual(['a', 'b']);
      });

      it('should JSON-encode an object in a urlencoded body', () => {
        const result = prepareRequestBody(
          urlencoded,
          undefined,
          {filter: {k: 1}},
          {},
        ) as URLSearchParams;

        expect(result.toString()).toBe('filter=%7B%22k%22%3A1%7D');
        expect(result.get('filter')).toBe('{"k":1}');
      });

      it('should JSON-encode an object element of an array in a urlencoded body', () => {
        const result = prepareRequestBody(
          urlencoded,
          undefined,
          {items: [{id: 1}, 'x']},
          {},
        ) as URLSearchParams;

        expect(result.getAll('items')).toEqual(['{"id":1}', 'x']);
      });

      it('should skip null and undefined fields and elements in a urlencoded body', () => {
        const result = prepareRequestBody(
          urlencoded,
          undefined,
          {a: null, b: undefined, c: [1, null, undefined, 2], d: []},
          {},
        ) as URLSearchParams;

        expect(result.toString()).toBe('c=1&c=2');
      });

      it('should keep scalar fields as strings in a urlencoded body', () => {
        const result = prepareRequestBody(
          urlencoded,
          undefined,
          {s: 'a b', n: 0, flag: false},
          {},
        ) as URLSearchParams;

        expect(result.toString()).toBe('s=a+b&n=0&flag=false');
      });

      it('should still parse a string body as a urlencoded query string', () => {
        const result = prepareRequestBody(
          urlencoded,
          'a=1&a=2',
          {},
          {},
        ) as URLSearchParams;

        expect(result.getAll('a')).toEqual(['1', '2']);
      });

      it('should send an array as repeated keys in a multipart body', () => {
        const result = prepareRequestBody(
          multipart,
          undefined,
          {tags: ['a', 'b'], n: 5},
          {},
        ) as FormData;

        expect(entriesOf(result)).toEqual([
          ['tags', 'a'],
          ['tags', 'b'],
          ['n', '5'],
        ]);
      });

      it('should JSON-encode an object in a multipart body', () => {
        const result = prepareRequestBody(
          multipart,
          undefined,
          {filter: {k: 1}, items: [{id: 1}]},
          {},
        ) as FormData;

        expect(entriesOf(result)).toEqual([
          ['filter', '{"k":1}'],
          ['items', '{"id":1}'],
        ]);
      });

      it('should skip null and undefined fields and elements in a multipart body', () => {
        const result = prepareRequestBody(
          multipart,
          undefined,
          {a: null, b: undefined, c: [1, null, 2], d: []},
          {},
        ) as FormData;

        expect(entriesOf(result)).toEqual([
          ['c', '1'],
          ['c', '2'],
        ]);
      });
    });
  });

  describe('schema-less request body', () => {
    it('should send the body parsed from a media type without a schema', () => {
      const operation: OpenAPIV3.OperationObject = {
        operationId: 'testOp',
        requestBody: {
          description: 'Arbitrary JSON payload.',
          content: {'application/json': {}},
        },
        responses: {},
      };
      const endpoint = {
        baseUrl: 'http://api.example.com',
        path: '/payloads',
        method: 'POST',
      };
      const parameters = new OperationParser(operation).getParameters();

      const prepared = prepareRequestParams(endpoint, parameters, {
        body: {any: 'payload'},
      });
      const result = prepareRequestBody(
        operation.requestBody,
        prepared.body,
        prepared.bodyData,
        prepared.headers,
      );

      expect(result).toBe(JSON.stringify({any: 'payload'}));
      expect(prepared.headers).toEqual({
        'Content-Type': 'application/json',
      });
    });
  });

  describe('body property named like a whole body parameter', () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/issues',
      method: 'POST',
    };

    function sendBody(
      requestBody: OpenAPIV3.RequestBodyObject,
      args: Record<string, unknown>,
      options?: {unconstrainedObjectBodyAsParameter?: boolean},
    ): unknown {
      const operation: OpenAPIV3.OperationObject = {
        operationId: 'testOp',
        requestBody,
        responses: {},
      };
      const parameters = new OperationParser(
        operation,
        options,
      ).getParameters();
      const prepared = prepareRequestParams(
        endpoint,
        parameters,
        args,
        undefined,
        requestBody,
      );
      return prepareRequestBody(
        requestBody,
        prepared.body,
        prepared.bodyData,
        prepared.headers,
      );
    }

    it.each(['body', 'array', ''])(
      'should keep every property when one is named %j',
      (propName) => {
        const result = sendBody(
          {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    title: {type: 'string'},
                    [propName]: {type: 'string'},
                  },
                },
              },
            },
          },
          {title: 'Bug', [propName]: 'Steps'},
        );

        expect(result).toBe(
          JSON.stringify({title: 'Bug', [propName]: 'Steps'}),
        );
      },
    );

    it.each<[string, OpenAPIV3.SchemaObject, unknown]>([
      ['array', {type: 'array', items: {type: 'string'}}, ['a', 'b']],
      ['string', {type: 'string'}, 'raw'],
      ['unconstrained object', {type: 'object'}, {any: 'payload'}],
    ])('should still send a whole %s body', (_, schema, value) => {
      const result = sendBody(
        {content: {'application/json': {schema}}},
        {body: value},
        {unconstrainedObjectBodyAsParameter: true},
      );

      expect(result).toBe(
        typeof value === 'string' ? value : JSON.stringify(value),
      );
    });

    it.each<[string, unknown]>([
      ['a string request body', 'raw'],
      ['null content', {content: null}],
      ['a string media type', {content: {'application/json': 'raw'}}],
      ['a string schema', {content: {'application/json': {schema: 'raw'}}}],
      [
        'a reference request body',
        {
          $ref: '#/components/requestBodies/Issue',
          content: {
            'application/json': {
              schema: {type: 'object', properties: {body: {type: 'string'}}},
            },
          },
        },
      ],
    ])('should send the body whole for %s', (_, requestBody) => {
      const prepared = prepareRequestParams(
        endpoint,
        [
          {
            originalName: '',
            paramLocation: 'body',
            paramSchema: {type: 'string'},
            name: 'body',
            required: true,
          },
        ],
        {body: 'Steps'},
        undefined,
        requestBody as OpenAPIV3.RequestBodyObject,
      );

      expect(prepared.body).toBe('Steps');
    });
  });
});

describe('RestApiTool v0.1.0 parity behaviour', () => {
  const endpoint = {
    baseUrl: 'http://api.example.com',
    path: '/test',
    method: 'GET',
  };
  const operation: OpenAPIV3.OperationObject = {
    operationId: 'getThing',
    description: 'Gets a thing.',
    responses: {},
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('falls through to the body for an unfollowed 3xx, as raise_for_status does', async () => {
    // `raise_for_status()` raises only for 400-599 (`rest_api_tool.py:471`),
    // so a 304 -- which neither `requests` nor `fetch` follows -- reaches
    // `.json()`, fails on the empty body and returns `{"text": ""}` via the
    // reference's `ValueError` branch (`:481`). Testing `response.ok` instead
    // would return an `{error: ...}` the model then reasons about.
    const tool = new RestApiTool('test_tool', 'description', endpoint, {
      responses: {},
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 304,
      headers: {get: () => 'application/json'},
      text: async () => '',
    });

    const result = await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(result).toEqual({text: ''});
  });

  it('should return an error object for a 4xx/5xx response', async () => {
    const tool = new RestApiTool('test_tool', 'description', endpoint, {
      responses: {},
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      // A real `Response` always carries a status, and the code follows
      // `raise_for_status()` by testing `status >= 400` rather than `ok`.
      // Without it the mock exercised a state no `Response` can be in.
      status: 404,
      headers: {get: () => 'application/json'},
      text: async () => '{"error":"no such pet"}',
    });

    const result = await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(result).toEqual({
      error:
        'Tool test_tool execution failed. Analyze this execution error and ' +
        'your inputs. Retry with adjustments if applicable. But make sure ' +
        "don't retry more than 3 times. Execution Error: Status Code: 404, " +
        '{"error":"no such pet"}',
    });

    globalThis.fetch = vi
      .fn()
      .mockResolvedValue(new Response('Internal Server Error', {status: 500}));

    await expect(
      tool.runAsync({args: {}, toolContext: createParityToolContext()}),
    ).resolves.toEqual({
      error:
        'Tool test_tool execution failed. Analyze this execution error and ' +
        'your inputs. Retry with adjustments if applicable. But make sure ' +
        "don't retry more than 3 times. Execution Error: Status Code: 500, " +
        'Internal Server Error',
    });
  });

  it('should truncate a tool name longer than 60 characters', () => {
    const longName = 'a'.repeat(70);

    const tool = new RestApiTool(longName, 'description', endpoint, {
      responses: {},
    });

    expect(tool.name).toHaveLength(60);
    expect(tool.name).toBe('a'.repeat(60));
  });

  it('should send cookie parameters as a single Cookie header', async () => {
    const tool = new RestApiTool('test_tool', 'description', endpoint, {
      responses: {},
      parameters: [
        {name: 'session_id', in: 'cookie', schema: {type: 'string'}},
        {name: 'theme', in: 'cookie', schema: {type: 'string'}},
      ],
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    await tool.runAsync({
      args: {session_id: 'abc def', theme: 'dark'},
      toolContext: createParityToolContext(),
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({
          Cookie: 'session_id=abc%20def; theme=dark',
        }),
      }),
    );
  });

  it('should keep an explicit Cookie header parameter', async () => {
    const tool = new RestApiTool('test_tool', 'description', endpoint, {
      responses: {},
      parameters: [
        {name: 'session_id', in: 'cookie', schema: {type: 'string'}},
        {name: 'Cookie', in: 'header', schema: {type: 'string'}},
      ],
    });
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'text/plain'},
      text: async () => 'ok',
    });

    await tool.runAsync({
      args: {session_id: 'abc', cookie: 'caller=wins'},
      toolContext: createParityToolContext(),
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        headers: expect.objectContaining({Cookie: 'caller=wins'}),
      }),
    );
  });

  // Guards the deliberate divergence from the reference, which drops every
  // falsy query value and so loses `?count=0` and `?flag=false`.
  it('should send falsy query values but not unset ones', () => {
    const parameters = [
      'count',
      'flag',
      'blank',
      'missing',
      'absent',
      'kept',
    ].map((name) => ({
      name,
      originalName: name,
      paramLocation: 'query',
      paramSchema: {},
      required: false,
    }));

    const result = prepareRequestParams(endpoint, parameters, {
      count: 0,
      flag: false,
      blank: '',
      missing: null,
      absent: undefined,
      kept: 'yes',
    });

    expect(result.url).toBe(
      'http://api.example.com/test?count=0&flag=false&kept=yes',
    );
  });

  it('should not double a slash between the base URL and the path', () => {
    const result = prepareRequestParams(
      {baseUrl: 'http://api.example.com/', path: '/test', method: 'GET'},
      [],
      {},
    );

    expect(result.url).toBe('http://api.example.com/test');
  });

  it('should use supplied parameters instead of re-parsing the operation', () => {
    const parameters = [
      {
        name: 'renamed',
        originalName: 'X-Renamed',
        paramLocation: 'header',
        paramSchema: {type: 'string' as const},
        required: false,
      },
    ];

    const tool = createRestApiTool({
      endpoint,
      operation: {
        ...operation,
        parameters: [{name: 'ignored', in: 'query', schema: {type: 'string'}}],
      },
      parameters,
    });

    expect(tool.name).toBe('get_thing');
    expect(tool.description).toBe('Gets a thing.');
    expect(tool._getDeclaration().parameters?.properties).toEqual({
      renamed: {type: Type.STRING},
    });
  });

  it('should keep an explicit name and description', () => {
    const tool = createRestApiTool({
      name: 'explicit_name',
      description: 'Explicit description.',
      endpoint,
      operation,
    });

    expect(tool.name).toBe('explicit_name');
    expect(tool.description).toBe('Explicit description.');
  });

  it('should round-trip a serialized parsed operation', () => {
    const tool = createRestApiToolFromJson(
      JSON.stringify({
        name: 'json_tool',
        description: 'From JSON.',
        endpoint,
        operation,
        parameters: [],
      }),
    );

    expect(tool.name).toBe('json_tool');
    expect(tool.description).toBe('From JSON.');
  });

  it('should reject an auth scheme with an unknown type from JSON', () => {
    const serialize = (authScheme: unknown) =>
      JSON.stringify({name: 'json_tool', endpoint, operation, authScheme});

    expect(
      createRestApiToolFromJson(
        serialize({type: 'apiKey', name: 'X-Api-Key', in: 'header'}),
      ).name,
    ).toBe('json_tool');
    expect(() => createRestApiToolFromJson(serialize({type: 'magic'}))).toThrow(
      'Unsupported security scheme type: "magic". Expected one of: ' +
        'apiKey, http, oauth2, openIdConnect.',
    );
    expect(() => createRestApiToolFromJson(serialize({}))).toThrow(
      'Unsupported security scheme type: undefined.',
    );
  });

  it('should send an octet-stream body unchanged', () => {
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {'application/octet-stream': {schema: {type: 'string'}}},
    };
    const headers: Record<string, string> = {};
    const payload = new Uint8Array([1, 2, 3]);

    expect(prepareRequestBody(requestBody, payload, {}, headers)).toBe(payload);
    expect(headers['Content-Type']).toBe('application/octet-stream');
  });

  it('should stringify a non-binary octet-stream body', () => {
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {'application/octet-stream': {schema: {type: 'string'}}},
    };
    const headers: Record<string, string> = {};

    expect(prepareRequestBody(requestBody, {a: 1}, {}, headers)).toBe(
      '[object Object]',
    );
    expect(headers['Content-Type']).toBe('application/octet-stream');
  });

  it('should omit whole-body parameter for empty object request body by default', () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {
      operationId: 'testEmptyObj',
      requestBody: {
        content: {'application/json': {schema: {type: 'object'}}},
      },
      responses: {},
    };
    const tool = createRestApiTool({
      name: 'test_tool',
      description: 'description',
      endpoint,
      operation,
    });
    const declaration = tool._getDeclaration();
    expect(declaration.parameters?.properties).toEqual({});
  });

  it('should include whole-body parameter for empty object request body when unconstrainedObjectBodyAsParameter is true', () => {
    const endpoint = {
      baseUrl: 'http://api.example.com',
      path: '/test',
      method: 'POST',
    };
    const operation: OpenAPIV3.OperationObject = {
      operationId: 'testEmptyObj',
      requestBody: {
        content: {'application/json': {schema: {type: 'object'}}},
      },
      responses: {},
    };
    const tool = createRestApiTool(
      {
        name: 'test_tool',
        description: 'description',
        endpoint,
        operation,
      },
      {unconstrainedObjectBodyAsParameter: true},
    );
    const declaration = tool._getDeclaration();
    expect(declaration.parameters?.properties).toHaveProperty('body');
  });
});

describe('RestApiTool default User-Agent header', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const endpoint = {
    baseUrl: 'https://api.example.com',
    path: '/items',
    method: 'GET',
  };

  it('sends the default google-adk User-Agent header including the tool name', async () => {
    const tool = createRestApiTool({
      name: 'listItems',
      description: 'Lists items.',
      endpoint,
      operation: {operationId: 'listItems', responses: {}},
      parameters: [],
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: listItems)`,
    });
  });

  it.each(['User-Agent', 'user-agent'])(
    'allows an OpenAPI %s header parameter to override the default User-Agent without duplicating keys',
    async (headerName) => {
      const tool = createRestApiTool({
        name: 'customHeaderOp',
        description: 'Sends a custom User-Agent.',
        endpoint,
        operation: {operationId: 'customHeaderOp', responses: {}},
        parameters: [
          {
            originalName: headerName,
            name: 'userAgent',
            paramLocation: 'header',
            paramSchema: {type: 'string'},
            required: false,
          },
        ],
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

      await tool.runAsync({
        args: {userAgent: 'custom-openapi-client/1.0'},
        toolContext: createParityToolContext(),
      });

      expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
        [headerName]: 'custom-openapi-client/1.0',
      });
    },
  );

  it.each(['User-Agent', 'user-agent'])(
    'allows headerProvider %s to override default and OpenAPI User-Agent headers without duplicating keys',
    async (providerHeaderName) => {
      const tool = createRestApiTool(
        {
          name: 'providerOverrideOp',
          description: 'Overrides User-Agent via headerProvider.',
          endpoint,
          operation: {operationId: 'providerOverrideOp', responses: {}},
          parameters: [
            {
              originalName: 'User-Agent',
              name: 'userAgent',
              paramLocation: 'header',
              paramSchema: {type: 'string'},
              required: false,
            },
          ],
        },
        {
          headerProvider: () => ({
            [providerHeaderName]: 'provider-client/2.0',
          }),
        },
      );
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

      await tool.runAsync({
        args: {userAgent: 'openapi-client/1.0'},
        toolContext: createParityToolContext(),
      });

      expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
        [providerHeaderName]: 'provider-client/2.0',
      });
    },
  );

  it.each([
    ['control and emoji characters', 'list\r\n\0Items\u{1F680}', 'listItems'],
    ['non-ISO-8859-1 CJK characters', 'tool\u4e2dName', 'toolName'],
    ['ISO-8859-1 characters', 'caf\u00e9Tool', 'caf\u00e9Tool'],
  ])(
    'sanitizes %s in toolName so User-Agent is valid for fetch Headers',
    async (_label, rawName, expectedName) => {
      const tool = createRestApiTool({
        name: rawName,
        description: 'Tests User-Agent sanitization.',
        endpoint,
        operation: {operationId: 'sanitizedOp', responses: {}},
        parameters: [],
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

      await tool.runAsync({
        args: {},
        toolContext: createParityToolContext(),
      });

      const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Record<
        string,
        string
      >;
      expect(sentHeaders).toEqual({
        'User-Agent': `google-adk/${version} (tool: ${expectedName})`,
      });
      expect(() => new Headers(sentHeaders)).not.toThrow();
    },
  );

  it('omits the tool suffix in User-Agent when toolName has no valid header characters', async () => {
    const tool = createRestApiTool({
      name: '\r\n\0\u{1F680}',
      description: 'Tests empty sanitized toolName.',
      endpoint,
      operation: {operationId: 'emptySanitizedOp', responses: {}},
      parameters: [],
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    const sentHeaders = fetchSpy.mock.calls[0]?.[1]?.headers as Record<
      string,
      string
    >;
    expect(sentHeaders).toEqual({
      'User-Agent': `google-adk/${version}`,
    });
    expect(() => new Headers(sentHeaders)).not.toThrow();
  });

  it.each([
    'bad\r\nX-Injected: evil',
    'bad\rvalue',
    'bad\nvalue',
    'bad\0null',
    'bad\u{1F680}',
  ])(
    'rejects invalid header parameter value %j with InputValidationError',
    (invalidValue) => {
      expect(() =>
        prepareRequestParams(
          endpoint,
          [
            {
              originalName: 'X-Custom',
              name: 'xCustom',
              paramLocation: 'header',
              paramSchema: {type: 'string'},
              required: false,
            },
          ],
          {xCustom: invalidValue},
        ),
      ).toThrow(InputValidationError);
    },
  );

  it.each([
    ['header value with CRLF', {'X-Custom': 'ok\r\nX-Evil: 1'}],
    ['header value with NUL', {'X-Custom': 'ok\0null'}],
    ['header value with non-ByteString', {'X-Custom': 'ok\u{1F680}'}],
    ['header name with CRLF', {'X-Bad\r\nName': 'ok'}],
  ])(
    'rejects %s from headerProvider before calling fetch',
    async (_label, providedHeaders) => {
      const tool = createRestApiTool(
        {
          name: 'invalidProviderOp',
          description: 'Rejects unsafe headerProvider entries.',
          endpoint,
          operation: {operationId: 'invalidProviderOp', responses: {}},
          parameters: [],
        },
        {headerProvider: () => providedHeaders},
      );
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expect(
        tool.runAsync({
          args: {},
          toolContext: createParityToolContext(),
        }),
      ).rejects.toThrow(InputValidationError);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['object with CRLF toString', {toString: () => 'ok\r\nX-Injected: evil'}],
    ['null value', null],
    ['undefined value', undefined],
    ['numeric value', 123],
  ])(
    'rejects non-string headerProvider %s before calling fetch',
    async (_label, badValue) => {
      const tool: RestApiTool = Reflect.apply(createRestApiTool, undefined, [
        {
          name: 'nonStringProviderOp',
          description: 'Rejects non-string headerProvider values.',
          endpoint,
          operation: {operationId: 'nonStringProviderOp', responses: {}},
          parameters: [],
        },
        {headerProvider: () => ({'X-Custom': badValue})},
      ]);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expect(
        tool.runAsync({
          args: {},
          toolContext: createParityToolContext(),
        }),
      ).rejects.toThrow(InputValidationError);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('replaces lowercase content-type case-insensitively across prepareRequestBody and headerProvider', async () => {
    const prePopulated: Record<string, string> = {'content-type': 'text/plain'};
    prepareRequestBody(
      {content: {'application/json': {schema: {type: 'object'}}}},
      {ok: true},
      {},
      prePopulated,
    );
    expect(prePopulated).toEqual({'Content-Type': 'application/json'});

    const octetHeaders: Record<string, string> = {'content-type': 'text/plain'};
    prepareRequestBody(
      {content: {'application/octet-stream': {schema: {type: 'string'}}}},
      'raw',
      {},
      octetHeaders,
    );
    expect(octetHeaders).toEqual({'Content-Type': 'application/octet-stream'});

    const textHeaders: Record<string, string> = {
      'content-type': 'application/json',
    };
    prepareRequestBody(
      {content: {'text/plain': {schema: {type: 'string'}}}},
      'hello',
      {},
      textHeaders,
    );
    expect(textHeaders).toEqual({'Content-Type': 'text/plain'});

    const fallbackHeaders: Record<string, string> = {
      'content-type': 'text/plain',
    };
    prepareRequestBody(undefined, {ok: true}, {}, fallbackHeaders);
    expect(fallbackHeaders).toEqual({'Content-Type': 'application/json'});

    const tool = createRestApiTool(
      {
        name: 'overrideContentTypeOp',
        description: 'Overrides Content-Type via headerProvider.',
        endpoint: {...endpoint, method: 'POST'},
        operation: {
          operationId: 'overrideContentTypeOp',
          requestBody: {
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {payload: {type: 'string'}},
                },
              },
            },
          },
          responses: {},
        },
        parameters: [
          {
            originalName: 'payload',
            name: 'payload',
            paramLocation: 'body',
            paramSchema: {type: 'string'},
            required: false,
          },
        ],
      },
      {
        headerProvider: () => ({'content-type': 'application/vnd.custom+json'}),
      },
    );
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {payload: 'data'},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: overrideContentTypeOp)`,
      'content-type': 'application/vnd.custom+json',
    });
  });
});

describe('setDefaultHeaders', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createGetTool(
    name: string,
    options: {
      headerProvider?: (context: ReadonlyContext) => Record<string, string>;
      parameters?: ApiParameter[];
    } = {},
  ): RestApiTool {
    return createRestApiTool(
      {
        name,
        description: `Runs ${name}.`,
        endpoint: {
          baseUrl: 'https://example.com',
          path: '/items',
          method: 'GET',
        },
        operation: {operationId: name, responses: {}},
        parameters: options.parameters ?? [],
      },
      options.headerProvider
        ? {headerProvider: options.headerProvider}
        : undefined,
    );
  }

  it('merges default headers into outgoing requests alongside User-Agent', async () => {
    const tool = createGetTool('defaultHeadersOp');
    tool.setDefaultHeaders({'developer-token': 'token-1'});
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: defaultHeadersOp)`,
      'developer-token': 'token-1',
    });
  });

  it('preserves existing Content-Type, operation header parameters, and auth headers case-insensitively', async () => {
    const tool = createRestApiTool({
      name: 'preserveHeadersOp',
      description: 'Preserves higher-precedence headers.',
      endpoint: {
        baseUrl: 'https://example.com',
        path: '/items',
        method: 'POST',
      },
      operation: {
        operationId: 'preserveHeadersOp',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {payload: {type: 'string'}},
              },
            },
          },
        },
        responses: {},
      },
      parameters: [
        {
          originalName: 'User-Agent',
          name: 'userAgent',
          paramLocation: 'header',
          paramSchema: {type: 'string'},
          required: false,
        },
        {
          originalName: 'payload',
          name: 'payload',
          paramLocation: 'body',
          paramSchema: {type: 'string'},
          required: false,
        },
      ],
      authScheme: {type: 'http', scheme: 'bearer'},
      authCredential: {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {token: 'real-token'}},
      },
    });
    tool.setDefaultHeaders({
      'content-type': 'text/plain',
      'user-agent': 'custom-default',
      authorization: 'Bearer default-token',
      'developer-token': 'token-1',
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {payload: 'value', userAgent: 'api-client'},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': 'api-client',
      'Content-Type': 'application/json',
      Authorization: 'Bearer real-token',
      'developer-token': 'token-1',
    });
  });

  it.each([
    {
      mimeType: 'multipart/form-data',
      matchesBody: (body: unknown) => body instanceof FormData,
    },
    {
      mimeType: 'application/x-www-form-urlencoded',
      matchesBody: (body: unknown) => body instanceof URLSearchParams,
    },
  ])(
    'skips default Content-Type for $mimeType bodies while still merging other default headers',
    async ({mimeType, matchesBody}) => {
      const tool = createRestApiTool({
        name: 'formBodyOp',
        description: 'Sends form body.',
        endpoint: {
          baseUrl: 'https://example.com',
          path: '/upload',
          method: 'POST',
        },
        operation: {
          operationId: 'formBodyOp',
          requestBody: {
            content: {
              [mimeType]: {
                schema: {
                  type: 'object',
                  properties: {field: {type: 'string'}},
                },
              },
            },
          },
          responses: {},
        },
        parameters: [
          {
            originalName: 'field',
            name: 'field',
            paramLocation: 'body',
            paramSchema: {type: 'string'},
            required: false,
          },
        ],
      });
      tool.setDefaultHeaders({
        'CONTENT-TYPE': 'application/json',
        'developer-token': 'token-1',
      });
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

      await tool.runAsync({
        args: {field: 'value'},
        toolContext: createParityToolContext(),
      });

      const requestInit = fetchSpy.mock.calls[0]?.[1];
      expect(matchesBody(requestInit?.body)).toBe(true);
      expect(requestInit?.headers).toEqual({
        'User-Agent': `google-adk/${version} (tool: formBodyOp)`,
        'developer-token': 'token-1',
      });
    },
  );

  it('lets headerProvider override default headers case-insensitively', async () => {
    const tool = createGetTool('overrideDefaultsOp', {
      headerProvider: () => ({'x-tenant-id': 'dynamic-tenant'}),
    });
    tool.setDefaultHeaders({
      'X-Tenant-Id': 'default-tenant',
      'developer-token': 'token-1',
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: overrideDefaultsOp)`,
      'developer-token': 'token-1',
      'x-tenant-id': 'dynamic-tenant',
    });
  });

  it('replaces previous default headers and defensively copies caller input', async () => {
    const tool = createGetTool('replaceDefaultsOp');
    const initialHeaders: Record<string, string> = {'X-First': 'one'};
    tool.setDefaultHeaders(initialHeaders);
    initialHeaders['X-First'] = 'mutated';

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})))
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: replaceDefaultsOp)`,
      'X-First': 'one',
    });

    tool.setDefaultHeaders({'X-Second': 'two'});
    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: replaceDefaultsOp)`,
      'X-Second': 'two',
    });
  });

  it('preserves serialized cookie parameters over default Cookie headers and falls back when omitted', async () => {
    const tool = createGetTool('cookiePrecedenceOp', {
      parameters: [
        {
          originalName: 'session_id',
          name: 'sessionId',
          paramLocation: 'cookie',
          paramSchema: {type: 'string'},
          required: false,
        },
      ],
    });
    tool.setDefaultHeaders({cookie: 'fallback=1'});
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})))
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true})));

    await tool.runAsync({
      args: {sessionId: 'abc'},
      toolContext: createParityToolContext(),
    });
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: cookiePrecedenceOp)`,
      Cookie: 'session_id=abc',
    });

    await tool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({
      'User-Agent': `google-adk/${version} (tool: cookiePrecedenceOp)`,
      cookie: 'fallback=1',
    });
  });
});

describe('RestApiTool SSRF and redirect protections', () => {
  const emptyOperation: OpenAPIV3.OperationObject = {responses: {}};
  const expectedBlockedError = {
    error:
      'Tool blockedTarget execution failed. Outbound URL failed safety ' +
      'validation. Do not retry this request.',
  };

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it.each<[string, string, string, (() => void)?]>([
    ['loopback IPv4', 'http://127.0.0.1:8080', '/data'],
    [
      'assembled-URL authority smuggling',
      'https://api.example.com',
      '@127.0.0.1/secret',
    ],
    [
      'DNS private IP resolution',
      'https://rebind.example.com',
      '/data',
      () =>
        lookupMock.mockResolvedValueOnce([{address: '10.0.0.1', family: 4}]),
    ],
    [
      'DNS resolution failure',
      'https://rebind.example.com',
      '/data',
      () =>
        lookupMock.mockRejectedValueOnce(
          new Error('getaddrinfo ENOTFOUND rebind.example.com'),
        ),
    ],
  ])(
    'returns a uniform non-retryable error for %s before auth, headerProvider, or fetch',
    async (_label, baseUrl, path, configureDns) => {
      configureDns?.();
      const authSpy = vi.spyOn(ToolAuthHandler, 'fromToolContext');
      const headerProvider = vi.fn(() => ({'X-Secret': 'secret-value'}));
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const tool = new RestApiTool(
        'blockedTarget',
        'Blocked SSRF target',
        {baseUrl, path, method: 'GET'},
        emptyOperation,
        createApiKeyScheme('X-API-Key', 'header'),
        {authType: AuthCredentialTypes.API_KEY, apiKey: 'secret-key'},
        {headerProvider},
      );

      const result = await tool.runAsync({
        args: {},
        toolContext: createParityToolContext(),
      });

      expect(result).toEqual(expectedBlockedError);
      if (configureDns) {
        expect(lookupMock).toHaveBeenCalledTimes(1);
      }
      expect(authSpy).not.toHaveBeenCalled();
      expect(headerProvider).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('forwards allowPrivateNetworkAccess in createRestApiToolFromJson', async () => {
    const serialized = JSON.stringify({
      name: 'jsonPrivateTool',
      description: 'Serialized private tool',
      endpoint: {
        baseUrl: 'http://127.0.0.1:8080',
        path: '/test',
        method: 'GET',
      },
      operation: emptyOperation,
      parameters: [],
    });
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({fromJson: true}), {status: 200}),
      );

    const blockedTool = createRestApiToolFromJson(serialized);
    const blockedResult = await blockedTool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(blockedResult).toEqual({
      error:
        'Tool jsonPrivateTool execution failed. Outbound URL failed safety ' +
        'validation. Do not retry this request.',
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const allowedTool = createRestApiToolFromJson(serialized, {
      allowPrivateNetworkAccess: true,
    });
    const allowedResult = await allowedTool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(allowedResult).toEqual({fromJson: true});
    expect(fetchSpy).toHaveBeenCalledWith(
      'http://127.0.0.1:8080/test',
      expect.objectContaining({redirect: 'error'}),
    );
  });

  it('allows loopback and private targets when allowPrivateNetworkAccess is true on RestApiTool and createRestApiTool', async () => {
    const headerProvider = vi.fn(() => ({'X-Internal': 'allowed'}));
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({source: 'constructor'}), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({source: 'factory'}), {status: 200}),
      );

    const directTool = new RestApiTool(
      'directPrivateTool',
      'Allows private target via constructor',
      {baseUrl: 'http://[::1]:8080', path: '/test', method: 'GET'},
      emptyOperation,
      undefined,
      undefined,
      {allowPrivateNetworkAccess: true, headerProvider},
    );
    const factoryTool = createRestApiTool(
      {
        name: 'factoryPrivateTool',
        description: 'Allows private target via factory',
        endpoint: {baseUrl: 'http://10.0.0.1', path: '/test', method: 'GET'},
        operation: emptyOperation,
        parameters: [],
      },
      {allowPrivateNetworkAccess: true, headerProvider},
    );

    const directResult = await directTool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });
    const factoryResult = await factoryTool.runAsync({
      args: {},
      toolContext: createParityToolContext(),
    });

    expect(directResult).toEqual({source: 'constructor'});
    expect(factoryResult).toEqual({source: 'factory'});
    expect(lookupMock).not.toHaveBeenCalled();
    expect(headerProvider).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'http://[::1]:8080/test',
      expect.objectContaining({redirect: 'error'}),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'http://10.0.0.1/test',
      expect.objectContaining({redirect: 'error'}),
    );
  });

  it('does not follow HTTP 302 redirects or leak credentials to redirect target', async () => {
    let startRequests = 0;
    let leakedRequests = 0;
    let port = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/start') {
        startRequests++;
        res.writeHead(302, {Location: `http://127.0.0.1:${port}/leaked`});
        res.end();
        return;
      }
      if (req.url === '/leaked') {
        leakedRequests++;
        res.writeHead(200, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({leaked: true}));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      throw new Error('Expected TCP server address');
    }
    port = address.port;

    try {
      const tool = new RestApiTool(
        'localRedirectTool',
        'Local redirect test tool',
        {baseUrl: `http://127.0.0.1:${port}`, path: '/start', method: 'GET'},
        emptyOperation,
        createApiKeyScheme('X-API-Key', 'header'),
        {authType: AuthCredentialTypes.API_KEY, apiKey: 'secret-key'},
        {
          allowPrivateNetworkAccess: true,
          headerProvider: () => ({'X-Custom-Secret': 'dynamic-secret'}),
        },
      );

      await expect(
        tool.runAsync({
          args: {},
          toolContext: createParityToolContext(),
        }),
      ).rejects.toThrow(TypeError);
      expect(startRequests).toBe(1);
      expect(leakedRequests).toBe(0);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});

describe('RestApiTool required parameter defaults', () => {
  const endpoint = {
    baseUrl: 'https://example.com',
    path: '/users/{user}/messages',
    method: 'POST',
  };
  const user: OpenAPIV3.ParameterObject = {
    name: 'user',
    in: 'path',
    required: true,
    schema: {type: 'string', default: 'me'},
  };
  const query = (
    name: string,
    schema: OpenAPIV3.SchemaObject,
  ): OpenAPIV3.ParameterObject => ({name, in: 'query', required: true, schema});
  const jsonBody = (
    required: string[],
    properties: Record<string, OpenAPIV3.SchemaObject>,
  ): OpenAPIV3.RequestBodyObject => ({
    content: {
      'application/json': {schema: {type: 'object', required, properties}},
    },
  });
  const createTool = (operation: Partial<OpenAPIV3.OperationObject>) =>
    new RestApiTool('listMessages', 'Lists messages.', endpoint, {
      responses: {},
      ...operation,
    });
  const mockFetch = () =>
    vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () => new Response('{}'));

  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('fills omitted and undefined required parameters with cloned defaults without mutating args', async () => {
    const tool = createTool({
      parameters: [
        user,
        query('limit', {type: 'integer', default: 0}),
        query('unread', {type: 'boolean', default: false}),
      ],
    });
    const fetchSpy = mockFetch();
    const args = {limit: undefined};

    await tool.runAsync({args, toolContext: createParityToolContext()});

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.com/users/me/messages?limit=0&unread=false',
      expect.anything(),
    );
    expect(args).toEqual({limit: undefined});

    const defaultTags = ['inbox'];
    const params: ApiParameter[] = [
      {
        originalName: 'tags',
        name: 'tags',
        paramLocation: 'body',
        paramSchema: {type: 'array', items: {}, default: defaultTags},
        required: true,
      },
    ];
    const first = applyRequiredParameterDefaults(params, {});
    expect(Array.isArray(first.tags)).toBe(true);
    if (Array.isArray(first.tags)) {
      first.tags.push('mutated');
    }
    expect(defaultTags).toEqual(['inbox']);
    expect(applyRequiredParameterDefaults(params, {}).tags).toEqual(['inbox']);
  });

  it('keeps explicit 0, false, empty string, and null arguments', async () => {
    const tool = createTool({
      parameters: [
        user,
        query('limit', {type: 'integer', default: 10}),
        query('unread', {type: 'boolean', default: true}),
      ],
      requestBody: jsonBody(['label', 'cursor'], {
        label: {type: 'string', default: 'inbox'},
        cursor: {type: 'string', nullable: true, default: 'start'},
      }),
    });
    const fetchSpy = mockFetch();

    await tool.runAsync({
      args: {user: 'alice', limit: 0, unread: false, label: '', cursor: null},
      toolContext: createParityToolContext(),
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.com/users/alice/messages?limit=0&unread=false',
      expect.objectContaining({
        body: JSON.stringify({label: '', cursor: null}),
      }),
    );
  });

  it('does not fill optional parameters or null defaults', async () => {
    const tool = createTool({
      parameters: [
        user,
        {...query('filter', {type: 'string', default: 'all'}), required: false},
      ],
      requestBody: jsonBody(['cursor'], {
        cursor: {nullable: true, default: null},
      }),
    });
    const fetchSpy = mockFetch();

    await tool.runAsync({args: {}, toolContext: createParityToolContext()});

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://example.com/users/me/messages',
      expect.objectContaining({body: undefined}),
    );
  });
});
