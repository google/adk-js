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
  InvocationContext,
  isGoogleApiTool,
  LlmAgent,
  PluginManager,
  RestApiTool,
  ServiceAccount,
} from '@google/adk';
import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {OpenAPIV3} from 'openapi-types';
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

function createTestServiceAccount(): ServiceAccount {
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
    scopes: ['scope1', 'scope2'],
  };
}

function createTestRestApiTool(): RestApiTool {
  const endpoint = {
    baseUrl: 'https://www.googleapis.com/calendar/v3',
    path: '/calendars/{calendarId}',
    method: 'GET',
  };
  const operation: OpenAPIV3.OperationObject = {
    operationId: 'calendar.calendars.get',
    description: 'Returns metadata for a calendar.',
    parameters: [
      {
        name: 'calendarId',
        in: 'path',
        required: true,
        schema: {type: 'string'},
      },
    ],
    responses: {
      '200': {description: 'Successful operation'},
    },
  };
  return new RestApiTool(
    'calendar_calendars_get',
    'Returns metadata for a calendar.',
    endpoint,
    operation,
  );
}

function createToolContext(): Context {
  return new Context({
    invocationContext: new InvocationContext({
      invocationId: 'inv-1',
      agent: new LlmAgent({name: 'test_agent'}),
      session: createSession({id: 'sess-1', appName: 'test_app'}),
      pluginManager: new PluginManager(),
    }),
  });
}

describe('GoogleApiTool', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('copies name, description, and isLongRunning from the wrapped RestApiTool', () => {
    const restApiTool = createTestRestApiTool();
    const googleApiTool = new GoogleApiTool(restApiTool);

    expect(googleApiTool.name).toBe('calendar_calendars_get');
    expect(googleApiTool.description).toBe('Returns metadata for a calendar.');
    expect(googleApiTool.isLongRunning).toBe(false);
    expect(isGoogleApiTool(googleApiTool)).toBe(true);
    expect(isGoogleApiTool(restApiTool)).toBe(false);
  });

  it('delegates _getDeclaration to the wrapped RestApiTool', () => {
    const restApiTool = createTestRestApiTool();
    const googleApiTool = new GoogleApiTool(restApiTool);

    const declaration = googleApiTool._getDeclaration();
    expect(declaration).toEqual(restApiTool._getDeclaration());
    expect(declaration.name).toBe('calendar_calendars_get');
  });

  it('delegates runAsync to the wrapped RestApiTool', async () => {
    const restApiTool = createTestRestApiTool();
    const googleApiTool = new GoogleApiTool(restApiTool);

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({id: 'primary', summary: 'Primary'}),
    } as Response);

    const result = await googleApiTool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({id: 'primary', summary: 'Primary'});
    expect(globalThis.fetch).toHaveBeenCalledWith(
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({method: 'GET'}),
    );
  });

  it('configures OpenID Connect credentials on the wrapped RestApiTool', () => {
    const restApiTool = createTestRestApiTool();
    const configureSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const googleApiTool = new GoogleApiTool(restApiTool);

    googleApiTool.configureAuth('my-client-id', 'my-client-secret');

    expect(configureSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId: 'my-client-id',
        clientSecret: 'my-client-secret',
      },
    });
  });

  it('configures service account credentials and OAuth2 clientCredentials scheme on the wrapped RestApiTool', () => {
    const restApiTool = createTestRestApiTool();
    const schemeSpy = vi.spyOn(restApiTool, 'configureAuthScheme');
    const credentialSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const googleApiTool = new GoogleApiTool(restApiTool);
    const serviceAccount = createTestServiceAccount();

    googleApiTool.configureSaAuth(serviceAccount);

    expect(schemeSpy).toHaveBeenCalledTimes(1);
    expect(schemeSpy).toHaveBeenCalledWith({
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://oauth2.mtls.googleapis.com/token',
          scopes: {},
        },
      },
    });
    expect(credentialSpy).toHaveBeenCalledTimes(1);
    expect(credentialSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.SERVICE_ACCOUNT,
      serviceAccount,
    });
  });

  it('restores the initial OpenID Connect auth scheme when configureAuth follows configureSaAuth', async () => {
    const restApiTool = createTestRestApiTool();
    const oidcScheme: OpenAPIV3.OpenIdSecurityScheme = {
      type: 'openIdConnect',
      openIdConnectUrl:
        'https://accounts.google.com/.well-known/openid-configuration',
    };
    restApiTool.configureAuthScheme(oidcScheme);
    const schemeSpy = vi.spyOn(restApiTool, 'configureAuthScheme');
    const credentialSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const googleApiTool = new GoogleApiTool(restApiTool, {
      serviceAccount: createTestServiceAccount(),
    });

    schemeSpy.mockClear();
    credentialSpy.mockClear();

    googleApiTool.configureAuth('restored-client-id', 'restored-client-secret');

    expect(schemeSpy).toHaveBeenCalledTimes(1);
    expect(schemeSpy).toHaveBeenCalledWith(oidcScheme);
    expect(credentialSpy).toHaveBeenCalledTimes(1);
    expect(credentialSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId: 'restored-client-id',
        clientSecret: 'restored-client-secret',
      },
    });
  });
});

