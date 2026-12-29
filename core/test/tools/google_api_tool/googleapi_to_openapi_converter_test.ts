/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  createSession,
  InputValidationError,
  InvocationContext,
  LlmAgent,
  OpenAPIToolset,
  PluginManager,
} from '@google/adk';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {OpenAPIV3} from 'openapi-types';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  convertInfo,
  convertMethods,
  convertOperation,
  convertParameterSchema,
  convertResources,
  convertSchemaObject,
  convertSchemas,
  convertSecuritySchemes,
  convertServers,
  extractPathParameters,
  GoogleApiToOpenApiConverter,
  normalizeGoogleSchemaRef,
  type GoogleApiParameter,
  type GoogleApiSchema,
  type GoogleApiSpec,
} from '../../../src/tools/google_api_tool/googleapi_to_openapi_converter.js';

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

function createCalendarApiSpec(): GoogleApiSpec {
  return {
    kind: 'discovery#restDescription',
    id: 'calendar:v3',
    name: 'calendar',
    version: 'v3',
    title: 'Google Calendar API',
    description: 'Accesses the Google Calendar API',
    documentationLink: 'https://developers.google.com/calendar/',
    protocol: 'rest',
    rootUrl: 'https://www.googleapis.com/',
    servicePath: 'calendar/v3/',
    auth: {
      oauth2: {
        scopes: {
          'https://www.googleapis.com/auth/calendar': {
            description: 'Full access to Google Calendar',
          },
          'https://www.googleapis.com/auth/calendar.readonly': {
            description: 'Read-only access to Google Calendar',
          },
        },
      },
    },
    schemas: {
      Calendar: {
        type: 'object',
        description: 'A calendar resource',
        properties: {
          id: {
            type: 'string',
            description: 'Calendar identifier',
          },
          summary: {
            type: 'string',
            description: 'Calendar summary',
            required: true,
          },
          timeZone: {
            type: 'string',
            description: 'Calendar timezone',
          },
        },
      },
      Event: {
        type: 'object',
        description: 'An event resource',
        properties: {
          id: {type: 'string', description: 'Event identifier'},
          summary: {type: 'string', description: 'Event summary'},
          start: {$ref: 'EventDateTime'},
          end: {$ref: 'EventDateTime'},
          attendees: {
            type: 'array',
            description: 'Event attendees',
            items: {$ref: 'EventAttendee'},
          },
        },
      },
      EventDateTime: {
        type: 'object',
        description: 'Date/time for an event',
        properties: {
          dateTime: {
            type: 'string',
            format: 'date-time',
            description: 'Date/time in RFC3339 format',
          },
          timeZone: {
            type: 'string',
            description: 'Timezone for the date/time',
          },
        },
      },
      EventAttendee: {
        type: 'object',
        description: 'An attendee of an event',
        properties: {
          email: {type: 'string', description: 'Attendee email'},
          responseStatus: {
            type: 'string',
            description: 'Response status',
            enum: ['needsAction', 'declined', 'tentative', 'accepted'],
          },
        },
      },
    },
    resources: {
      calendars: {
        methods: {
          get: {
            id: 'calendar.calendars.get',
            path: 'calendars/{calendarId}',
            httpMethod: 'GET',
            description: 'Returns metadata for a calendar.',
            parameters: {
              calendarId: {
                type: 'string',
                description: 'Calendar identifier',
                required: true,
                location: 'path',
              },
            },
            response: {$ref: 'Calendar'},
            scopes: [
              'https://www.googleapis.com/auth/calendar',
              'https://www.googleapis.com/auth/calendar.readonly',
            ],
          },
          insert: {
            id: 'calendar.calendars.insert',
            path: 'calendars',
            httpMethod: 'POST',
            description: 'Creates a secondary calendar.',
            request: {$ref: 'Calendar'},
            response: {$ref: 'Calendar'},
            scopes: ['https://www.googleapis.com/auth/calendar'],
          },
        },
        resources: {
          events: {
            methods: {
              list: {
                id: 'calendar.events.list',
                path: 'calendars/{calendarId}/events',
                httpMethod: 'GET',
                description: 'Returns events on the specified calendar.',
                parameters: {
                  calendarId: {
                    type: 'string',
                    description: 'Calendar identifier',
                    required: true,
                    location: 'path',
                  },
                  maxResults: {
                    type: 'integer',
                    description: 'Maximum number of events returned',
                    format: 'int32',
                    minimum: '1',
                    maximum: '2500',
                    default: '250',
                    location: 'query',
                  },
                  orderBy: {
                    type: 'string',
                    description: 'Order of the events returned',
                    enum: ['startTime', 'updated'],
                    location: 'query',
                  },
                },
                response: {$ref: 'Events'},
                scopes: [
                  'https://www.googleapis.com/auth/calendar',
                  'https://www.googleapis.com/auth/calendar.readonly',
                ],
              },
            },
          },
        },
      },
    },
  };
}

