/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Ported from google/adk-python
 * `tests/unittests/tools/openapi_tool/openapi_spec_parser/test_rest_api_tool.py`
 * at tag `v0.1.0`.
 */

import {
  ApiParameter,
  AuthCredential,
  AuthCredentialTypes,
  Context,
  createRestApiToolFromJson,
  createSession,
  InvocationContext,
  LlmAgent,
  OperationEndpoint,
  OperationParser,
  PluginManager,
  RestApiTool,
  ToolAuthHandler,
} from '@google/adk';
import {Type} from '@google/genai';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {OpenAPIV3} from 'openapi-types';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {createApiKeyScheme} from '../../../src/tools/openapi_tool/auth/auth_helpers.js';
import {
  prepareRequestBody,
  prepareRequestParams,
} from '../../../src/tools/openapi_tool/rest_api_tool.js';
// `openApiSchemaToGeminiSchema` is internal, like `toGeminiSchema`, so the test
// imports it the way `core/test/utils/gemini_schema_util_test.ts` does.
import {openApiSchemaToGeminiSchema} from '../../../src/utils/gemini_schema_util.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

// `RestApiTool` pins the validated IP on `node:http(s)` instead of calling
// `globalThis.fetch` on Node, so tests that stub the global fetch route the
// pinned transport back through it (dropping the pinning metadata).
vi.mock('../../../src/utils/fetch_utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/utils/fetch_utils.js')>();
  return {
    ...actual,
    fetchWithPinnedAddresses: async (
      input: string | URL,
      init?: import('../../../src/utils/fetch_utils.js').PinnedFetchInit,
    ): Promise<Response> => {
      const {addresses: _addresses, ...fetchInit} = init ?? {};
      return globalThis.fetch(input, {
        ...fetchInit,
        redirect: 'error',
      } as Parameters<typeof globalThis.fetch>[1]);
    },
  };
});

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
});

const sampleEndpoint: OperationEndpoint = {
  baseUrl: 'https://example.com',
  path: '/test',
  method: 'GET',
};

const sampleOperation: OpenAPIV3.OperationObject = {
  operationId: 'testOperation',
  description: 'Test operation',
  parameters: [],
  requestBody: {
    content: {
      'application/json': {
        schema: {
          type: 'object',
          properties: {testBodyParam: {type: 'string'}},
        },
      },
    },
  },
  responses: {},
};

const sampleApiParameters: ApiParameter[] = [
  {
    originalName: 'test_param',
    name: 'test_param',
    paramLocation: 'query',
    paramSchema: {type: 'string'},
    required: true,
  },
  {
    originalName: '',
    name: 'test_body_param',
    paramLocation: 'body',
    paramSchema: {type: 'string'},
    required: true,
  },
];

const sampleReturnParameter: ApiParameter = {
  originalName: 'test_param',
  name: 'test_param',
  paramLocation: 'query',
  paramSchema: {type: 'string'},
  required: true,
};

const sampleAuthScheme = createApiKeyScheme('X-Api-Key', 'header');

const sampleAuthCredential: AuthCredential = {
  authType: AuthCredentialTypes.API_KEY,
  apiKey: 'sample_auth_credential_internal_test',
};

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

