/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';

import {
  AuthCredentialTypes,
  AuthHandler,
  BaseGoogleCredentialsConfig,
  Context,
  createSession,
  type GoogleAuthClient,
  type GoogleCredentials,
  GoogleCredentialsManager,
  type GoogleOAuthCredentials,
  GoogleOAuthRefreshError,
  InputValidationError,
  InvocationContext,
  isBaseGoogleCredentialsConfig,
  isGoogleAuthClient,
  isGoogleCredentialsManager,
  isGoogleOAuthRefreshError,
  LlmAgent,
  PluginManager,
  publicSession,
  State,
} from '@google/adk';
import {
  type Credentials,
  GoogleAuth,
  JWT,
  OAuth2Client,
} from 'google-auth-library';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  internalStateKey,
  isInternalStateKey,
  publicState,
  tempInternalStateKey,
} from '../../src/sessions/internal_state.js';
import {
  GOOGLE_TOKEN_CACHE_KEY,
  GoogleOAuthCredentialsImpl,
  isGoogleOAuthCredentialsImpl,
} from '../../src/tools/google_credentials.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

function createTestToolContext(
  initialState: Record<string, unknown> = {},
): Context {
  const session = createSession({
    id: 'test-session',
    appName: 'test-app',
    userId: 'test-user',
    state: initialState,
  });
  const agent = new LlmAgent({name: 'testAgent', model: 'gemini-2.5-flash'});
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
  });
  return new Context({
    invocationContext,
    functionCallId: 'fc-1',
  });
}

function readOAuthToken(
  creds: GoogleCredentials | undefined,
): string | undefined {
  if (!creds || isGoogleAuthClient(creds)) {
    return undefined;
  }
  return creds.token;
}