function createPreparedOpenapiSpec(): OpenAPIV3.Document {
  return {
    openapi: '3.0.0',
    info: {} as OpenAPIV3.InfoObject,
    servers: [],
    paths: {},
    components: {schemas: {}, securitySchemes: {}},
  };
}

// TestGoogleApiToOpenApiConverter
describe('GoogleApiToOpenApiConverter', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // test_init
  it('initializes with API name and version', () => {
    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    expect(converter).toBeDefined();
  });

  // test_fetch_google_api_spec
  it('fetches the Google API discovery spec from the discovery URL', async () => {
    const calendarApiSpec = createCalendarApiSpec();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => calendarApiSpec,
    } as Response);

    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    await converter.fetchGoogleApiSpec();

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.googleapis.com/discovery/v1/apis/calendar/v3/rest',
    );
  });

  // test_fetch_google_api_spec_error
  it('throws an HTTP error when fetching the Google API spec fails', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({}),
    } as Response);

    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    await expect(converter.fetchGoogleApiSpec()).rejects.toThrow(
      'HTTP Error 404',
    );
  });

  // test_convert_info
  it('converts API metadata into OpenAPI info and externalDocs', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    convertInfo(calendarApiSpec, openapiSpec, 'calendar', 'v3');

    const info = openapiSpec.info;
    expect(info.title).toBe('Google Calendar API');
    expect(info.description).toBe('Accesses the Google Calendar API');
    expect(info.version).toBe('v3');
    expect(info.termsOfService).toBe('https://developers.google.com/calendar/');

    const externalDocs = openapiSpec.externalDocs;
    expect(externalDocs?.url).toBe('https://developers.google.com/calendar/');
  });

  // test_convert_servers
  it('converts rootUrl and servicePath into OpenAPI servers', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    convertServers(calendarApiSpec, openapiSpec, 'calendar', 'v3');

    const servers = openapiSpec.servers ?? [];
    expect(servers.length).toBe(1);
    expect(servers[0].url).toBe('https://www.googleapis.com/calendar/v3');
    expect(servers[0].description).toBe('calendar v3 API');
  });

  // test_convert_security_schemes
  it('converts OAuth2 scopes and adds apiKey to securitySchemes', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    convertSecuritySchemes(calendarApiSpec, openapiSpec);

    const securitySchemes = openapiSpec.components?.securitySchemes ?? {};

    expect('oauth2' in securitySchemes).toBe(true);
    const oauth2 = securitySchemes['oauth2'] as OpenAPIV3.OAuth2SecurityScheme;
    expect(oauth2.type).toBe('oauth2');

    const scopes = oauth2.flows.authorizationCode?.scopes ?? {};
    expect('https://www.googleapis.com/auth/calendar' in scopes).toBe(true);
    expect('https://www.googleapis.com/auth/calendar.readonly' in scopes).toBe(
      true,
    );

    expect('apiKey' in securitySchemes).toBe(true);
    const apiKey = securitySchemes['apiKey'] as OpenAPIV3.ApiKeySecurityScheme;
    expect(apiKey.type).toBe('apiKey');
    expect(apiKey.in).toBe('query');
    expect(apiKey.name).toBe('key');
  });

  // test_convert_schemas
  it('converts discovery schemas and nested references into component schemas', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    convertSchemas(calendarApiSpec, openapiSpec);

    const schemas = openapiSpec.components?.schemas ?? {};

    expect('Calendar' in schemas).toBe(true);
    const calendarSchema = schemas['Calendar'] as OpenAPIV3.SchemaObject;
    expect(calendarSchema.type).toBe('object');
    expect(calendarSchema.description).toBe('A calendar resource');
    expect(calendarSchema.required).toContain('summary');

    expect('Event' in schemas).toBe(true);
    const eventSchema = schemas['Event'] as OpenAPIV3.SchemaObject;
    const startProp = eventSchema.properties?.[
      'start'
    ] as OpenAPIV3.ReferenceObject;
    expect(startProp.$ref).toBe('#/components/schemas/EventDateTime');

    const attendeesSchema = eventSchema.properties?.[
      'attendees'
    ] as OpenAPIV3.ArraySchemaObject;
    expect(attendeesSchema.type).toBe('array');
    expect((attendeesSchema.items as OpenAPIV3.ReferenceObject).$ref).toBe(
      '#/components/schemas/EventAttendee',
    );

    const attendeeSchema = schemas['EventAttendee'] as OpenAPIV3.SchemaObject;
    const responseStatus = attendeeSchema.properties?.[
      'responseStatus'
    ] as OpenAPIV3.SchemaObject;
    expect(responseStatus.enum).toContain('accepted');
  });

  // test_convert_schema_object
  it('converts object, array, ref, and enum schema definitions', () => {
    const cases: Array<{
      schemaDef: GoogleApiSchema;
      expectedType: string | undefined;
      expectedAttrs: Record<string, unknown>;
    }> = [
      {
        schemaDef: {
          type: 'object',
          description: 'Test object',
          properties: {
            id: {type: 'string', required: true},
            name: {type: 'string'},
          },
        },
        expectedType: 'object',
        expectedAttrs: {description: 'Test object', required: ['id']},
      },
      {
        schemaDef: {
          type: 'array',
          description: 'Test array',
          items: {type: 'string'},
        },
        expectedType: 'array',
        expectedAttrs: {description: 'Test array', items: {type: 'string'}},
      },
      {
        schemaDef: {$ref: 'Calendar'},
        expectedType: undefined,
        expectedAttrs: {$ref: '#/components/schemas/Calendar'},
      },
      {
        schemaDef: {type: 'string', enum: ['value1', 'value2']},
        expectedType: 'string',
        expectedAttrs: {enum: ['value1', 'value2']},
      },
    ];

    for (const {schemaDef, expectedType, expectedAttrs} of cases) {
      const converted = convertSchemaObject(schemaDef) as Record<
        string,
        unknown
      >;
      if (expectedType) {
        expect(converted['type']).toBe(expectedType);
      }
      for (const [key, value] of Object.entries(expectedAttrs)) {
        expect(converted[key]).toEqual(value);
      }
    }
  });

  // test_extract_path_parameters
  it('extracts path parameter names from URL templates', () => {
    const cases: Array<{path: string; expectedParams: string[]}> = [
      {
        path: '/calendars/{calendarId}/events/{eventId}',
        expectedParams: ['calendarId', 'eventId'],
      },
      {
        path: '/calendars/events',
        expectedParams: [],
      },
      {
        path: '/users/{userId}/calendars/default',
        expectedParams: ['userId'],
      },
    ];

    for (const {path: urlPath, expectedParams} of cases) {
      const params = extractPathParameters(urlPath);
      expect(new Set(params)).toEqual(new Set(expectedParams));
      expect(params.length).toBe(expectedParams.length);
    }
  });

  // test_convert_parameter_schema
  it('converts parameter pattern, integer format, and enum attributes', () => {
    const cases: Array<{
      paramData: GoogleApiParameter;
      expectedResult: Record<string, unknown>;
    }> = [
      {
        paramData: {
          type: 'string',
          description: 'String parameter',
          pattern: '^[a-z]+$',
        },
        expectedResult: {type: 'string', pattern: '^[a-z]+$'},
      },
      {
        paramData: {type: 'integer', format: 'int32', default: '10'},
        expectedResult: {type: 'integer', format: 'int32', default: '10'},
      },
      {
        paramData: {type: 'string', enum: ['option1', 'option2']},
        expectedResult: {type: 'string', enum: ['option1', 'option2']},
      },
      {
        paramData: {type: 'integer', format: 'int32', repeated: true},
        expectedResult: {
          type: 'array',
          items: {type: 'integer', format: 'int32'},
        },
      },
      {
        paramData: {
          type: 'string',
          enum: ['default', 'outOfOffice'],
          pattern: '^[a-zA-Z]+$',
          repeated: true,
        },
        expectedResult: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['default', 'outOfOffice'],
            pattern: '^[a-zA-Z]+$',
          },
        },
      },
    ];

    for (const {paramData, expectedResult} of cases) {
      const converted = convertParameterSchema(paramData) as Record<
        string,
        unknown
      >;
      expect(converted).toEqual(expectedResult);
    }
  });

  // test_convert
  it('fetches and converts a discovery spec into a complete OpenAPI document', async () => {
    const calendarApiSpec = createCalendarApiSpec();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => calendarApiSpec,
    } as Response);

    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    const result = await converter.convert();

    expect(result.openapi).toBe('3.0.0');
    expect('info' in result).toBe(true);
    expect('servers' in result).toBe(true);
    expect('paths' in result).toBe(true);
    expect('components' in result).toBe(true);

    const paths = result.paths;
    expect('/calendars/{calendarId}' in paths).toBe(true);
    const calendarPath = paths['/calendars/{calendarId}'];
    expect(calendarPath?.get).toBeDefined();

    expect('/calendars/{calendarId}/events' in paths).toBe(true);

    const getCalendar = calendarPath?.get;
    expect(getCalendar?.operationId).toBe('calendar.calendars.get');
    expect(getCalendar?.parameters).toBeDefined();

    const insertCalendar = paths['/calendars']?.post;
    expect(insertCalendar?.requestBody).toBeDefined();
    const requestBody =
      insertCalendar?.requestBody as OpenAPIV3.RequestBodyObject;
    const requestSchema = requestBody.content['application/json']
      .schema as OpenAPIV3.ReferenceObject;
    expect(requestSchema.$ref).toBe('#/components/schemas/Calendar');

    const response200 = getCalendar?.responses?.[
      '200'
    ] as OpenAPIV3.ResponseObject;
    const responseSchema = response200.content?.['application/json']
      ?.schema as OpenAPIV3.ReferenceObject;
    expect(responseSchema.$ref).toBe('#/components/schemas/Calendar');
  });

  // test_convert_methods
  it('converts resource methods into OpenAPI paths, parameters, and bodies', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    const methods = calendarApiSpec.resources?.['calendars']?.methods ?? {};
    convertMethods(methods, '/calendars', openapiSpec);

    const paths = openapiSpec.paths;
    expect('/calendars/{calendarId}' in paths).toBe(true);
    const getMethod = paths['/calendars/{calendarId}']?.get;
    expect(getMethod?.operationId).toBe('calendar.calendars.get');

    const params = (getMethod?.parameters ?? []) as OpenAPIV3.ParameterObject[];
    const paramNames = params.map((p) => p.name);
    expect(paramNames).toContain('calendarId');

    expect('/calendars' in paths).toBe(true);
    const postMethod = paths['/calendars']?.post;
    expect(postMethod?.operationId).toBe('calendar.calendars.insert');

    const requestBody = postMethod?.requestBody as OpenAPIV3.RequestBodyObject;
    const requestRef = requestBody.content['application/json']
      .schema as OpenAPIV3.ReferenceObject;
    expect(requestRef.$ref).toBe('#/components/schemas/Calendar');

    const response200 = postMethod?.responses?.[
      '200'
    ] as OpenAPIV3.ResponseObject;
    const responseRef = response200.content?.['application/json']
      ?.schema as OpenAPIV3.ReferenceObject;
    expect(responseRef.$ref).toBe('#/components/schemas/Calendar');
  });

  // test_convert_resources
  it('recursively converts nested resources into OpenAPI path operations', () => {
    const calendarApiSpec = createCalendarApiSpec();
    const openapiSpec = createPreparedOpenapiSpec();
    convertResources(calendarApiSpec.resources ?? {}, openapiSpec);

    const paths = openapiSpec.paths;
    expect('/calendars/{calendarId}' in paths).toBe(true);
    expect('/calendars/{calendarId}/events' in paths).toBe(true);

    const eventsMethod = paths['/calendars/{calendarId}/events']?.get;
    expect(eventsMethod?.operationId).toBe('calendar.events.list');

    const params = (eventsMethod?.parameters ??
      []) as OpenAPIV3.ParameterObject[];
    const paramNames = params.map((p) => p.name);
    expect(paramNames).toContain('calendarId');
    expect(paramNames).toContain('maxResults');
    expect(paramNames).toContain('orderBy');
  });

  // test_integration_calendar_api
  it('converts the full Calendar API discovery spec end-to-end', async () => {
    const calendarApiSpec = createCalendarApiSpec();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => calendarApiSpec,
    } as Response);

    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    const openapiSpec = await converter.convert();

    expect(openapiSpec.info.title).toBe('Google Calendar API');
    expect(openapiSpec.servers?.[0].url).toBe(
      'https://www.googleapis.com/calendar/v3',
    );

    const securitySchemes = openapiSpec.components?.securitySchemes ?? {};
    expect('oauth2' in securitySchemes).toBe(true);
    expect('apiKey' in securitySchemes).toBe(true);

    const schemas = openapiSpec.components?.schemas ?? {};
    expect('Calendar' in schemas).toBe(true);
    expect('Event' in schemas).toBe(true);
    expect('EventDateTime' in schemas).toBe(true);

    const paths = openapiSpec.paths;
    expect('/calendars/{calendarId}' in paths).toBe(true);
    expect('/calendars' in paths).toBe(true);
    expect('/calendars/{calendarId}/events' in paths).toBe(true);

    const getEvents = paths['/calendars/{calendarId}/events']?.get;
    expect(getEvents?.operationId).toBe('calendar.events.list');

    const params = (getEvents?.parameters ?? []) as OpenAPIV3.ParameterObject[];
    const paramDict = Object.fromEntries(params.map((p) => [p.name, p]));
    expect('maxResults' in paramDict).toBe(true);
    const maxResults = paramDict['maxResults'];
    expect(maxResults.in).toBe('query');
    const maxResultsSchema = maxResults.schema as OpenAPIV3.SchemaObject;
    expect(maxResultsSchema.type).toBe('integer');
    expect(maxResultsSchema.default).toBe('250');
  });
});

