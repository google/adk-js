/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthCredentialTypes,
  Context,
  createSession,
  GoogleApiTool,
  GoogleApiToolset,
  InvocationContext,
  isGoogleApiTool,
  isGoogleApiToolset,
  LlmAgent,
  OpenAPIToolset,
  OpenIdConnectWithConfig,
  PluginManager,
  ReadonlyContext,
  ServiceAccount,
  ServiceAccountCredentialExchanger,
} from '@google/adk';
import {Type} from '@google/genai';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import type {GoogleApiSpec} from '../../../src/tools/google_api_tool/googleapi_to_openapi_converter.js';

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

function createTestServiceAccount(
  scopes: string[] = ['scope1', 'scope2'],
): ServiceAccount {
  return {
    serviceAccountCredential: {
      type: 'service_account',
      projectId: 'project-id',
      privateKeyId: 'private-key-id',
      privateKey: 'private-key',
      clientEmail: 'test@example.iam.gserviceaccount.com',
      clientId: 'client-id',
      authUri: 'https://accounts.google.com/o/oauth2/auth',
      tokenUri: 'https://oauth2.googleapis.com/token',
      authProviderX509CertUrl: 'https://www.googleapis.com/oauth2/v1/certs',
      clientX509CertUrl:
        'https://www.googleapis.com/robot/v1/metadata/x509/test',
      universeDomain: 'googleapis.com',
    },
    scopes,
  };
}

const MOCK_DISCOVERY_SPEC: GoogleApiSpec = {
  kind: 'discovery#restDescription',
  id: 'calendar:v3',
  name: 'calendar',
  version: 'v3',
  title: 'Google Calendar API',
  description: 'Accesses the Google Calendar API',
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
      properties: {
        id: {type: 'string'},
        summary: {type: 'string', required: true},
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
              required: true,
              location: 'path',
            },
          },
          response: {$ref: 'Calendar'},
          scopes: ['https://www.googleapis.com/auth/calendar.readonly'],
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
    },
  },
};

