/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';

import {GoogleAuth, OAuth2Client} from 'google-auth-library';

import {
  AuthConfig,
  AuthCredential,
  AuthCredentialMissingError,
  AuthCredentialTypes,
  AuthScheme,
  AuthSchemeType,
  type AuthorizationServerMetadata,
  type BaseAuthProvider,
  BaseCredentialExchanger,
  BaseCredentialRefresher,
  BaseCredentialService,
  Context,
  CredentialExchangeError,
  CredentialManager,
  CredentialRefresherError,
  ExchangeResult,
  type ExtendedOAuth2,
  InMemoryCredentialService,
  InvocationContext,
  OAuth2CredentialRefresher,
  OAuth2DiscoveryManager,
  type OpenIdConnectWithConfig,
  ServiceAccountCredentialExchanger,
  createSession,
} from '@google/adk';
import {logger} from '@google/adk/utils/logger.js';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  getRegisteredDefaultServiceAccountExchanger,
  registerDefaultServiceAccountExchanger,
} from '../../src/auth/credential_manager.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {
  TEST_RSA_PRIVATE_KEY,
  createServiceAccountCredentialFixture,
  stubJsonTokenFetch,
} from './service_account_test_utils.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

const AUTHORIZATION_CODE_SCHEME: AuthScheme = {
  type: 'oauth2',
  flows: {
    authorizationCode: {
      authorizationUrl: 'https://auth.example.com/authorize',
      tokenUrl: 'https://auth.example.com/token',
      scopes: {read: 'Read access', write: 'Write access'},
    },
  },
};

const CLIENT_CREDENTIALS_SCHEME: AuthScheme = {
  type: 'oauth2',
  flows: {
    clientCredentials: {
      tokenUrl: 'https://auth.example.com/token',
      scopes: {},
    },
  },
};

const OPEN_ID_CONNECT_SCHEME: AuthScheme = {
  type: 'openIdConnect',
  openIdConnectUrl: 'https://auth.example.com/.well-known/openid-configuration',
  authorizationEndpoint: 'https://auth.example.com/authorize',
  tokenEndpoint: 'https://auth.example.com/token',
  grantTypesSupported: ['authorization_code'],
  scopes: ['openid', 'profile'],
};

const API_KEY_SCHEME: AuthScheme = {
  type: 'apiKey',
  name: 'X-API-Key',
  in: 'header',
};

const HTTP_BEARER_SCHEME: AuthScheme = {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
};

function createOAuth2Credential(
  overrides: NonNullable<AuthCredential['oauth2']> = {},
): AuthCredential {
  return {
    authType: AuthCredentialTypes.OAUTH2,
    oauth2: {
      clientId: 'client-id-1',
      clientSecret: 'client-secret-1',
      redirectUri: 'https://app.example.com/callback',
      ...overrides,
    },
  };
}

function withoutClientSecret(credential: AuthCredential): AuthCredential {
  const copy = structuredClone(credential);
  delete copy.oauth2?.clientSecret;
  return copy;
}

function createServiceAccountCredential(): AuthCredential {
  return createServiceAccountCredentialFixture();
}

function createToolContext(
  options: {
    appName?: string;
    userId?: string;
    sessionId?: string;
    functionCallId?: string;
    state?: Record<string, unknown>;
    credentialService?: BaseCredentialService;
  } = {},
): Context {
  const session = createSession({
    id: options.sessionId ?? 'session-1',
    appName: options.appName ?? 'test-app',
    userId: options.userId ?? 'user-1',
    state: options.state ?? {},
  });
  return new Context({
    invocationContext: {
      session,
      credentialService: options.credentialService,
    } as unknown as InvocationContext,
    functionCallId: options.functionCallId ?? 'call-1',
  });
}

class FakeExchanger implements BaseCredentialExchanger {
  readonly calls: Array<{
    authCredential: AuthCredential;
    authScheme?: AuthScheme;
  }> = [];

  constructor(
    private readonly handler: (params: {
      authCredential: AuthCredential;
      authScheme?: AuthScheme;
    }) => Promise<ExchangeResult>,
  ) {}

  exchange(params: {
    authCredential: AuthCredential;
    authScheme?: AuthScheme;
  }): Promise<ExchangeResult> {
    this.calls.push(params);
    return this.handler(params);
  }
}

class FakeRefresher implements BaseCredentialRefresher {
  readonly neededCalls: Array<{
    authCredential: AuthCredential;
    authScheme?: AuthScheme;
  }> = [];
  readonly refreshCalls: Array<{
    authCredential: AuthCredential;
    authScheme?: AuthScheme;
  }> = [];

  constructor(
    private readonly needed: boolean,
    private readonly refreshedCredential: AuthCredential,
  ) {}

  async isRefreshNeeded(
    authCredential: AuthCredential,
    authScheme?: AuthScheme,
  ): Promise<boolean> {
    this.neededCalls.push({authCredential, authScheme});
    return this.needed;
  }

  async refresh(
    authCredential: AuthCredential,
    authScheme?: AuthScheme,
  ): Promise<AuthCredential> {
    this.refreshCalls.push({authCredential, authScheme});
    return this.refreshedCredential;
  }
}