describe('RestApiTool parity with adk-python v0.1.0', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The reference asserts `tool.endpoint`, `tool.operation`, `tool.auth_scheme`
  // and `tool.auth_credential`, which adk-js keeps private, and
  // `tool.credential_exchanger`, which adk-js owns inside `ToolAuthHandler`.
  // Those assertions are dropped; the rest is the observable surface.
  // test_init
  it('initializes name, description, and function declaration', () => {
    const tool = new RestApiTool(
      'test_tool',
      'Test Tool',
      sampleEndpoint,
      sampleOperation,
      sampleAuthScheme,
      sampleAuthCredential,
    );

    expect(tool.name).toBe('test_tool');
    expect(tool.description).toBe('Test Tool');
    expect(tool._getDeclaration()).toMatchObject({
      name: 'test_tool',
      description: 'Test Tool',
    });
  });

  // test_from_parsed_operation_str
  it('creates a RestApiTool from a serialized parsed operation JSON string', () => {
    // The reference derives the name from the operation and ignores the `name`
    // field, so the field is omitted here to assert the derivation.
    const parsedOperationJson = JSON.stringify({
      description: 'Test Description',
      endpoint: sampleEndpoint,
      operation: sampleOperation,
      authScheme: null,
      authCredential: null,
      parameters: sampleApiParameters,
      returnValue: sampleReturnParameter,
    });

    const tool = createRestApiToolFromJson(parsedOperationJson);

    expect(tool.name).toBe('test_operation');
  });

  // The reference injects a mock parser through `should_parse_operation=False`.
  // `operationParser` stays private in adk-js, so the tool is built from a real
  // parameterless operation instead.
  // test_get_declaration
  it('returns a Gemini function declaration with an object parameters schema', () => {
    const tool = new RestApiTool(
      'test_tool',
      'Test description',
      sampleEndpoint,
      {operationId: 'test_op', responses: {}},
    );

    const declaration = tool._getDeclaration();

    expect(declaration.name).toBe('test_tool');
    expect(declaration.description).toBe('Test description');
    expect(declaration.parameters?.type).toBe(Type.OBJECT);
  });

  // test_call_success
  it('returns the parsed JSON response on a successful HTTP call', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      headers: {get: () => 'application/json'},
      // A real Response exposes both; the tool reads text() and parses, so a
      // malformed body can fall back without the body being already consumed.
      text: async () => JSON.stringify({result: 'success'}),
      json: async () => ({result: 'success'}),
    });
    const tool = new RestApiTool(
      'test_tool',
      'Test Tool',
      sampleEndpoint,
      sampleOperation,
      sampleAuthScheme,
      sampleAuthCredential,
    );

    const result = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({result: 'success'});
  });

  // test_call_auth_pending
  it('returns a pending authorization response when auth is pending', async () => {
    const tool = new RestApiTool(
      'test_tool',
      'Test Tool',
      sampleEndpoint,
      sampleOperation,
      sampleAuthScheme,
      sampleAuthCredential,
    );
    vi.spyOn(ToolAuthHandler, 'fromToolContext').mockReturnValue({
      prepareAuthCredentials: async () => ({state: 'pending' as const}),
    } as ToolAuthHandler);

    const response = await tool.runAsync({
      args: {},
      toolContext: createToolContext(),
    });

    expect(response).toEqual({
      pending: true,
      message: 'Needs your authorization to access your data.',
    });
  });

  // test_prepare_request_params_query_body
  it('builds query string and JSON request body from parameters', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'param1',
        name: 'param1',
        paramLocation: 'body',
        paramSchema: {type: 'string'},
        required: false,
      },
      {
        originalName: 'param2',
        name: 'param2',
        paramLocation: 'body',
        paramSchema: {type: 'integer'},
        required: false,
      },
      {
        originalName: 'testQueryParam',
        name: 'test_query_param',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              param1: {type: 'string'},
              param2: {type: 'integer'},
            },
          },
        },
      },
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      param1: 'value1',
      param2: 123,
      test_query_param: 'query_value',
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(params.url).toBe(
      'https://example.com/test?testQueryParam=query_value',
    );
    expect(body).toBe(JSON.stringify({param1: 'value1', param2: 123}));
  });

  // test_prepare_request_params_array
  it('serializes an array request body as JSON', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'array',
        name: 'array',
        paramLocation: 'body',
        paramSchema: {type: 'array', items: {type: 'string'}},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'application/json': {
          schema: {type: 'array', items: {type: 'string'}},
        },
      },
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      array: ['item1', 'item2'],
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(body).toBe(JSON.stringify(['item1', 'item2']));
  });

  // test_prepare_request_params_string
  it('passes a text/plain string body and sets Content-Type header', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: '',
        name: 'input_string',
        paramLocation: 'body',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {'text/plain': {schema: {type: 'string'}}},
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      input_string: 'test_value',
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(body).toBe('test_value');
    expect(params.headers['Content-Type']).toBe('text/plain');
  });

  // D2: adk-js returns `URLSearchParams` and lets `fetch` set the header, which
  // adds the charset the reference's literal header omits.
  // test_prepare_request_params_form_data
  it('encodes application/x-www-form-urlencoded body as URLSearchParams', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'key1',
        name: 'key1',
        paramLocation: 'body',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'application/x-www-form-urlencoded': {
          schema: {type: 'object', properties: {key1: {type: 'string'}}},
        },
      },
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      key1: 'value1',
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(body).toBeInstanceOf(URLSearchParams);
    expect((body as URLSearchParams).get('key1')).toBe('value1');
    expect(params.headers['Content-Type']).toBeUndefined();
  });

  // D1: adk-js returns `FormData` and lets `fetch` set the header, because a
  // literal `multipart/form-data` header omits the MIME boundary.
  // test_prepare_request_params_multipart
  it('encodes multipart/form-data body as FormData', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'file1',
        name: 'file1',
        paramLocation: 'body',
        paramSchema: {type: 'string', format: 'binary'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'multipart/form-data': {
          schema: {
            type: 'object',
            properties: {file1: {type: 'string', format: 'binary'}},
          },
        },
      },
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      file1: 'file_content',
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(body).toBeInstanceOf(FormData);
    expect((body as FormData).get('file1')).toBe('file_content');
    expect(params.headers['Content-Type']).toBeUndefined();
  });

  // test_prepare_request_params_octet_stream
  it('passes application/octet-stream binary data and sets Content-Type header', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: '',
        name: 'data',
        paramLocation: 'body',
        paramSchema: {type: 'string', format: 'binary'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'application/octet-stream': {
          schema: {type: 'string', format: 'binary'},
        },
      },
    };
    const binaryData = new Uint8Array([98, 105, 110]);

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      data: binaryData,
    });
    const body = prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(body).toBe(binaryData);
    expect(params.headers['Content-Type']).toBe('application/octet-stream');
  });

  // test_prepare_request_params_path_param
  it('substitutes path parameters into the request URL', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'user_id',
        name: 'user_id',
        paramLocation: 'path',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];
    const endpointWithPath: OperationEndpoint = {
      baseUrl: 'https://example.com',
      path: '/test/{user_id}',
      method: 'get',
    };

    const params = prepareRequestParams(endpointWithPath, parameters, {
      user_id: '123',
    });

    expect(params.url).toBe('https://example.com/test/123');
  });

  // test_prepare_request_params_header_param
  it('maps header parameters onto request headers', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'X-Custom-Header',
        name: 'x_custom_header',
        paramLocation: 'header',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      x_custom_header: 'header_value',
    });

    expect(params.headers['X-Custom-Header']).toBe('header_value');
  });

  // test_prepare_request_params_cookie_param
  it('maps cookie parameters onto request cookies', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'session_id',
        name: 'session_id',
        paramLocation: 'cookie',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      session_id: 'cookie_value',
    });

    expect(params.cookies['session_id']).toBe('cookie_value');
  });

  // test_prepare_request_params_multiple_mime_types
  it('prefers application/json when multiple requestBody MIME types exist', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: '',
        name: 'input',
        paramLocation: 'body',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];
    const requestBody: OpenAPIV3.RequestBodyObject = {
      content: {
        'application/json': {schema: {type: 'string'}},
        'text/plain': {schema: {type: 'string'}},
      },
    };

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      input: 'some_value',
    });
    prepareRequestBody(
      requestBody,
      params.body,
      params.bodyData,
      params.headers,
    );

    expect(params.headers['Content-Type']).toBe('application/json');
  });

  // test_prepare_request_params_unknown_parameter
  it('ignores unrecognized argument keys', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'known_param',
        name: 'known_param',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      known_param: 'value',
      unknown_param: 'unknown',
    });

    expect(params.url).toBe('https://example.com/test?known_param=value');
  });

  // test_prepare_request_params_base_url_handling
  it('handles empty baseUrl and trailing slashes when building URLs', () => {
    const paramsNoBase = prepareRequestParams(
      {baseUrl: '', path: '/no_base', method: 'get'},
      [],
      {},
    );
    expect(paramsNoBase.url).toBe('/no_base');

    const paramsTrailing = prepareRequestParams(
      {baseUrl: 'https://example.com/', path: '/trailing', method: 'get'},
      [],
      {},
    );
    expect(paramsTrailing.url).toBe('https://example.com/trailing');
  });

  // test_prepare_request_params_no_unrecognized_query_parameter
  it('omits null query parameters from the request URL', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'unrecognized_param',
        name: 'unrecognized_param',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      unrecognized_param: null,
    });

    expect(params.url).toBe('https://example.com/test');
  });

  // test_prepare_request_params_no_credential
  it('omits empty string query parameters from the request URL', () => {
    const parameters: ApiParameter[] = [
      {
        originalName: 'param_name',
        name: 'param_name',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        required: false,
      },
      {
        originalName: 'empty_param',
        name: 'empty_param',
        paramLocation: 'query',
        paramSchema: {type: 'string'},
        required: false,
      },
    ];

    const params = prepareRequestParams(sampleEndpoint, parameters, {
      param_name: 'aaa',
      empty_param: '',
    });

    expect(params.url).toBe('https://example.com/test?param_name=aaa');
  });
});

