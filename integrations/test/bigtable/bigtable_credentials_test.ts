/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthCredentialTypes,
  Context,
  type GoogleAuthClient,
  GoogleCredentialsManager,
  type GoogleOAuthCredentials,
  InvocationContext,
  LlmAgent,
  PluginManager,
  type State,
  createSession,
  isBaseGoogleCredentialsConfig,
  isGoogleAuthClient,
} from '@google/adk';
import {
  BIGTABLE_DEFAULT_SCOPE,
  BigtableCredentialsConfig,
  type BigtableCredentialsConfigOptions,
  isBigtableCredentialsConfig,
} from '@google/adk-integrations';
import {
  GoogleOAuthCredentialsImpl,
  internalStateKey,
  isInternalStateKey,
  publicState,
} from '@google/adk/internal';
import {GoogleAuth, JWT, OAuth2Client} from 'google-auth-library';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {BIGTABLE_TOKEN_CACHE_KEY} from '../../src/bigtable/bigtable_credentials.js';

function createMockToolContext(initialState: Record<string, unknown> = {}): {
  context: Context;
  getAuthResponseAsync: ReturnType<typeof vi.fn>;
  requestCredential: ReturnType<typeof vi.fn>;
  state: State;
} {
  const session = createSession({
    id: 'session-bigtable-creds',
    appName: 'bigtableTestApp',
    userId: 'bigtableUser',
    state: {...initialState},
  });
  const agent = new LlmAgent({
    name: 'bigtableTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bigtable-creds',
    agent,
    session,
    pluginManager: new PluginManager(),
  });
  const context = new Context({invocationContext, functionCallId: 'fc-1'});
  const getAuthResponseAsync = vi
    .spyOn(context, 'getAuthResponseAsync')
    .mockResolvedValue(undefined);
  const requestCredential = vi
    .spyOn(context, 'requestCredential')
    .mockImplementation(() => {});
  return {
    context,
    getAuthResponseAsync,
    requestCredential,
    state: context.state,
  };
}