describe('GoogleApiTool constructor options', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('configures OpenID Connect credentials when clientId and clientSecret are provided in constructor options', () => {
    const restApiTool = createTestRestApiTool();
    const configureSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const googleApiTool = new GoogleApiTool(restApiTool, {
      clientId: 'ctor-client-id',
      clientSecret: 'ctor-client-secret',
    });

    expect(isGoogleApiTool(googleApiTool)).toBe(true);
    expect(configureSpy).toHaveBeenCalledTimes(1);
    expect(configureSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId: 'ctor-client-id',
        clientSecret: 'ctor-client-secret',
      },
    });
  });

  it('configures service account credentials when serviceAccount is provided in constructor options', () => {
    const restApiTool = createTestRestApiTool();
    const schemeSpy = vi.spyOn(restApiTool, 'configureAuthScheme');
    const credentialSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const serviceAccount = createTestServiceAccount();

    const googleApiTool = new GoogleApiTool(restApiTool, {serviceAccount});

    expect(isGoogleApiTool(googleApiTool)).toBe(true);
    expect(schemeSpy).toHaveBeenCalledTimes(1);
    expect(schemeSpy).toHaveBeenCalledWith({
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://oauth2.mtls.googleapis.com/token',
          scopes: {},
        },
      },
    });
    expect(credentialSpy).toHaveBeenCalledTimes(1);
    expect(credentialSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.SERVICE_ACCOUNT,
      serviceAccount,
    });
  });

  it('prefers serviceAccount over clientId and clientSecret when both are provided in constructor options', () => {
    const restApiTool = createTestRestApiTool();
    const schemeSpy = vi.spyOn(restApiTool, 'configureAuthScheme');
    const credentialSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const serviceAccount = createTestServiceAccount();

    new GoogleApiTool(restApiTool, {
      clientId: 'ctor-client-id',
      clientSecret: 'ctor-client-secret',
      serviceAccount,
    });

    expect(schemeSpy).toHaveBeenCalledTimes(1);
    expect(schemeSpy).toHaveBeenCalledWith({
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://oauth2.mtls.googleapis.com/token',
          scopes: {},
        },
      },
    });
    expect(credentialSpy).toHaveBeenCalledTimes(1);
    expect(credentialSpy).toHaveBeenCalledWith({
      authType: AuthCredentialTypes.SERVICE_ACCOUNT,
      serviceAccount,
    });
  });

  it('does not overwrite credentials when constructor options are omitted or empty', () => {
    const restApiTool = createTestRestApiTool();
    const configureSpy = vi.spyOn(restApiTool, 'configureAuthCredential');

    new GoogleApiTool(restApiTool);
    new GoogleApiTool(restApiTool, {});

    expect(configureSpy).not.toHaveBeenCalled();
  });

  it('calls setDefaultHeaders when additionalHeaders is provided and sends them on runAsync', async () => {
    const restApiTool = createTestRestApiTool();
    const setDefaultHeadersSpy = vi.spyOn(restApiTool, 'setDefaultHeaders');
    const configureSpy = vi.spyOn(restApiTool, 'configureAuthCredential');
    const additionalHeaders = {'developer-token': 'test-token'};

    const googleApiTool = new GoogleApiTool(restApiTool, {additionalHeaders});

    expect(setDefaultHeadersSpy).toHaveBeenCalledTimes(1);
    expect(setDefaultHeadersSpy).toHaveBeenCalledWith(additionalHeaders);
    expect(configureSpy).not.toHaveBeenCalled();

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({id: 'primary', summary: 'Primary'})),
      );

    const result = await googleApiTool.runAsync({
      args: {calendar_id: 'primary'},
      toolContext: createToolContext(),
    });

    expect(result).toEqual({id: 'primary', summary: 'Primary'});
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://www.googleapis.com/calendar/v3/calendars/primary',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({'developer-token': 'test-token'}),
      }),
    );
  });

  it('does not call setDefaultHeaders when additionalHeaders is omitted or empty', () => {
    const restApiTool = createTestRestApiTool();
    const setDefaultHeadersSpy = vi.spyOn(restApiTool, 'setDefaultHeaders');

    new GoogleApiTool(restApiTool);
    new GoogleApiTool(restApiTool, {});
    new GoogleApiTool(restApiTool, {additionalHeaders: {}});

    expect(setDefaultHeadersSpy).not.toHaveBeenCalled();
  });
});