describe('GoogleApiToOpenApiConverter additional branch coverage', () => {
  let tempDir: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    if (tempDir) {
      fs.rmSync(tempDir, {recursive: true, force: true});
      tempDir = undefined;
    }
  });

  it('converts any schema type into oneOf and handles hash-prefixed refs', () => {
    const anySchema = convertSchemaObject({
      type: 'any',
      description: 'Arbitrary value',
      default: 'fallback',
      pattern: '.*',
      format: 'custom',
    }) as Record<string, unknown>;

    expect(anySchema['oneOf']).toEqual([
      {type: 'object'},
      {type: 'array'},
      {type: 'string'},
      {type: 'number'},
      {type: 'boolean'},
      {type: 'null'},
    ]);
    expect(anySchema['description']).toBe('Arbitrary value');
    expect(anySchema['default']).toBe('fallback');
    expect(anySchema['pattern']).toBe('.*');
    expect(anySchema['format']).toBe('custom');

    expect(normalizeGoogleSchemaRef('#Event')).toBe(
      '#/components/schemas/Event',
    );
    expect(normalizeGoogleSchemaRef('Event')).toBe(
      '#/components/schemas/Event',
    );
  });

  it('throws when fetched spec is empty and saves converted spec to disk', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({}),
    } as Response);

    const emptyConverter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    await expect(emptyConverter.fetchGoogleApiSpec()).rejects.toThrow(
      'Failed to retrieve API specification',
    );

    const calendarApiSpec = createCalendarApiSpec();
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => calendarApiSpec,
    } as Response);
    const converter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    await converter.convert();

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'google-api-spec-'));
    const outFile = path.join(tempDir, 'openapi_spec.json');
    converter.saveOpenapiSpec(outFile);

    const saved = JSON.parse(
      fs.readFileSync(outFile, 'utf-8'),
    ) as OpenAPIV3.Document;
    expect(saved.info.title).toBe('Google Calendar API');
  });

  it('extracts path parameters from custom-verb and {+resource} segments and resolves URLs without literal placeholders', async () => {
    expect(
      extractPathParameters('/v1/documents/{documentId}:batchUpdate'),
    ).toEqual(['documentId']);
    expect(extractPathParameters('/{+resource}:getIamPolicy')).toEqual([
      'resource',
    ]);
    expect(
      extractPathParameters(
        '/v4/spreadsheets/{spreadsheetId}/values/{range}:append',
      ),
    ).toEqual(['spreadsheetId', 'range']);

    const directOp = convertOperation(
      {
        id: 'custom.method',
        parameters: {
          itemId: {type: 'string', location: 'path'},
          traceHeader: {type: 'string', location: 'header', required: false},
        },
      },
      [],
    );
    expect(directOp.parameters).toEqual([
      {
        name: 'itemId',
        in: 'path',
        description: '',
        required: true,
        schema: {type: 'string'},
      },
      {
        name: 'traceHeader',
        in: 'header',
        description: '',
        required: false,
        schema: {type: 'string'},
      },
    ]);

    const customDocsSpec: GoogleApiSpec = {
      rootUrl: 'https://docs.googleapis.com/',
      servicePath: '',
      resources: {
        documents: {
          methods: {
            batchUpdate: {
              id: 'docs.documents.batchUpdate',
              path: 'v1/documents/{documentId}:batchUpdate',
              httpMethod: 'POST',
              description: 'Applies updates to the document.',
              parameters: {
                documentId: {
                  type: 'string',
                  required: true,
                  location: 'path',
                },
              },
            },
          },
        },
        tables: {
          methods: {
            getIamPolicy: {
              id: 'bigquery.tables.getIamPolicy',
              path: '{+resource}:getIamPolicy',
              httpMethod: 'POST',
              description: 'Gets the access control policy for a resource.',
              parameters: {
                resource: {
                  type: 'string',
                  required: true,
                  location: 'path',
                },
              },
            },
          },
        },
      },
    };

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => customDocsSpec,
    } as Response);

    const converter = new GoogleApiToOpenApiConverter('docs', 'v1');
    const openapiSpec = await converter.convert();
    expect('/v1/documents/{documentId}:batchUpdate' in openapiSpec.paths).toBe(
      true,
    );
    expect('/{resource}:getIamPolicy' in openapiSpec.paths).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ok: true}),
    } as Response);

    const openapiToolset = new OpenAPIToolset({specDict: openapiSpec});
    const batchUpdateTool = openapiToolset.getTool(
      'docs_documents_batch_update',
    );
    const getIamPolicyTool = openapiToolset.getTool(
      'bigquery_tables_get_iam_policy',
    );
    expect(batchUpdateTool).toBeDefined();
    expect(getIamPolicyTool).toBeDefined();

    const toolContext = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-1',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-1', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
    });

    await batchUpdateTool?.runAsync({
      args: {document_id: 'doc-123'},
      toolContext,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://docs.googleapis.com/v1/documents/doc-123:batchUpdate',
      expect.objectContaining({method: 'POST'}),
    );

    await getIamPolicyTool?.runAsync({
      args: {resource: 'projects/p/datasets/d/tables/t'},
      toolContext,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://docs.googleapis.com/projects%2Fp%2Fdatasets%2Fd%2Ftables%2Ft:getIamPolicy',
      expect.objectContaining({method: 'POST'}),
    );
  });
});

