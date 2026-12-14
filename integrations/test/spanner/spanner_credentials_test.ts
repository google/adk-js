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
  SPANNER_DEFAULT_SCOPE,
  SpannerCredentialsConfig,
  isSpannerCredentialsConfig,
} from '@google/adk-integrations';
import {
  GoogleOAuthCredentialsImpl,
  internalStateKey,
  isInternalStateKey,
  publicState,
} from '@google/adk/internal';
import {GoogleAuth, JWT, OAuth2Client} from 'google-auth-library';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {SPANNER_TOKEN_CACHE_KEY} from '../../src/spanner/spanner_credentials.js';

function createMockToolContext(initialState: Record<string, unknown> = {}): {
  context: Context;
  getAuthResponseAsync: ReturnType<typeof vi.fn>;
  requestCredential: ReturnType<typeof vi.fn>;
  state: State;
} {
  const session = createSession({
    id: 'session-spanner-creds',
    appName: 'spannerTestApp',
    userId: 'spannerUser',
    state: {...initialState},
  });
  const agent = new LlmAgent({
    name: 'spannerTestAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-spanner-creds',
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

describe('SpannerCredentialsConfig', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('exposes SPANNER_TOKEN_CACHE_KEY inside ADK internal state and frozen SPANNER_DEFAULT_SCOPE', () => {
    expect(SPANNER_TOKEN_CACHE_KEY).toBe(
      internalStateKey('spanner_token_cache'),
    );
    expect(isInternalStateKey(SPANNER_TOKEN_CACHE_KEY)).toBe(true);
    expect(
      publicState({
        keep: 'yes',
        [SPANNER_TOKEN_CACHE_KEY]: JSON.stringify({token: 'secret-token'}),
      }),
    ).toEqual({keep: 'yes'});
    expect(Object.isFrozen(SPANNER_DEFAULT_SCOPE)).toBe(true);
    expect(SPANNER_DEFAULT_SCOPE).toEqual([
      'https://www.googleapis.com/auth/spanner.admin',
      'https://www.googleapis.com/auth/spanner.data',
    ]);
  });

  it('identifies instances via isSpannerCredentialsConfig and isBaseGoogleCredentialsConfig', () => {
    const config = new SpannerCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
    });

    expect(isSpannerCredentialsConfig(config)).toBe(true);
    expect(isBaseGoogleCredentialsConfig(config)).toBe(true);
    expect(isSpannerCredentialsConfig({})).toBe(false);
    expect(isSpannerCredentialsConfig(null)).toBe(false);
    expect(isSpannerCredentialsConfig(undefined)).toBe(false);
  });

  it('extracts clientId and clientSecret and applies default scopes when GoogleOAuthCredentialsImpl has empty scopes', () => {
    const oauth2Creds = new GoogleOAuthCredentialsImpl({
      token: 'test-token',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: [],
    });

    const config = new SpannerCredentialsConfig({credentials: oauth2Creds});

    expect(config.credentials).toBe(oauth2Creds);
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual(SPANNER_DEFAULT_SCOPE);
    expect(config.tokenCacheKey).toBe(SPANNER_TOKEN_CACHE_KEY);
  });

  it('preserves non-empty scopes on provided OAuth credentials', () => {
    const oauthCreds: GoogleOAuthCredentials = {
      token: 'test-token',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/spanner.data'],
    };

    const config = new SpannerCredentialsConfig({credentials: oauthCreds});

    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/spanner.data',
    ]);
  });

  it('supports clientId and clientSecret with omitted, empty, or custom scopes', () => {
    const defaultScopesConfig = new SpannerCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
    });
    expect(defaultScopesConfig.scopes).toEqual(SPANNER_DEFAULT_SCOPE);
    expect(defaultScopesConfig.tokenCacheKey).toBe(SPANNER_TOKEN_CACHE_KEY);

    const emptyScopesConfig = new SpannerCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
      scopes: [],
    });
    expect(emptyScopesConfig.scopes).toEqual(SPANNER_DEFAULT_SCOPE);

    const customScopesConfig = new SpannerCredentialsConfig({
      clientId: 'clientOne',
      clientSecret: 'secretOne',
      scopes: ['https://www.googleapis.com/auth/spanner.data'],
    });
    expect(customScopesConfig.scopes).toEqual([
      'https://www.googleapis.com/auth/spanner.data',
    ]);
  });

  it('supports externalAccessTokenKey with omitted or empty scopes and rejects non-empty scopes', () => {
    const withDefaultScopes = new SpannerCredentialsConfig({
      externalAccessTokenKey: 'externalSpannerToken',
    });
    expect(withDefaultScopes.externalAccessTokenKey).toBe(
      'externalSpannerToken',
    );
    expect(withDefaultScopes.scopes).toEqual(SPANNER_DEFAULT_SCOPE);

    const withEmptyScopes = new SpannerCredentialsConfig({
      externalAccessTokenKey: 'externalSpannerToken',
      scopes: [],
    });
    expect(withEmptyScopes.scopes).toEqual(SPANNER_DEFAULT_SCOPE);

    expect(
      () =>
        new SpannerCredentialsConfig({
          externalAccessTokenKey: 'externalSpannerToken',
          scopes: ['https://www.googleapis.com/auth/spanner.data'],
        }),
    ).toThrow(
      /If externalAccessTokenKey is provided, clientId, clientSecret, and scopes must not be provided/,
    );
  });

  it('rejects missing, empty, or mutually exclusive credential options', () => {
    expect(() => new SpannerCredentialsConfig()).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
    expect(() => new SpannerCredentialsConfig({clientId: 'onlyId'})).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
    expect(
      () => new SpannerCredentialsConfig({clientSecret: 'onlySecret'}),
    ).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
    expect(
      () =>
        new SpannerCredentialsConfig({
          clientId: '',
          clientSecret: 'secretOne',
        }),
    ).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
    for (const blankKey of ['', '   ']) {
      expect(
        () =>
          new SpannerCredentialsConfig({
            externalAccessTokenKey: blankKey,
          }),
      ).toThrow(/externalAccessTokenKey must be a non-empty string/);

      expect(
        () =>
          new SpannerCredentialsConfig({
            clientId: 'clientOne',
            clientSecret: 'secretOne',
            tokenCacheKey: blankKey,
          }),
      ).toThrow(/tokenCacheKey must be a non-empty string/);
    }
    expect(
      () =>
        new SpannerCredentialsConfig({
          credentials: {token: 'tok'},
          externalAccessTokenKey: 'extKey',
        }),
    ).toThrow(/If credentials are provided/);
    expect(
      () =>
        new SpannerCredentialsConfig({
          credentials: {token: 'tok'},
          scopes: ['https://www.googleapis.com/auth/spanner.data'],
        }),
    ).toThrow(/If credentials are provided/);
    expect(
      () =>
        new SpannerCredentialsConfig({
          credentials: {token: 'tok'},
          clientId: 'clientOne',
        }),
    ).toThrow(/If credentials are provided/);
    expect(
      () =>
        new SpannerCredentialsConfig({
          externalAccessTokenKey: 'extKey',
          clientId: 'clientOne',
        }),
    ).toThrow(/If externalAccessTokenKey is provided/);
  });

  it('accepts and trims internalStateKey, user-scoped internal, and temp-scoped internal tokenCacheKey values with publicState redaction', () => {
    const explicitInternalKey = internalStateKey('customSpannerTokenCache');
    const userInternalKey = `user:${internalStateKey('customSpannerTokenCache')}`;
    const tempInternalKey = `temp:${internalStateKey('customSpannerTokenCache')}`;

    for (const {inputKey, expectedKey} of [
      {inputKey: explicitInternalKey, expectedKey: explicitInternalKey},
      {inputKey: userInternalKey, expectedKey: userInternalKey},
      {inputKey: tempInternalKey, expectedKey: tempInternalKey},
      {
        inputKey: `  ${explicitInternalKey}  `,
        expectedKey: explicitInternalKey,
      },
      {inputKey: `  ${userInternalKey}  `, expectedKey: userInternalKey},
      {inputKey: `  ${tempInternalKey}  `, expectedKey: tempInternalKey},
    ]) {
      const config = new SpannerCredentialsConfig({
        clientId: 'clientOne',
        clientSecret: 'secretOne',
        tokenCacheKey: inputKey,
      });
      expect(config.tokenCacheKey).toBe(expectedKey);
      expect(isInternalStateKey(config.tokenCacheKey)).toBe(true);
      expect(
        publicState({
          keep: 'yes',
          [config.tokenCacheKey]: JSON.stringify({token: 'secret-token'}),
        }),
      ).toEqual({keep: 'yes'});
    }
  });

  it('rejects app:-prefixed, non-internal, and reserved prototype tokenCacheKey values', () => {
    for (const appScopedKey of [
      'app:spannerTokenCache',
      `app:${internalStateKey('spannerTokenCache')}`,
      `  app:${internalStateKey('spannerTokenCache')}  `,
    ]) {
      expect(
        () =>
          new SpannerCredentialsConfig({
            clientId: 'clientOne',
            clientSecret: 'secretOne',
            tokenCacheKey: appScopedKey,
          }),
      ).toThrow(/app: prefix/);
    }

    for (const nonInternalKey of [
      'spannerTokenCache',
      'user:spannerTokenCache',
      'temp:spannerTokenCache',
      `APP:${internalStateKey('spannerTokenCache')}`,
    ]) {
      expect(
        () =>
          new SpannerCredentialsConfig({
            clientId: 'clientOne',
            clientSecret: 'secretOne',
            tokenCacheKey: nonInternalKey,
          }),
      ).toThrow(/internal state/);
    }

    for (const dangerousKey of [
      '__proto__',
      'constructor',
      'prototype',
      '  __proto__  ',
    ]) {
      expect(
        () =>
          new SpannerCredentialsConfig({
            clientId: 'clientOne',
            clientSecret: 'secretOne',
            tokenCacheKey: dangerousKey,
          }),
      ).toThrow(/tokenCacheKey cannot be a reserved key/);

      expect(
        () =>
          new SpannerCredentialsConfig({
            externalAccessTokenKey: dangerousKey,
          }),
      ).toThrow(/externalAccessTokenKey cannot be a reserved key/);
    }
  });

  it('uses trimmed user-scoped internal tokenCacheKey across GoogleCredentialsManager auth requests and state caching', async () => {
    const trimmedKey = `user:${internalStateKey('trimmedSpannerCache')}`;
    const config = new SpannerCredentialsConfig({
      clientId: 'spannerClientId',
      clientSecret: 'spannerClientSecret',
      tokenCacheKey: `  ${trimmedKey}  `,
    });
    const manager = new GoogleCredentialsManager(config);
    const initialContext = createMockToolContext();

    await expect(
      manager.getValidCredentials(initialContext.context),
    ).resolves.toBeUndefined();
    expect(initialContext.requestCredential).toHaveBeenCalledOnce();
    const requestedConfig = initialContext.requestCredential.mock.calls[0]?.[0];
    expect(requestedConfig?.credentialKey).toBe(
      internalStateKey(`user_${internalStateKey('trimmedSpannerCache')}`),
    );
    expect(requestedConfig?.credentialKey).not.toMatch(/\s/);

    const exchangeContext = createMockToolContext();
    exchangeContext.getAuthResponseAsync.mockResolvedValue({
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {
        accessToken: 'trimmedAccessToken',
        refreshToken: 'trimmedRefreshToken',
        expiresIn: 3600,
      },
    });
    const resolved = await manager.getValidCredentials(exchangeContext.context);
    expect(resolved && !isGoogleAuthClient(resolved)).toBe(true);
    if (resolved && !isGoogleAuthClient(resolved)) {
      expect(resolved.token).toBe('trimmedAccessToken');
    }
    expect(exchangeContext.state.get(trimmedKey)).toContain(
      'trimmedAccessToken',
    );
    expect(publicState(exchangeContext.state.toRecord())).toEqual({});

    const cachedContext = createMockToolContext(
      exchangeContext.state.toRecord(),
    );
    const fromCache = await manager.getValidCredentials(cachedContext.context);
    expect(fromCache && !isGoogleAuthClient(fromCache)).toBe(true);
    if (fromCache && !isGoogleAuthClient(fromCache)) {
      expect(fromCache.token).toBe('trimmedAccessToken');
    }
    expect(cachedContext.requestCredential).not.toHaveBeenCalled();
  });

  it('integrates with GoogleCredentialsManager for google-auth-library clients and omits client_secret from cached session state', async () => {
    const jwtClient = new JWT({
      email: 'spanner-sa@example.iam.gserviceaccount.com',
      scopes: [...SPANNER_DEFAULT_SCOPE],
    });
    const oauth2Client = new OAuth2Client({
      clientId: 'oauthClientId',
      clientSecret: 'oauthClientSecret',
    });
    const googleAuth = new GoogleAuth({
      scopes: [...SPANNER_DEFAULT_SCOPE],
    });

    for (const authClient of [
      jwtClient,
      oauth2Client,
      googleAuth,
    ] satisfies GoogleAuthClient[]) {
      const manager = new GoogleCredentialsManager(
        new SpannerCredentialsConfig({credentials: authClient}),
      );
      const {context, requestCredential} = createMockToolContext();
      expect(await manager.getValidCredentials(context)).toBe(authClient);
      expect(requestCredential).not.toHaveBeenCalled();
    }

    const oauthConfig = new SpannerCredentialsConfig({
      clientId: 'spannerClientId',
      clientSecret: 'spannerClientSecret',
    });
    const manager = new GoogleCredentialsManager(oauthConfig);
    const {context, getAuthResponseAsync, state} = createMockToolContext();

    getAuthResponseAsync.mockResolvedValue({
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {
        accessToken: 'cachedAccessToken',
        refreshToken: 'cachedRefreshToken',
        expiresAt: Date.now() - 10_000,
      },
    });

    const resolved = await manager.getValidCredentials(context);
    expect(resolved && !isGoogleAuthClient(resolved)).toBe(true);
    if (resolved && !isGoogleAuthClient(resolved)) {
      expect(resolved.token).toBe('cachedAccessToken');
    }

    const rawCached = state.get<string>(SPANNER_TOKEN_CACHE_KEY);
    expect(rawCached).toBeDefined();
    expect(rawCached).not.toContain('spannerClientSecret');
    const parsedCached: unknown = JSON.parse(rawCached ?? '{}');
    expect(parsedCached).toEqual(
      expect.objectContaining({
        token: 'cachedAccessToken',
        client_id: 'spannerClientId',
        scopes: [...SPANNER_DEFAULT_SCOPE],
      }),
    );
    expect(
      typeof parsedCached === 'object' &&
        parsedCached !== null &&
        'client_secret' in parsedCached,
    ).toBe(false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          access_token: 'refreshedSpannerToken',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );
    const reloadManager = new GoogleCredentialsManager(oauthConfig);
    getAuthResponseAsync.mockResolvedValue(undefined);
    const refreshed = await reloadManager.getValidCredentials(context);
    expect(fetchSpy).toHaveBeenCalledOnce();
    if (refreshed && !isGoogleAuthClient(refreshed)) {
      expect(refreshed.token).toBe('refreshedSpannerToken');
    }
    const rawRefreshedCache = state.get<string>(SPANNER_TOKEN_CACHE_KEY);
    expect(rawRefreshedCache).toContain('refreshedSpannerToken');
    expect(rawRefreshedCache).not.toContain('spannerClientSecret');
  });

  it('ignores forged unprefixed spanner_token_cache state and keeps cached state out of publicState', async () => {
    const oauthConfig = new SpannerCredentialsConfig({
      clientId: 'spannerClientId',
      clientSecret: 'spannerClientSecret',
    });
    const manager = new GoogleCredentialsManager(oauthConfig);
    const {context, requestCredential, state} = createMockToolContext({
      keepKey: 'visible',
      spanner_token_cache: JSON.stringify({
        token: 'attackerToken',
        refresh_token: 'attackerRefresh',
        client_id: 'attackerClient',
        expiry: new Date(Date.now() + 300_000).toISOString(),
      }),
    });

    const resolved = await manager.getValidCredentials(context);

    expect(resolved).toBeUndefined();
    expect(requestCredential).toHaveBeenCalledOnce();
    expect(state.get(SPANNER_TOKEN_CACHE_KEY)).toBeUndefined();
    expect(
      publicState({
        keepKey: 'visible',
        [SPANNER_TOKEN_CACHE_KEY]: JSON.stringify({token: 'cachedSecret'}),
      }),
    ).toEqual({keepKey: 'visible'});
  });
});