describe('BigtableCredentialsConfig', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes BIGTABLE_TOKEN_CACHE_KEY inside ADK internal state and frozen BIGTABLE_DEFAULT_SCOPE', () => {
    expect(BIGTABLE_TOKEN_CACHE_KEY).toBe(
      internalStateKey('bigtable_token_cache'),
    );
    expect(isInternalStateKey(BIGTABLE_TOKEN_CACHE_KEY)).toBe(true);
    expect(
      publicState({
        keep: 'yes',
        [BIGTABLE_TOKEN_CACHE_KEY]: JSON.stringify({token: 'secret-token'}),
      }),
    ).toEqual({keep: 'yes'});
    expect(Object.isFrozen(BIGTABLE_DEFAULT_SCOPE)).toBe(true);
    expect(BIGTABLE_DEFAULT_SCOPE).toEqual([
      'https://www.googleapis.com/auth/bigtable.admin',
      'https://www.googleapis.com/auth/bigtable.data',
    ]);
  });

  it('identifies instances via isBigtableCredentialsConfig and isBaseGoogleCredentialsConfig', () => {
    const config = new BigtableCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
    });

    expect(isBigtableCredentialsConfig(config)).toBe(true);
    expect(isBaseGoogleCredentialsConfig(config)).toBe(true);
    expect(isBigtableCredentialsConfig({})).toBe(false);
    expect(isBigtableCredentialsConfig(null)).toBe(false);
    expect(isBigtableCredentialsConfig(undefined)).toBe(false);
  });

  it('supports clientId and clientSecret with omitted, empty, or custom scopes', () => {
    const defaultConfig = new BigtableCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
    });
    expect(defaultConfig.clientId).toBe('clientOne');
    expect(defaultConfig.clientSecret).toBe('secretOne');
    expect(defaultConfig.scopes).toEqual(BIGTABLE_DEFAULT_SCOPE);
    expect(defaultConfig.credentials).toBeUndefined();
    expect(defaultConfig.tokenCacheKey).toBe(BIGTABLE_TOKEN_CACHE_KEY);

    const emptyScopesConfig = new BigtableCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
      scopes: [],
    });
    expect(emptyScopesConfig.scopes).toEqual(BIGTABLE_DEFAULT_SCOPE);

    const customScopesConfig = new BigtableCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
      scopes: ['https://www.googleapis.com/auth/bigtable.data'],
    });
    expect(customScopesConfig.scopes).toEqual([
      'https://www.googleapis.com/auth/bigtable.data',
    ]);
  });

  it('stores generic GoogleAuthClient credentials without clientId or clientSecret', () => {
    const authClient: GoogleAuthClient = {
      getRequestHeaders: async () => new Headers({Authorization: 'Bearer tok'}),
    };
    const config = new BigtableCredentialsConfig({credentials: authClient});

    expect(config.credentials).toBe(authClient);
    expect(config.clientId).toBeUndefined();
    expect(config.clientSecret).toBeUndefined();
    expect(config.scopes).toEqual(BIGTABLE_DEFAULT_SCOPE);
    expect(config.tokenCacheKey).toBe(BIGTABLE_TOKEN_CACHE_KEY);
  });

  it('extracts clientId, clientSecret, and non-empty scopes from OAuth2 credentials', () => {
    const oauthCreds: GoogleOAuthCredentials = {
      token: 'test-token',
      clientId: 'oauthClientId',
      clientSecret: 'oauthClientSecret',
      scopes: ['https://www.googleapis.com/auth/bigtable.data'],
    };

    const config = new BigtableCredentialsConfig({credentials: oauthCreds});

    expect(config.credentials).toBe(oauthCreds);
    expect(config.clientId).toBe('oauthClientId');
    expect(config.clientSecret).toBe('oauthClientSecret');
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigtable.data',
    ]);

    const emptyScopesOauth = new GoogleOAuthCredentialsImpl({
      token: 'test-token',
      clientId: 'oauthClientId',
      clientSecret: 'oauthClientSecret',
      scopes: [],
    });
    const fallbackConfig = new BigtableCredentialsConfig({
      credentials: emptyScopesOauth,
    });
    expect(fallbackConfig.scopes).toEqual(BIGTABLE_DEFAULT_SCOPE);
  });

  it('throws validation errors for missing, partial, or mutually exclusive options', () => {
    expect(() => new BigtableCredentialsConfig()).toThrow();
    expect(() => new BigtableCredentialsConfig({clientId: 'abc'})).toThrow();
    expect(
      () => new BigtableCredentialsConfig({clientSecret: 'def'}),
    ).toThrow();

    const authClient: GoogleAuthClient = {
      getRequestHeaders: async () => new Headers(),
    };
    expect(
      () =>
        new BigtableCredentialsConfig({
          credentials: authClient,
          clientId: 'abc',
          clientSecret: 'def',
        }),
    ).toThrow();
    expect(
      () =>
        new BigtableCredentialsConfig({
          credentials: authClient,
          scopes: ['https://www.googleapis.com/auth/bigtable.data'],
        }),
    ).toThrow();
    expect(
      () =>
        new BigtableCredentialsConfig({
          externalAccessTokenKey: 'externalToken',
          clientId: 'abc',
          clientSecret: 'def',
        }),
    ).toThrow();
    expect(
      () =>
        new BigtableCredentialsConfig({
          externalAccessTokenKey: 'externalToken',
          scopes: ['https://www.googleapis.com/auth/bigtable.data'],
        }),
    ).toThrow();
  });

  it('supports externalAccessTokenKey and validates custom tokenCacheKey guards', async () => {
    const extConfig = new BigtableCredentialsConfig({
      externalAccessTokenKey: 'externalBigtableToken',
    });
    expect(extConfig.externalAccessTokenKey).toBe('externalBigtableToken');
    expect(extConfig.scopes).toEqual(BIGTABLE_DEFAULT_SCOPE);

    const {context} = createMockToolContext({
      externalBigtableToken: 'ext-access-token',
    });
    const manager = new GoogleCredentialsManager(extConfig);
    const resolved = await manager.getValidCredentials(context);
    expect(resolved).toMatchObject({token: 'ext-access-token'});

    const customCacheKey = internalStateKey('custom_bigtable_cache');
    const customCacheOpts: BigtableCredentialsConfigOptions = {
      clientId: 'clientOne',
      clientSecret: 'secretOne',
      tokenCacheKey: customCacheKey,
    };
    const customCacheConfig = new BigtableCredentialsConfig(customCacheOpts);
    expect(customCacheConfig.tokenCacheKey).toBe(customCacheKey);

    expect(
      () =>
        new BigtableCredentialsConfig({
          clientId: 'clientOne',
          clientSecret: 'secretOne',
          tokenCacheKey: 'plain_public_key',
        }),
    ).toThrow();
    expect(
      () =>
        new BigtableCredentialsConfig({
          clientId: 'clientOne',
          clientSecret: 'secretOne',
          tokenCacheKey: 'app:__adk_internal_bigtable',
        }),
    ).toThrow();
    expect(
      () =>
        new BigtableCredentialsConfig({
          clientId: 'clientOne',
          clientSecret: 'secretOne',
          tokenCacheKey: '   ',
        }),
    ).toThrow();
  });

  it('caches OAuth2 credentials under BIGTABLE_TOKEN_CACHE_KEY without persisting clientSecret', async () => {
    const config = new BigtableCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
    });
    const {context, getAuthResponseAsync, state} = createMockToolContext();
    getAuthResponseAsync.mockResolvedValue({
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {
        accessToken: 'cached-bt-token',
        expiresIn: 3600,
      },
    });

    const manager = new GoogleCredentialsManager(config);
    const resolved = await manager.getValidCredentials(context);
    expect(resolved).toMatchObject({token: 'cached-bt-token'});

    const cachedRaw = state.get(BIGTABLE_TOKEN_CACHE_KEY);
    expect(typeof cachedRaw).toBe('string');
    if (typeof cachedRaw === 'string') {
      expect(cachedRaw).not.toContain('secretOne');
    }
  });

  it('accepts real google-auth-library JWT, OAuth2Client, and GoogleAuth instances without casts', () => {
    const jwtClient = new JWT({
      email: 'service@example.iam.gserviceaccount.com',
      key: 'placeholder-private-key',
      scopes: [...BIGTABLE_DEFAULT_SCOPE],
    });
    const oauth2Client = new OAuth2Client({
      clientId: 'oauthClientId',
      clientSecret: 'oauthClientSecret',
    });
    const googleAuth = new GoogleAuth({
      scopes: [...BIGTABLE_DEFAULT_SCOPE],
    });

    expect(isGoogleAuthClient(jwtClient)).toBe(true);
    expect(isGoogleAuthClient(oauth2Client)).toBe(true);
    expect(isGoogleAuthClient(googleAuth)).toBe(true);

    const jwtConfig = new BigtableCredentialsConfig({credentials: jwtClient});
    const oauth2Config = new BigtableCredentialsConfig({
      credentials: oauth2Client,
    });
    const authConfig = new BigtableCredentialsConfig({credentials: googleAuth});

    expect(jwtConfig.credentials).toBe(jwtClient);
    expect(oauth2Config.credentials).toBe(oauth2Client);
    expect(authConfig.credentials).toBe(googleAuth);
  });
});