describe('CredentialManager', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('initializes with an AuthConfig', async () => {
    const apiKeyCredential: AuthCredential = {
      authType: AuthCredentialTypes.API_KEY,
      apiKey: 'key-1',
    };
    const authConfig: AuthConfig = {
      credentialKey: 'api_key_cred',
      authScheme: API_KEY_SCHEME,
      rawAuthCredential: apiKeyCredential,
    };

    const manager = new CredentialManager(authConfig);

    expect(await manager.getAuthCredential(createToolContext())).toEqual(
      apiKeyCredential,
    );
  });

  it('delegates requestCredential to the tool context', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const context = createToolContext({functionCallId: 'fc-auth-1'});
    const requestSpy = vi.spyOn(context, 'requestCredential');

    const manager = new CredentialManager(authConfig);
    await manager.requestCredential(context);

    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(requestSpy).toHaveBeenCalledWith(authConfig);
    expect(
      context.eventActions.requestedAuthConfigs['fc-auth-1']
        ?.exchangedAuthCredential?.oauth2?.authUri,
    ).toContain('https://auth.example.com/authorize');
  });

  it('loads a credential from the auth response and saves it to the credential service', async () => {
    const responseCredential = createOAuth2Credential({
      accessToken: 'token-from-response',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService = new InMemoryCredentialService();
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');
    const context = createToolContext({
      credentialService,
      state: {[tempInternalStateKey('auth_oauth2_cred')]: responseCredential},
    });

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(responseCredential);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(await credentialService.loadCredential(authConfig, context)).toEqual(
      responseCredential,
    );
  });

  it('returns undefined without exchanging, refreshing, or saving when no credential is available', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService = new InMemoryCredentialService();
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');
    const context = createToolContext({credentialService});
    const exchanger = new FakeExchanger(async ({authCredential}) => ({
      credential: authCredential,
      wasExchanged: true,
    }));
    const refresher = new FakeRefresher(true, createOAuth2Credential());

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(AuthCredentialTypes.OAUTH2, exchanger);
    manager.registerCredentialRefresher(AuthCredentialTypes.OAUTH2, refresher);

    const result = await manager.getAuthCredential(context);

    expect(result).toBeUndefined();
    expect(exchanger.calls).toHaveLength(0);
    expect(refresher.neededCalls).toHaveLength(0);
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('ignores a pre-populated exchangedAuthCredential when no credential service entry exists', async () => {
    const exchanged = createOAuth2Credential({
      accessToken: 'cached-access-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
      exchangedAuthCredential: exchanged,
    };
    const context = createToolContext();

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toBeUndefined();
  });

  it('prefers the credential loaded from the credential service over exchangedAuthCredential', async () => {
    const fromService = createOAuth2Credential({
      accessToken: 'service-access-token',
    });
    const fromConfig = createOAuth2Credential({
      accessToken: 'config-access-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
      exchangedAuthCredential: fromConfig,
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({credentialService});
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: fromService},
      context,
    );

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(fromService);
  });

  it('passes authConfig and toolContext to credentialService.loadCredential', async () => {
    const storedCredential = createOAuth2Credential({
      accessToken: 'stored-access-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService: BaseCredentialService = {
      loadCredential: vi.fn().mockResolvedValue(storedCredential),
      saveCredential: vi.fn().mockResolvedValue(undefined),
    };
    const context = createToolContext({credentialService});

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(credentialService.loadCredential).toHaveBeenCalledTimes(1);
    expect(credentialService.loadCredential).toHaveBeenCalledWith(
      authConfig,
      context,
    );
    expect(result).toEqual(storedCredential);
  });

  it('returns undefined when no credential service is configured and no auth response exists', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const context = createToolContext();

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toBeUndefined();
  });

  it('saves an updated credential to the credential service without mutating authConfig', async () => {
    const responseCredential = createOAuth2Credential({
      accessToken: 'response-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService: BaseCredentialService = {
      loadCredential: vi.fn().mockResolvedValue(undefined),
      saveCredential: vi.fn().mockResolvedValue(undefined),
    };
    const context = createToolContext({
      credentialService,
      state: {[tempInternalStateKey('auth_oauth2_cred')]: responseCredential},
    });

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(responseCredential);
    expect(credentialService.saveCredential).toHaveBeenCalledTimes(1);
    expect(credentialService.saveCredential).toHaveBeenCalledWith(
      {
        ...authConfig,
        exchangedAuthCredential: responseCredential,
      },
      context,
    );
    expect(authConfig.exchangedAuthCredential).toBeUndefined();
  });

  it('succeeds without mutating authConfig when saving with no credential service configured', async () => {
    const responseCredential = createOAuth2Credential({
      accessToken: 'response-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const context = createToolContext({
      state: {[tempInternalStateKey('auth_oauth2_cred')]: responseCredential},
    });

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(responseCredential);
    expect(authConfig.exchangedAuthCredential).toBeUndefined();
  });

  it('refreshes an expired OAuth2 credential using the registered refresher and saves it', async () => {
    const expiredCredential = createOAuth2Credential({
      accessToken: 'expired-token',
      refreshToken: 'refresh-token-1',
      expiresAt: 1000,
    });
    const refreshedCredential = createOAuth2Credential({
      accessToken: 'refreshed-token',
      refreshToken: 'refresh-token-2',
      expiresAt: Date.now() + 3_600_000,
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({credentialService});
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: expiredCredential},
      context,
    );

    const refresher = new FakeRefresher(true, refreshedCredential);
    const manager = new CredentialManager(authConfig);
    manager.registerCredentialRefresher(AuthCredentialTypes.OAUTH2, refresher);

    const result = await manager.getAuthCredential(context);

    expect(refresher.neededCalls).toEqual([
      {
        authCredential: expiredCredential,
        authScheme: AUTHORIZATION_CODE_SCHEME,
      },
    ]);
    expect(refresher.refreshCalls).toEqual([
      {
        authCredential: expiredCredential,
        authScheme: AUTHORIZATION_CODE_SCHEME,
      },
    ]);
    expect(result).toEqual(refreshedCredential);
    expect(await credentialService.loadCredential(authConfig, context)).toEqual(
      refreshedCredential,
    );
  });

  it('returns an unexchanged credential unchanged when no refresher is registered for its type', async () => {
    const storedCredential: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'bearer',
        credentials: {token: 'stored-bearer-token'},
      },
    };
    const authConfig: AuthConfig = {
      credentialKey: 'http_cred',
      authScheme: HTTP_BEARER_SCHEME,
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({credentialService});
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: storedCredential},
      context,
    );
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(storedCredential);
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('returns undefined for a service account credential when the scheme is not a client-credentials flow', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'sa_cred',
      authScheme: HTTP_BEARER_SCHEME,
      rawAuthCredential: createServiceAccountCredential(),
    };
    const exchanger = new FakeExchanger(async ({authCredential}) => ({
      credential: authCredential,
      wasExchanged: true,
    }));

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(
      AuthCredentialTypes.SERVICE_ACCOUNT,
      exchanger,
    );
    const result = await manager.getAuthCredential(createToolContext());

    expect(result).toBeUndefined();
    expect(exchanger.calls).toHaveLength(0);
  });

  it('reads the auth response for a service account raw credential', async () => {
    const bearerFromResponse: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'bearer',
        credentials: {token: 'response-bearer-token'},
      },
    };
    const authConfig: AuthConfig = {
      credentialKey: 'sa_cred',
      authScheme: HTTP_BEARER_SCHEME,
      rawAuthCredential: createServiceAccountCredential(),
    };
    const credentialService = new InMemoryCredentialService();
    const loadSpy = vi.spyOn(credentialService, 'loadCredential');
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');
    const context = createToolContext({
      credentialService,
      state: {[tempInternalStateKey('auth_sa_cred')]: bearerFromResponse},
    });

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(bearerFromResponse);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('propagates an exchanger error that is not a CredentialExchangeError', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'sa_cred',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
      rawAuthCredential: createServiceAccountCredential(),
    };
    const exchanger = new FakeExchanger(async () => {
      throw new Error('signing failed');
    });

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(
      AuthCredentialTypes.SERVICE_ACCOUNT,
      exchanger,
    );

    await expect(
      manager.getAuthCredential(createToolContext()),
    ).rejects.toThrow('signing failed');
  });

  it('returns a deep copy of an API key raw credential immediately without exchange or refresh', async () => {
    const rawCredential: AuthCredential = {
      authType: AuthCredentialTypes.API_KEY,
      apiKey: 'api-key-value',
    };
    const authConfig: AuthConfig = {
      credentialKey: 'api_key_cred',
      authScheme: API_KEY_SCHEME,
      rawAuthCredential: rawCredential,
    };
    const credentialService = new InMemoryCredentialService();
    const loadSpy = vi.spyOn(credentialService, 'loadCredential');
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');
    const context = createToolContext({credentialService});

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(rawCredential);
    expect(result).not.toBe(rawCredential);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('returns a deep copy of an HTTP raw credential immediately without exchange or refresh', async () => {
    const rawCredential: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'bearer',
        credentials: {token: 'http-bearer-token'},
      },
    };
    const authConfig: AuthConfig = {
      credentialKey: 'http_cred',
      authScheme: HTTP_BEARER_SCHEME,
      rawAuthCredential: rawCredential,
    };
    const context = createToolContext();

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(rawCredential);
    expect(result).not.toBe(rawCredential);
    if (result?.http) {
      result.http.credentials.token = 'mutated';
    }
    expect(rawCredential.http?.credentials.token).toBe('http-bearer-token');
  });

  it('processes OAuth2 credentials through the load and exchange pipeline rather than returning rawAuthCredential', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const context = createToolContext();

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toBeUndefined();
  });

  it('throws when rawAuthCredential is missing for an oauth2 authScheme', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
    };
    const manager = new CredentialManager(authConfig);

    await expect(
      manager.getAuthCredential(createToolContext()),
    ).rejects.toThrow(
      'rawAuthCredential is required for authScheme type oauth2',
    );
  });

  it('throws when rawAuthCredential is missing for an openIdConnect authScheme', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'oidc_cred',
      authScheme: OPEN_ID_CONNECT_SCHEME,
    };
    const manager = new CredentialManager(authConfig);

    await expect(
      manager.getAuthCredential(createToolContext()),
    ).rejects.toThrow(
      'rawAuthCredential is required for authScheme type openIdConnect',
    );
  });

  it('does not throw when rawAuthCredential is missing for a non-OAuth scheme', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'api_key_cred',
      authScheme: API_KEY_SCHEME,
    };
    const manager = new CredentialManager(authConfig);

    await expect(
      manager.getAuthCredential(createToolContext()),
    ).resolves.toBeUndefined();
  });

  it('throws when rawAuthCredential has authType OAUTH2 or OPEN_ID_CONNECT but no oauth2 payload', async () => {
    const oauth2Config: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
      },
    };
    const oidcConfig: AuthConfig = {
      credentialKey: 'oidc_cred',
      authScheme: OPEN_ID_CONNECT_SCHEME,
      rawAuthCredential: {
        authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      },
    };

    await expect(
      new CredentialManager(oauth2Config).getAuthCredential(
        createToolContext(),
      ),
    ).rejects.toThrow(
      'authConfig.rawAuthCredential.oauth2 is required for credential type oauth2',
    );
    await expect(
      new CredentialManager(oidcConfig).getAuthCredential(createToolContext()),
    ).rejects.toThrow(
      'authConfig.rawAuthCredential.oauth2 is required for credential type openIdConnect',
    );
  });

  it('falls back to ServiceAccountCredentialExchanger by default without touching credentialService', async () => {
    const fetchMock = stubJsonTokenFetch('default-sa-token');
    const authConfig: AuthConfig = {
      credentialKey: 'sa-cred-default',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
      rawAuthCredential: createServiceAccountCredentialFixture({
        privateKey: TEST_RSA_PRIVATE_KEY,
        tokenUri: 'https://sa-auth.example/token',
      }),
    };
    const credentialService = new InMemoryCredentialService();
    const loadSpy = vi.spyOn(credentialService, 'loadCredential');
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');

    const result = await new CredentialManager(authConfig).getAuthCredential(
      createToolContext({credentialService}),
    );

    expect(result).toEqual({
      authType: AuthCredentialTypes.HTTP,
      http: {scheme: 'bearer', credentials: {token: 'default-sa-token'}},
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('uses the registered default ServiceAccountCredentialExchanger factory before falling back to dynamic import', async () => {
    const previous = getRegisteredDefaultServiceAccountExchanger();
    const stubBearer: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'bearer',
        credentials: {token: 'registered-factory-token'},
      },
    };
    const stubExchanger = new FakeExchanger(async () => ({
      credential: stubBearer,
      wasExchanged: true,
    }));
    const factorySpy = vi.fn(() => stubExchanger);

    try {
      registerDefaultServiceAccountExchanger(factorySpy);
      expect(
        await new CredentialManager({
          credentialKey: 'sa-cred-registered',
          authScheme: CLIENT_CREDENTIALS_SCHEME,
          rawAuthCredential: createServiceAccountCredential(),
        }).getAuthCredential(createToolContext()),
      ).toEqual(stubBearer);
      expect(factorySpy).toHaveBeenCalledTimes(1);

      // Clearing the factory exercises the unbundled dynamic import fallback.
      registerDefaultServiceAccountExchanger(undefined);
      const fetchMock = stubJsonTokenFetch('fallback-import-token');
      const fallbackResult = await new CredentialManager({
        credentialKey: 'sa-cred-fallback',
        authScheme: CLIENT_CREDENTIALS_SCHEME,
        rawAuthCredential: createServiceAccountCredentialFixture({
          privateKey: TEST_RSA_PRIVATE_KEY,
          tokenUri: 'https://sa-auth.example/token',
        }),
      }).getAuthCredential(createToolContext());

      expect(fallbackResult?.http?.credentials.token).toBe(
        'fallback-import-token',
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      registerDefaultServiceAccountExchanger(previous);
    }
  });

  it('stores the default ServiceAccountCredentialExchanger factory on globalThis via Symbol.for', () => {
    const factorySymbol = Symbol.for(
      'google.adk.defaultServiceAccountExchangerFactory',
    );
    const previous = getRegisteredDefaultServiceAccountExchanger();
    const stubExchanger = new FakeExchanger(async () => ({
      credential: {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {token: 'unused'}},
      },
      wasExchanged: true,
    }));
    const stubFactory = () => stubExchanger;

    try {
      expect(previous).toBeTypeOf('function');
      expect(Reflect.get(globalThis, factorySymbol)).toBe(previous);

      registerDefaultServiceAccountExchanger(stubFactory);
      expect(Reflect.get(globalThis, factorySymbol)).toBe(stubFactory);
      expect(getRegisteredDefaultServiceAccountExchanger()).toBe(stubFactory);

      registerDefaultServiceAccountExchanger(undefined);
      expect(Reflect.get(globalThis, factorySymbol)).toBeUndefined();
      expect(getRegisteredDefaultServiceAccountExchanger()).toBeUndefined();
    } finally {
      registerDefaultServiceAccountExchanger(previous);
    }
  });

  it.each([
    {
      label: 'a Web Worker without window or process',
      windowValue: undefined,
      processValue: undefined,
    },
    {
      label: 'a browser without process.versions.node',
      windowValue: {},
      processValue: {env: {}},
    },
  ])(
    'requires a registered exchanger in $label',
    async ({windowValue, processValue}) => {
      const previous = getRegisteredDefaultServiceAccountExchanger();
      const originalProcess = globalThis.process;
      const stubBearer: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {token: 'custom-non-node-token'},
        },
      };

      try {
        registerDefaultServiceAccountExchanger(undefined);
        vi.stubGlobal('window', windowValue);
        vi.stubGlobal('process', processValue);

        await expect(
          new CredentialManager({
            credentialKey: 'sa-non-node-missing',
            authScheme: CLIENT_CREDENTIALS_SCHEME,
            rawAuthCredential: createServiceAccountCredential(),
          }).getAuthCredential(createToolContext()),
        ).rejects.toThrow(
          'Default service account credential exchange requires Node.js; register a SERVICE_ACCOUNT credential exchanger.',
        );

        const manager = new CredentialManager({
          credentialKey: 'sa-non-node-custom',
          authScheme: CLIENT_CREDENTIALS_SCHEME,
          rawAuthCredential: createServiceAccountCredential(),
        });
        manager.registerCredentialExchanger(
          AuthCredentialTypes.SERVICE_ACCOUNT,
          new FakeExchanger(async () => ({
            credential: stubBearer,
            wasExchanged: true,
          })),
        );
        expect(await manager.getAuthCredential(createToolContext())).toEqual(
          stubBearer,
        );
      } finally {
        vi.stubGlobal('process', originalProcess);
        registerDefaultServiceAccountExchanger(previous);
      }
    },
  );

  it.each([
    {
      label: 'default exchanger missing key',
      rawAuthCredential: {
        authType: AuthCredentialTypes.SERVICE_ACCOUNT,
        serviceAccount: {
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      } satisfies AuthCredential,
      error: undefined,
    },
    {
      label: 'AuthCredentialMissingError',
      rawAuthCredential: createServiceAccountCredential(),
      error: new AuthCredentialMissingError('missing SA key'),
    },
    {
      label: 'CredentialExchangeError',
      rawAuthCredential: createServiceAccountCredential(),
      error: new CredentialExchangeError('exchange failed'),
    },
  ])(
    'propagates service account exchange failure ($label)',
    async ({rawAuthCredential, error}) => {
      const manager = new CredentialManager({
        credentialKey: 'sa-cred-err',
        authScheme: CLIENT_CREDENTIALS_SCHEME,
        rawAuthCredential,
      });
      if (error) {
        manager.registerCredentialExchanger(
          AuthCredentialTypes.SERVICE_ACCOUNT,
          new FakeExchanger(async () => {
            throw error;
          }),
        );
      }

      const pending = manager.getAuthCredential(createToolContext());
      if (error) {
        await expect(pending).rejects.toThrow(error.message);
      } else {
        await expect(pending).rejects.toBeInstanceOf(
          AuthCredentialMissingError,
        );
      }
    },
  );

  it.each([
    {
      label: 'unexchanged result',
      rawAuthCredential: createServiceAccountCredential(),
      resultFor: (authCredential: AuthCredential): ExchangeResult => ({
        credential: authCredential,
        wasExchanged: false,
      }),
      expectedReason: 'credential was not exchanged',
    },
    {
      label: 'unchanged SA result',
      rawAuthCredential: createServiceAccountCredential(),
      resultFor: (authCredential: AuthCredential): ExchangeResult => ({
        credential: authCredential,
        wasExchanged: true,
      }),
      expectedReason: 'exchanger returned key material',
    },
    {
      label: 'HTTP result retaining privateKey',
      rawAuthCredential: createServiceAccountCredential(),
      resultFor: (authCredential: AuthCredential): ExchangeResult => ({
        credential: {
          ...authCredential,
          authType: AuthCredentialTypes.HTTP,
          http: {scheme: 'bearer', credentials: {token: 'sa-access-token'}},
        },
        wasExchanged: true,
      }),
      expectedReason: 'exchanger returned key material',
    },
    {
      label: 'unconverted ADC result',
      rawAuthCredential: {
        authType: AuthCredentialTypes.SERVICE_ACCOUNT,
        serviceAccount: {
          useDefaultCredential: true,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      } satisfies AuthCredential,
      resultFor: (authCredential: AuthCredential): ExchangeResult => ({
        credential: authCredential,
        wasExchanged: true,
      }),
      expectedReason:
        'exchanger returned an unconverted service account credential',
    },
    {
      label: 'raw HTTP credential carrying serviceAccount privateKey',
      rawAuthCredential: {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {token: 'fallback-token'}},
        serviceAccount: createServiceAccountCredential().serviceAccount,
      } satisfies AuthCredential,
      resultFor: undefined,
      expectedReason: 'credential was not exchanged',
    },
  ])(
    'discards unsafe service account result ($label) with warning',
    async ({rawAuthCredential, resultFor, expectedReason}) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const manager = new CredentialManager({
        credentialKey: 'sa_unsafe',
        authScheme: CLIENT_CREDENTIALS_SCHEME,
        rawAuthCredential,
      });
      if (resultFor) {
        manager.registerCredentialExchanger(
          AuthCredentialTypes.SERVICE_ACCOUNT,
          new FakeExchanger(async ({authCredential}) =>
            resultFor(authCredential),
          ),
        );
      }

      expect(
        await manager.getAuthCredential(createToolContext()),
      ).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain(expectedReason);
    },
  );

  it.each([
    {
      label: 'SERVICE_ACCOUNT from auth response',
      untrustedAuthType: AuthCredentialTypes.SERVICE_ACCOUNT,
      source: 'authResponse' as const,
      expectedWarning: 'from auth response',
      hasDeveloperSa: false,
    },
    {
      label: 'SERVICE_ACCOUNT from credential service',
      untrustedAuthType: AuthCredentialTypes.SERVICE_ACCOUNT,
      source: 'credentialService' as const,
      expectedWarning: 'from credential service',
      hasDeveloperSa: false,
    },
    {
      label: 'spoofed SERVICE_ACCOUNT auth response with developer SA config',
      untrustedAuthType: AuthCredentialTypes.SERVICE_ACCOUNT,
      source: 'authResponse' as const,
      expectedWarning: 'from auth response',
      hasDeveloperSa: true,
    },
    {
      label: 'non-SERVICE_ACCOUNT carrying serviceAccount from auth response',
      untrustedAuthType: AuthCredentialTypes.HTTP,
      source: 'authResponse' as const,
      expectedWarning: 'from auth response',
      hasDeveloperSa: false,
    },
    {
      label:
        'non-SERVICE_ACCOUNT carrying serviceAccount from credential service',
      untrustedAuthType: AuthCredentialTypes.HTTP,
      source: 'credentialService' as const,
      expectedWarning: 'from credential service',
      hasDeveloperSa: false,
    },
  ])(
    'discards untrusted $label without exchanging it',
    async ({untrustedAuthType, source, expectedWarning, hasDeveloperSa}) => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const adcClient = new OAuth2Client();
      adcClient.setCredentials({
        access_token: 'host-adc-token',
        expiry_date: Date.now() + 3_600_000,
      });
      const googleAuthSpy = vi
        .spyOn(GoogleAuth.prototype, 'getClient')
        .mockResolvedValue(adcClient);
      const saExchangeSpy = vi.spyOn(
        ServiceAccountCredentialExchanger.prototype,
        'exchange',
      );
      const untrustedCredential: AuthCredential = {
        authType: untrustedAuthType,
        serviceAccount: {
          useDefaultCredential: true,
          scopes: ['https://www.googleapis.com/auth/cloud-platform'],
        },
      };
      const developerSa = createServiceAccountCredential();
      const exchangedBearer: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {token: 'developer-sa-token'}},
      };
      const authConfig: AuthConfig = hasDeveloperSa
        ? {
            credentialKey: 'sa_spoof_test',
            authScheme: CLIENT_CREDENTIALS_SCHEME,
            rawAuthCredential: developerSa,
          }
        : {credentialKey: 'http_untrusted_sa', authScheme: HTTP_BEARER_SCHEME};
      const credentialService = new InMemoryCredentialService();
      const context = createToolContext({
        credentialService,
        state:
          source === 'authResponse'
            ? {
                [tempInternalStateKey(`auth_${authConfig.credentialKey}`)]:
                  untrustedCredential,
              }
            : {},
      });
      if (source === 'credentialService') {
        await credentialService.saveCredential(
          {...authConfig, exchangedAuthCredential: untrustedCredential},
          context,
        );
      }
      const saveSpy = vi.spyOn(credentialService, 'saveCredential');
      const manager = new CredentialManager(authConfig);
      let fakeExchanger: FakeExchanger | undefined;
      if (hasDeveloperSa) {
        fakeExchanger = new FakeExchanger(async () => ({
          credential: exchangedBearer,
          wasExchanged: true,
        }));
        manager.registerCredentialExchanger(
          AuthCredentialTypes.SERVICE_ACCOUNT,
          fakeExchanger,
        );
      } else {
        manager.registerCredentialExchanger(
          untrustedAuthType,
          new ServiceAccountCredentialExchanger(),
        );
      }

      const result = await manager.getAuthCredential(context);

      expect(result).toEqual(hasDeveloperSa ? exchangedBearer : undefined);
      if (fakeExchanger) {
        expect(fakeExchanger.calls).toHaveLength(1);
        expect(fakeExchanger.calls[0].authCredential).toEqual(developerSa);
      }
      expect(saExchangeSpy).not.toHaveBeenCalled();
      expect(googleAuthSpy).not.toHaveBeenCalled();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain(expectedWarning);
    },
  );

  it('exchanges a service account credential via a registered exchanger and skips credentialService load and save', async () => {
    const serviceAccountCredential = createServiceAccountCredential();
    const exchangedBearer: AuthCredential = {
      authType: AuthCredentialTypes.HTTP,
      http: {
        scheme: 'bearer',
        credentials: {token: 'sa-access-token'},
      },
    };
    const authConfig: AuthConfig = {
      credentialKey: 'sa_cred',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
      rawAuthCredential: serviceAccountCredential,
    };
    const credentialService = new InMemoryCredentialService();
    const loadSpy = vi.spyOn(credentialService, 'loadCredential');
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');
    const context = createToolContext({credentialService});
    const exchanger = new FakeExchanger(async () => ({
      credential: exchangedBearer,
      wasExchanged: true,
    }));

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(
      AuthCredentialTypes.SERVICE_ACCOUNT,
      exchanger,
    );

    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(exchangedBearer);
    expect(exchanger.calls).toHaveLength(1);
    expect(exchanger.calls[0].authCredential).toEqual(serviceAccountCredential);
    expect(loadSpy).not.toHaveBeenCalled();
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('returns an auth response credential unchanged when no exchanger is registered for its type', async () => {
    const apiKeyFromResponse: AuthCredential = {
      authType: AuthCredentialTypes.API_KEY,
      apiKey: 'user-supplied-api-key',
    };
    const authConfig: AuthConfig = {
      credentialKey: 'api_key_cred',
      authScheme: API_KEY_SCHEME,
    };
    const context = createToolContext({
      state: {[tempInternalStateKey('auth_api_key_cred')]: apiKeyFromResponse},
    });

    const manager = new CredentialManager(authConfig);
    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(apiKeyFromResponse);
  });

  it('skips refreshing when the credential was just exchanged in the same turn', async () => {
    const authResponse = createOAuth2Credential({
      authCode: 'auth-code-1',
    });
    const exchanged = createOAuth2Credential({
      accessToken: 'freshly-exchanged-token',
      expiresAt: 1,
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const context = createToolContext({
      state: {[tempInternalStateKey('auth_oauth2_cred')]: authResponse},
    });
    const exchanger = new FakeExchanger(async () => ({
      credential: exchanged,
      wasExchanged: true,
    }));
    const refresher = new FakeRefresher(
      true,
      createOAuth2Credential({accessToken: 'should-not-run'}),
    );

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(AuthCredentialTypes.OAUTH2, exchanger);
    manager.registerCredentialRefresher(AuthCredentialTypes.OAUTH2, refresher);

    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(exchanged);
    expect(exchanger.calls).toHaveLength(1);
    expect(refresher.neededCalls).toHaveLength(0);
    expect(refresher.refreshCalls).toHaveLength(0);
  });

  it('discards an unredeemed authorization code when token exchange fails and does not save it', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
      } as Response),
    );

    for (const [authScheme, authType, unexchanged] of [
      [
        AUTHORIZATION_CODE_SCHEME,
        AuthCredentialTypes.OAUTH2,
        createOAuth2Credential({authCode: 'spent-code'}),
      ],
      [
        AUTHORIZATION_CODE_SCHEME,
        AuthCredentialTypes.OAUTH2,
        createOAuth2Credential({
          authResponseUri: 'https://app.example.com/callback?code=spent',
        }),
      ],
      [
        OPEN_ID_CONNECT_SCHEME,
        AuthCredentialTypes.OPEN_ID_CONNECT,
        {
          authType: AuthCredentialTypes.OPEN_ID_CONNECT,
          oauth2: {
            clientId: 'client-id-1',
            clientSecret: 'client-secret-1',
            authCode: 'spent-oidc-code',
          },
        } satisfies AuthCredential,
      ],
    ] as const) {
      const authConfig: AuthConfig = {
        credentialKey: 'code_cred',
        authScheme,
        rawAuthCredential: {
          authType,
          oauth2: {
            clientId: 'client-id-1',
            clientSecret: 'client-secret-1',
          },
        },
      };
      const credentialService = new InMemoryCredentialService();
      const saveSpy = vi.spyOn(credentialService, 'saveCredential');
      const context = createToolContext({
        credentialService,
        state: {[tempInternalStateKey('auth_code_cred')]: unexchanged},
      });

      const manager = new CredentialManager(authConfig);
      const result = await manager.getAuthCredential(context);

      expect(result).toBeUndefined();
      expect(saveSpy).not.toHaveBeenCalled();
    }
  });

  it('redeems an authorization code once across parallel and later calls without a credential service', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({access_token: 'token-1'}), {status: 200}),
    );
    vi.stubGlobal('fetch', fetchMock);
    const authConfig: AuthConfig = {
      credentialKey: 'code_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const responseKey = tempInternalStateKey('auth_code_cred');
    const context = createToolContext({
      state: {[responseKey]: createOAuth2Credential({authCode: 'code-1'})},
    });
    const getToken = async () =>
      (await new CredentialManager(authConfig).getAuthCredential(context))
        ?.oauth2?.accessToken;

    // A tool reading the response directly shares the code with the managers.
    const [first, second, direct] = await Promise.all([
      getToken(),
      getToken(),
      context.getAuthResponseAsync(authConfig),
    ]);

    expect([first, second, direct?.oauth2?.accessToken]).toEqual([
      'token-1',
      'token-1',
      'token-1',
    ]);
    expect(await getToken()).toBe('token-1');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(
      context.state.get<AuthCredential>(responseKey)?.oauth2,
    ).not.toHaveProperty('clientSecret');
  });

  it('ignores a stored unredeemed authorization code and exchanges a fresh auth response', async () => {
    const storedSpent = createOAuth2Credential({
      authCode: 'spent-code',
    });
    const freshAuthResponse = createOAuth2Credential({
      authCode: 'fresh-code',
    });
    const redeemed = createOAuth2Credential({
      authCode: 'fresh-code',
      accessToken: 'redeemed-access-token',
    });
    const authConfig: AuthConfig = {
      credentialKey: 'oauth2_cred',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({
      credentialService,
      state: {[tempInternalStateKey('auth_oauth2_cred')]: freshAuthResponse},
    });
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: storedSpent},
      context,
    );

    const exchanger = new FakeExchanger(async ({authCredential}) => ({
      credential:
        authCredential.oauth2?.authCode === 'fresh-code'
          ? redeemed
          : authCredential,
      wasExchanged: authCredential.oauth2?.authCode === 'fresh-code',
    }));

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(AuthCredentialTypes.OAUTH2, exchanger);

    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(redeemed);
    expect(await credentialService.loadCredential(authConfig, context)).toEqual(
      redeemed,
    );
  });

  it('re-exchanges raw client credentials when a stored client-credentials token expires without a refresh token', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          access_token: 'new-cc-token',
          expires_in: 3600,
        }),
      } as Response),
    );

    const oidcClientCredentialsScheme: AuthScheme = {
      ...OPEN_ID_CONNECT_SCHEME,
      grantTypesSupported: ['client_credentials'],
    };

    for (const [authScheme, authType] of [
      [CLIENT_CREDENTIALS_SCHEME, AuthCredentialTypes.OAUTH2],
      [oidcClientCredentialsScheme, AuthCredentialTypes.OPEN_ID_CONNECT],
    ] as const) {
      const rawAuthCredential: AuthCredential = {
        authType,
        oauth2: {
          clientId: 'cc-client-id',
          clientSecret: 'cc-client-secret',
        },
      };
      const expiredStored: AuthCredential = {
        authType,
        oauth2: {
          clientId: 'cc-client-id',
          clientSecret: 'cc-client-secret',
          accessToken: 'expired-cc-token',
          expiresAt: Date.now() - 120_000,
        },
      };
      const authConfig: AuthConfig = {
        credentialKey: 'cc_cred',
        authScheme,
        rawAuthCredential,
      };
      const credentialService = new InMemoryCredentialService();
      const context = createToolContext({credentialService});
      await credentialService.saveCredential(
        {...authConfig, exchangedAuthCredential: expiredStored},
        context,
      );

      const manager = new CredentialManager(authConfig);
      const result = await manager.getAuthCredential(context);

      expect(result?.oauth2?.accessToken).toBe('new-cc-token');
      expect(rawAuthCredential.oauth2?.accessToken).toBeUndefined();
      expect(
        (await credentialService.loadCredential(authConfig, context))?.oauth2
          ?.accessToken,
      ).toBe('new-cc-token');
    }
  });

  it('uses the refresher for an expired client-credentials token when a refreshToken is present', async () => {
    const rawAuthCredential = createOAuth2Credential();
    const expiredWithRefreshToken = createOAuth2Credential({
      accessToken: 'expired-token',
      refreshToken: 'cc-refresh-token',
      expiresAt: Date.now() - 120_000,
    });
    const refreshed = createOAuth2Credential({
      accessToken: 'refreshed-via-refresh-token',
      refreshToken: 'cc-refresh-token',
      expiresAt: Date.now() + 3_600_000,
    });
    const authConfig: AuthConfig = {
      credentialKey: 'cc_cred',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
      rawAuthCredential,
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({credentialService});
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: expiredWithRefreshToken},
      context,
    );

    const exchanger = new FakeExchanger(async ({authCredential}) => ({
      credential: authCredential,
      wasExchanged: false,
    }));
    const refresher = new FakeRefresher(true, refreshed);

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(AuthCredentialTypes.OAUTH2, exchanger);
    manager.registerCredentialRefresher(AuthCredentialTypes.OAUTH2, refresher);

    const result = await manager.getAuthCredential(context);

    expect(result).toEqual(refreshed);
    expect(exchanger.calls).toHaveLength(1);
    expect(refresher.refreshCalls).toHaveLength(1);
  });

  it('returns the stored expired client-credentials token unsaved when re-exchange fails', async () => {
    const rawAuthCredential = createOAuth2Credential();
    const expiredStored = createOAuth2Credential({
      accessToken: 'expired-cc-token',
      expiresAt: Date.now() - 120_000,
    });
    const authConfig: AuthConfig = {
      credentialKey: 'cc_cred',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
      rawAuthCredential,
    };
    const credentialService = new InMemoryCredentialService();
    const context = createToolContext({credentialService});
    await credentialService.saveCredential(
      {...authConfig, exchangedAuthCredential: expiredStored},
      context,
    );
    const saveSpy = vi.spyOn(credentialService, 'saveCredential');

    const failingExchanger = new FakeExchanger(async ({authCredential}) => {
      if (authCredential.oauth2?.accessToken) {
        return {credential: authCredential, wasExchanged: false};
      }
      throw new CredentialExchangeError('token endpoint unavailable');
    });

    const manager = new CredentialManager(authConfig);
    manager.registerCredentialExchanger(
      AuthCredentialTypes.OAUTH2,
      failingExchanger,
    );

    const result = await manager.getAuthCredential(context);

    expect(result).toBe(expiredStored);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(rawAuthCredential.oauth2?.accessToken).toBeUndefined();
  });

  it('does not leak user credentials across users sharing the same AuthConfig and CredentialManager', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'shared_oauth2_key',
      authScheme: AUTHORIZATION_CODE_SCHEME,
      rawAuthCredential: createOAuth2Credential(),
    };
    const credentialService = new InMemoryCredentialService();
    const manager = new CredentialManager(authConfig);

    const userACredential = createOAuth2Credential({
      authUri: 'https://auth.example.com/authorize?state=user-a',
      state: 'user-a',
      accessToken: 'token-user-a',
      expiresAt: Date.now() + 3_600_000,
    });
    const contextA = createToolContext({
      userId: 'user-a',
      sessionId: 'session-a',
      functionCallId: 'call-a',
      credentialService,
      state: {
        [tempInternalStateKey('auth_shared_oauth2_key')]: userACredential,
      },
    });
    const contextB = createToolContext({
      userId: 'user-b',
      sessionId: 'session-b',
      functionCallId: 'call-b',
      credentialService,
    });

    const loadedA = await manager.getAuthCredential(contextA);
    const loadedB = await manager.getAuthCredential(contextB);
    await manager.requestCredential(contextB);

    expect(loadedA?.oauth2?.accessToken).toBe('token-user-a');
    expect(loadedB).toBeUndefined();
    expect(
      contextB.eventActions.requestedAuthConfigs['call-b']
        ?.exchangedAuthCredential?.oauth2?.accessToken,
    ).toBeUndefined();
  });

  describe('OAuth2 endpoint auto-discovery', () => {
    const discoveredMetadata: AuthorizationServerMetadata = {
      issuer: 'https://auth.example.com',
      authorization_endpoint: 'https://auth.example.com/discovered/authorize',
      token_endpoint: 'https://auth.example.com/discovered/token',
      scopes_supported: ['read', 'write'],
    };

    it('throws without calling discovery when OAuth2 endpoints are missing and issuerUrl is absent', async () => {
      const discoverSpy = vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      );
      const authScheme: AuthScheme = {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {read: 'Read access'},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'missing-issuer-cred',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(discoverSpy).not.toHaveBeenCalled();
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
    });

    it('throws without calling discovery when issuerUrl is empty', async () => {
      const discoverSpy = vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      );
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: '',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'empty-issuer-cred',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(discoverSpy).not.toHaveBeenCalled();
    });

    it('throws and leaves empty flow URLs untouched when discovery returns undefined', async () => {
      const discoverSpy = vi
        .spyOn(OAuth2DiscoveryManager.prototype, 'discoverAuthServerMetadata')
        .mockResolvedValue(undefined);
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'failed-discovery-cred',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(discoverSpy).toHaveBeenCalledWith('https://auth.example.com');
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
    });

    it('throws when discovery returns metadata with empty endpoints for configured flows', async () => {
      const discoverSpy = vi
        .spyOn(OAuth2DiscoveryManager.prototype, 'discoverAuthServerMetadata')
        .mockResolvedValue({
          issuer: 'https://auth.example.com',
          authorization_endpoint: '',
          token_endpoint: '',
        });
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'empty-metadata-endpoints',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(discoverSpy).toHaveBeenCalledWith('https://auth.example.com');
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
    });

    it('does not partially mutate flows when discovery returns only one required endpoint and allows a retry to succeed', async () => {
      const discoverSpy = vi
        .spyOn(OAuth2DiscoveryManager.prototype, 'discoverAuthServerMetadata')
        .mockResolvedValueOnce({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://stale.example.com/authorize',
          token_endpoint: '',
        })
        .mockResolvedValueOnce({
          issuer: 'https://auth.example.com',
          authorization_endpoint: '',
          token_endpoint: 'https://stale.example.com/token',
        })
        .mockResolvedValueOnce(discoveredMetadata);
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'partial-empty-metadata-endpoints',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).resolves.toBeUndefined();
      expect(discoverSpy).toHaveBeenCalledTimes(3);
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe(
        discoveredMetadata.authorization_endpoint,
      );
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );
    });

    it('succeeds for a single-endpoint flow when discovery leaves the unused endpoint empty', async () => {
      vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      ).mockResolvedValue({
        issuer: 'https://auth.example.com',
        authorization_endpoint: '',
        token_endpoint: discoveredMetadata.token_endpoint,
      });
      const passwordScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          password: {
            tokenUrl: '',
            scopes: {},
          },
        },
      };

      const result = await new CredentialManager({
        credentialKey: 'single-endpoint-discovery',
        authScheme: passwordScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());

      expect(result).toBeUndefined();
      expect(passwordScheme.flows.password?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );
    });

    it('populates missing authorizationCode endpoints and feeds them into requestCredential', async () => {
      vi.stubGlobal(
        'fetch',
        vi
          .fn()
          .mockResolvedValue(
            new Response(JSON.stringify(discoveredMetadata), {status: 200}),
          ),
      );
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {read: 'Read access'},
          },
        },
      };
      const authConfig: AuthConfig = {
        credentialKey: 'discovered-auth-code',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      };
      const context = createToolContext({functionCallId: 'fc-discovered-1'});
      const manager = new CredentialManager(authConfig);

      const result = await manager.getAuthCredential(context);

      expect(result).toBeUndefined();
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe(
        discoveredMetadata.authorization_endpoint,
      );
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );

      await manager.requestCredential(context);
      const authUri =
        context.eventActions.requestedAuthConfigs['fc-discovered-1']
          ?.exchangedAuthCredential?.oauth2?.authUri;
      expect(authUri).toBeDefined();
      expect(
        authUri?.startsWith(discoveredMetadata.authorization_endpoint),
      ).toBe(true);

      vi.mocked(fetch).mockClear();
      await expect(manager.getAuthCredential(context)).resolves.toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('populates only the missing authorizationCode endpoint without overwriting a preconfigured URL', async () => {
      const discoverSpy = vi
        .spyOn(OAuth2DiscoveryManager.prototype, 'discoverAuthServerMetadata')
        .mockResolvedValue(discoveredMetadata);

      const missingTokenScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://custom.example.com/authorize',
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      await new CredentialManager({
        credentialKey: 'partial-auth-url',
        authScheme: missingTokenScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());

      expect(missingTokenScheme.flows.authorizationCode?.authorizationUrl).toBe(
        'https://custom.example.com/authorize',
      );
      expect(missingTokenScheme.flows.authorizationCode?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );

      const missingAuthUrlScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: 'https://custom.example.com/token',
            scopes: {},
          },
        },
      };
      await new CredentialManager({
        credentialKey: 'partial-token-url',
        authScheme: missingAuthUrlScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());

      expect(
        missingAuthUrlScheme.flows.authorizationCode?.authorizationUrl,
      ).toBe(discoveredMetadata.authorization_endpoint);
      expect(missingAuthUrlScheme.flows.authorizationCode?.tokenUrl).toBe(
        'https://custom.example.com/token',
      );
      expect(discoverSpy).toHaveBeenCalledTimes(2);
    });

    it('populates missing endpoints for implicit and password flows', async () => {
      vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      ).mockResolvedValue(discoveredMetadata);

      const implicitScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          implicit: {
            authorizationUrl: '',
            scopes: {},
          },
        },
      };
      await new CredentialManager({
        credentialKey: 'implicit-discovery',
        authScheme: implicitScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());
      expect(implicitScheme.flows.implicit?.authorizationUrl).toBe(
        discoveredMetadata.authorization_endpoint,
      );

      const passwordScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          password: {
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      await new CredentialManager({
        credentialKey: 'password-discovery',
        authScheme: passwordScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());
      expect(passwordScheme.flows.password?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );
    });

    it('populates missing clientCredentials tokenUrl and exchanges tokens at the discovered endpoint', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify(discoveredMetadata), {status: 200}),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              access_token: 'discovered-cc-token',
              expires_in: 3600,
            }),
            {status: 200},
          ),
        );
      vi.stubGlobal('fetch', fetchMock);

      const ccScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          clientCredentials: {
            tokenUrl: '',
            scopes: {},
          },
        },
      };
      const manager = new CredentialManager({
        credentialKey: 'cc-discovery',
        authScheme: ccScheme,
        rawAuthCredential: createOAuth2Credential(),
      });

      const credential = await manager.getAuthCredential(createToolContext());

      expect(ccScheme.flows.clientCredentials?.tokenUrl).toBe(
        discoveredMetadata.token_endpoint,
      );
      expect(credential?.oauth2?.accessToken).toBe('discovered-cc-token');
      expect(fetchMock).toHaveBeenNthCalledWith(
        2,
        discoveredMetadata.token_endpoint,
        expect.objectContaining({method: 'POST'}),
      );
    });

    it('skips discovery when an ExtendedOAuth2 scheme already has all flow URLs populated', async () => {
      const discoverSpy = vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      );
      const completeScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          implicit: {
            authorizationUrl: 'https://auth.example.com/authorize',
            scopes: {},
          },
        },
      };

      const result = await new CredentialManager({
        credentialKey: 'complete-extended-scheme',
        authScheme: completeScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());

      expect(result).toBeUndefined();
      expect(discoverSpy).not.toHaveBeenCalled();
    });

    it('treats whitespace-only flow URLs as missing and writes canonicalized discovered URLs', async () => {
      vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      ).mockResolvedValue({
        issuer: 'https://auth.example.com',
        authorization_endpoint: '  https://auth.example.com/authorize  ',
        token_endpoint: '  https://auth.example.com/token  ',
      });
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: '  https://auth.example.com  ',
        flows: {
          authorizationCode: {
            authorizationUrl: '   ',
            tokenUrl: '\t ',
            scopes: {},
          },
        },
      };

      const result = await new CredentialManager({
        credentialKey: 'whitespace-flow-urls',
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      }).getAuthCredential(createToolContext());

      expect(result).toBeUndefined();
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe(
        'https://auth.example.com/authorize',
      );
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe(
        'https://auth.example.com/token',
      );
    });

    it('rejects whitespace-only issuerUrl without calling discovery', async () => {
      const discoverSpy = vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      );
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: '   ',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };

      await expect(
        new CredentialManager({
          credentialKey: 'whitespace-issuer-url',
          authScheme,
          rawAuthCredential: createOAuth2Credential(),
        }).getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(discoverSpy).not.toHaveBeenCalled();
    });

    it.each([
      ['javascript scheme', 'javascript:alert(1)'],
      ['data scheme', 'data:text/html,<script>alert(1)</script>'],
      ['http scheme', 'http://auth.example.com/authorize'],
      ['IPv4 loopback', 'https://127.0.0.1/authorize'],
      ['localhost', 'https://localhost/authorize'],
      ['cloud metadata IP', 'https://169.254.169.254/latest/meta-data'],
      ['cloud metadata hostname', 'https://metadata.google.internal/authorize'],
      ['private IP', 'https://10.0.0.5/authorize'],
    ])(
      'rejects unsafe discovered authorization_endpoint (%s) without mutating flows',
      async (_label, unsafeUrl) => {
        vi.spyOn(
          OAuth2DiscoveryManager.prototype,
          'discoverAuthServerMetadata',
        ).mockResolvedValue({
          issuer: 'https://auth.example.com',
          authorization_endpoint: unsafeUrl,
          token_endpoint: 'https://auth.example.com/token',
        });
        const authScheme: ExtendedOAuth2 = {
          type: 'oauth2',
          issuerUrl: 'https://auth.example.com',
          flows: {
            authorizationCode: {
              authorizationUrl: '',
              tokenUrl: '',
              scopes: {},
            },
          },
        };

        await expect(
          new CredentialManager({
            credentialKey: 'unsafe-auth-endpoint',
            authScheme,
            rawAuthCredential: createOAuth2Credential(),
          }).getAuthCredential(createToolContext()),
        ).rejects.toThrow(
          'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
        );
        expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
        expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
      },
    );

    it.each([
      ['javascript scheme', 'javascript:alert(1)'],
      ['data scheme', 'data:text/plain,token'],
      ['http scheme', 'http://auth.example.com/token'],
      ['IPv4 loopback', 'https://127.0.0.1/token'],
      ['localhost', 'https://localhost/token'],
      ['cloud metadata IP', 'https://169.254.169.254/token'],
      ['cloud metadata hostname', 'https://metadata.google.internal/token'],
      ['private IP', 'https://10.0.0.5/token'],
    ])(
      'rejects unsafe discovered token_endpoint (%s) without mutating flows',
      async (_label, unsafeUrl) => {
        vi.spyOn(
          OAuth2DiscoveryManager.prototype,
          'discoverAuthServerMetadata',
        ).mockResolvedValue({
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint: unsafeUrl,
        });
        const authScheme: ExtendedOAuth2 = {
          type: 'oauth2',
          issuerUrl: 'https://auth.example.com',
          flows: {
            authorizationCode: {
              authorizationUrl: '',
              tokenUrl: '',
              scopes: {},
            },
          },
        };

        await expect(
          new CredentialManager({
            credentialKey: 'unsafe-token-endpoint',
            authScheme,
            rawAuthCredential: createOAuth2Credential(),
          }).getAuthCredential(createToolContext()),
        ).rejects.toThrow(
          'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
        );
        expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
        expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
      },
    );

    it('rejects unsafe discovered clientCredentials token_endpoint before token exchange', async () => {
      vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      ).mockResolvedValue({
        issuer: 'https://auth.example.com',
        authorization_endpoint: '',
        token_endpoint: 'https://169.254.169.254/token',
      });
      const ccScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          clientCredentials: {
            tokenUrl: '',
            scopes: {},
          },
        },
      };

      await expect(
        new CredentialManager({
          credentialKey: 'unsafe-cc-token-endpoint',
          authScheme: ccScheme,
          rawAuthCredential: createOAuth2Credential(),
        }).getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(ccScheme.flows.clientCredentials?.tokenUrl).toBe('');
    });

    it('rejects a discovered endpoint hostname that resolves to a private IP without mutating flows', async () => {
      lookupMock.mockResolvedValueOnce([{address: '10.0.0.5', family: 4}]);
      vi.spyOn(
        OAuth2DiscoveryManager.prototype,
        'discoverAuthServerMetadata',
      ).mockResolvedValue({
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://internal.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      });
      const authScheme: ExtendedOAuth2 = {
        type: 'oauth2',
        issuerUrl: 'https://auth.example.com',
        flows: {
          authorizationCode: {
            authorizationUrl: '',
            tokenUrl: '',
            scopes: {},
          },
        },
      };

      await expect(
        new CredentialManager({
          credentialKey: 'private-ip-dns-endpoint',
          authScheme,
          rawAuthCredential: createOAuth2Credential(),
        }).getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        'OAuth scheme info is missing, and auto-discovery has failed to fill them in.',
      );
      expect(authScheme.flows.authorizationCode?.authorizationUrl).toBe('');
      expect(authScheme.flows.authorizationCode?.tokenUrl).toBe('');
    });
  });

  describe('client-credentials vs authorization-code dispatch', () => {
    it('exchanges raw client credentials when no stored credential or auth response exists for OAuth2 or OIDC client-credentials schemes', async () => {
      const fetchMock = vi.fn().mockImplementation(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              access_token: 'cc-access-token',
              expires_in: 3600,
            }),
            {status: 200},
          ),
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const oidcClientCredentialsScheme: OpenIdConnectWithConfig = {
        type: 'openIdConnect',
        openIdConnectUrl:
          'https://auth.example.com/.well-known/openid-configuration',
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
        grantTypesSupported: ['authorization_code', 'client_credentials'],
      };

      for (const [authScheme, authType] of [
        [CLIENT_CREDENTIALS_SCHEME, AuthCredentialTypes.OAUTH2],
        [oidcClientCredentialsScheme, AuthCredentialTypes.OPEN_ID_CONNECT],
      ] as const) {
        const rawAuthCredential: AuthCredential = {
          authType,
          oauth2: {
            clientId: 'cc-client-id',
            clientSecret: 'cc-client-secret',
          },
        };
        const authConfig: AuthConfig = {
          credentialKey: 'cc-dispatch-cred',
          authScheme,
          rawAuthCredential,
        };
        const credentialService = new InMemoryCredentialService();
        const context = createToolContext({credentialService});

        const result = await new CredentialManager(
          authConfig,
        ).getAuthCredential(context);

        expect(result?.oauth2?.accessToken).toBe('cc-access-token');
        expect(rawAuthCredential.oauth2?.accessToken).toBeUndefined();
        expect(
          (await credentialService.loadCredential(authConfig, context))?.oauth2
            ?.accessToken,
        ).toBe('cc-access-token');
      }

      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('returns undefined without exchanging when no stored credential or auth response exists for OIDC authorization code or non-OAuth schemes', async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);

      const oidcWithoutGrantTypes: OpenIdConnectWithConfig = {
        type: 'openIdConnect',
        openIdConnectUrl:
          'https://auth.example.com/.well-known/openid-configuration',
        authorizationEndpoint: 'https://auth.example.com/authorize',
        tokenEndpoint: 'https://auth.example.com/token',
      };

      const configs: AuthConfig[] = [
        {
          credentialKey: 'oidc-auth-code-cred',
          authScheme: OPEN_ID_CONNECT_SCHEME,
          rawAuthCredential: {
            authType: AuthCredentialTypes.OPEN_ID_CONNECT,
            oauth2: {
              clientId: 'oidc-client-id',
              clientSecret: 'oidc-client-secret',
            },
          },
        },
        {
          credentialKey: 'oidc-default-auth-code-cred',
          authScheme: oidcWithoutGrantTypes,
          rawAuthCredential: {
            authType: AuthCredentialTypes.OPEN_ID_CONNECT,
            oauth2: {
              clientId: 'oidc-client-id',
              clientSecret: 'oidc-client-secret',
            },
          },
        },
        {
          credentialKey: 'http-no-raw-cred',
          authScheme: HTTP_BEARER_SCHEME,
        },
      ];

      for (const authConfig of configs) {
        const result = await new CredentialManager(
          authConfig,
        ).getAuthCredential(createToolContext());
        expect(result).toBeUndefined();
      }

      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('AuthProviderRegistry integration', () => {
    it('resolves custom schemes registered via CredentialManager.registerAuthProvider and rejects unregistered custom schemes', async () => {
      const unregisteredScheme = {
        type: 'unregisteredCustomScheme',
      } as unknown as AuthScheme;
      await expect(
        new CredentialManager({
          credentialKey: 'unregistered-cred',
          authScheme: unregisteredScheme,
        }).getAuthCredential(createToolContext()),
      ).rejects.toThrow(
        "No auth provider registered for custom auth scheme 'unregisteredCustomScheme'",
      );

      const expectedCredential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'provider-api-key',
      };
      const provider: BaseAuthProvider = {
        getAuthCredential: vi.fn().mockResolvedValue(expectedCredential),
      };
      const customScheme = {
        type: 'customProviderScheme',
      } as unknown as AuthScheme;
      const authConfig: AuthConfig = {
        credentialKey: 'custom-cred',
        authScheme: customScheme,
      };
      CredentialManager.registerAuthProvider('customProviderScheme', provider);

      const context = createToolContext();
      expect(
        await new CredentialManager(authConfig).getAuthCredential(context),
      ).toBe(expectedCredential);
      expect(provider.getAuthCredential).toHaveBeenCalledWith(
        authConfig,
        context,
      );

      const rawSimple: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'simple-custom-key',
      };
      const simpleResult = await new CredentialManager({
        credentialKey: 'custom-simple-api-key',
        authScheme: {type: 'customSimpleRawScheme'} as unknown as AuthScheme,
        rawAuthCredential: rawSimple,
      }).getAuthCredential(createToolContext());
      expect(simpleResult).toEqual(rawSimple);
      expect(simpleResult).not.toBe(rawSimple);
    });

    it('tracks consent authUri per Context and delivers it via requestCredential without mutating shared authConfig', async () => {
      const consentCredentialA = createOAuth2Credential({
        authUri: 'https://auth.example.com/consent?state=user-a',
      });
      const consentCredentialB = createOAuth2Credential({
        authUri: 'https://auth.example.com/consent?state=user-b',
      });
      CredentialManager.registerAuthProvider('customConsentScheme', {
        getAuthCredential: vi.fn(async (_authConfig, toolContext) =>
          (toolContext as Context).invocationContext.session.userId === 'user-a'
            ? consentCredentialA
            : consentCredentialB,
        ),
      });
      const authConfig: AuthConfig = {
        credentialKey: 'provider-oauth-cred',
        authScheme: {type: 'customConsentScheme'} as unknown as AuthScheme,
        rawAuthCredential: createOAuth2Credential(),
      };
      const manager = new CredentialManager(authConfig);
      const contextA = createToolContext({
        userId: 'user-a',
        functionCallId: 'call-a',
      });
      const contextB = createToolContext({
        userId: 'user-b',
        functionCallId: 'call-b',
      });

      expect(
        await Promise.all([
          manager.getAuthCredential(contextA),
          manager.getAuthCredential(contextB),
        ]),
      ).toEqual([undefined, undefined]);
      expect(authConfig.exchangedAuthCredential).toBeUndefined();

      await Promise.all([
        manager.requestCredential(contextA),
        manager.requestCredential(contextB),
      ]);

      expect(
        contextA.eventActions.requestedAuthConfigs['call-a']
          ?.exchangedAuthCredential,
      ).toEqual(withoutClientSecret(consentCredentialA));
      expect(
        contextB.eventActions.requestedAuthConfigs['call-b']
          ?.exchangedAuthCredential,
      ).toEqual(withoutClientSecret(consentCredentialB));
    });

    it('throws when a registered auth provider returns undefined', async () => {
      CredentialManager.registerAuthProvider('customMissingCredScheme', {
        getAuthCredential: vi.fn().mockResolvedValue(undefined),
      });
      const manager = new CredentialManager({
        credentialKey: 'missing-provider-cred',
        authScheme: {type: 'customMissingCredScheme'} as unknown as AuthScheme,
      });

      await expect(
        manager.getAuthCredential(createToolContext()),
      ).rejects.toThrow('AuthProvider did not return a credential.');
    });

    it.each(Object.values(AuthSchemeType))(
      'rejects registering an auth provider for standard OpenAPI scheme %s',
      (schemeType) => {
        const provider: BaseAuthProvider = {
          getAuthCredential: vi.fn(),
        };

        expect(() =>
          CredentialManager.registerAuthProvider(schemeType, provider),
        ).toThrow(
          `Cannot register an auth provider for standard OpenAPI auth scheme '${schemeType}'.`,
        );
      },
    );

    it('ignores exact duplicate provider registration and warns without overwriting on scheme collision', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const firstCredential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'first-provider-key',
      };
      const provider1: BaseAuthProvider = {
        getAuthCredential: vi.fn().mockResolvedValue(firstCredential),
      };
      const provider2: BaseAuthProvider = {
        getAuthCredential: vi.fn(),
      };

      CredentialManager.registerAuthProvider(
        'customCollisionScheme',
        provider1,
      );
      CredentialManager.registerAuthProvider(
        'customCollisionScheme',
        provider1,
      );
      expect(warnSpy).not.toHaveBeenCalled();

      CredentialManager.registerAuthProvider(
        'customCollisionScheme',
        provider2,
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /already registered for scheme 'customCollisionScheme'/,
        ),
      );

      const result = await new CredentialManager({
        credentialKey: 'collision-cred',
        authScheme: {type: 'customCollisionScheme'} as unknown as AuthScheme,
      }).getAuthCredential(createToolContext());

      expect(result).toBe(firstCredential);
      expect(provider2.getAuthCredential).not.toHaveBeenCalled();
    });
  });

  describe('refreshCredential status and error handling', () => {
    async function setupExpiredCredential(
      credentialKey: string,
      authScheme: AuthScheme = AUTHORIZATION_CODE_SCHEME,
      credential = createOAuth2Credential({
        accessToken: 'stale-token',
        refreshToken: 'refresh-token-1',
        expiresAt: 1000,
      }),
    ) {
      const authConfig: AuthConfig = {
        credentialKey,
        authScheme,
        rawAuthCredential: createOAuth2Credential(),
      };
      const credentialService = new InMemoryCredentialService();
      const context = createToolContext({credentialService});
      await credentialService.saveCredential(
        {...authConfig, exchangedAuthCredential: credential},
        context,
      );
      const saveSpy = vi.spyOn(credentialService, 'saveCredential');
      return {authConfig, context, expiredCredential: credential, saveSpy};
    }

    it.each([
      {
        label: 'OAuth2CredentialRefresher HTTP 500',
        setupRefresher: () => {
          vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue(new Response('', {status: 500})),
          );
          return new OAuth2CredentialRefresher();
        },
        expectedErrors: 2,
      },
      {
        label: 'equal clone returned',
        setupRefresher: (expired: AuthCredential) =>
          new FakeRefresher(true, structuredClone(expired)),
        expectedErrors: 0,
      },
      {
        label: 'CredentialRefresherError after partial mutation',
        setupRefresher: (): BaseCredentialRefresher => ({
          isRefreshNeeded: vi.fn().mockResolvedValue(true),
          refresh: vi.fn(async (cred) => {
            if (cred.oauth2) {
              cred.oauth2.accessToken = 'partially-mutated';
            }
            throw new CredentialRefresherError('revoked');
          }),
        }),
        expectedErrors: 1,
      },
    ])(
      'returns original credential with wasRefreshed false on $label',
      async ({setupRefresher, expectedErrors}) => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        const {authConfig, context, expiredCredential, saveSpy} =
          await setupExpiredCredential('oauth2-refresh-noop');
        const manager = new CredentialManager(authConfig);
        manager.registerCredentialRefresher(
          AuthCredentialTypes.OAUTH2,
          setupRefresher(expiredCredential),
        );

        expect(await manager.getAuthCredential(context)).toEqual(
          expiredCredential,
        );
        expect(saveSpy).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledTimes(expectedErrors);
      },
    );

    it('persists rotated tokens when a refresher mutates the credential in place', async () => {
      const store = new Map<string, AuthCredential>();
      const credentialService: BaseCredentialService = {
        async loadCredential(authConfig: AuthConfig) {
          const saved = store.get(authConfig.credentialKey);
          return saved ? structuredClone(saved) : undefined;
        },
        async saveCredential(authConfig: AuthConfig) {
          if (authConfig.exchangedAuthCredential) {
            store.set(
              authConfig.credentialKey,
              structuredClone(authConfig.exchangedAuthCredential),
            );
          }
        },
      };
      const authConfig: AuthConfig = {
        credentialKey: 'oauth2-in-place-mutate',
        authScheme: AUTHORIZATION_CODE_SCHEME,
        rawAuthCredential: createOAuth2Credential(),
      };
      const context = createToolContext({credentialService});
      await credentialService.saveCredential(
        {
          ...authConfig,
          exchangedAuthCredential: createOAuth2Credential({
            accessToken: 'stale-token',
            refreshToken: 'initial-refresh-token',
            expiresAt: 1000,
          }),
        },
        context,
      );
      const saveSpy = vi.spyOn(credentialService, 'saveCredential');
      const inPlaceRefresher: BaseCredentialRefresher = {
        isRefreshNeeded: vi.fn(
          async (cred: AuthCredential) =>
            (cred.oauth2?.expiresAt ?? 0) <= Date.now(),
        ),
        refresh: vi.fn(async (cred: AuthCredential) => {
          if (cred.oauth2) {
            cred.oauth2.accessToken = 'rotated-access-token';
            cred.oauth2.refreshToken = 'rotated-refresh-token';
            cred.oauth2.expiresAt = Date.now() + 3_600_000;
          }
          return cred;
        }),
      };
      const manager = new CredentialManager(authConfig);
      manager.registerCredentialRefresher(
        AuthCredentialTypes.OAUTH2,
        inPlaceRefresher,
      );

      const first = await manager.getAuthCredential(context);
      expect(first?.oauth2?.accessToken).toBe('rotated-access-token');
      expect(first?.oauth2?.refreshToken).toBe('rotated-refresh-token');
      expect(saveSpy).toHaveBeenCalledTimes(1);

      const second = await manager.getAuthCredential(context);
      expect(second?.oauth2?.refreshToken).toBe('rotated-refresh-token');
      expect(inPlaceRefresher.refresh).toHaveBeenCalledTimes(1);
    });

    it('propagates unexpected non-CredentialRefresherError failures from refresher', async () => {
      const {authConfig, context} = await setupExpiredCredential(
        'oauth2-refresh-unexpected',
      );
      const manager = new CredentialManager(authConfig);
      manager.registerCredentialRefresher(AuthCredentialTypes.OAUTH2, {
        isRefreshNeeded: vi.fn().mockResolvedValue(true),
        refresh: vi.fn().mockRejectedValue(new Error('unexpected failure')),
      });

      await expect(manager.getAuthCredential(context)).rejects.toThrow(
        'unexpected failure',
      );
    });

    it('reports key material warning reason when client-credentials re-exchange returns service account keys', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const {authConfig, context, saveSpy} = await setupExpiredCredential(
        'cc-reexchange-sa-leak',
        CLIENT_CREDENTIALS_SCHEME,
        createOAuth2Credential({accessToken: 'expired-token', expiresAt: 1000}),
      );
      const manager = new CredentialManager(authConfig);
      manager.registerCredentialExchanger(
        AuthCredentialTypes.OAUTH2,
        new FakeExchanger(async ({authCredential}) =>
          authCredential.oauth2?.accessToken
            ? {credential: authCredential, wasExchanged: false}
            : {
                credential: createServiceAccountCredential(),
                wasExchanged: true,
              },
        ),
      );

      expect(await manager.getAuthCredential(context)).toBeUndefined();
      expect(saveSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0][0]).toContain(
        'exchanger returned key material',
      );
    });
  });
});