describe('openApiSchemaToGeminiSchema parity with adk-python v0.1.0', () => {
  // test_to_gemini_schema_none
  it('returns undefined when OpenAPI schema is null', () => {
    expect(openApiSchemaToGeminiSchema(null)).toBeUndefined();
  });

  // test_to_gemini_schema_not_dict
  it('throws TypeError when OpenAPI schema is not a plain object', () => {
    expect(() => openApiSchemaToGeminiSchema('not a dict')).toThrow(
      'openApiSchema must be a plain object',
    );
    expect(() => openApiSchemaToGeminiSchema('not a dict')).toThrow(TypeError);
  });

  // test_to_gemini_schema_empty_dict
  it('converts an empty OpenAPI schema object to Type.OBJECT', () => {
    const result = openApiSchemaToGeminiSchema({});

    expect(result?.type).toBe(Type.OBJECT);
    expect(result?.properties).toBeUndefined();
  });

  // test_to_gemini_schema_dict_with_only_object_type
  it('converts an object schema without properties to Type.OBJECT', () => {
    const result = openApiSchemaToGeminiSchema({type: 'object'});

    expect(result?.type).toBe(Type.OBJECT);
    expect(result?.properties).toBeUndefined();
  });

  // test_to_gemini_schema_basic_types
  it('converts string, integer, and boolean property types', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        name: {type: 'string'},
        age: {type: 'integer'},
        is_active: {type: 'boolean'},
      },
    });

    expect(geminiSchema?.type).toBe(Type.OBJECT);
    expect(geminiSchema?.properties?.['name'].type).toBe(Type.STRING);
    expect(geminiSchema?.properties?.['age'].type).toBe(Type.INTEGER);
    expect(geminiSchema?.properties?.['is_active'].type).toBe(Type.BOOLEAN);
  });

  // test_to_gemini_schema_nested_objects
  it('recursively converts nested object schemas', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {
        address: {
          type: 'object',
          properties: {
            street: {type: 'string'},
            city: {type: 'string'},
          },
        },
      },
    });
    const address = geminiSchema?.properties?.['address'];

    expect(address?.type).toBe(Type.OBJECT);
    expect(address?.properties?.['street'].type).toBe(Type.STRING);
    expect(address?.properties?.['city'].type).toBe(Type.STRING);
  });

  // test_to_gemini_schema_array
  it('converts an array schema and its items schema', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'array',
      items: {type: 'string'},
    });

    expect(geminiSchema?.type).toBe(Type.ARRAY);
    expect(geminiSchema?.items?.type).toBe(Type.STRING);
  });

  // test_to_gemini_schema_nested_array
  it('converts an array of object schemas', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'array',
      items: {
        type: 'object',
        properties: {name: {type: 'string'}},
      },
    });

    expect(geminiSchema?.items?.properties?.['name'].type).toBe(Type.STRING);
  });

  // test_to_gemini_schema_any_of
  it('converts anyOf union schemas', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      anyOf: [{type: 'string'}, {type: 'integer'}],
    });

    expect(geminiSchema?.anyOf).toHaveLength(2);
    expect(geminiSchema?.anyOf?.[0].type).toBe(Type.STRING);
    expect(geminiSchema?.anyOf?.[1].type).toBe(Type.INTEGER);
  });

  // test_to_gemini_schema_general_list
  it('converts nested array properties', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'array',
      properties: {
        list_field: {type: 'array', items: {type: 'string'}},
      },
    });
    const listField = geminiSchema?.properties?.['list_field'];

    expect(listField?.type).toBe(Type.ARRAY);
    expect(listField?.items?.type).toBe(Type.STRING);
  });

  // test_to_gemini_schema_enum
  it('preserves enum values on string schemas', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'string',
      enum: ['a', 'b', 'c'],
    });

    expect(geminiSchema?.enum).toEqual(['a', 'b', 'c']);
  });

  // test_to_gemini_schema_required
  it('preserves required property lists', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      required: ['name'],
      properties: {name: {type: 'string'}},
    });

    expect(geminiSchema?.required).toEqual(['name']);
  });

  // test_to_gemini_schema_nested_dict
  it('defaults untyped nested property objects to Type.OBJECT', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      properties: {metadata: {key1: 'value1', key2: 123}},
    });
    const metadata = geminiSchema?.properties?.['metadata'];

    // `metadata` is neither a properties map nor an items schema, so it is
    // converted recursively and gains the default object type.
    expect(metadata?.type).toBe(Type.OBJECT);
    expect(metadata?.properties).toBeUndefined();
  });

  // test_to_gemini_schema_ignore_title_default_format
  it('strips title, default, and format fields', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'string',
      title: 'Test Title',
      default: 'default_value',
      format: 'date',
    });

    expect(geminiSchema?.title).toBeUndefined();
    expect(geminiSchema?.default).toBeUndefined();
    expect(geminiSchema?.format).toBeUndefined();
  });

  // test_to_gemini_schema_property_ordering
  it('preserves propertyOrdering', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      propertyOrdering: ['name', 'age'],
      properties: {
        name: {type: 'string'},
        age: {type: 'integer'},
      },
    });

    expect(geminiSchema?.propertyOrdering).toEqual(['name', 'age']);
  });

  // test_to_gemini_schema_converts_property_dict
  it('converts an object schema defining a properties map', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      properties: {
        name: {type: 'string', description: 'The property key'},
        value: {type: 'string', description: 'The property value'},
      },
      type: 'object',
      description: 'A single property entry in the Properties message.',
    });

    expect(geminiSchema?.type).toBe(Type.OBJECT);
    expect(geminiSchema?.properties?.['name'].type).toBe(Type.STRING);
    expect(geminiSchema?.properties?.['value'].type).toBe(Type.STRING);
  });

  // test_to_gemini_schema_remove_unrecognized_fields
  it('drops unsupported format fields on primitive schemas', () => {
    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'string',
      description: 'A single date string.',
      format: 'date',
    });

    expect(geminiSchema?.type).toBe(Type.STRING);
    expect(geminiSchema?.format).toBeUndefined();
  });
});