describe('GoogleApiToOpenApiConverter flatPath handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('converts methods and resources that define flatPath without path', async () => {
    const spec = createCalendarApiSpec();
    const calendarsResource = spec.resources?.['calendars'];
    const getMethodSpec = calendarsResource?.methods?.['get'];
    if (getMethodSpec) {
      delete getMethodSpec.path;
      getMethodSpec.flatPath = 'calendars/{calendarId}';
    }
    const listMethodSpec =
      calendarsResource?.resources?.['events']?.methods?.['list'];
    if (listMethodSpec) {
      delete listMethodSpec.path;
      listMethodSpec.flatPath = 'calendars/{calendarId}/events';
    }

    const methodOpenapiSpec = createPreparedOpenapiSpec();
    convertMethods(
      calendarsResource?.methods ?? {},
      '/calendars',
      methodOpenapiSpec,
    );
    expect('/calendars/{calendarId}' in methodOpenapiSpec.paths).toBe(true);
    expect(
      methodOpenapiSpec.paths['/calendars/{calendarId}']?.get?.operationId,
    ).toBe('calendar.calendars.get');
    expect('/calendars' in methodOpenapiSpec.paths).toBe(true);

    const resourceOpenapiSpec = createPreparedOpenapiSpec();
    convertResources(spec.resources ?? {}, resourceOpenapiSpec);
    expect('/calendars/{calendarId}' in resourceOpenapiSpec.paths).toBe(true);
    expect('/calendars/{calendarId}/events' in resourceOpenapiSpec.paths).toBe(
      true,
    );

    const eventsGet =
      resourceOpenapiSpec.paths['/calendars/{calendarId}/events']?.get;
    expect(eventsGet?.operationId).toBe('calendar.events.list');
    const eventParamNames = (
      (eventsGet?.parameters ?? []) as OpenAPIV3.ParameterObject[]
    ).map((p) => p.name);
    expect(eventParamNames).toContain('calendarId');
    expect(eventParamNames).toContain('maxResults');
    expect(eventParamNames).toContain('orderBy');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => spec,
    } as Response);
    const fullConverter = new GoogleApiToOpenApiConverter('calendar', 'v3');
    const result = await fullConverter.convert();
    expect(result.paths['/calendars/{calendarId}']?.get?.operationId).toBe(
      'calendar.calendars.get',
    );
    expect(
      result.paths['/calendars/{calendarId}/events']?.get?.operationId,
    ).toBe('calendar.events.list');
  });

  it('prefers flatPath over path when a method defines both', () => {
    const openapiSpec = createPreparedOpenapiSpec();
    convertMethods(
      {
        list: {
          id: 'bigquery.projects.locations.list',
          path: 'v2/{+parent}/locations',
          flatPath: 'v2/projects/{projectsId}/locations',
          httpMethod: 'GET',
          description: 'Lists locations for a project.',
          parameters: {
            projectsId: {
              type: 'string',
              description: 'Project identifier',
              required: true,
              location: 'path',
            },
          },
        },
      },
      '/projects',
      openapiSpec,
    );

    expect('/v2/projects/{projectsId}/locations' in openapiSpec.paths).toBe(
      true,
    );
    expect('/v2/{parent}/locations' in openapiSpec.paths).toBe(false);

    const getOp = openapiSpec.paths['/v2/projects/{projectsId}/locations']?.get;
    expect(getOp?.operationId).toBe('bigquery.projects.locations.list');
    expect(getOp?.parameters).toEqual([
      {
        name: 'projectsId',
        in: 'path',
        description: 'Project identifier',
        required: true,
        schema: {type: 'string'},
      },
    ]);
  });

  it('preserves path parameter schema and description metadata from method parameters', () => {
    const operation = convertOperation(
      {
        id: 'example.resources.get',
        httpMethod: 'GET',
        description: 'Gets a resource.',
        parameters: {
          resourceId: {
            type: 'string',
            description: 'The unique resource ID',
            format: 'uuid',
            pattern: '^[a-f0-9-]+$',
            required: true,
            location: 'path',
          },
          category: {
            type: 'string',
            description: 'Resource category',
            enum: ['public', 'private'],
            default: 'public',
            required: true,
            location: 'path',
          },
          count: {
            type: 'integer',
            description: 'Item count',
            format: 'int32',
            default: 10,
            required: true,
            location: 'path',
          },
        },
      },
      ['resourceId', 'category', 'count', 'unlistedParam'],
    );

    expect(operation.parameters).toEqual([
      {
        name: 'resourceId',
        in: 'path',
        description: 'The unique resource ID',
        required: true,
        schema: {
          type: 'string',
          format: 'uuid',
          pattern: '^[a-f0-9-]+$',
        },
      },
      {
        name: 'category',
        in: 'path',
        description: 'Resource category',
        required: true,
        schema: {
          type: 'string',
          enum: ['public', 'private'],
          default: 'public',
        },
      },
      {
        name: 'count',
        in: 'path',
        description: 'Item count',
        required: true,
        schema: {
          type: 'integer',
          format: 'int32',
          default: 10,
        },
      },
      {
        name: 'unlistedParam',
        in: 'path',
        required: true,
        schema: {type: 'string'},
      },
    ]);
  });
});