/**
 * Tracks how many exchanges run at once and lets each one wait until a target
 * number are in flight, or until a short timeout when they are serialized.
 */
class ConcurrencyProbe {
  active = 0;
  maxActive = 0;
  private readonly target: number;
  private releaseAll!: () => void;
  private readonly allStarted: Promise<void>;

  constructor(target: number) {
    this.target = target;
    this.allStarted = new Promise<void>((resolve) => {
      this.releaseAll = resolve;
    });
  }

  async run<T>(fn: () => T): Promise<T> {
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    if (this.active >= this.target) {
      this.releaseAll();
    }
    await Promise.race([
      this.allStarted,
      new Promise<void>((resolve) => setTimeout(resolve, 50)),
    ]);
    this.active--;
    return fn();
  }
}

function createClientCredentialsExchanger(
  probe: ConcurrencyProbe,
  tokenFor: () => string,
): {exchanger: FakeExchanger; exchangeCount: () => number} {
  let count = 0;
  const exchanger = new FakeExchanger(async ({authCredential}) => {
    if (authCredential.oauth2?.accessToken) {
      return {credential: authCredential, wasExchanged: false};
    }
    count++;
    return probe.run(() => ({
      credential: createOAuth2Credential({
        accessToken: tokenFor(),
        expiresAt: Date.now() + 3_600_000,
      }),
      wasExchanged: true,
    }));
  });
  return {exchanger, exchangeCount: () => count};
}