describe('openApiSchemaToGeminiSchema type array normalization', () => {
  // test_to_gemini_schema_array_string_types
  it('normalizes nullable and type-array schemas', () => {
    const openApiSchema = {
      type: 'object',
      properties: {
        boolean_field: {type: 'boolean'},
        nonnullable_string: {type: ['string']},
        nullable_string: {type: ['string', 'null']},
        nullable_number: {type: ['null', 'integer']},
        object_nullable: {type: 'null'},
        multi_types_nullable: {type: ['string', 'null', 'integer']},
        empty_default_object: {},
      },
    };

    const geminiSchema = openApiSchemaToGeminiSchema(openApiSchema);

    expect(geminiSchema).toBeDefined();
    expect(geminiSchema?.type).toBe(Type.OBJECT);
    expect(geminiSchema?.properties?.['boolean_field'].type).toBe(Type.BOOLEAN);

    expect(geminiSchema?.properties?.['nonnullable_string'].type).toBe(
      Type.STRING,
    );
    expect(
      geminiSchema?.properties?.['nonnullable_string'].nullable,
    ).toBeFalsy();

    expect(geminiSchema?.properties?.['nullable_string'].type).toBe(
      Type.STRING,
    );
    expect(geminiSchema?.properties?.['nullable_string'].nullable).toBe(true);

    expect(geminiSchema?.properties?.['nullable_number'].type).toBe(
      Type.INTEGER,
    );
    expect(geminiSchema?.properties?.['nullable_number'].nullable).toBe(true);

    expect(geminiSchema?.properties?.['object_nullable'].type).toBe(
      Type.OBJECT,
    );
    expect(geminiSchema?.properties?.['object_nullable'].nullable).toBe(true);

    expect(geminiSchema?.properties?.['multi_types_nullable'].type).toBe(
      Type.STRING,
    );
    expect(geminiSchema?.properties?.['multi_types_nullable'].nullable).toBe(
      true,
    );

    expect(geminiSchema?.properties?.['empty_default_object'].type).toBe(
      Type.OBJECT,
    );
    expect(
      geminiSchema?.properties?.['empty_default_object'].nullable,
    ).toBeFalsy();
  });

  it('normalizes JSON Schema type strings and arrays', () => {
    const convert = (type: unknown) => {
      const schema = openApiSchemaToGeminiSchema({type});
      return [schema?.type, schema?.nullable ?? false];
    };

    // An untyped schema is treated as an object.
    expect(convert(undefined)).toEqual([Type.OBJECT, false]);
    expect(convert(null)).toEqual([Type.OBJECT, false]);
    expect(convert('string')).toEqual([Type.STRING, false]);
    expect(convert('null')).toEqual([Type.OBJECT, true]);
    expect(convert(['string'])).toEqual([Type.STRING, false]);
    expect(convert(['string', 'null'])).toEqual([Type.STRING, true]);
    expect(convert(['null', 'integer'])).toEqual([Type.INTEGER, true]);
    expect(convert(['null'])).toEqual([Type.OBJECT, true]);
    expect(convert([])).toEqual([Type.OBJECT, false]);
  });

  it('normalizes nested object, array, and anyOf schemas with nullable type arrays', () => {
    expect(openApiSchemaToGeminiSchema(undefined)).toBeUndefined();
    expect(openApiSchemaToGeminiSchema(null)).toBeUndefined();

    const geminiSchema = openApiSchemaToGeminiSchema({
      type: 'object',
      additionalProperties: {type: ['string', 'null']},
      properties: {
        type: {type: ['string', 'null']},
        tags: {
          type: 'array',
          items: {type: ['string', 'null']},
        },
        choice: {
          anyOf: [{type: ['integer', 'null']}, {type: 'boolean'}],
        },
        metadata: {
          type: 'object',
          properties: {
            key1: {type: 'object'},
            key2: {type: 'string'},
          },
        },
      },
    });

    expect(geminiSchema?.properties?.['type']).toEqual({
      type: Type.STRING,
      nullable: true,
    });
    expect(geminiSchema?.properties?.['tags']).toEqual({
      type: Type.ARRAY,
      items: {
        type: Type.STRING,
        nullable: true,
      },
    });
    expect(geminiSchema?.properties?.['choice']?.anyOf).toEqual([
      {type: Type.INTEGER, nullable: true},
      {type: Type.BOOLEAN},
    ]);
    expect(
      geminiSchema?.properties?.['metadata']?.properties?.['key1']?.type,
    ).toBe(Type.OBJECT);
    expect(
      geminiSchema?.properties?.['metadata']?.properties?.['key2']?.type,
    ).toBe(Type.STRING);
  });

  it('normalizes nullable parameter type arrays in RestApiTool._getDeclaration()', () => {
    const operationParser = new OperationParser({
      operationId: 'searchItems',
      parameters: [
        {
          name: 'filter',
          in: 'query',
          schema: {type: ['string', 'null']},
        },
      ],
      responses: {},
    });
    const tool = new RestApiTool(
      'search_items',
      'Searches items',
      sampleEndpoint,
      {operationId: 'searchItems', responses: {}},
      undefined,
      undefined,
      {operationParser},
    );

    const declaration = tool._getDeclaration();

    expect(declaration.parameters?.properties?.['filter']).toEqual({
      type: Type.STRING,
      nullable: true,
    });
  });
});