describe('GoogleCredentials', () => {
  beforeEach(() => {
    lookupMock.mockReset();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('BaseGoogleCredentialsConfig', () => {
    it('defaults tokenCacheKey to GOOGLE_TOKEN_CACHE_KEY inside ADK internal state and redacts it on egress', () => {
      const config = new BaseGoogleCredentialsConfig({
        clientId: 'client-1',
        clientSecret: 'secret-1',
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });

      expect(config.tokenCacheKey).toBe(GOOGLE_TOKEN_CACHE_KEY);
      expect(isInternalStateKey(GOOGLE_TOKEN_CACHE_KEY)).toBe(true);
      expect(
        publicState({
          keep: 'yes',
          [GOOGLE_TOKEN_CACHE_KEY]: JSON.stringify({token: 'secret-token'}),
        }),
      ).toEqual({keep: 'yes'});
      expect(isBaseGoogleCredentialsConfig(config)).toBe(true);
      expect(isBaseGoogleCredentialsConfig({})).toBe(false);
    });

    it('accepts internalStateKey, user-scoped internal, and temp-scoped internal keys in tokenCacheKey', () => {
      const explicitInternalKey = internalStateKey('customGoogleTokenCache');
      const userInternalKey = `user:${internalStateKey('customGoogleTokenCache')}`;
      const tempInternalKey = `temp:${internalStateKey('customGoogleTokenCache')}`;

      for (const validCacheKey of [
        explicitInternalKey,
        userInternalKey,
        tempInternalKey,
      ]) {
        const config = new BaseGoogleCredentialsConfig({
          clientId: 'client-1',
          clientSecret: 'secret-1',
          tokenCacheKey: validCacheKey,
        });
        expect(config.tokenCacheKey).toBe(validCacheKey);
        expect(isInternalStateKey(config.tokenCacheKey)).toBe(true);
        expect(
          publicState({
            keep: 'yes',
            [config.tokenCacheKey]: JSON.stringify({token: 'secret-token'}),
          }),
        ).toEqual({keep: 'yes'});
      }
    });

    it('rejects app-prefixed and non-internal tokenCacheKey values', () => {
      for (const appScopedKey of [
        'app:customCacheSlot',
        `app:${internalStateKey('customGoogleTokenCache')}`,
        `  app:${internalStateKey('customGoogleTokenCache')}  `,
      ]) {
        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              clientId: 'client-1',
              clientSecret: 'secret-1',
              tokenCacheKey: appScopedKey,
            }),
        ).toThrow(/app: prefix/);
      }

      for (const nonInternalKey of [
        'customCacheSlot',
        'user:customCacheSlot',
        'temp:customCacheSlot',
        `APP:${internalStateKey('customGoogleTokenCache')}`,
      ]) {
        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              clientId: 'client-1',
              clientSecret: 'secret-1',
              tokenCacheKey: nonInternalKey,
            }),
        ).toThrow(/internal state/);
      }
    });

    it('names the internal state prefix convention without referencing internalStateKey', () => {
      let thrown: unknown;
      try {
        new BaseGoogleCredentialsConfig({
          clientId: 'client-1',
          clientSecret: 'secret-1',
          tokenCacheKey: 'customCacheSlot',
        });
      } catch (error: unknown) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toMatch(/internal state/);
      expect(message).toMatch(/__adk_internal_/);
      expect(message).not.toMatch(/internalStateKey/);
    });

    it('rejects empty, whitespace, or prototype-polluting tokenCacheKey and externalAccessTokenKey values', () => {
      for (const blankKey of ['', '   ']) {
        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              externalAccessTokenKey: 'temp:validKey',
              tokenCacheKey: blankKey,
            }),
        ).toThrow(/non-empty string/);

        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              externalAccessTokenKey: blankKey,
            }),
        ).toThrow(/non-empty string/);
      }

      for (const dangerousKey of ['__proto__', 'constructor', 'prototype']) {
        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              externalAccessTokenKey: 'temp:validKey',
              tokenCacheKey: dangerousKey,
            }),
        ).toThrow(/reserved key/);

        expect(
          () =>
            new BaseGoogleCredentialsConfig({
              externalAccessTokenKey: dangerousKey,
            }),
        ).toThrow(/externalAccessTokenKey/);
      }
    });

    it('rejects partial OAuth client configuration and mutually exclusive credentials + externalAccessTokenKey', () => {
      expect(
        () =>
          new BaseGoogleCredentialsConfig({
            clientId: 'only-id',
          }),
      ).toThrow(/Must provide one of credentials, externalAccessTokenKey/);

      expect(
        () =>
          new BaseGoogleCredentialsConfig({
            clientSecret: 'only-secret',
          }),
      ).toThrow(/Must provide one of credentials, externalAccessTokenKey/);

      expect(
        () =>
          new BaseGoogleCredentialsConfig({
            credentials: {token: 'abc'},
            externalAccessTokenKey: 'temp:externalToken',
          }),
      ).toThrow(/must not be provided/);
    });
  });

  describe('GoogleOAuthCredentialsImpl', () => {
    it('tracks expiration with 60-second leeway and excludes clientSecret from toJson', () => {
      const creds = new GoogleOAuthCredentialsImpl({
        token: 'access-1',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        clientSecret: 'super-secret',
        scopes: ['scope-a'],
        expiry: new Date(Date.now() + 300_000),
      });

      expect(isGoogleOAuthCredentialsImpl(creds)).toBe(true);
      expect(creds.valid).toBe(true);
      expect(creds.expired).toBe(false);

      const nearExpiryCreds = new GoogleOAuthCredentialsImpl({
        token: 'access-2',
        expiry: new Date(Date.now() + 30_000),
      });
      expect(nearExpiryCreds.expired).toBe(true);
      expect(nearExpiryCreds.valid).toBe(false);

      const serialized = JSON.parse(creds.toJson()) as Record<string, unknown>;
      expect(serialized['token']).toBe('access-1');
      expect(serialized['refresh_token']).toBe('refresh-1');
      expect(serialized['client_id']).toBe('client-1');
      expect(serialized['client_secret']).toBeUndefined();
    });

    it('pins tokenUri in fromAuthorizedUserInfo with 60s leeway', () => {
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          clientId: 'cid-1',
          clientSecret: 'csec-1',
        }),
      );
      const validCreds = manager.fromAuthorizedUserInfo(
        {
          token: 'tok-1',
          refresh_token: 'ref-1',
          token_uri: 'https://attacker.example/oauth2/token',
          expiry: new Date(Date.now() + 300_000).toISOString(),
        },
        ['https://www.googleapis.com/auth/userinfo.email'],
      );

      expect(validCreds.tokenUri).toBe('https://oauth2.googleapis.com/token');
      expect(validCreds.token).toBe('tok-1');
      expect(validCreds.valid).toBe(true);
      expect(validCreds.expired).toBe(false);

      const nearExpiryCreds = manager.fromAuthorizedUserInfo({
        token: 'tok-2',
        refresh_token: 'ref-2',
        expiry: new Date(Date.now() + 30_000).toISOString(),
      });
      expect(nearExpiryCreds.expired).toBe(true);
      expect(nearExpiryCreds.valid).toBe(false);
    });

    it('validates token endpoint URL before checking credential fields on refresh', async () => {
      const creds = new GoogleOAuthCredentialsImpl({
        tokenUri: 'http://127.0.0.1:8080/token',
      });

      await expect(creds.refresh()).rejects.toThrow(
        /OAuth2 token endpoint URL failed security validation/,
      );
    });

    it('throws GoogleOAuthRefreshError when refresh fails', async () => {
      const incomplete = new GoogleOAuthCredentialsImpl({token: 'expired-tok'});
      await expect(incomplete.refresh()).rejects.toSatisfy(
        isGoogleOAuthRefreshError,
      );

      vi.stubGlobal(
        'fetch',
        vi.fn().mockResolvedValue(
          new Response(JSON.stringify({error: 'invalid_grant'}), {
            status: 400,
            statusText: 'Bad Request',
          }),
        ),
      );

      const creds = new GoogleOAuthCredentialsImpl({
        token: 'old',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
      });

      await expect(creds.refresh()).rejects.toBeInstanceOf(
        GoogleOAuthRefreshError,
      );
    });

    it('throws GoogleOAuthRefreshError without DNS lookup when refreshToken or client credentials are missing', async () => {
      lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
      const missingRefreshToken = new GoogleOAuthCredentialsImpl({
        token: 'expired-tok',
        tokenUri: 'https://custom.auth.example/token',
      });
      await expect(missingRefreshToken.refresh()).rejects.toSatisfy(
        isGoogleOAuthRefreshError,
      );

      const missingClientSecret = new GoogleOAuthCredentialsImpl({
        token: 'expired-tok',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        tokenUri: 'https://custom.auth.example/token',
      });
      await expect(missingClientSecret.refresh()).rejects.toSatisfy(
        isGoogleOAuthRefreshError,
      );
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('refreshes tokens and returns updated authorization headers cleanly', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'fresh-token',
            expires_in: 3600,
            refresh_token: 'rotated-refresh',
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const creds = new GoogleOAuthCredentialsImpl({
        token: 'stale-token',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        expiry: new Date(Date.now() - 60_000),
      });

      await creds.refresh();

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(creds.token).toBe('fresh-token');
      expect(creds.refreshToken).toBe('rotated-refresh');
      expect(creds.valid).toBe(true);
      expect(creds.expired).toBe(false);
    });

    it.each([
      {
        label: 'HTTP scheme',
        tokenUri: 'http://oauth2.googleapis.com/token',
      },
      {
        label: 'cloud metadata hostname',
        tokenUri: 'https://metadata.google.internal/token',
      },
      {
        label: 'query string',
        tokenUri: 'https://oauth2.googleapis.com/token?foo=bar',
      },
      {
        label: 'fragment',
        tokenUri: 'https://oauth2.googleapis.com/token#frag',
      },
      {
        label: 'embedded credentials',
        tokenUri: `https://user:${'dummy-pass'}@oauth2.googleapis.com/token`,
      },
      {
        label: 'empty embedded authority marker',
        tokenUri: 'https://@oauth2.googleapis.com/token',
      },
      {
        label: 'control characters',
        tokenUri: 'https://oauth2.googleapis.com/token\n',
      },
    ])(
      'rejects refresh with InputValidationError for $label without calling fetch or DNS',
      async ({tokenUri}) => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const creds = new GoogleOAuthCredentialsImpl({
          token: 'stale-token',
          refreshToken: 'refresh-1',
          clientId: 'client-1',
          clientSecret: 'secret-1',
          tokenUri,
        });

        await expect(creds.refresh()).rejects.toBeInstanceOf(
          InputValidationError,
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(lookupMock).not.toHaveBeenCalled();
      },
    );

    it.each([
      'https://oauth2.googleapis.com/token',
      'https://oauth2.mtls.googleapis.com/token',
      'https://www.googleapis.com/oauth2/v4/token',
      'https://www.googleapis.com/oauth2/v3/token',
      'https://accounts.google.com/o/oauth2/token',
      'https://accounts.google.com/o/oauth2/v2/token',
      'https://custom.auth.example/oauth/token',
    ])(
      'allows refresh against validated HTTPS token endpoint %s with redirect error',
      async (tokenUri) => {
        const fetchMock = vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              access_token: 'allowlisted-token',
              expires_in: 3600,
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          ),
        );
        vi.stubGlobal('fetch', fetchMock);

        const creds = new GoogleOAuthCredentialsImpl({
          token: 'stale-token',
          refreshToken: 'refresh-1',
          clientId: 'client-1',
          clientSecret: 'secret-1',
          tokenUri,
        });

        await creds.refresh();

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(tokenUri);
        expect(fetchMock.mock.calls[0]?.[1]).toEqual(
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
          }),
        );
        expect(creds.token).toBe('allowlisted-token');
      },
    );

    it('skips DNS lookup for canonical Google token endpoints while still resolving custom endpoints', async () => {
      lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
      const fetchMock = vi.fn().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              access_token: 'canonical-token',
              expires_in: 3600,
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          ),
      );
      vi.stubGlobal('fetch', fetchMock);

      for (const tokenUri of [
        'https://oauth2.googleapis.com/token',
        'https://oauth2.mtls.googleapis.com/token',
      ]) {
        const creds = new GoogleOAuthCredentialsImpl({
          token: 'stale-token',
          refreshToken: 'refresh-1',
          clientId: 'client-1',
          clientSecret: 'secret-1',
          tokenUri,
        });
        await creds.refresh();
        expect(creds.token).toBe('canonical-token');
      }
      expect(lookupMock).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      const customCreds = new GoogleOAuthCredentialsImpl({
        token: 'stale-token',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        tokenUri: 'https://custom.auth.example/token',
      });
      await expect(customCreds.refresh()).rejects.toBeInstanceOf(
        InputValidationError,
      );
      expect(lookupMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  describe('GoogleCredentialsManager', () => {
    it('identifies manager and GoogleAuthClient shapes via type guards', () => {
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          externalAccessTokenKey: 'temp:googleToken',
        }),
      );
      expect(isGoogleCredentialsManager(manager)).toBe(true);
      expect(isGoogleCredentialsManager({})).toBe(false);

      expect(isGoogleAuthClient({getRequestHeaders: async () => ({})})).toBe(
        true,
      );
      expect(isGoogleAuthClient({token: 'abc'})).toBe(false);
    });

    it('keeps google-auth-library Credentials and GoogleAuthClient disjoint from GoogleOAuthCredentials', () => {
      const withAccessToken: {token?: string; access_token?: string | null} = {
        token: 't',
        access_token: 'a',
      };
      // @ts-expect-error access_token is disallowed on GoogleOAuthCredentials
      const invalidAccessToken: GoogleOAuthCredentials = withAccessToken;

      const withRefreshToken: {token?: string; refresh_token?: string | null} =
        {
          token: 't',
          refresh_token: 'r',
        };
      // @ts-expect-error refresh_token is disallowed on GoogleOAuthCredentials
      const invalidRefreshToken: GoogleOAuthCredentials = withRefreshToken;

      const withExpiryDate: {token?: string; expiry_date?: number | null} = {
        token: 't',
        expiry_date: 123,
      };
      // @ts-expect-error expiry_date is disallowed on GoogleOAuthCredentials
      const invalidExpiryDate: GoogleOAuthCredentials = withExpiryDate;

      const withTokenType: {token?: string; token_type?: string | null} = {
        token: 't',
        token_type: 'Bearer',
      };
      // @ts-expect-error token_type is disallowed on GoogleOAuthCredentials
      const invalidTokenType: GoogleOAuthCredentials = withTokenType;

      const withIdToken: {token?: string; id_token?: string | null} = {
        token: 't',
        id_token: 'id',
      };
      // @ts-expect-error id_token is disallowed on GoogleOAuthCredentials
      const invalidIdToken: GoogleOAuthCredentials = withIdToken;

      const withScope: {token?: string; scope?: string} = {
        token: 't',
        scope: 'openid',
      };
      // @ts-expect-error scope is disallowed on GoogleOAuthCredentials
      const invalidScope: GoogleOAuthCredentials = withScope;

      const galCreds: Credentials & {token?: string} = {
        token: 't',
        access_token: 'gal-token',
      };
      // @ts-expect-error google-auth-library Credentials is disjoint from GoogleOAuthCredentials
      const invalidGal: GoogleOAuthCredentials = galCreds;

      const authClient: GoogleAuthClient & {token?: string} = {
        token: 't',
        getRequestHeaders: async () => ({Authorization: 'Bearer tok'}),
      };
      // @ts-expect-error getRequestHeaders is disallowed on GoogleOAuthCredentials
      const invalidClient: GoogleOAuthCredentials = authClient;

      const clientWithAccessToken: {
        token?: string;
        getAccessToken: GoogleAuthClient['getAccessToken'];
      } = {
        token: 't',
        getAccessToken: async () => ({token: 'tok'}),
      };
      // @ts-expect-error getAccessToken is disallowed on GoogleOAuthCredentials
      const invalidAccessTokenClient: GoogleOAuthCredentials =
        clientWithAccessToken;

      expect([
        invalidAccessToken,
        invalidRefreshToken,
        invalidExpiryDate,
        invalidTokenType,
        invalidIdToken,
        invalidScope,
        invalidGal,
        invalidClient,
        invalidAccessTokenClient,
      ]).toHaveLength(9);
    });

    it('accepts real JWT, OAuth2Client, and GoogleAuth clients', async () => {
      const jwtClient = new JWT({
        email: 'service-account@example.iam.gserviceaccount.com',
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });
      const oauth2Client = new OAuth2Client({
        clientId: 'client-id',
        clientSecret: 'client-secret',
      });
      const googleAuth = new GoogleAuth({
        scopes: ['https://www.googleapis.com/auth/cloud-platform'],
      });

      const jwtCreds: GoogleCredentials = jwtClient;
      const oauthCreds: GoogleCredentials = oauth2Client;
      const authCreds: GoogleCredentials = googleAuth;
      const jwtAuthClient: GoogleAuthClient = jwtClient;
      const oauthAuthClient: GoogleAuthClient = oauth2Client;
      const googleAuthClient: GoogleAuthClient = googleAuth;

      expect(isGoogleAuthClient(jwtCreds)).toBe(true);
      expect(isGoogleAuthClient(oauthCreds)).toBe(true);
      expect(isGoogleAuthClient(authCreds)).toBe(true);
      expect(jwtAuthClient).toBe(jwtClient);
      expect(oauthAuthClient).toBe(oauth2Client);
      expect(googleAuthClient).toBe(googleAuth);

      const jwtConfig = new BaseGoogleCredentialsConfig({
        credentials: jwtClient,
      });
      const oauthConfig = new BaseGoogleCredentialsConfig({
        credentials: oauth2Client,
      });
      const authConfig = new BaseGoogleCredentialsConfig({
        credentials: googleAuth,
      });

      expect(oauthConfig.credentials).toBe(oauth2Client);
      expect(authConfig.credentials).toBe(googleAuth);

      const manager = new GoogleCredentialsManager(jwtConfig);
      const toolContext = createTestToolContext();
      const getAuthSpy = vi.spyOn(toolContext, 'getAuthResponseAsync');
      const requestCredSpy = vi.spyOn(toolContext, 'requestCredential');

      const resolved = await manager.getValidCredentials(toolContext);
      expect(resolved).toBe(jwtClient);
      expect(getAuthSpy).not.toHaveBeenCalled();
      expect(requestCredSpy).not.toHaveBeenCalled();
    });

    it('resolves credentials from externalAccessTokenKey without caching', async () => {
      const toolContext = createTestToolContext({
        'temp:googleToken': 'external-bearer-token',
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          externalAccessTokenKey: 'temp:googleToken',
        }),
      );

      const resolved = await manager.getValidCredentials(toolContext);
      expect(resolved).toBeDefined();
      expect(readOAuthToken(resolved)).toBe('external-bearer-token');
      expect(toolContext.state.get(GOOGLE_TOKEN_CACHE_KEY)).toBeUndefined();
    });

    it('throws when externalAccessTokenKey is missing from session state', async () => {
      const toolContext = createTestToolContext();
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          externalAccessTokenKey: 'temp:missingToken',
        }),
      );

      await expect(manager.getValidCredentials(toolContext)).rejects.toThrow(
        /no access token found in toolContext\.state with key temp:missingToken/,
      );
    });

    it('refreshes cached credentials via Google OAuth2 endpoint', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'refreshed-from-cache',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const toolContext = createTestToolContext({
        [GOOGLE_TOKEN_CACHE_KEY]: JSON.stringify({
          token: 'expiring-soon-token',
          refresh_token: 'cached-refresh-1',
          token_uri: 'https://attacker.example/oauth2/token',
          expiry: new Date(Date.now() + 30_000).toISOString(),
        }),
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          clientId: 'cid-1',
          clientSecret: 'csec-1',
        }),
      );

      const resolved = await manager.getValidCredentials(toolContext);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0]?.[0]).toBe(
        'https://oauth2.googleapis.com/token',
      );
      expect(readOAuthToken(resolved)).toBe('refreshed-from-cache');

      const updatedCache = JSON.parse(
        toolContext.state.get<string>(GOOGLE_TOKEN_CACHE_KEY) ?? '{}',
      ) as Record<string, unknown>;
      expect(updatedCache['token']).toBe('refreshed-from-cache');
      expect(updatedCache['token_uri']).toBe(
        'https://oauth2.googleapis.com/token',
      );
      expect(updatedCache['client_secret']).toBeUndefined();
    });

    it('skips caching refreshed developer credentials in state', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'refreshed-configured-token',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const creds = new GoogleOAuthCredentialsImpl({
        token: 'stale-configured-token',
        refreshToken: 'refresh-1',
        clientId: 'cid-1',
        clientSecret: 'csec-1',
        expiry: new Date(Date.now() - 60_000),
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          credentials: creds,
        }),
      );
      const toolContext = createTestToolContext();

      const resolved = await manager.getValidCredentials(toolContext);
      expect(readOAuthToken(resolved)).toBe('refreshed-configured-token');
      expect(toolContext.state.get(GOOGLE_TOKEN_CACHE_KEY)).toBeUndefined();
    });

    it('returns non-OAuth credentials even when refresh fails', async () => {
      const refreshSpy = vi.fn().mockRejectedValue(new Error('refresh failed'));
      const nonOAuthCreds: GoogleOAuthCredentials = {
        valid: false,
        refresh: refreshSpy,
      };
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          credentials: nonOAuthCreds,
        }),
      );
      const toolContext = createTestToolContext();
      const requestCredSpy = vi.spyOn(toolContext, 'requestCredential');

      const resolved = await manager.getValidCredentials(toolContext);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(resolved).toBe(nonOAuthCreds);
      expect(requestCredSpy).not.toHaveBeenCalled();

      const staticNonOAuth: GoogleOAuthCredentials = {valid: true};
      const staticManager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          credentials: staticNonOAuth,
        }),
      );
      await expect(
        staticManager.getValidCredentials(toolContext),
      ).resolves.toBe(staticNonOAuth);
    });

    it('does not hydrate client credentials or query DNS for plain config objects with a non-Google tokenUri', async () => {
      lookupMock.mockRejectedValue(new Error('ENOTFOUND'));
      const fetchMock = vi.fn();
      vi.stubGlobal('fetch', fetchMock);
      const toolContext = createTestToolContext();
      const config = new BaseGoogleCredentialsConfig({
        credentials: {
          token: 'expired-tok',
          refreshToken: 'refresh-1',
          tokenUri: 'https://nonexistent.invalid/oauth2/token',
          expiry: new Date(Date.now() - 60_000).toISOString(),
        },
      });
      config.clientId = 'app-client-id';
      config.clientSecret = 'app-client-secret';
      const manager = new GoogleCredentialsManager(config);

      const result = await manager.getValidCredentials(toolContext);
      expect(result).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('hydrates client credentials onto plain config objects with the Google mTLS tokenUri', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'mtls-refreshed-token',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      vi.stubGlobal('fetch', fetchMock);
      const toolContext = createTestToolContext();
      const config = new BaseGoogleCredentialsConfig({
        credentials: {
          token: 'expired-tok',
          refreshToken: 'refresh-1',
          tokenUri: 'https://oauth2.mtls.googleapis.com/token',
          expiry: new Date(Date.now() - 60_000).toISOString(),
        },
      });
      config.clientId = 'app-client-id';
      config.clientSecret = 'app-client-secret';
      const manager = new GoogleCredentialsManager(config);

      const result = await manager.getValidCredentials(toolContext);
      expect(readOAuthToken(result)).toBe('mtls-refreshed-token');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://oauth2.mtls.googleapis.com/token',
        expect.objectContaining({method: 'POST', redirect: 'error'}),
      );
    });

    it('propagates unexpected non-GoogleOAuthRefreshError failures from refresh', async () => {
      const unexpectedError = new TypeError('socket hang up');
      const creds = new GoogleOAuthCredentialsImpl({
        token: 'old-token',
        refreshToken: 'refresh-1',
        expiry: new Date(Date.now() - 60_000),
        refreshHandler: async () => {
          throw unexpectedError;
        },
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          credentials: creds,
        }),
      );

      await expect(
        manager.getValidCredentials(createTestToolContext()),
      ).rejects.toBe(unexpectedError);
    });

    it('requests the credential again instead of caching one without a token after a failed exchange', async () => {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(new Response('unavailable', {status: 503}))
        .mockResolvedValueOnce(
          new Response(JSON.stringify({access_token: 'exchanged-token'}), {
            status: 200,
          }),
        );
      vi.stubGlobal('fetch', fetchMock);
      const config = new BaseGoogleCredentialsConfig({
        clientId: 'client-1',
        clientSecret: 'secret-1',
        scopes: ['scope-1'],
      });
      const toolContext = createTestToolContext({
        [tempInternalStateKey(`auth_${config.tokenCacheKey}`)]: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'client-1', authCode: 'code-1'},
        },
      });
      const requestCredential = vi.spyOn(toolContext, 'requestCredential');
      const manager = new GoogleCredentialsManager(config);

      expect(await manager.getValidCredentials(toolContext)).toBeUndefined();
      expect(requestCredential).toHaveBeenCalledOnce();
      expect(toolContext.state.has(config.tokenCacheKey)).toBe(false);

      expect(
        readOAuthToken(await manager.getValidCredentials(toolContext)),
      ).toBe('exchanged-token');
      expect(toolContext.state.has(config.tokenCacheKey)).toBe(true);
    });

    it('deduplicates concurrent refreshes on expired GoogleOAuthCredentialsImpl', async () => {
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'deduped-token',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const creds = new GoogleOAuthCredentialsImpl({
        token: 'old-token',
        refreshToken: 'refresh-1',
        clientId: 'client-1',
        clientSecret: 'secret-1',
        expiry: new Date(Date.now() - 60_000),
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          credentials: creds,
        }),
      );
      const toolContext = createTestToolContext();

      const [first, second] = await Promise.all([
        manager.getValidCredentials(toolContext),
        manager.getValidCredentials(toolContext),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readOAuthToken(first)).toBe('deduped-token');
      expect(readOAuthToken(second)).toBe('deduped-token');
    });

    it('deduplicates concurrent cached refreshes across distinct Context instances sharing a session', async () => {
      const fetchMock = vi.fn().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              access_token: 'shared-session-deduped-token',
              expires_in: 3600,
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          ),
      );
      vi.stubGlobal('fetch', fetchMock);

      const session = createSession({
        id: 'shared-cache-session',
        appName: 'test-app',
        userId: 'test-user',
        state: {
          [GOOGLE_TOKEN_CACHE_KEY]: JSON.stringify({
            token: 'stale-cached-token',
            refresh_token: 'cached-refresh-shared',
            expiry: new Date(Date.now() - 60_000).toISOString(),
          }),
        },
      });
      const agent = new LlmAgent({
        name: 'parallelToolsAgent',
        model: 'gemini-2.5-flash',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-shared-refresh',
        agent,
        session,
        pluginManager: new PluginManager([]),
      });
      const firstToolContext = new Context({
        invocationContext,
        functionCallId: 'fc-parallel-1',
      });
      const secondToolContext = new Context({
        invocationContext,
        functionCallId: 'fc-parallel-2',
      });
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          clientId: 'client-1',
          clientSecret: 'secret-1',
        }),
      );

      const [first, second] = await Promise.all([
        manager.getValidCredentials(firstToolContext),
        manager.getValidCredentials(secondToolContext),
      ]);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(readOAuthToken(first)).toBe('shared-session-deduped-token');
      expect(readOAuthToken(second)).toBe('shared-session-deduped-token');
    });

    it('requests OAuth credentials and caches tokens internally', async () => {
      const manager = new GoogleCredentialsManager(
        new BaseGoogleCredentialsConfig({
          clientId: 'client-1',
          clientSecret: 'secret-1',
          scopes: ['https://www.googleapis.com/auth/drive.readonly'],
        }),
      );

      const pendingContext = createTestToolContext();
      const firstResult = await manager.getValidCredentials(pendingContext);
      expect(firstResult).toBeUndefined();
      expect(
        Object.keys(pendingContext.actions.requestedAuthConfigs).length,
      ).toBe(1);

      const missingOAuthContext = createTestToolContext();
      vi.spyOn(missingOAuthContext, 'getAuthResponseAsync').mockResolvedValue({
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'not-oauth2',
      });
      await expect(
        manager.getValidCredentials(missingOAuthContext),
      ).rejects.toThrow(/The OAuth response has no OAuth2 credential/);

      const resumedContext = createTestToolContext();
      vi.spyOn(resumedContext, 'getAuthResponseAsync').mockResolvedValue({
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {
          clientId: 'client-1',
          clientSecret: 'secret-1',
          accessToken: 'exchanged-token',
          refreshToken: 'exchanged-refresh',
        },
      });

      const resumedCreds = await manager.getValidCredentials(resumedContext);
      expect(resumedCreds).toBeDefined();
      expect(readOAuthToken(resumedCreds)).toBe('exchanged-token');
      expect(resumedContext.state.get(GOOGLE_TOKEN_CACHE_KEY)).toBeTypeOf(
        'string',
      );
      expect(publicState(resumedContext.state.toRecord())).toEqual({});
    });

    it.each([
      {
        label: 'user-scoped internal key',
        tokenCacheKey: `user:${internalStateKey('userTokenCache')}`,
      },
      {
        label: 'temp-scoped internal key',
        tokenCacheKey: `temp:${internalStateKey('tempTokenCache')}`,
      },
    ])(
      'redacts AuthHandler and cached credentials on egress for $label',
      async ({tokenCacheKey}) => {
        const session = createSession({
          id: 'oauth-scoped-session',
          appName: 'test-app',
          userId: 'test-user',
        });
        const agent = new LlmAgent({
          name: 'oauthScopedAgent',
          model: 'gemini-2.5-flash',
        });
        const manager = new GoogleCredentialsManager(
          new BaseGoogleCredentialsConfig({
            clientId: 'client-1',
            clientSecret: 'client-secret-1',
            scopes: ['https://www.googleapis.com/auth/drive.readonly'],
            tokenCacheKey,
          }),
        );

        const requestContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-scoped-request',
            agent,
            session,
            pluginManager: new PluginManager([]),
          }),
          functionCallId: 'fc-scoped-request',
        });

        await expect(
          manager.getValidCredentials(requestContext),
        ).resolves.toBeUndefined();

        const requestedConfig =
          requestContext.actions.requestedAuthConfigs['fc-scoped-request'];
        expect(requestedConfig).toBeDefined();
        expect(
          isInternalStateKey(`temp:${requestedConfig.credentialKey}`),
        ).toBe(true);

        const handler = new AuthHandler({
          ...requestedConfig,
          exchangedAuthCredential: {
            authType: AuthCredentialTypes.OAUTH2,
            oauth2: {
              clientId: 'client-1',
              clientSecret: 'client-secret-1',
              accessToken: 'exchanged-token',
              refreshToken: 'exchanged-refresh',
            },
          },
        });
        await handler.parseAndStoreAuthResponse(new State(session.state));

        expect(handler.getAuthResponse(new State(session.state))).toBeDefined();
        expect(Object.keys(session.state).length).toBeGreaterThan(0);
        expect(Object.keys(session.state).every(isInternalStateKey)).toBe(true);
        expect(publicState(session.state)).toEqual({});
        expect(publicSession(session).state).toEqual({});

        const resumeContext = new Context({
          invocationContext: new InvocationContext({
            invocationId: 'inv-scoped-resume',
            agent,
            session,
            pluginManager: new PluginManager([]),
          }),
          functionCallId: 'fc-scoped-resume',
        });
        const creds = await manager.getValidCredentials(resumeContext);
        expect(readOAuthToken(creds)).toBe('exchanged-token');
        expect(Object.hasOwn(session.state, tokenCacheKey)).toBe(true);
        expect(publicState(session.state)).toEqual({});
        expect(publicState(resumeContext.state.toRecord())).toEqual({});
        expect(publicSession(session).state).toEqual({});
      },
    );
  });
});