function createClientCredentialsManager(
  credentialKey: string,
  exchanger: FakeExchanger,
): CredentialManager {
  const manager = new CredentialManager({
    credentialKey,
    authScheme: CLIENT_CREDENTIALS_SCHEME,
    rawAuthCredential: createOAuth2Credential(),
  });
  manager.registerCredentialExchanger(AuthCredentialTypes.OAUTH2, exchanger);
  manager.registerCredentialRefresher(
    AuthCredentialTypes.OAUTH2,
    new FakeRefresher(false, createOAuth2Credential()),
  );
  return manager;
}

describe('CredentialManager concurrency', () => {
  it('exchanges once when parallel calls share an app, user, and credential key', async () => {
    const probe = new ConcurrencyProbe(2);
    const {exchanger, exchangeCount} = createClientCredentialsExchanger(
      probe,
      () => 'shared-token',
    );
    const context = createToolContext({
      credentialService: new InMemoryCredentialService(),
    });
    const managers = [
      createClientCredentialsManager('shared-key', exchanger),
      createClientCredentialsManager('shared-key', exchanger),
    ];

    const results = await Promise.all(
      managers.map((manager) => manager.getAuthCredential(context)),
    );

    expect(results.map((r) => r?.oauth2?.accessToken)).toEqual([
      'shared-token',
      'shared-token',
    ]);
    expect(exchangeCount()).toBe(1);
    expect(probe.maxActive).toBe(1);
  });

  it('runs parallel calls one at a time without a credential service', async () => {
    const probe = new ConcurrencyProbe(2);
    const {exchanger, exchangeCount} = createClientCredentialsExchanger(
      probe,
      () => 'exchanged-token',
    );
    const context = createToolContext();
    const managers = [
      createClientCredentialsManager('shared-key', exchanger),
      createClientCredentialsManager('shared-key', exchanger),
    ];

    const results = await Promise.all(
      managers.map((manager) => manager.getAuthCredential(context)),
    );

    expect(results.map((r) => r?.oauth2?.accessToken)).toEqual([
      'exchanged-token',
      'exchanged-token',
    ]);
    expect(exchangeCount()).toBe(2);
    expect(probe.maxActive).toBe(1);
  });

  it('does not make calls for different credential keys wait for each other', async () => {
    const probe = new ConcurrencyProbe(2);
    const {exchanger} = createClientCredentialsExchanger(probe, () => 'token');
    const context = createToolContext({
      credentialService: new InMemoryCredentialService(),
    });

    await Promise.all([
      createClientCredentialsManager('key-a', exchanger).getAuthCredential(
        context,
      ),
      createClientCredentialsManager('key-b', exchanger).getAuthCredential(
        context,
      ),
    ]);

    expect(probe.maxActive).toBe(2);
  });

  it('does not make calls for different users with the same key wait for each other', async () => {
    const probe = new ConcurrencyProbe(2);
    const tokens = ['token-a', 'token-b'];
    const {exchanger} = createClientCredentialsExchanger(
      probe,
      () => tokens.shift() ?? 'extra-token',
    );
    const credentialService = new InMemoryCredentialService();
    const contextA = createToolContext({userId: 'user-a', credentialService});
    const contextB = createToolContext({userId: 'user-b', credentialService});

    const results = await Promise.all([
      createClientCredentialsManager('shared-key', exchanger).getAuthCredential(
        contextA,
      ),
      createClientCredentialsManager('shared-key', exchanger).getAuthCredential(
        contextB,
      ),
    ]);

    expect(probe.maxActive).toBe(2);
    expect(results.map((r) => r?.oauth2?.accessToken)).toEqual([
      'token-a',
      'token-b',
    ]);
  });

  it('lets a queued call run after an earlier call for the same key rejects', async () => {
    const probe = new ConcurrencyProbe(1);
    const {exchanger} = createClientCredentialsExchanger(
      probe,
      () => 'after-failure-token',
    );
    const context = createToolContext();
    const invalidManager = new CredentialManager({
      credentialKey: 'shared-key',
      authScheme: CLIENT_CREDENTIALS_SCHEME,
    });

    const [failed, succeeded] = await Promise.allSettled([
      invalidManager.getAuthCredential(context),
      createClientCredentialsManager('shared-key', exchanger).getAuthCredential(
        context,
      ),
    ]);

    expect(failed.status).toBe('rejected');
    expect(succeeded.status).toBe('fulfilled');
    if (succeeded.status === 'fulfilled') {
      expect(succeeded.value?.oauth2?.accessToken).toBe('after-failure-token');
    }
  });
});