describe('GoogleApiToOpenApiConverter input validation and prototype safety', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['.', '..', 'a/b', 'a?b=1', 'a#frag', 'a:b', '%2e%2e'])(
    'rejects unsafe apiName or apiVersion %j before calling fetch',
    (unsafeSegment) => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      expect(
        () => new GoogleApiToOpenApiConverter(unsafeSegment, 'v3'),
      ).toThrow(InputValidationError);
      expect(
        () => new GoogleApiToOpenApiConverter('calendar', unsafeSegment),
      ).toThrow(InputValidationError);
      expect(fetchSpy).not.toHaveBeenCalled();
    },
  );

  it('defines __proto__ as an own property without prototype mutation across conversion helpers', () => {
    const rawSpec = JSON.parse(
      '{"auth":{"oauth2":{"scopes":{"__proto__":{"description":"proto scope"}}}},"schemas":{"__proto__":{"type":"object","properties":{"__proto__":{"type":"string"}}}}}',
    ) as GoogleApiSpec;
    const protoSchemaDef = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"}}}',
    ) as GoogleApiSchema;

    const openapiSpec = createPreparedOpenapiSpec();
    convertSecuritySchemes(rawSpec, openapiSpec);
    convertSchemas(rawSpec, openapiSpec);
    convertMethods(
      {
        protoMethod: {
          id: 'proto.op',
          path: 'items',
          httpMethod: '__proto__',
        },
      },
      '/',
      openapiSpec,
    );

    const oauth2 = openapiSpec.components?.securitySchemes?.[
      'oauth2'
    ] as OpenAPIV3.OAuth2SecurityScheme;
    const scopes = oauth2.flows.authorizationCode?.scopes ?? {};
    expect(Object.getPrototypeOf(scopes)).toBe(Object.prototype);
    expect(Object.hasOwn(scopes, '__proto__')).toBe(true);
    expect(scopes['__proto__']).toBe('proto scope');

    const schemas = openapiSpec.components?.schemas ?? {};
    expect(Object.getPrototypeOf(schemas)).toBe(Object.prototype);
    expect(Object.hasOwn(schemas, '__proto__')).toBe(true);

    const convertedSchema = convertSchemaObject(
      protoSchemaDef,
    ) as OpenAPIV3.SchemaObject;
    const props = convertedSchema.properties as Record<string, unknown>;
    expect(Object.getPrototypeOf(props)).toBe(Object.prototype);
    expect(Object.hasOwn(props, '__proto__')).toBe(true);
    expect(props['__proto__']).toEqual({type: 'string'});

    const pathItem = openapiSpec.paths['/items'] as Record<string, unknown>;
    expect(Object.getPrototypeOf(pathItem)).toBe(Object.prototype);
    expect(Object.hasOwn(pathItem, '__proto__')).toBe(true);
  });
});
