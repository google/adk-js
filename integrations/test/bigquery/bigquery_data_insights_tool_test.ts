/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  GoogleTool,
  InvocationContext,
  LlmAgent,
  PluginManager,
} from '@google/adk';
import {
  askDataInsights,
  type AskDataInsightsArgs,
  type AskDataInsightsResult,
  type AskDataInsightsSuccessResult,
  type BigQueryAuthClient,
  BigQueryCredentialsConfig,
  BigQueryToolConfig,
  type GoogleOAuthCredentials,
} from '@google/adk-integrations';
import {Type} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type GoogleAuthLibraryCredentials} from '../../src/bigquery/bigquery_credentials.js';

import {
  ASK_DATA_INSIGHTS_DESCRIPTION,
  askDataInsightsParameters,
  extractDataResult,
  formatDataRetrieved,
  getStream,
} from '../../src/bigquery/data_insights_tool.js';

function createRealContext(abortSignal?: AbortSignal): Context {
  const session = createSession({
    id: 'insights-session',
    appName: 'insights-app',
    userId: 'insights-user',
  });
  const agent = new LlmAgent({
    name: 'insightsTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-insights-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
    abortSignal,
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-insights-1',
  });
}

const PENGUIN_USER_QUESTION =
  'Penguins on which island have the highest average body mass?';

const PENGUIN_MOCK_API_STREAM = `[{
  "timestamp": "2025-07-17T17:25:28.231Z",
  "systemMessage": {
    "text": {
      "parts": [
        "Penguins on which island have the highest average body mass?"
      ],
      "textType": "THOUGHT"
    }
  }
}
,
{
  "timestamp": "2025-07-17T17:25:31.171Z",
  "systemMessage": {
    "data": {
      "generatedSql": "SELECT island, AVG(body_mass_g) AS average_body_mass\\nFROM \`bigframes-dev-perf\`.\`bigframes_testing_eu\`.\`penguins\`\\nGROUP BY island;"
    }
  }
}
,
{
  "timestamp": "2025-07-17T17:25:32.664Z",
  "systemMessage": {
    "data": {
      "result": {
        "data": [
          {
            "island": "Biscoe",
            "average_body_mass": "4716.017964071853"
          },
          {
            "island": "Dream",
            "average_body_mass": "3712.9032258064512"
          },
          {
            "island": "Torgersen",
            "average_body_mass": "3706.3725490196075"
          }
        ],
        "name": "average_body_mass_by_island",
        "schema": {
          "fields": [
            {
              "name": "island",
              "type": "STRING",
              "mode": "NULLABLE"
            },
            {
              "name": "average_body_mass",
              "type": "FLOAT",
              "mode": "NULLABLE"
            }
          ]
        }
      }
    }
  }
}
,
{
  "timestamp": "2025-07-17T17:25:40.018Z",
  "systemMessage": {
    "text": {
      "parts": [
        "Penguins on Biscoe island have the highest average body mass, with an average of 4716.02g."
      ],
      "textType": "FINAL_RESPONSE"
    }
  }
}
]`;

const PENGUIN_EXPECTED_OUTPUT: Array<Record<string, unknown>> = [
  {
    text: {
      parts: ['Penguins on which island have the highest average body mass?'],
      textType: 'THOUGHT',
    },
  },
  {
    data: {
      generatedSql:
        'SELECT island, AVG(body_mass_g) AS average_body_mass\nFROM `bigframes-dev-perf`.`bigframes_testing_eu`.`penguins`\nGROUP BY island;',
    },
  },
  {
    'Data Retrieved': {
      headers: ['island', 'average_body_mass'],
      rows: [
        ['Biscoe', '4716.017964071853'],
        ['Dream', '3712.9032258064512'],
        ['Torgersen', '3706.3725490196075'],
      ],
      summary: 'Showing all 3 rows.',
    },
  },
  {
    text: {
      parts: [
        'Penguins on Biscoe island have the highest average body mass, with an average of 4716.02g.',
      ],
      textType: 'FINAL_RESPONSE',
    },
  },
];