describe('GoogleApiToolset', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes Calendar event type filters as arrays with item constraints', async () => {
    // Calendar v3 Discovery: resources.events.methods.list.parameters.eventTypes.
    const spec = {
      name: 'calendar',
      version: 'v3',
      rootUrl: 'https://www.googleapis.com/',
      servicePath: 'calendar/v3/',
      resources: {
        events: {
          methods: {
            list: {
              id: 'calendar.events.list',
              path: 'calendars/{calendarId}/events',
              httpMethod: 'GET',
              parameters: {
                calendarId: {type: 'string', location: 'path', required: true},
                eventTypes: {
                  type: 'string',
                  location: 'query',
                  repeated: true,
                  enum: ['default', 'outOfOffice'],
                },
                maxResults: {
                  type: 'integer',
                  location: 'query',
                  format: 'int32',
                },
              },
            },
          },
        },
      },
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify(spec), {status: 200}),
    );

    const tools = await new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    }).getTools();
    expect(tools).toHaveLength(1);
    const parameters = tools[0]._getDeclaration().parameters;
    expect(parameters?.properties?.['event_types']).toMatchObject({
      type: Type.ARRAY,
      items: {type: Type.STRING, enum: ['default', 'outOfOffice']},
    });
    expect(parameters?.properties?.['event_types']?.enum).toBeUndefined();
    expect(parameters?.properties?.['max_results']?.type).toBe(Type.INTEGER);
  });

  it('stores the api name, version and tool filter from the constructor options', () => {
    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      clientId: 'test_client_id',
      clientSecret: 'test_client_secret',
      toolFilter: ['calendar_calendars_get'],
    });

    expect(isGoogleApiToolset(toolset)).toBe(true);
    expect(toolset.apiName).toBe('calendar');
    expect(toolset.apiVersion).toBe('v3');
    expect(toolset.toolFilter).toEqual(['calendar_calendars_get']);
    expect(toolset.scopes).toBeUndefined();
  });

  it('stores toolNamePrefix and prefixes tools via getToolsWithPrefix without mutating getTools', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      toolNamePrefix: 'work',
      toolFilter: ['calendar_calendars_get'],
    });

    expect(toolset.toolNamePrefix).toBe('work');
    expect(toolset.toolFilter).toEqual(['calendar_calendars_get']);

    const coldPrefixedTools = await toolset.getToolsWithPrefix();
    const repeatedPrefixedTools = await toolset.getToolsWithPrefix();
    const tools = await toolset.getTools();

    for (const prefixedTools of [coldPrefixedTools, repeatedPrefixedTools]) {
      expect(prefixedTools.map((t) => t.name)).toEqual([
        'work_calendar_calendars_get',
      ]);
      expect(prefixedTools.map((t) => t._getDeclaration()?.name)).toEqual([
        'work_calendar_calendars_get',
      ]);
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(tools.map((t) => t.name)).toEqual(['calendar_calendars_get']);
    expect(tools.map((t) => t._getDeclaration()?.name)).toEqual([
      'calendar_calendars_get',
    ]);
  });

  it('throws when apiName or apiVersion is missing', async () => {
    await expect(new GoogleApiToolset().getTools()).rejects.toThrow(
      'Both apiName and apiVersion are required to load a GoogleApiToolset.',
    );
    await expect(
      new GoogleApiToolset({apiName: 'calendar'}).getTools(),
    ).rejects.toThrow(
      'Both apiName and apiVersion are required to load a GoogleApiToolset.',
    );
    await expect(
      new GoogleApiToolset({apiVersion: 'v3'}).getTools(),
    ).rejects.toThrow(
      'Both apiName and apiVersion are required to load a GoogleApiToolset.',
    );
  });

  it('configures custom OAuth scopes on the underlying OIDC auth scheme when provided', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const customScopes = ['https://www.googleapis.com/auth/calendar.readonly'];
    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: customScopes,
    });

    expect(toolset.scopes).toEqual(customScopes);

    const tools = await toolset.getTools();
    const tool = tools[0];

    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-1',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-1', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-custom-scopes',
    });

    await tool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    const requestedAuth =
      context.eventActions.requestedAuthConfigs['call-custom-scopes'];
    expect(requestedAuth).toBeDefined();
    const oidcScheme = requestedAuth.authScheme as OpenIdConnectWithConfig;
    expect(oidcScheme.scopes).toEqual(customScopes);
  });

  it('defaults to the first scope from the discovery spec when scopes option is omitted', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
    });

    expect(toolset.scopes).toBeUndefined();

    const tools = await toolset.getTools();
    const tool = tools[0];

    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-2',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-2', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-default-scopes',
    });

    await tool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    const requestedAuth =
      context.eventActions.requestedAuthConfigs['call-default-scopes'];
    expect(requestedAuth).toBeDefined();
    const oidcScheme = requestedAuth.authScheme as OpenIdConnectWithConfig;
    expect(oidcScheme.scopes).toEqual([
      'https://www.googleapis.com/auth/calendar',
    ]);
  });

  it('creates a GoogleApiTool for every method in the discovery spec', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    const tools = await toolset.getTools();
    expect(tools.length).toBe(2);
    expect(tools.every((t) => isGoogleApiTool(t))).toBe(true);
    expect(tools.map((t) => t.name)).toEqual([
      'calendar_calendars_get',
      'calendar_calendars_insert',
    ]);
  });

  it('returns only the tools named in a tool filter list', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      toolFilter: ['calendar_calendars_get'],
    });

    const tools = await toolset.getTools();
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe('calendar_calendars_get');
  });

  it('returns only the tools that match a tool filter predicate', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      toolFilter: (tool) => tool.name === 'calendar_calendars_insert',
    });

    const readonlyContext = new ReadonlyContext(
      new InvocationContext({
        invocationId: 'inv-1',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-1', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
    );

    const tools = await toolset.getTools(readonlyContext);
    expect(tools.length).toBe(1);
    expect(tools[0].name).toBe('calendar_calendars_insert');
  });

  it('applies configured auth credentials to the tools it creates and to existing tools', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);
    const configureSpy = vi.spyOn(GoogleApiTool.prototype, 'configureAuth');

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });
    toolset.configureAuth('lazy-client-id', 'lazy-client-secret');

    const tools = await toolset.getTools();
    expect(tools.length).toBe(2);
    expect(configureSpy).toHaveBeenCalledWith(
      'lazy-client-id',
      'lazy-client-secret',
    );

    toolset.configureAuth('updated-id', 'updated-secret');
    expect(configureSpy).toHaveBeenCalledWith('updated-id', 'updated-secret');
  });

  it('forwards serviceAccount from constructor options to created tools', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);
    const configureSaSpy = vi.spyOn(GoogleApiTool.prototype, 'configureSaAuth');
    const serviceAccount = createTestServiceAccount();

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      serviceAccount,
    });

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(2);
    expect(configureSaSpy).toHaveBeenCalledTimes(2);
    expect(configureSaSpy).toHaveBeenCalledWith(serviceAccount);
  });

  it('ignores clientId and clientSecret in constructor options when serviceAccount is also provided', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);
    const configureAuthSpy = vi.spyOn(GoogleApiTool.prototype, 'configureAuth');
    const configureSaSpy = vi.spyOn(GoogleApiTool.prototype, 'configureSaAuth');
    const serviceAccount = createTestServiceAccount();

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      clientId: 'ignored-client-id',
      clientSecret: 'ignored-client-secret',
      serviceAccount,
    });

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(2);
    expect(configureSaSpy).toHaveBeenCalledTimes(2);
    expect(configureSaSpy).toHaveBeenCalledWith(serviceAccount);
    expect(configureAuthSpy).not.toHaveBeenCalled();
  });

  it('applies service account credentials to tools loaded later and to already-loaded tools', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);
    const configureSaSpy = vi.spyOn(GoogleApiTool.prototype, 'configureSaAuth');
    const initialServiceAccount = createTestServiceAccount(['scope1']);
    const updatedServiceAccount = createTestServiceAccount(['scope2']);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });
    toolset.configureSaAuth(initialServiceAccount);

    const tools = await toolset.getTools();
    expect(tools).toHaveLength(2);
    expect(configureSaSpy).toHaveBeenCalledTimes(2);
    expect(configureSaSpy).toHaveBeenCalledWith(initialServiceAccount);

    configureSaSpy.mockClear();
    toolset.configureSaAuth(updatedServiceAccount);
    expect(configureSaSpy).toHaveBeenCalledTimes(2);
    expect(configureSaSpy).toHaveBeenCalledWith(updatedServiceAccount);
  });

  it('exchanges serviceAccount credentials and sends a bearer token when running a tool', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => MOCK_DISCOVERY_SPEC,
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({id: 'primary', summary: 'Primary'}),
      } as Response);
    const exchangeSpy = vi
      .spyOn(ServiceAccountCredentialExchanger.prototype, 'exchange')
      .mockResolvedValue({
        credential: {
          authType: AuthCredentialTypes.HTTP,
          http: {
            scheme: 'bearer',
            credentials: {token: 'sa-access-token'},
          },
        },
        wasExchanged: true,
      });

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      serviceAccount: createTestServiceAccount(),
    });

    const tools = await toolset.getTools();
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-sa-exec',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-sa-exec', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-sa-exec',
    });

    const result = await tools[0].runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    expect(result).toEqual({id: 'primary', summary: 'Primary'});
    expect(exchangeSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer sa-access-token',
        }),
      }),
    );
    expect(context.eventActions.requestedAuthConfigs).toEqual({});
  });

  it('uses OpenID Connect auth when configureAuth follows configureSaAuth before getTools', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });
    toolset.configureSaAuth(createTestServiceAccount());
    toolset.configureAuth('oidc-client-id', 'oidc-client-secret');

    const tools = await toolset.getTools();
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-switch-before',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-switch-before', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-switch-before',
    });

    await tools[0].runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    const requestedAuth =
      context.eventActions.requestedAuthConfigs['call-switch-before'];
    expect(requestedAuth).toBeDefined();
    expect(requestedAuth.authScheme).toEqual(
      expect.objectContaining({
        type: 'openIdConnect',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/calendar'],
      }),
    );
    expect(requestedAuth.rawAuthCredential).toEqual({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId: 'oidc-client-id',
        clientSecret: 'oidc-client-secret',
      },
    });
  });

  it('restores the OpenID Connect auth scheme when configureAuth follows configureSaAuth after getTools', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    const tools = await toolset.getTools();
    toolset.configureSaAuth(createTestServiceAccount());
    toolset.configureAuth('updated-client-id', 'updated-client-secret');

    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-switch-after',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-switch-after', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-switch-after',
    });

    await tools[0].runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    const requestedAuth =
      context.eventActions.requestedAuthConfigs['call-switch-after'];
    expect(requestedAuth).toBeDefined();
    expect(requestedAuth.authScheme).toEqual(
      expect.objectContaining({
        type: 'openIdConnect',
        authorizationEndpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenEndpoint: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/calendar'],
      }),
    );
    expect(requestedAuth.rawAuthCredential).toEqual({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId: 'updated-client-id',
        clientSecret: 'updated-client-secret',
      },
    });
  });

  it('uses serviceAccount auth when configureSaAuth follows configureAuth before getTools', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => MOCK_DISCOVERY_SPEC,
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({id: 'primary', summary: 'Primary'}),
      } as Response);
    vi.spyOn(
      ServiceAccountCredentialExchanger.prototype,
      'exchange',
    ).mockResolvedValue({
      credential: {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {token: 'sa-switched-token'},
        },
      },
      wasExchanged: true,
    });

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      clientId: 'initial-client-id',
      clientSecret: 'initial-client-secret',
    });
    toolset.configureSaAuth(createTestServiceAccount());

    const tools = await toolset.getTools();
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-switch-sa',
        agent: new LlmAgent({name: 'test_agent'}),
        session: createSession({id: 'sess-switch-sa', appName: 'test_app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-switch-sa',
    });

    await tools[0].runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({
        headers: expect.objectContaining({
          Authorization: 'Bearer sa-switched-token',
        }),
      }),
    );
    expect(context.eventActions.requestedAuthConfigs).toEqual({});
  });

  it('applies a list or predicate filter set after construction', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    const allTools = await toolset.getTools();
    expect(allTools.length).toBe(2);

    toolset.setToolFilter(['calendar_calendars_insert']);
    const listFiltered = await toolset.getTools();
    expect(listFiltered.map((t) => t.name)).toEqual([
      'calendar_calendars_insert',
    ]);

    toolset.setToolFilter((tool) => tool.name === 'calendar_calendars_get');
    const predicateFiltered = await toolset.getTools();
    expect(predicateFiltered.map((t) => t.name)).toEqual([
      'calendar_calendars_get',
    ]);
  });

  it('closes the underlying OpenAPI toolset only after tools are loaded', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);
    const closeSpy = vi.spyOn(OpenAPIToolset.prototype, 'close');

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    await toolset.close();
    expect(closeSpy).not.toHaveBeenCalled();

    await toolset.getTools();
    await toolset.close();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent first getTools calls on a lazy toolset', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => MOCK_DISCOVERY_SPEC,
    } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    const [firstTools, secondTools] = await Promise.all([
      toolset.getTools(),
      toolset.getTools(),
    ]);

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(firstTools.length).toBe(2);
    expect(secondTools.length).toBe(2);
  });

  it('clears the cached loading promise on failure so subsequent attempts retry', async () => {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({}),
      } as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => MOCK_DISCOVERY_SPEC,
      } as Response);

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
    });

    await expect(toolset.getTools()).rejects.toThrow();

    const tools = await toolset.getTools();
    expect(tools.length).toBe(2);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  async function runCalendarGetWithAdditionalHeaders(
    additionalHeaders: Record<string, string>,
    onCreated?: () => void,
  ) {
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(JSON.stringify(MOCK_DISCOVERY_SPEC)))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({id: 'primary', summary: 'Primary'})),
      );
    vi.spyOn(
      ServiceAccountCredentialExchanger.prototype,
      'exchange',
    ).mockResolvedValue({
      credential: {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {token: 'sa-access-token'},
        },
      },
      wasExchanged: true,
    });

    const toolset = new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      serviceAccount: createTestServiceAccount(),
      additionalHeaders,
    });
    onCreated?.();

    const tools = await toolset.getTools();
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-additional-headers',
        agent: new LlmAgent({name: 'testAgent'}),
        session: createSession({id: 'sess-additional-headers', appName: 'app'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-additional-headers',
    });

    await tools[0].runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    return {fetchSpy};
  }

  it('forwards additionalHeaders from constructor options to created tools and sends them on runAsync', async () => {
    const {fetchSpy} = await runCalendarGetWithAdditionalHeaders({
      'developer-token': 'token-1',
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({
          Authorization: 'Bearer sa-access-token',
          'developer-token': 'token-1',
        }),
      }),
    );
  });

  it('defensively copies additionalHeaders before fetching Discovery', async () => {
    const headers: Record<string, string> = {'developer-token': 'original'};
    const {fetchSpy} = await runCalendarGetWithAdditionalHeaders(
      headers,
      () => {
        headers['developer-token'] = 'mutated';
      },
    );

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({
        headers: expect.objectContaining({'developer-token': 'original'}),
      }),
    );
  });

  it('defaults allowPrivateNetworkAccess to false and forwards true to OpenAPIToolset', async () => {
    const localSpec: GoogleApiSpec = {
      ...MOCK_DISCOVERY_SPEC,
      rootUrl: 'http://127.0.0.1:8080/',
    };
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(localSpec), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(localSpec), {status: 200}),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({id: 'primary'}), {status: 200}),
      );
    const exchangeSpy = vi
      .spyOn(ServiceAccountCredentialExchanger.prototype, 'exchange')
      .mockResolvedValue({
        credential: {
          authType: AuthCredentialTypes.HTTP,
          http: {scheme: 'bearer', credentials: {token: 'sa-token'}},
        },
        wasExchanged: true,
      });
    const context = new Context({
      invocationContext: new InvocationContext({
        invocationId: 'inv-google-ssrf',
        agent: new LlmAgent({name: 'googleApiSecurityAgent'}),
        session: createSession({id: 'session-google-1', appName: 'security'}),
        pluginManager: new PluginManager(),
      }),
      functionCallId: 'call-google-ssrf',
    });

    const [blockedTool] = await new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      serviceAccount: createTestServiceAccount(),
    }).getTools();
    const blocked = await blockedTool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    expect(blocked).toEqual({
      error:
        'Tool calendar_calendars_get execution failed. Outbound URL failed ' +
        'safety validation. Do not retry this request.',
    });
    expect(exchangeSpy).not.toHaveBeenCalled();
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    const [allowedTool] = await new GoogleApiToolset({
      apiName: 'calendar',
      apiVersion: 'v3',
      serviceAccount: createTestServiceAccount(),
      allowPrivateNetworkAccess: true,
    }).getTools();
    const allowed = await allowedTool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: context,
    });

    expect(allowed).toEqual({id: 'primary'});
    expect(exchangeSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});