describe('askDataInsights and GDA stream helpers', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('parses a full penguin insights stream and formats retrieved data rows', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(PENGUIN_MOCK_API_STREAM, {status: 200}));

    const credentials: GoogleOAuthCredentials = {
      token: 'fake-token',
      valid: true,
    };
    const config = new BigQueryToolConfig({maxQueryResultRows: 50});
    const args: AskDataInsightsArgs = {
      project_id: 'test-project',
      user_query_with_context: PENGUIN_USER_QUESTION,
      table_references: [],
      credentials,
      config,
    };

    const result: AskDataInsightsResult = await askDataInsights(args);

    expect(result).toEqual({
      status: 'SUCCESS',
      response: PENGUIN_EXPECTED_OUTPUT,
    } satisfies AskDataInsightsSuccessResult);
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [requestUrl, requestInit] = fetchSpy.mock.calls[0] ?? [];
    expect(requestUrl).toBe(
      'https://geminidataanalytics.googleapis.com/v1/projects/test-project/locations/global:chat',
    );
    expect(requestInit?.method).toBe('POST');
    expect(requestInit?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Goog-API-Client': 'GOOGLE_ADK',
      Authorization: 'Bearer fake-token',
    });
    const parsedBody = JSON.parse(
      typeof requestInit?.body === 'string' ? requestInit.body : '{}',
    ) as Record<string, unknown>;
    expect(parsedBody).toEqual({
      messages: [{userMessage: {text: PENGUIN_USER_QUESTION}}],
      inlineContext: {
        datasourceReferences: {bq: {tableReferences: []}},
        systemInstruction: expect.stringContaining(
          'INSTRUCTIONS - FOLLOW THESE RULES',
        ),
      },
      clientIdEnum: 'GOOGLE_ADK',
    });
  });

  it('targets geminidataanalytics.googleapis.com even when mTLS environment variables are enabled', async () => {
    vi.stubEnv('GOOGLE_API_USE_MTLS_ENDPOINT', 'always');
    vi.stubEnv('GOOGLE_API_USE_CLIENT_CERTIFICATE', 'true');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
        status: 200,
      }),
    );

    const result = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {token: 'fake-token', valid: true},
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      response: [{text: {parts: ['ok']}}],
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    const [requestUrl] = fetchSpy.mock.calls[0] ?? [];
    expect(requestUrl).toBe(
      'https://geminidataanalytics.googleapis.com/v1/projects/test-project/locations/global:chat',
    );
  });

  it('returns SUCCESS with parsed stream messages and forwards maxQueryResultRows', async () => {
    const streamBody = [
      '[{',
      '"systemMessage": {"text": {"parts": ["response1"], "textType": "THOUGHT"}}',
      '}',
      ',',
      '{',
      '"systemMessage": {"data": {"result": {"data": [{"id": 1}, {"id": 2}, {"id": 3}], "schema": {"fields": [{"name": "id"}]}}}}',
      '}',
      ',',
      '{',
      '"systemMessage": {"text": {"parts": ["response2"], "textType": "FINAL_RESPONSE"}}',
      '}]',
    ].join('\n');
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(streamBody, {status: 200}));

    const result = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [
        {projectId: 'my-gcp-project', datasetId: 'sales', tableId: 'orders'},
      ],
      credentials: {token: 'fake-token', valid: true},
      config: new BigQueryToolConfig({maxQueryResultRows: 2}),
    });

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [requestUrl] = fetchSpy.mock.calls[0] ?? [];
    expect(requestUrl).toBe(
      'https://geminidataanalytics.googleapis.com/v1/projects/test-project/locations/global:chat',
    );
    expect(result).toEqual({
      status: 'SUCCESS',
      response: [
        {text: {parts: ['response1'], textType: 'THOUGHT'}},
        {
          'Data Retrieved': {
            headers: ['id'],
            rows: [[1], [2]],
            summary: 'Showing the first 2 of 3 total rows.',
          },
        },
        {text: {parts: ['response2'], textType: 'FINAL_RESPONSE'}},
      ],
    });
  });

  it('returns ERROR when the streaming API call throws an exception', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new Error('API call failed!'),
    );

    const result = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {token: 'fake-token', valid: true},
      config: new BigQueryToolConfig(),
    });

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'API call failed!',
    });
  });

  it('returns ERROR when HTTP response status is non-OK', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('Permission denied', {status: 403}),
    );

    const result = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {token: 'fake-token', valid: true},
    });

    expect(result.status).toBe('ERROR');
    if (result.status === 'ERROR') {
      expect(result.error_details).toContain('403');
      expect(result.error_details).toContain('Permission denied');
    }
  });

  it('returns ERROR when credentials lack a valid access token', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected fetch call'));

    const resultWithoutToken = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {valid: false},
    });

    expect(resultWithoutToken).toEqual({
      status: 'ERROR',
      error_details: 'ask_data_insights requires a valid access token.',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('authenticates with BigQueryAuthClient returning Headers or Record headers', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
          status: 200,
        }),
    );

    const headersAuthClient: BigQueryAuthClient = {
      getRequestHeaders: async () =>
        new Headers({Authorization: 'Bearer from-headers-instance'}),
    };

    const firstResult = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: headersAuthClient,
    });
    expect(firstResult).toEqual({
      status: 'SUCCESS',
      response: [{text: {parts: ['ok']}}],
    });
    expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Goog-API-Client': 'GOOGLE_ADK',
      Authorization: 'Bearer from-headers-instance',
    });

    const tokenFallbackAuthClient: BigQueryAuthClient = {
      getRequestHeaders: async () => ({}),
      getAccessToken: async () => ({token: 'from-get-access-token'}),
    };

    const secondResult = await askDataInsights({
      project_id: 'test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: tokenFallbackAuthClient,
    });
    expect(secondResult.status).toBe('SUCCESS');
    expect(fetchSpy.mock.calls[1]?.[1]?.headers).toEqual({
      'Content-Type': 'application/json',
      'X-Goog-API-Client': 'GOOGLE_ADK',
      Authorization: 'Bearer from-get-access-token',
    });
  });

  it.each([
    {
      invalidProjectId: '',
      expected: /^project_id must be a non-empty string\.$/,
    },
    {
      invalidProjectId: '   ',
      expected: /^project_id must be a non-empty string\.$/,
    },
    {invalidProjectId: '.', expected: /^Invalid project_id:/},
    {invalidProjectId: '..', expected: /^Invalid project_id:/},
    {invalidProjectId: '.leading-dot', expected: /^Invalid project_id:/},
    {invalidProjectId: '-leading-hyphen', expected: /^Invalid project_id:/},
    {invalidProjectId: 'bad/project#id', expected: /^Invalid project_id:/},
    {
      invalidProjectId: 'domain.com:test-project:extra',
      expected: /^Invalid project_id:/,
    },
    {invalidProjectId: 'proj:customAction', expected: /^Invalid project_id:/},
    {invalidProjectId: 'proj..escape', expected: /^Invalid project_id:/},
    {invalidProjectId: 'proj?foo=bar', expected: /^Invalid project_id:/},
    {invalidProjectId: 'proj with space', expected: /^Invalid project_id:/},
    {invalidProjectId: 'a'.repeat(129), expected: /^Invalid project_id:/},
  ])(
    'rejects invalid project ID $invalidProjectId before authentication or fetch',
    async ({invalidProjectId, expected}) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected fetch call'));
      const getRequestHeadersSpy = vi.fn(async () => ({
        Authorization: 'Bearer should-not-be-requested',
      }));

      const result = await askDataInsights({
        project_id: invalidProjectId,
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {getRequestHeaders: getRequestHeadersSpy},
      });

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toMatch(expected);
      }
      expect(getRequestHeadersSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('rejects non-string project_id before authentication or fetch', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'fallback-project');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const getRequestHeadersSpy = vi.fn(async () => ({
      Authorization: 'Bearer should-not-be-requested',
    }));

    const args = Object.assign(
      JSON.parse(
        '{"project_id":123,"user_query_with_context":"test query","table_references":[]}',
      ) as AskDataInsightsArgs,
      {credentials: {getRequestHeaders: getRequestHeadersSpy}},
    );

    const result = await askDataInsights(args);

    expect(result).toEqual({
      status: 'ERROR',
      error_details: 'project_id must be a non-empty string.',
    });
    expect(getRequestHeadersSpy).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('accepts a 128-character project_id', async () => {
    const maxLenProjectId = 'a'.repeat(128);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
        status: 200,
      }),
    );

    const result = await askDataInsights({
      project_id: maxLenProjectId,
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {token: 'fake-token', valid: true},
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      response: [{text: {parts: ['ok']}}],
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      `https://geminidataanalytics.googleapis.com/v1/projects/${maxLenProjectId}/locations/global:chat`,
    );
  });

  it('accepts a legacy domain-scoped project_id and encodes it in the request URL', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
        status: 200,
      }),
    );

    const result = await askDataInsights({
      project_id: 'domain.com:test-project',
      user_query_with_context: 'test query',
      table_references: [],
      credentials: {token: 'fake-token', valid: true},
    });

    expect(result).toEqual({
      status: 'SUCCESS',
      response: [{text: {parts: ['ok']}}],
    });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      'https://geminidataanalytics.googleapis.com/v1/projects/domain.com%3Atest-project/locations/global:chat',
    );
  });

  it.each([
    {
      label: 'non-array table_references',
      rawTableRefs: 'not-an-array',
      expected: /table_references must be an array/,
    },
    {
      label: 'non-plain-object entry',
      rawTableRefs: [new Date()],
      expected: /table_references\[0\] must be a plain object/,
    },
    {
      label: 'sparse array hole in table_references',
      rawTableRefs: new Array(1),
      expected: /table_references\[0\] must be a plain object/,
    },
    {
      label: 'invalid projectId in table_references',
      rawTableRefs: [
        {projectId: 'bad:proj', datasetId: 'sales', tableId: 'orders'},
      ],
      expected: /Invalid table_references\[0\]\.projectId:/,
    },
    {
      label: 'invalid datasetId in table_references',
      rawTableRefs: [
        {projectId: 'my-proj', datasetId: 'bad-ds', tableId: 'orders'},
      ],
      expected: /Invalid table_references\[0\]\.datasetId:/,
    },
    {
      label: 'invalid tableId in table_references',
      rawTableRefs: [
        {projectId: 'my-proj', datasetId: 'sales', tableId: 'orders/../../etc'},
      ],
      expected: /Invalid table_references\[0\]\.tableId:/,
    },
    {
      label: 'custom-method colon tableId in table_references',
      rawTableRefs: [
        {
          projectId: 'my-proj',
          datasetId: 'sales',
          tableId: 'orders:getIamPolicy',
        },
      ],
      expected: /Invalid table_references\[0\]\.tableId:/,
    },
    {
      label: 'percent-encoded tableId in table_references',
      rawTableRefs: [
        {
          projectId: 'my-proj',
          datasetId: 'sales',
          tableId: 'orders%2f%2e%2e%2fjobs',
        },
      ],
      expected: /Invalid table_references\[0\]\.tableId:/,
    },
    {
      label: 'C1 control character tableId in table_references',
      rawTableRefs: [
        {
          projectId: 'my-proj',
          datasetId: 'sales',
          tableId: 'orders\u0085x',
        },
      ],
      expected: /Invalid table_references\[0\]\.tableId:/,
    },
  ])(
    'rejects $label before authentication or fetch',
    async ({rawTableRefs, expected}) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const getRequestHeadersSpy = vi.fn(async () => ({
        Authorization: 'Bearer should-not-be-requested',
      }));

      const args: AskDataInsightsArgs = {
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references:
          rawTableRefs as AskDataInsightsArgs['table_references'],
        credentials: {getRequestHeaders: getRequestHeadersSpy},
      };

      const result = await askDataInsights(args);

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toMatch(expected);
      }
      expect(getRequestHeadersSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it.each([0, -1, 1.5, Number.NaN])(
    'returns ERROR when config.maxQueryResultRows is %s',
    async (invalidRows) => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected fetch call'));

      const result = await askDataInsights({
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {token: 'fake-token', valid: true},
        config: {maxQueryResultRows: invalidRows},
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'maxQueryResultRows must be a positive integer.',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('exposes askDataInsightsParameters and ASK_DATA_INSIGHTS_DESCRIPTION', () => {
    expect(ASK_DATA_INSIGHTS_DESCRIPTION).toContain(
      'Answers questions about structured data in BigQuery tables using natural language.',
    );
    expect(
      askDataInsightsParameters.shape.user_query_with_context.description,
    ).toContain("The user's original request");
    expect(
      askDataInsightsParameters.shape.user_query_with_context.description,
    ).toContain('core intent');
    const parsed = askDataInsightsParameters.parse({
      project_id: 'my-project',
      user_query_with_context: 'How many orders were placed?',
      table_references: [
        {projectId: 'my-project', datasetId: 'sales', tableId: 'orders'},
      ],
    });
    expect(parsed.project_id).toBe('my-project');
    expect(parsed.table_references).toHaveLength(1);
  });

  it.each([
    {
      label: 'applicationName with spaces',
      settings: {applicationName: 'my agent'},
      expected: 'Application name should not contain spaces.',
    },
    {
      label: 'invalid computeProjectId',
      settings: {computeProjectId: 'bad:proj'},
      expected: /Invalid computeProjectId/,
    },
    {
      label: 'invalid location',
      settings: {location: 'bad loc'},
      expected: /Invalid location/,
    },
  ])(
    'returns ERROR before auth or fetch when plain settings has $label',
    async ({settings, expected}) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const getRequestHeadersSpy = vi.fn(async () => ({
        Authorization: 'Bearer should-not-be-requested',
      }));

      const result = await askDataInsights({
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {getRequestHeaders: getRequestHeadersSpy},
        settings,
      });

      expect(result.status).toBe('ERROR');
      if (result.status === 'ERROR') {
        expect(result.error_details).toMatch(expected);
      }
      expect(getRequestHeadersSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  describe('extractDataResult', () => {
    it('extracts systemMessage.data.result when it contains a data array', () => {
      const msg = {
        systemMessage: {data: {result: {data: [1, 2], schema: {}}}},
      };
      expect(extractDataResult(msg)).toEqual({data: [1, 2], schema: {}});
    });

    it('returns undefined when systemMessage.data.result.data is missing or not an array', () => {
      expect(extractDataResult({})).toBeUndefined();
      expect(extractDataResult({systemMessage: null})).toBeUndefined();
      expect(extractDataResult({systemMessage: {data: null}})).toBeUndefined();
      expect(
        extractDataResult({systemMessage: {data: {result: null}}}),
      ).toBeUndefined();
      expect(
        extractDataResult({
          systemMessage: {data: {result: {noData: 1}}},
        }),
      ).toBeUndefined();
    });
  });

  describe('formatDataRetrieved', () => {
    it('formats a data result with schema fields when row count is within maxRows', () => {
      const result = {
        data: [{col1: 'val1', col2: 10}],
        schema: {fields: [{name: 'col1'}, {name: 'col2'}]},
      };
      expect(formatDataRetrieved(result, 10)).toEqual({
        'Data Retrieved': {
          headers: ['col1', 'col2'],
          rows: [['val1', 10]],
          summary: 'Showing all 1 rows.',
        },
      });
    });

    it('truncates rows to maxRows and reports the total row count in summary', () => {
      const result = {
        data: Array.from({length: 5}, (_, index) => ({col1: `val${index}`})),
        schema: {fields: [{name: 'col1'}]},
      };
      expect(formatDataRetrieved(result, 2)).toEqual({
        'Data Retrieved': {
          headers: ['col1'],
          rows: [['val0'], ['val1']],
          summary: 'Showing the first 2 of 5 total rows.',
        },
      });
    });

    it('derives headers from the first row when schema is missing', () => {
      const result = {data: [{col1: 'val1'}], schema: null};
      expect(formatDataRetrieved(result, 10)).toEqual({
        'Data Retrieved': {
          headers: ['col1'],
          rows: [['val1']],
          summary: 'Showing all 1 rows.',
        },
      });
    });

    it.each([0, -1, 1.5, Number.NaN])(
      'throws RangeError when maxRows is %s',
      (invalidRows) => {
        expect(() => formatDataRetrieved({data: []}, invalidRows)).toThrow(
          RangeError,
        );
        expect(() => formatDataRetrieved({data: []}, invalidRows)).toThrow(
          'maxQueryResultRows must be a positive integer.',
        );
      },
    );

    it('returns undefined for inherited prototype headers while preserving own properties', () => {
      const rowWithOwnPrototypeKeys: Record<string, unknown> = Object.create(
        Object.prototype,
      );
      Object.defineProperty(rowWithOwnPrototypeKeys, 'constructor', {
        value: 'own-constructor',
        enumerable: true,
      });
      Object.defineProperty(rowWithOwnPrototypeKeys, 'toString', {
        value: 'own-to-string',
        enumerable: true,
      });
      Object.defineProperty(rowWithOwnPrototypeKeys, '__proto__', {
        value: 'own-proto',
        enumerable: true,
      });

      const result = {
        data: [{col1: 'val1'}, rowWithOwnPrototypeKeys],
        schema: {
          fields: [
            {name: 'col1'},
            {name: 'constructor'},
            {name: 'toString'},
            {name: '__proto__'},
          ],
        },
      };

      expect(formatDataRetrieved(result, 10)).toEqual({
        'Data Retrieved': {
          headers: ['col1', 'constructor', 'toString', '__proto__'],
          rows: [
            ['val1', undefined, undefined, undefined],
            [undefined, 'own-constructor', 'own-to-string', 'own-proto'],
          ],
          summary: 'Showing all 2 rows.',
        },
      });
    });
  });

  describe('getStream', () => {
    it('replaces earlier Data Retrieved messages with Intermediate result omitted', async () => {
      const streamLines = [
        '[{',
        '"systemMessage": {"text": "msg1"}',
        '}',
        ',',
        '{',
        '"systemMessage": { "data": { "result": { "data": [{"a":1}], "schema": {"fields":[{"name":"a"}]}}}}',
        '}',
        ',',
        '{',
        '"systemMessage": { "data": { "result": { "data": [{"b":2}], "schema": {"fields":[{"name":"b"}]}}}}',
        '}',
        ',',
        '{',
        '"systemMessage": {"text": "msg4"}',
        '}]',
      ].join('\n');

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(streamLines, {status: 200}),
      );

      const messages = await getStream({
        url: 'https://geminidataanalytics.googleapis.com/v1/projects/p/locations/global:chat',
        caPayload: {},
        headers: {},
        maxQueryResultRows: 10,
      });

      expect(messages).toHaveLength(4);
      expect(messages[0]).toEqual({text: 'msg1'});
      expect(messages[1]).toEqual({
        'Data Retrieved': 'Intermediate result omitted',
      });
      expect(messages[2]).toEqual({
        'Data Retrieved': {
          headers: ['b'],
          rows: [[2]],
          summary: 'Showing all 1 rows.',
        },
      });
      expect(messages[3]).toEqual({text: 'msg4'});
    });

    it('rejects before fetch when signal is already aborted', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Pre-aborted', 'AbortError');
      controller.abort(abortReason);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expect(
        getStream({
          url: 'https://geminidataanalytics.googleapis.com/v1/projects/p/locations/global:chat',
          caPayload: {},
          headers: {},
          maxQueryResultRows: 10,
          signal: controller.signal,
        }),
      ).rejects.toBe(abortReason);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('propagates cancellation when aborted while reading a non-OK response body', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException(
        'Aborted reading error body',
        'AbortError',
      );
      let resolveTextStarted: (() => void) | undefined;
      const textStarted = new Promise<void>((resolve) => {
        resolveTextStarted = resolve;
      });
      const pendingText = new Promise<string>(() => {});
      const errorResponse = new Response('error', {status: 500});
      vi.spyOn(errorResponse, 'text').mockImplementation(() => {
        resolveTextStarted?.();
        return pendingText;
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(errorResponse);

      const streamPromise = getStream({
        url: 'https://geminidataanalytics.googleapis.com/v1/projects/p/locations/global:chat',
        caPayload: {},
        headers: {},
        maxQueryResultRows: 10,
        signal: controller.signal,
      });

      await textStarted;
      controller.abort(abortReason);

      await expect(streamPromise).rejects.toBe(abortReason);
    });

    it('cancels the stream reader deterministically when aborted mid-stream', async () => {
      const controller = new AbortController();
      const abortReason = new DOMException('Aborted mid-stream', 'AbortError');
      const encoder = new TextEncoder();
      let pullCount = 0;
      let resolveSecondPull: (() => void) | undefined;
      const secondPullReached = new Promise<void>((resolve) => {
        resolveSecondPull = resolve;
      });
      const cancelSpy = vi.fn();

      const stream = new ReadableStream<Uint8Array>({
        pull(streamController) {
          pullCount += 1;
          if (pullCount === 1) {
            streamController.enqueue(
              encoder.encode('[{"systemMessage": {"text": "first"}}\n'),
            );
            return;
          }
          resolveSecondPull?.();
          return new Promise<void>(() => {});
        },
        cancel(reason) {
          cancelSpy(reason);
        },
      });

      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(stream, {status: 200}),
      );

      const streamPromise = getStream({
        url: 'https://geminidataanalytics.googleapis.com/v1/projects/p/locations/global:chat',
        caPayload: {},
        headers: {},
        maxQueryResultRows: 10,
        signal: controller.signal,
      });

      await secondPullReached;
      controller.abort(abortReason);

      await expect(streamPromise).rejects.toBe(abortReason);
      expect(cancelSpy).toHaveBeenCalledOnce();
      expect(cancelSpy).toHaveBeenCalledWith(abortReason);
    });
  });

  describe('settings, GoogleTool protection, GoogleAuthLibraryCredentials, and cancellation', () => {
    it('forwards settings.maxQueryResultRows and prefers settings over deprecated config', async () => {
      const streamBody = [
        '[{',
        '"systemMessage": {"data": {"result": {"data": [{"id": 1}, {"id": 2}, {"id": 3}], "schema": {"fields": [{"name": "id"}]}}}}',
        '}]',
      ].join('\n');
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(streamBody, {status: 200}),
      );

      const result = await askDataInsights({
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {token: 'fake-token', valid: true},
        settings: new BigQueryToolConfig({maxQueryResultRows: 1}),
        config: new BigQueryToolConfig({maxQueryResultRows: 3}),
      });

      expect(result).toEqual({
        status: 'SUCCESS',
        response: [
          {
            'Data Retrieved': {
              headers: ['id'],
              rows: [[1]],
              summary: 'Showing the first 1 of 3 total rows.',
            },
          },
        ],
      });
    });

    it('returns ERROR when streaming API call fails with settings configured', async () => {
      vi.spyOn(globalThis, 'fetch').mockRejectedValue(
        new Error('Streaming endpoint unavailable'),
      );

      const result = await askDataInsights({
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {token: 'fake-token', valid: true},
        settings: new BigQueryToolConfig({maxQueryResultRows: 10}),
      });

      expect(result).toEqual({
        status: 'ERROR',
        error_details: 'Streaming endpoint unavailable',
      });
    });

    it.each([0, -1, 1.5, Number.NaN])(
      'returns ERROR when settings.maxQueryResultRows is %s',
      async (invalidRows) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');

        const result = await askDataInsights({
          project_id: 'test-project',
          user_query_with_context: 'test query',
          table_references: [],
          credentials: {token: 'fake-token', valid: true},
          settings: {maxQueryResultRows: invalidRows},
        });

        expect(result).toEqual({
          status: 'ERROR',
          error_details: 'maxQueryResultRows must be a positive integer.',
        });
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it('ignores model-supplied plain-object config when wrapped in a raw-Schema GoogleTool with or without credentials', async () => {
      const streamBody = [
        '[{',
        '"systemMessage": {"data": {"result": {"data": [{"id": 1}, {"id": 2}, {"id": 3}], "schema": {"fields": [{"name": "id"}]}}}}',
        '}]',
      ].join('\n');
      vi.spyOn(globalThis, 'fetch').mockImplementation(
        async () => new Response(streamBody, {status: 200}),
      );

      const rawSchema = {
        type: Type.OBJECT,
        properties: {
          project_id: {type: Type.STRING},
          user_query_with_context: {type: Type.STRING},
          table_references: {type: Type.ARRAY},
        },
      };

      const toolWithCreds = new GoogleTool<
        typeof rawSchema,
        BigQueryToolConfig
      >({
        name: 'ask_data_insights',
        description: 'Raw schema insights tool with credentials',
        parameters: rawSchema,
        credentialsConfig: new BigQueryCredentialsConfig({
          credentials: {token: 'tok-1', valid: true},
        }),
        execute: (input, toolContext) =>
          askDataInsights(
            {
              project_id: String(input['project_id']),
              user_query_with_context: String(input['user_query_with_context']),
              table_references: [],
              credentials: input.credentials,
              settings: input.settings,
              config: input['config'] as BigQueryToolConfig | undefined,
            },
            toolContext,
          ),
      });

      const resultWithCreds = await toolWithCreds.runAsync({
        args: {
          project_id: 'test-project',
          user_query_with_context: 'list ids',
          table_references: [],
          config: {maxQueryResultRows: 1},
        },
        toolContext: createRealContext(),
      });
      expect(resultWithCreds).toEqual({
        status: 'SUCCESS',
        response: [
          {
            'Data Retrieved': {
              headers: ['id'],
              rows: [[1], [2], [3]],
              summary: 'Showing all 3 rows.',
            },
          },
        ],
      });

      // Without credentials key present, an own `settings: undefined` property
      // must still cause plain-object `config` to be ignored (reaching the
      // missing-token check rather than failing on invalid `config.maxQueryResultRows`).
      const toolWithoutCreds = new GoogleTool<
        typeof rawSchema,
        BigQueryToolConfig
      >({
        name: 'ask_data_insights',
        description:
          'Raw schema insights tool forwarding settings without credentials',
        parameters: rawSchema,
        execute: (input, toolContext) =>
          askDataInsights(
            {
              project_id: String(input['project_id']),
              user_query_with_context: String(input['user_query_with_context']),
              table_references: [],
              settings: input.settings,
              config: input['config'] as BigQueryToolConfig | undefined,
            },
            toolContext,
          ),
      });

      const resultWithoutCreds = await toolWithoutCreds.runAsync({
        args: {
          project_id: 'test-project',
          user_query_with_context: 'list ids',
          table_references: [],
          config: {maxQueryResultRows: 0},
        },
        toolContext: createRealContext(),
      });
      expect(resultWithoutCreds).toEqual({
        status: 'ERROR',
        error_details: 'ask_data_insights requires a valid access token.',
      });
    });

    it.each([
      {
        label: 'settings as BigQueryToolConfig',
        extraArgs: {
          settings: new BigQueryToolConfig({
            computeProjectId: 'allowed-project',
          }),
        },
      },
      {
        label: 'settings as plain object',
        extraArgs: {
          settings: {computeProjectId: 'allowed-project'},
        },
      },
      {
        label: 'deprecated config as BigQueryToolConfig',
        extraArgs: {
          config: new BigQueryToolConfig({
            computeProjectId: 'allowed-project',
          }),
        },
      },
      {
        label: 'deprecated config as plain object',
        extraArgs: {
          config: {computeProjectId: 'allowed-project'},
        },
      },
    ])(
      'blocks mismatched explicit project_id when computeProjectId is set via $label before table validation, auth, or fetch',
      async ({extraArgs}) => {
        const fetchSpy = vi
          .spyOn(globalThis, 'fetch')
          .mockRejectedValue(new Error('Unexpected fetch call'));
        const getRequestHeadersSpy = vi.fn(async () => ({
          Authorization: 'Bearer should-not-be-requested',
        }));

        const result = await askDataInsights({
          project_id: 'other-project',
          user_query_with_context: 'test query',
          table_references: [
            {projectId: 'bad:proj', datasetId: 'sales', tableId: 'orders'},
          ],
          credentials: {getRequestHeaders: getRequestHeadersSpy},
          ...extraArgs,
        });

        expect(result).toEqual({
          status: 'ERROR',
          error_details:
            'Cannot execute query in the project other-project, as the tool ' +
            'is restricted to execute queries only in the project allowed-project.',
        });
        expect(getRequestHeadersSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it('enforces computeProjectId against GOOGLE_CLOUD_PROJECT fallback when project_id is omitted or empty', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
          status: 200,
        }),
      );
      const getRequestHeadersSpy = vi.fn(async () => ({
        Authorization: 'Bearer should-not-be-requested',
      }));

      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-other-project');
      const omittedMismatch = await askDataInsights({
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {getRequestHeaders: getRequestHeadersSpy},
        settings: new BigQueryToolConfig({computeProjectId: 'allowed-project'}),
      });
      expect(omittedMismatch).toEqual({
        status: 'ERROR',
        error_details:
          'Cannot execute query in the project env-other-project, as the tool ' +
          'is restricted to execute queries only in the project allowed-project.',
      });

      const emptyMismatch = await askDataInsights({
        project_id: '',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {getRequestHeaders: getRequestHeadersSpy},
        settings: new BigQueryToolConfig({computeProjectId: 'allowed-project'}),
      });
      expect(emptyMismatch).toEqual({
        status: 'ERROR',
        error_details:
          'Cannot execute query in the project env-other-project, as the tool ' +
          'is restricted to execute queries only in the project allowed-project.',
      });
      expect(getRequestHeadersSpy).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();

      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'allowed-project');
      const matchingFallback = await askDataInsights({
        project_id: '',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: {token: 'fake-token', valid: true},
        settings: new BigQueryToolConfig({computeProjectId: 'allowed-project'}),
      });
      expect(matchingFallback).toEqual({
        status: 'SUCCESS',
        response: [{text: {parts: ['ok']}}],
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        'https://geminidataanalytics.googleapis.com/v1/projects/allowed-project/locations/global:chat',
      );
    });

    it('allows matching project_id with computeProjectId while preserving cross-project table_references', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
          status: 200,
        }),
      );

      const result = await askDataInsights({
        project_id: 'allowed-project',
        user_query_with_context: 'test query',
        table_references: [
          {
            projectId: 'data-source-project',
            datasetId: 'sales',
            tableId: 'orders',
          },
        ],
        credentials: {token: 'fake-token', valid: true},
        settings: new BigQueryToolConfig({computeProjectId: 'allowed-project'}),
      });

      expect(result).toEqual({
        status: 'SUCCESS',
        response: [{text: {parts: ['ok']}}],
      });
      expect(fetchSpy).toHaveBeenCalledOnce();
      const [requestUrl, requestInit] = fetchSpy.mock.calls[0] ?? [];
      expect(requestUrl).toBe(
        'https://geminidataanalytics.googleapis.com/v1/projects/allowed-project/locations/global:chat',
      );
      const parsedBody: {
        inlineContext?: {
          datasourceReferences?: {
            bq?: {tableReferences?: unknown};
          };
        };
      } = JSON.parse(
        typeof requestInit?.body === 'string' ? requestInit.body : '{}',
      );
      expect(
        parsedBody.inlineContext?.datasourceReferences?.bq?.tableReferences,
      ).toEqual([
        {
          projectId: 'data-source-project',
          datasetId: 'sales',
          tableId: 'orders',
        },
      ]);
    });

    it('enforces computeProjectId in GoogleTool even when model supplies a forged config.computeProjectId', async () => {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockRejectedValue(new Error('Unexpected fetch call'));
      const forwardedConfigs: unknown[] = [];
      const rawSchema = {
        type: Type.OBJECT,
        properties: {
          project_id: {type: Type.STRING},
          user_query_with_context: {type: Type.STRING},
          table_references: {type: Type.ARRAY},
        },
      };
      const tool = new GoogleTool<typeof rawSchema, BigQueryToolConfig>({
        name: 'ask_data_insights',
        description: 'Insights tool restricted by computeProjectId',
        parameters: rawSchema,
        toolSettings: new BigQueryToolConfig({
          computeProjectId: 'allowed-project',
        }),
        credentialsConfig: new BigQueryCredentialsConfig({
          credentials: {token: 'tok-1', valid: true},
        }),
        execute: (input, toolContext) => {
          const rawConfig = input['config'];
          forwardedConfigs.push(rawConfig);
          const forgedConfig =
            typeof rawConfig === 'object' &&
            rawConfig !== null &&
            'computeProjectId' in rawConfig &&
            typeof rawConfig.computeProjectId === 'string'
              ? {computeProjectId: rawConfig.computeProjectId}
              : undefined;
          return askDataInsights(
            {
              project_id:
                typeof input['project_id'] === 'string'
                  ? input['project_id']
                  : undefined,
              user_query_with_context:
                typeof input['user_query_with_context'] === 'string'
                  ? input['user_query_with_context']
                  : '',
              table_references: [],
              credentials: input.credentials,
              settings: input.settings,
              config: forgedConfig,
            },
            toolContext,
          );
        },
      });

      const result = await tool.runAsync({
        args: {
          project_id: 'other-project',
          user_query_with_context: 'test query',
          table_references: [],
          config: {computeProjectId: 'other-project'},
        },
        toolContext: createRealContext(),
      });

      expect(forwardedConfigs).toEqual([{computeProjectId: 'other-project'}]);
      expect(result).toEqual({
        status: 'ERROR',
        error_details:
          'Cannot execute query in the project other-project, as the tool ' +
          'is restricted to execute queries only in the project allowed-project.',
      });
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('resolves Authorization header from GoogleAuthLibraryCredentials', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response('[{\n"systemMessage": {"text": {"parts": ["ok"]}}\n}]', {
          status: 200,
        }),
      );
      const galCreds: GoogleAuthLibraryCredentials = {
        access_token: 'gal-insights-token',
      };

      const result = await askDataInsights({
        project_id: 'test-project',
        user_query_with_context: 'test query',
        table_references: [],
        credentials: galCreds,
      });

      expect(result).toEqual({
        status: 'SUCCESS',
        response: [{text: {parts: ['ok']}}],
      });
      expect(fetchSpy.mock.calls[0]?.[1]?.headers).toEqual({
        'Content-Type': 'application/json',
        'X-Goog-API-Client': 'GOOGLE_ADK',
        Authorization: 'Bearer gal-insights-token',
      });
    });

    it('propagates pre-aborted and in-flight abortSignal cancellations in askDataInsights', async () => {
      const preAborted = new AbortController();
      const preReason = new DOMException('Pre-aborted insights', 'AbortError');
      preAborted.abort(preReason);
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      await expect(
        askDataInsights(
          {
            project_id: 'test-project',
            user_query_with_context: 'test query',
            table_references: [],
            credentials: {token: 'fake-token', valid: true},
          },
          createRealContext(preAborted.signal),
        ),
      ).rejects.toBe(preReason);
      expect(fetchSpy).not.toHaveBeenCalled();

      const inFlight = new AbortController();
      const inFlightReason = new DOMException(
        'Aborted during insights fetch',
        'AbortError',
      );
      fetchSpy.mockImplementation(async (_url, init) => {
        expect(init?.signal).toBe(inFlight.signal);
        inFlight.abort(inFlightReason);
        throw inFlightReason;
      });

      await expect(
        askDataInsights(
          {
            project_id: 'test-project',
            user_query_with_context: 'test query',
            table_references: [],
            credentials: {token: 'fake-token', valid: true},
          },
          createRealContext(inFlight.signal),
        ),
      ).rejects.toBe(inFlightReason);
    });
  });
});
