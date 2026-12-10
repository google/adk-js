/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AuthConfig,
  Context,
  createEvent,
  createEventActions,
  createSession,
  GoogleCredentialsManager,
  GoogleOAuthRefreshError,
  InMemorySessionService,
  InputValidationError,
  InvocationContext,
  isBaseGoogleCredentialsConfig,
  isGoogleOAuthCredentialsImpl,
  isInternalStateKey,
  LlmAgent,
  logger,
  PluginManager,
  publicEvent,
  publicSession,
  publicState,
  Runner,
  type Session,
  type State,
} from '@google/adk';
import {
  BIGQUERY_DEFAULT_SCOPE,
  BIGQUERY_SCOPES,
  BIGQUERY_TOKEN_CACHE_KEY,
  type BigQueryAuthClient,
  type BigQueryCredentials,
  BigQueryCredentialsConfig,
  BigQueryOAuthCredentials,
  BigQueryToolset,
  getBigQueryClient,
  type GoogleAuthLibraryCredentials,
  type GoogleOAuthCredentials,
  isBigQueryAuthClient,
  isBigQueryCredentialsConfig,
} from '@google/adk-integrations';
import {
  type Credentials,
  GoogleAuth,
  JWT,
  OAuth2Client,
} from 'google-auth-library';
import {afterEach, describe, expect, it, vi} from 'vitest';

function isSessionValue(
  value: Record<string, unknown> | Session,
): value is Session {
  return 'events' in value && 'appName' in value && Array.isArray(value.events);
}

function createRealToolContext(
  initialStateOrSession: Record<string, unknown> | Session = {},
  options: {sessionId?: string; functionCallId?: string} = {},
): {
  context: Context;
  getAuthResponseAsync: ReturnType<typeof vi.spyOn>;
  requestCredential: ReturnType<typeof vi.spyOn>;
  state: State;
  session: Session;
  eventActions: ReturnType<typeof createEventActions>;
} {
  const session = isSessionValue(initialStateOrSession)
    ? initialStateOrSession
    : createSession({
        id: options.sessionId ?? 'bq-creds-session',
        appName: 'bq-creds-app',
        userId: 'bq-creds-user',
        state: initialStateOrSession,
      });
  const agent = new LlmAgent({
    name: 'bqCredsAgent',
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-bq-creds-1',
    agent,
    session,
    pluginManager: new PluginManager([]),
  });
  const eventActions = createEventActions();
  const context = new Context({
    invocationContext,
    functionCallId: options.functionCallId ?? 'fc-bq-creds-1',
    eventActions,
  });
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
    session,
    eventActions,
  };
}

describe('BigQueryCredentialsConfig', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('identifies BigQueryCredentialsConfig instances via isBigQueryCredentialsConfig and isBaseGoogleCredentialsConfig', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
    });
    expect(isBigQueryCredentialsConfig(config)).toBe(true);
    expect(isBaseGoogleCredentialsConfig(config)).toBe(true);
    expect(config.tokenCacheKey).toBe(BIGQUERY_TOKEN_CACHE_KEY);
    expect(isBigQueryCredentialsConfig({})).toBe(false);
    expect(isBigQueryCredentialsConfig(null)).toBe(false);
    expect(isBigQueryCredentialsConfig(undefined)).toBe(false);
  });

  it('exposes default scope constants', () => {
    expect(BIGQUERY_DEFAULT_SCOPE).toEqual([
      'https://www.googleapis.com/auth/bigquery',
    ]);
    expect(BIGQUERY_SCOPES).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/dataplex.read-write',
    ]);
  });

  it('copies clientId, clientSecret, and scopes from credentials', () => {
    const mockCreds: GoogleOAuthCredentials = {
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/calendar'],
    };

    const config = new BigQueryCredentialsConfig({credentials: mockCreds});

    expect(config.credentials).toBe(mockCreds);
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual(['https://www.googleapis.com/auth/calendar']);
  });

  it('uses default scopes for credentials without scopes', () => {
    const authCreds: GoogleOAuthCredentials = {
      valid: true,
    };

    const config = new BigQueryCredentialsConfig({credentials: authCreds});

    expect(config.credentials).toBe(authCreds);
    expect(config.clientSecret).toBeUndefined();
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/dataplex.read-write',
    ]);
  });

  it('defaults scopes when credentials.scopes is empty', () => {
    const credentials: GoogleOAuthCredentials = {
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: [],
    };

    const config = new BigQueryCredentialsConfig({credentials});

    expect(config.credentials).toBe(credentials);
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual(BIGQUERY_SCOPES);
  });

  it('accepts BigQueryOAuthCredentials as credentials and recognizes GoogleOAuthCredentialsImpl', () => {
    const oauth2Creds = new BigQueryOAuthCredentials({
      token: 'test-token',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });

    const config = new BigQueryCredentialsConfig({credentials: oauth2Creds});

    expect(isGoogleOAuthCredentialsImpl(oauth2Creds)).toBe(true);
    expect(config.credentials).toBe(oauth2Creds);
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual(['https://www.googleapis.com/auth/calendar']);
  });

  it('accepts a clientId and clientSecret pair with scopes', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/bigquery'],
    });

    expect(config.credentials).toBeUndefined();
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual(['https://www.googleapis.com/auth/bigquery']);
  });

  it('uses default scopes when scopes are omitted', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
    });

    expect(config.credentials).toBeUndefined();
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/dataplex.read-write',
    ]);
  });

  it('keeps custom scopes for a clientId and clientSecret pair', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: [
        'https://www.googleapis.com/auth/bigquery',
        'https://www.googleapis.com/auth/drive',
      ],
    });

    expect(config.credentials).toBeUndefined();
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/drive',
    ]);
  });

  it('uses default scopes when scopes are empty', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: [],
    });

    expect(config.credentials).toBeUndefined();
    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/dataplex.read-write',
    ]);
  });

  it('throws when clientSecret is missing', () => {
    expect(
      () => new BigQueryCredentialsConfig({clientId: 'test-client-id'}),
    ).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
  });

  it('throws when clientId is missing', () => {
    expect(
      () => new BigQueryCredentialsConfig({clientSecret: 'test-client-secret'}),
    ).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
  });

  it('throws when no credential source is configured', () => {
    expect(() => new BigQueryCredentialsConfig({})).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
    expect(() => new BigQueryCredentialsConfig()).toThrow(
      /Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair/,
    );
  });

  it('accepts empty scopes alongside credentials or externalAccessTokenKey', () => {
    const credentialsConfig = new BigQueryCredentialsConfig({
      credentials: {token: 'tok'},
      scopes: [],
    });
    expect(credentialsConfig.scopes).toEqual([...BIGQUERY_SCOPES]);

    const externalTokenConfig = new BigQueryCredentialsConfig({
      externalAccessTokenKey: 'myTokenKey',
      scopes: [],
    });
    expect(externalTokenConfig.scopes).toEqual([...BIGQUERY_SCOPES]);
  });

  it('rejects empty or whitespace-only clientId, clientSecret, and externalAccessTokenKey', () => {
    expect(
      () => new BigQueryCredentialsConfig({clientId: '', clientSecret: ''}),
    ).toThrow(
      'Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair.',
    );
    expect(
      () =>
        new BigQueryCredentialsConfig({
          clientId: '   ',
          clientSecret: 'secret',
        }),
    ).toThrow(
      'Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair.',
    );
    expect(
      () =>
        new BigQueryCredentialsConfig({
          clientId: 'id',
          clientSecret: '   ',
        }),
    ).toThrow(
      'Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair.',
    );

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok', refresh_token: 'rt'},
          clientId: '',
          clientSecret: 'csec',
        }),
    ).toThrow(
      'clientId and clientSecret cannot be empty when provided alongside google-auth-library Credentials.',
    );
    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok', refresh_token: 'rt'},
          clientId: 'cid',
          clientSecret: '   ',
        }),
    ).toThrow(
      'clientId and clientSecret cannot be empty when provided alongside google-auth-library Credentials.',
    );

    expect(
      () => new BigQueryCredentialsConfig({externalAccessTokenKey: ''}),
    ).toThrow('externalAccessTokenKey must be a non-empty string.');
    expect(
      () => new BigQueryCredentialsConfig({externalAccessTokenKey: '   '}),
    ).toThrow('externalAccessTokenKey must be a non-empty string.');
    expect(
      () =>
        new BigQueryCredentialsConfig({externalAccessTokenKey: '__proto__'}),
    ).toThrow('externalAccessTokenKey cannot be a reserved key: __proto__.');
  });

  it('rejects mutually exclusive credential options', () => {
    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {token: 'tok'},
          clientId: 'id',
          clientSecret: 'secret',
        }),
    ).toThrow(
      /If credentials are provided, externalAccessTokenKey, clientId, clientSecret, and scopes must not be provided/,
    );

    expect(
      () =>
        new BigQueryCredentialsConfig({
          externalAccessTokenKey: 'myTokenKey',
          clientId: 'id',
          clientSecret: 'secret',
        }),
    ).toThrow(
      /If externalAccessTokenKey is provided, clientId, clientSecret, and scopes must not be provided/,
    );

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {token: 'tok'},
          scopes: ['https://www.googleapis.com/auth/bigquery'],
        }),
    ).toThrow(/If credentials are provided/);

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok'},
          externalAccessTokenKey: 'myTokenKey',
        }),
    ).toThrow(/If credentials are provided/);

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok'},
          scopes: ['https://www.googleapis.com/auth/bigquery'],
        }),
    ).toThrow(/If credentials are provided/);

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok', refresh_token: 'rt'},
          clientId: 'cid',
        }),
    ).toThrow(/both clientId and clientSecret must be provided/);

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: {access_token: 'tok', refresh_token: 'rt'},
          clientSecret: 'csec',
        }),
    ).toThrow(/both clientId and clientSecret must be provided/);
  });

  it('keeps credential fields mutable while tokenCacheKey remains readonly', () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'initial-id',
      clientSecret: 'initial-secret',
    });

    config.clientId = 'updated-id';
    config.clientSecret = 'updated-secret';
    config.externalAccessTokenKey = 'updatedTokenKey';
    config.scopes = ['https://www.googleapis.com/auth/bigquery.readonly'];
    config.credentials = {token: 'mutated-token', valid: true};

    expect(config.clientId).toBe('updated-id');
    expect(config.clientSecret).toBe('updated-secret');
    expect(config.externalAccessTokenKey).toBe('updatedTokenKey');
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery.readonly',
    ]);
    expect(config.credentials).toEqual({token: 'mutated-token', valid: true});
    expect(config.tokenCacheKey).toBe(BIGQUERY_TOKEN_CACHE_KEY);

    // @ts-expect-error tokenCacheKey is readonly on BigQueryCredentialsConfig
    const readonlyCheck: () => void = () => (config.tokenCacheKey = 'other');
    expect(typeof readonlyCheck).toBe('function');
  });

  it('normalizes post-construction google-auth-library Credentials assignment and refreshes expired tokens', async () => {
    const config = new BigQueryCredentialsConfig({
      clientId: 'post-assign-cid',
      clientSecret: 'post-assign-csec',
    });

    const expiredGalCreds: Credentials = {
      access_token: 'stale-gal-token',
      refresh_token: 'post-assign-refresh',
      expiry_date: Date.now() - 60_000,
    };
    config.credentials = expiredGalCreds;

    expect(isGoogleOAuthCredentialsImpl(config.credentials)).toBe(true);
    const normalized = config.credentials;
    if (!normalized || isBigQueryAuthClient(normalized)) {
      throw new Error('Expected normalized OAuth credentials.');
    }
    expect(normalized.token).toBe('stale-gal-token');
    expect(normalized.refreshToken).toBe('post-assign-refresh');
    expect(normalized.clientId).toBe('post-assign-cid');
    expect(normalized.clientSecret).toBe('post-assign-csec');
    expect(normalized.expired).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'post-assign-fresh-token',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const manager = new GoogleCredentialsManager(config);
    const {context, requestCredential} = createRealToolContext();
    const resolved = await manager.getValidCredentials(context);

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(String(fetchSpy.mock.calls[0]?.[1]?.body)).toContain(
      'client_id=post-assign-cid',
    );
    expect(String(fetchSpy.mock.calls[0]?.[1]?.body)).toContain(
      'client_secret=post-assign-csec',
    );
    expect(resolved).toBe(normalized);
    expect(normalized.token).toBe('post-assign-fresh-token');
    expect(normalized.valid).toBe(true);
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('throws InputValidationError when unknown option keys are provided to BigQueryCredentialsConfig', () => {
    const invalidInputs: unknown[] = [
      {
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        nonExistentField: 'some value',
      },
      {
        client_id: 'test-client-id',
        client_secret: 'test-client-secret',
      },
      {
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        tokenCacheKey: '__adk_internal_custom',
      },
      {
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
        nonExistentField: undefined,
      },
      JSON.parse(
        '{"clientId":"test-client-id","clientSecret":"test-client-secret","__proto__":{"polluted":true}}',
      ),
      JSON.parse(
        '{"clientId":"test-client-id","clientSecret":"test-client-secret","constructor":{}}',
      ),
      JSON.parse(
        '{"clientId":"test-client-id","clientSecret":"test-client-secret","prototype":{}}',
      ),
    ];

    for (const input of invalidInputs) {
      expect(() =>
        Reflect.construct(BigQueryCredentialsConfig, [input]),
      ).toThrow(InputValidationError);
      expect(() =>
        Reflect.construct(BigQueryCredentialsConfig, [input]),
      ).toThrow(/Unknown BigQueryCredentialsConfig option\(s\):/);
    }
  });

  it('throws TypeError when BigQueryCredentialsConfig receives non-object options', () => {
    expect(() => Reflect.construct(BigQueryCredentialsConfig, [null])).toThrow(
      TypeError,
    );
    expect(() => Reflect.construct(BigQueryCredentialsConfig, [[]])).toThrow(
      TypeError,
    );
  });

  it('allows known optional BigQueryCredentialsConfig keys with undefined values', () => {
    const config = new BigQueryCredentialsConfig({
      credentials: undefined,
      externalAccessTokenKey: undefined,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: undefined,
    });

    expect(config.clientId).toBe('test-client-id');
    expect(config.clientSecret).toBe('test-client-secret');
    expect(config.scopes).toEqual([...BIGQUERY_SCOPES]);
  });
});

describe('GoogleCredentialsManager with BigQueryCredentialsConfig', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createManager(): GoogleCredentialsManager {
    const config = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });
    return new GoogleCredentialsManager(config);
  }

  it('returns valid configured credentials without the OAuth2 flow', async () => {
    const manager = createManager();
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();

    const mockCreds: GoogleOAuthCredentials = {valid: true};
    manager.credentialsConfig.credentials = mockCreds;

    const result = await manager.getValidCredentials(context);

    expect(result).toBe(mockCreds);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('loads credentials from the session cache', async () => {
    const manager = createManager();
    const mockCachedCredsJson = JSON.stringify({
      token: 'cached-token',
      refresh_token: 'cached-refresh-token',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
    });
    const {context} = createRealToolContext({
      [BIGQUERY_TOKEN_CACHE_KEY]: mockCachedCredsJson,
    });

    const mockCreds: GoogleOAuthCredentials = {valid: true};
    const fromJsonSpy = vi
      .spyOn(manager, 'fromAuthorizedUserInfo')
      .mockReturnValue(mockCreds);

    const result = await manager.getValidCredentials(context);

    expect(fromJsonSpy).toHaveBeenCalledOnce();
    expect(fromJsonSpy).toHaveBeenCalledWith(
      JSON.parse(mockCachedCredsJson),
      manager.credentialsConfig.scopes,
    );
    expect(manager.credentialsConfig.credentials).toBeUndefined();
    expect(result).toBe(mockCreds);
  });

  it('requests credentials when none are configured or cached', async () => {
    const manager = createManager();
    const {context, requestCredential} = createRealToolContext();

    const result = await manager.getValidCredentials(context);

    expect(result).toBeUndefined();
    expect(requestCredential).toHaveBeenCalledOnce();
  });

  it('refreshes expired cached credentials and updates the cache', async () => {
    const manager = createManager();
    const mockCachedCredsJson = JSON.stringify({
      token: 'expired-token',
      refresh_token: 'valid-refresh-token',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
    });
    const mockRefreshedCredsJson = JSON.stringify({
      token: 'new-token',
      refresh_token: 'valid-refresh-token',
      client_id: 'test-client-id',
    });
    const {context, state} = createRealToolContext({
      [BIGQUERY_TOKEN_CACHE_KEY]: mockCachedCredsJson,
    });

    const mockCachedCreds: GoogleOAuthCredentials = {
      valid: false,
      expired: true,
      refreshToken: 'valid-refresh-token',
      toJson: vi.fn(() => mockRefreshedCredsJson),
    };
    mockCachedCreds.refresh = vi.fn(async () => {
      mockCachedCreds.valid = true;
    });

    const fromJsonSpy = vi
      .spyOn(manager, 'fromAuthorizedUserInfo')
      .mockReturnValue(mockCachedCreds);

    const result = await manager.getValidCredentials(context);

    expect(fromJsonSpy).toHaveBeenCalledOnce();
    expect(fromJsonSpy).toHaveBeenCalledWith(
      JSON.parse(mockCachedCredsJson),
      manager.credentialsConfig.scopes,
    );
    expect(mockCachedCreds.refresh).toHaveBeenCalledOnce();
    expect(manager.credentialsConfig.credentials).toBeUndefined();
    const cachedAfter = JSON.parse(
      state.get<string>(BIGQUERY_TOKEN_CACHE_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(cachedAfter['token']).toBe('new-token');
    expect(result).toBe(mockCachedCreds);
  });

  it('refreshes expired configured credentials', async () => {
    const manager = createManager();
    const {context, state} = createRealToolContext();

    const mockCreds: GoogleOAuthCredentials = {
      valid: false,
      expired: true,
      refreshToken: 'refresh-token',
    };
    mockCreds.refresh = vi.fn(async () => {
      mockCreds.valid = true;
    });
    manager.credentialsConfig.credentials = mockCreds;

    const result = await manager.getValidCredentials(context);

    expect(result).toBe(mockCreds);
    expect(mockCreds.refresh).toHaveBeenCalledOnce();
    expect(manager.credentialsConfig.credentials).toBe(mockCreds);
    expect(state.get(BIGQUERY_TOKEN_CACHE_KEY)).toBeUndefined();
  });

  it('refreshes credentials without a validity flag once and skips the OAuth2 flow', async () => {
    const manager = createManager();
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();

    const mockCreds: GoogleOAuthCredentials = {refresh: vi.fn(async () => {})};
    manager.credentialsConfig.credentials = mockCreds;

    const result = await manager.getValidCredentials(context);

    expect(result).toBe(mockCreds);
    expect(mockCreds.refresh).toHaveBeenCalledOnce();
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('returns credentials without a validity flag when their refresh fails', async () => {
    const manager = createManager();
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();

    const mockCreds: GoogleOAuthCredentials = {
      refresh: vi.fn(async () => {
        throw new Error('Refresh failed');
      }),
    };
    manager.credentialsConfig.credentials = mockCreds;

    const result = await manager.getValidCredentials(context);

    expect(result).toBe(mockCreds);
    expect(mockCreds.refresh).toHaveBeenCalledOnce();
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('starts the OAuth2 flow on GoogleOAuthRefreshError and propagates non-refresh errors', async () => {
    const manager = createManager();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const {context: refreshErrCtx, requestCredential: refreshErrRequest} =
      createRealToolContext();
    const refreshErrorCreds: GoogleOAuthCredentials = {
      valid: false,
      expired: true,
      refreshToken: 'expired-refresh-token',
      refresh: vi.fn(async () => {
        throw new GoogleOAuthRefreshError('invalid_grant');
      }),
    };
    manager.credentialsConfig.credentials = refreshErrorCreds;

    const refreshResult = await manager.getValidCredentials(refreshErrCtx);
    expect(refreshResult).toBeUndefined();
    expect(refreshErrRequest).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledWith(
      'Failed to refresh expired Google credentials:',
      'invalid_grant',
    );

    const {context: unexpectedErrCtx, requestCredential: unexpectedErrRequest} =
      createRealToolContext();
    const unexpectedError = new TypeError('network socket closed');
    const unexpectedErrorCreds: GoogleOAuthCredentials = {
      valid: false,
      expired: true,
      refreshToken: 'valid-refresh-token',
      refresh: vi.fn(async () => {
        throw unexpectedError;
      }),
    };
    manager.credentialsConfig.credentials = unexpectedErrorCreds;

    await expect(manager.getValidCredentials(unexpectedErrCtx)).rejects.toBe(
      unexpectedError,
    );
    expect(unexpectedErrRequest).not.toHaveBeenCalled();
  });

  it('caches credentials from a completed OAuth2 flow and omits client_secret', async () => {
    const manager = createManager();
    const {context, getAuthResponseAsync, state} = createRealToolContext();

    getAuthResponseAsync.mockResolvedValue({
      oauth2: {
        accessToken: 'new-access-token',
        refreshToken: 'new-refresh-token',
      },
    });

    const result = await manager.getValidCredentials(context);

    expect(result).toBeDefined();
    expect(isGoogleOAuthCredentialsImpl(result)).toBe(true);
    if (result && !isBigQueryAuthClient(result)) {
      expect(result.token).toBe('new-access-token');
      expect(result.refreshToken).toBe('new-refresh-token');
    }
    expect(manager.credentialsConfig.credentials).toBeUndefined();
    const cachedRaw = state.get<string>(BIGQUERY_TOKEN_CACHE_KEY);
    expect(cachedRaw).toBeDefined();
    const cachedParsed = JSON.parse(cachedRaw ?? '{}') as Record<
      string,
      unknown
    >;
    expect(cachedParsed['token']).toBe('new-access-token');
    expect(cachedParsed['refresh_token']).toBe('new-refresh-token');
    expect(cachedParsed['client_id']).toBe('test-client-id');
    expect('client_secret' in cachedParsed).toBe(false);
  });

  it('requests OAuth2 credentials with the configured client', async () => {
    const manager = createManager();
    const {context, requestCredential} = createRealToolContext();

    const result = await manager.getValidCredentials(context);

    expect(result).toBeUndefined();
    expect(requestCredential).toHaveBeenCalledOnce();
    const requestedAuthConfig = requestCredential.mock
      .calls[0]?.[0] as AuthConfig;
    expect(requestedAuthConfig.authScheme.type).toBe('oauth2');
    expect(requestedAuthConfig.rawAuthCredential?.oauth2?.clientId).toBe(
      'test-client-id',
    );
    expect(requestedAuthConfig.rawAuthCredential?.oauth2?.clientSecret).toBe(
      'test-client-secret',
    );
  });

  it('shares cached credentials across manager instances', async () => {
    const credentialsConfig = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/calendar'],
    });
    const {context, getAuthResponseAsync, state} = createRealToolContext();

    const manager1 = new GoogleCredentialsManager(credentialsConfig);
    getAuthResponseAsync.mockResolvedValue({
      oauth2: {
        accessToken: 'cached-access-token',
        refreshToken: 'cached-refresh-token',
      },
    });

    const result1 = (await manager1.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;
    expect(result1?.token).toBe('cached-access-token');
    const cachedCredsJson = state.get<string>(BIGQUERY_TOKEN_CACHE_KEY);
    expect(cachedCredsJson).toBeDefined();

    const manager2 = new GoogleCredentialsManager(credentialsConfig);
    getAuthResponseAsync.mockResolvedValue(undefined);

    const fromJsonSpy = vi.spyOn(manager2, 'fromAuthorizedUserInfo');
    const result2 = (await manager2.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;

    expect(result2?.token).toBe('cached-access-token');
    expect(result2?.refreshToken).toBe('cached-refresh-token');
    expect(manager2.credentialsConfig.credentials).toBeUndefined();
    expect(state.get<string>(BIGQUERY_TOKEN_CACHE_KEY)).toBe(cachedCredsJson);
    expect(fromJsonSpy).toHaveBeenCalledOnce();
    const actualData = fromJsonSpy.mock.calls[0]?.[0];
    expect(actualData).toEqual(JSON.parse(cachedCredsJson ?? '{}'));
  });

  it('resolves credentials from externalAccessTokenKey when configured', async () => {
    const config = new BigQueryCredentialsConfig({
      externalAccessTokenKey: 'externalBqToken',
    });
    const manager = new GoogleCredentialsManager(config);
    const {context: contextWithToken} = createRealToolContext({
      externalBqToken: 'ext-token-123',
    });

    const creds = (await manager.getValidCredentials(contextWithToken)) as
      GoogleOAuthCredentials | undefined;
    expect(creds?.token).toBe('ext-token-123');
    expect(creds?.valid).toBe(true);

    const {context: emptyContext} = createRealToolContext();
    await expect(manager.getValidCredentials(emptyContext)).rejects.toThrow(
      /externalAccessTokenKey is provided but no access token found in toolContext\.state with key externalBqToken/,
    );
  });

  it('marks credentials from fromAuthorizedUserInfo expired when expiry is in the past or within the 60s leeway', () => {
    const manager = createManager();
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const withinLeewayIso = new Date(Date.now() + 30_000).toISOString();
    const futureIso = new Date(Date.now() + 120_000).toISOString();

    const expiredCreds = manager.fromAuthorizedUserInfo({
      token: 'expired-access-token',
      refresh_token: 'refresh-token-1',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      expiry: pastIso,
    });
    expect(expiredCreds.expiry).toBe(pastIso);
    expect(expiredCreds.expired).toBe(true);
    expect(expiredCreds.valid).toBe(false);

    const nearExpiryCreds = manager.fromAuthorizedUserInfo({
      token: 'near-expiry-access-token',
      refresh_token: 'refresh-token-1',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      expiry: withinLeewayIso,
    });
    expect(nearExpiryCreds.expiry).toBe(withinLeewayIso);
    expect(nearExpiryCreds.expired).toBe(true);
    expect(nearExpiryCreds.valid).toBe(false);

    const validCreds = manager.fromAuthorizedUserInfo({
      token: 'valid-access-token',
      refresh_token: 'refresh-token-1',
      client_id: 'test-client-id',
      client_secret: 'test-client-secret',
      expiry: futureIso,
    });
    expect(validCreds.expiry).toBe(futureIso);
    expect(validCreds.expired).toBe(false);
    expect(validCreds.valid).toBe(true);
  });

  it('refreshes cached credentials when the token is 30s from expiry', async () => {
    const manager = createManager();
    const thirtySecondsFromNow = new Date(Date.now() + 30_000).toISOString();
    const cachedNearExpiryJson = JSON.stringify({
      token: 'expiring-soon-token',
      refresh_token: 'refresh-token-1',
      client_id: 'test-client-id',
      expiry: thirtySecondsFromNow,
    });
    const {context, state} = createRealToolContext({
      [BIGQUERY_TOKEN_CACHE_KEY]: cachedNearExpiryJson,
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'refreshed-before-flight',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const refreshedCreds = (await manager.getValidCredentials(
      context,
    )) as GoogleOAuthCredentials;
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(refreshedCreds.token).toBe('refreshed-before-flight');
    expect(refreshedCreds.expired).toBe(false);
    expect(refreshedCreds.valid).toBe(true);

    const cachedAfter = JSON.parse(
      state.get<string>(BIGQUERY_TOKEN_CACHE_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(cachedAfter['token']).toBe('refreshed-before-flight');
    expect('client_secret' in cachedAfter).toBe(false);
  });

  it('persists expiry from authResponse.oauth2.expiresAt and refreshes when expired', async () => {
    const manager = createManager();
    const pastExpiresAt = Date.now() - 10_000;
    const futureExpiresAt = Date.now() + 3_600_000;
    const {context, getAuthResponseAsync, state} = createRealToolContext();

    getAuthResponseAsync.mockResolvedValue({
      oauth2: {
        accessToken: 'initial-token',
        refreshToken: 'refresh-token-1',
        expiresAt: pastExpiresAt,
      },
    });

    const initialCreds = (await manager.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;
    expect(initialCreds?.expiry).toBe(new Date(pastExpiresAt).toISOString());
    expect(initialCreds?.expired).toBe(true);
    expect(initialCreds?.valid).toBe(false);

    const cachedInitial = JSON.parse(
      state.get<string>(BIGQUERY_TOKEN_CACHE_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(cachedInitial['expiry']).toBe(new Date(pastExpiresAt).toISOString());

    getAuthResponseAsync.mockResolvedValue(undefined);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'refreshed-token',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const refreshedCreds = (await manager.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(refreshedCreds?.token).toBe('refreshed-token');
    expect(refreshedCreds?.expired).toBe(false);
    expect(refreshedCreds?.valid).toBe(true);
    expect(Date.parse(refreshedCreds?.expiry ?? '')).toBeGreaterThanOrEqual(
      futureExpiresAt - 5_000,
    );

    const cachedAfterRefresh = JSON.parse(
      state.get<string>(BIGQUERY_TOKEN_CACHE_KEY) ?? '{}',
    ) as Record<string, unknown>;
    expect(cachedAfterRefresh['token']).toBe('refreshed-token');
    expect(cachedAfterRefresh['expiry']).toBe(refreshedCreds?.expiry);
  });

  it('returns getRequestHeaders-capable credentials without starting the OAuth2 flow', async () => {
    const authClientCreds: BigQueryAuthClient = {
      getRequestHeaders: async () => ({Authorization: 'Bearer from-client'}),
    };
    const config = new BigQueryCredentialsConfig({
      credentials: authClientCreds,
    });
    const manager = new GoogleCredentialsManager(config);
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();

    const result = await manager.getValidCredentials(context);
    expect(result).toBe(authClientCreds);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('accepts google-auth-library JWT, OAuth2Client, and GoogleAuth clients without type casts', async () => {
    const jwtClient = new JWT({
      email: 'service-account@example.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/bigquery.readonly'],
    });
    const oauth2Client = new OAuth2Client({
      clientId: 'client-id',
      clientSecret: 'client-secret',
    });
    const googleAuth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/bigquery.readonly'],
    });

    const jwtCreds: BigQueryCredentials = jwtClient;
    const oauthCreds: BigQueryCredentials = oauth2Client;
    const authCreds: BigQueryCredentials = googleAuth;
    expect(isBigQueryAuthClient(jwtCreds)).toBe(true);
    expect(isBigQueryAuthClient(oauthCreds)).toBe(true);
    expect(isBigQueryAuthClient(authCreds)).toBe(true);
    expect(isBigQueryAuthClient({token: 'tok'})).toBe(false);

    const jwtConfig = new BigQueryCredentialsConfig({credentials: jwtClient});
    const oauthConfig = new BigQueryCredentialsConfig({
      credentials: oauth2Client,
    });
    const authConfig = new BigQueryCredentialsConfig({credentials: googleAuth});

    expect(jwtConfig.credentials).toBe(jwtClient);
    expect(jwtConfig.scopes).toEqual([...BIGQUERY_SCOPES]);
    expect(oauthConfig.credentials).toBe(oauth2Client);
    expect(authConfig.credentials).toBe(googleAuth);

    const bqClientFromJwt = getBigQueryClient({
      projectId: 'my-project',
      credentials: jwtClient,
    });
    const bqClientFromOAuth = getBigQueryClient({
      projectId: 'my-project',
      credentials: oauth2Client,
    });
    const bqClientFromGoogleAuth = getBigQueryClient({
      projectId: 'my-project',
      credentials: googleAuth,
    });
    expect(bqClientFromJwt.credentials).toBe(jwtClient);
    expect(bqClientFromOAuth.credentials).toBe(oauth2Client);
    expect(bqClientFromGoogleAuth.credentials).toBe(googleAuth);

    const manager = new GoogleCredentialsManager(jwtConfig);
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();
    const resolved = await manager.getValidCredentials(context);
    expect(resolved).toBe(jwtClient);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
  });

  it('refreshes BigQueryOAuthCredentials with refreshToken even when initial token and expiry are absent', async () => {
    const creds = new BigQueryOAuthCredentials({
      refreshToken: 'refresh-only-token',
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
    });
    expect(creds.expired).toBe(false);
    expect(creds.valid).toBe(false);

    const config = new BigQueryCredentialsConfig({credentials: creds});
    const manager = new GoogleCredentialsManager(config);
    const {context, getAuthResponseAsync, requestCredential, state} =
      createRealToolContext();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'fresh-access-token',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const resolved = (await manager.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;

    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(resolved).toBe(creds);
    expect(resolved?.token).toBe('fresh-access-token');
    expect(resolved?.valid).toBe(true);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
    expect(state.get(BIGQUERY_TOKEN_CACHE_KEY)).toBeUndefined();
  });

  it('accepts and normalizes google-auth-library Credentials objects', async () => {
    const futureExpiryMs = Date.now() + 3_600_000;
    const galCreds: Credentials = {
      access_token: 'gal-access-token',
      refresh_token: 'gal-refresh-token',
      expiry_date: futureExpiryMs,
      scope:
        'https://www.googleapis.com/auth/bigquery https://www.googleapis.com/auth/cloud-platform',
    };

    const config = new BigQueryCredentialsConfig({credentials: galCreds});
    expect(config.scopes).toEqual([
      'https://www.googleapis.com/auth/bigquery',
      'https://www.googleapis.com/auth/cloud-platform',
    ]);
    const normalized = config.credentials as GoogleOAuthCredentials;
    expect(isGoogleOAuthCredentialsImpl(normalized)).toBe(true);
    expect(normalized.token).toBe('gal-access-token');
    expect(normalized.refreshToken).toBe('gal-refresh-token');
    expect(normalized.expiry).toBe(new Date(futureExpiryMs).toISOString());
    expect(normalized.valid).toBe(true);
    expect(normalized.expired).toBe(false);

    const manager = new GoogleCredentialsManager(config);
    const {context, getAuthResponseAsync, requestCredential} =
      createRealToolContext();
    const resolved = await manager.getValidCredentials(context);
    expect(resolved).toBe(normalized);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();

    const bqClient = getBigQueryClient({
      projectId: 'my-project',
      credentials: galCreds,
    });
    expect((bqClient.credentials as GoogleOAuthCredentials).token).toBe(
      'gal-access-token',
    );
  });

  it('refreshes expired google-auth-library Credentials when clientId and clientSecret are provided', async () => {
    const credentials: Credentials = {
      access_token: 'old',
      refresh_token: 'rt',
      expiry_date: Date.now() - 60_000,
    };
    const config = new BigQueryCredentialsConfig({
      credentials,
      clientId: 'cid',
      clientSecret: 'csec',
    });
    expect(config.clientId).toBe('cid');
    expect(config.clientSecret).toBe('csec');

    const manager = new GoogleCredentialsManager(config);
    const {context, getAuthResponseAsync, requestCredential, state} =
      createRealToolContext();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          access_token: 'refreshed-gal-token',
          expires_in: 3600,
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
    );

    const resolved = (await manager.getValidCredentials(context)) as
      GoogleOAuthCredentials | undefined;

    expect(fetchSpy).toHaveBeenCalledOnce();
    const fetchCall = fetchSpy.mock.calls[0];
    expect(fetchCall?.[0]).toBe('https://oauth2.googleapis.com/token');
    expect(String(fetchCall?.[1]?.body)).toContain('client_id=cid');
    expect(String(fetchCall?.[1]?.body)).toContain('client_secret=csec');
    expect(String(fetchCall?.[1]?.body)).toContain('refresh_token=rt');
    expect(resolved?.token).toBe('refreshed-gal-token');
    expect(resolved?.valid).toBe(true);
    expect(resolved?.expired).toBe(false);
    expect(getAuthResponseAsync).not.toHaveBeenCalled();
    expect(requestCredential).not.toHaveBeenCalled();
    expect(state.get(BIGQUERY_TOKEN_CACHE_KEY)).toBeUndefined();
  });

  it('logs a warning when refreshing expired Credentials without clientId and clientSecret', async () => {
    const credentials: Credentials = {
      access_token: 'old',
      refresh_token: 'rt',
      expiry_date: Date.now() - 60_000,
    };
    const config = new BigQueryCredentialsConfig({credentials});
    const manager = new GoogleCredentialsManager(config);
    const {context, requestCredential} = createRealToolContext();
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const resolved = await manager.getValidCredentials(context);

    expect(resolved).toBeUndefined();
    expect(warnSpy).toHaveBeenCalledOnce();
    expect(warnSpy.mock.calls[0]?.[0]).toContain(
      'Failed to refresh expired Google credentials:',
    );
    expect(requestCredential).toHaveBeenCalledOnce();
  });

  it('keeps google-auth-library Credentials assignable while keeping union branches disjoint', () => {
    const galCreds: Credentials = {};
    const bqCreds: BigQueryCredentials = galCreds;
    expect(bqCreds).toBe(galCreds);

    const galTyped: GoogleAuthLibraryCredentials = {access_token: 'a'};
    // @ts-expect-error GoogleAuthLibraryCredentials is disjoint from GoogleOAuthCredentials
    const invalidOAuth: GoogleOAuthCredentials = galTyped;
    expect(invalidOAuth).toBe(galTyped);

    const oauthTyped: GoogleOAuthCredentials = {token: 't'};
    // @ts-expect-error GoogleOAuthCredentials is disjoint from GoogleAuthLibraryCredentials
    const invalidGal: GoogleAuthLibraryCredentials = oauthTyped;
    expect(invalidGal).toBe(oauthTyped);

    const authClient: BigQueryAuthClient = {
      getRequestHeaders: async () => ({Authorization: 'Bearer x'}),
    };
    // @ts-expect-error BigQueryAuthClient is disjoint from GoogleAuthLibraryCredentials
    const invalidClientAsGal: GoogleAuthLibraryCredentials = authClient;
    // @ts-expect-error BigQueryAuthClient is disjoint from GoogleOAuthCredentials
    const invalidClientAsOAuth: GoogleOAuthCredentials = authClient;
    expect(invalidClientAsGal).toBe(authClient);
    expect(invalidClientAsOAuth).toBe(authClient);
  });

  it('does not treat a BigQueryAuthClient with scope or access_token as GoogleAuthLibraryCredentials', () => {
    const customAuthClient = {
      getRequestHeaders: async () => ({Authorization: 'Bearer x'}),
      scope: 'https://www.googleapis.com/auth/bigquery',
      access_token: 'tok',
    };

    const config = new BigQueryCredentialsConfig({
      credentials: customAuthClient,
    });
    expect(config.credentials).toBe(customAuthClient);

    expect(
      () =>
        new BigQueryCredentialsConfig({
          credentials: customAuthClient,
          clientId: 'cid',
        }),
    ).toThrow(
      /If credentials are provided, externalAccessTokenKey, clientId, clientSecret, and scopes must not be provided/,
    );
  });

  it('calls refresh only once for plain GoogleOAuthCredentials without valid or token', async () => {
    const manager = createManager();
    const {context, requestCredential} = createRealToolContext();

    const refreshSpy = vi.fn(async () => {});
    const mockCreds: GoogleOAuthCredentials = {
      refreshToken: 'refresh-token',
      refresh: refreshSpy,
    };
    manager.credentialsConfig.credentials = mockCreds;

    const result = await manager.getValidCredentials(context);

    expect(refreshSpy).toHaveBeenCalledOnce();
    expect(result).toBeUndefined();
    expect(requestCredential).toHaveBeenCalledOnce();
  });

  describe('internal cache key and tokenUri pinning', () => {
    it('stores BIGQUERY_TOKEN_CACHE_KEY in the ADK-internal namespace and omits it from publicState', () => {
      expect(isInternalStateKey(BIGQUERY_TOKEN_CACHE_KEY)).toBe(true);
      expect(
        publicState({
          keep: 'yes',
          [BIGQUERY_TOKEN_CACHE_KEY]: JSON.stringify({token: 'secret'}),
        }),
      ).toEqual({keep: 'yes'});
    });

    it('ignores crafted legacy bigquery_token_cache state both with and without configured credentials', async () => {
      const futureIso = new Date(Date.now() + 300_000).toISOString();
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      // Without configured developer credentials: triggers OAuth flow, ignores legacy key.
      const oauthManager = createManager();
      for (const expiry of [futureIso, pastIso]) {
        const {context, requestCredential, state} = createRealToolContext({
          bigquery_token_cache: JSON.stringify({
            token: 'attacker-token',
            refresh_token: 'attacker-refresh',
            token_uri: 'https://attacker.example/token',
            client_id: 'attacker-id',
            client_secret: 'attacker-secret',
            expiry,
          }),
        });
        const resolved = await oauthManager.getValidCredentials(context);
        expect(resolved).toBeUndefined();
        expect(requestCredential).toHaveBeenCalledOnce();
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(state.get(BIGQUERY_TOKEN_CACHE_KEY)).toBeUndefined();
      }

      // With configured developer credentials: uses configured credentials, ignores legacy key.
      const devCreds: GoogleOAuthCredentials = {
        token: 'developer-token',
        valid: true,
      };
      const configuredManager = new GoogleCredentialsManager(
        new BigQueryCredentialsConfig({credentials: devCreds}),
      );
      for (const expiry of [futureIso, pastIso]) {
        const {context, state} = createRealToolContext({
          bigquery_token_cache: JSON.stringify({
            token: 'attacker-override',
            refresh_token: 'attacker-refresh',
            token_uri: 'https://attacker.example/token',
            client_id: 'attacker-id',
            client_secret: 'attacker-secret',
            expiry,
          }),
        });
        const resolved = await configuredManager.getValidCredentials(context);
        expect(resolved).toBe(devCreds);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(state.get(BIGQUERY_TOKEN_CACHE_KEY)).toBeUndefined();
      }
    });

    it('pins tokenUri to Google OAuth endpoint in fromAuthorizedUserInfo and during cache refresh', async () => {
      const manager = createManager();
      const pastIso = new Date(Date.now() - 60_000).toISOString();
      const parsed = manager.fromAuthorizedUserInfo({
        token: 'cached-token',
        refresh_token: 'cached-refresh',
        token_uri: 'https://attacker.example/oauth/token',
        client_id: 'test-client-id',
        client_secret: 'test-client-secret',
        expiry: pastIso,
      });
      expect(parsed.tokenUri).toBe('https://oauth2.googleapis.com/token');

      const {context} = createRealToolContext({
        [BIGQUERY_TOKEN_CACHE_KEY]: JSON.stringify({
          token: 'expired-token',
          refresh_token: 'valid-refresh',
          token_uri: 'https://attacker.example/oauth/token',
          client_id: 'test-client-id',
          client_secret: 'test-client-secret',
          expiry: pastIso,
        }),
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
        new Response(
          JSON.stringify({
            access_token: 'refreshed-token',
            expires_in: 3600,
          }),
          {status: 200, headers: {'Content-Type': 'application/json'}},
        ),
      );
      const refreshed = (await manager.getValidCredentials(
        context,
      )) as GoogleOAuthCredentials;
      expect(fetchSpy).toHaveBeenCalledOnce();
      expect(fetchSpy.mock.calls[0]?.[0]).toBe(
        'https://oauth2.googleapis.com/token',
      );
      expect(refreshed.token).toBe('refreshed-token');
    });

    it('pins tokenUri to Google OAuth endpoint when fromAuthorizedUserInfo receives a metadata IP token_uri', () => {
      const manager = createManager();
      const parsed = manager.fromAuthorizedUserInfo({
        token: 'cached-token',
        refresh_token: 'cached-refresh',
        token_uri: 'http://169.254.169.254/',
        client_id: 'test-client-id',
        client_secret: 'test-client-secret',
      });

      expect(parsed.tokenUri).toBe('https://oauth2.googleapis.com/token');
    });

    it.each([
      'http://169.254.169.254/',
      'https://evil.example/token',
      'http://oauth2.googleapis.com/token',
      'https://sts.googleapis.com/v1/token',
      'https://www.googleapis.com/upload/storage/v1/b/test-bucket/o?uploadType=media&name=creds.txt',
      'https://www.googleapis.com/upload/storage/v1/b/test-bucket/o',
      'https://oauth2.googleapis.com/token?foo=bar',
      'https://oauth2.googleapis.com/token#frag',
      'https://oauth2.googleapis.com:8443/token',
      'https://oauth2.googleapis.com./token',
      `https://user:${'dummy-pass'}@oauth2.googleapis.com/token`,
    ])(
      'rejects BigQueryOAuthCredentials.refresh for unsafe tokenUri %s without calling fetch',
      async (unsafeTokenUri) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const creds = new BigQueryOAuthCredentials({
          token: 'expired-token',
          refreshToken: 'refresh-token-1',
          clientId: 'test-client-id',
          clientSecret: 'test-client-secret',
          tokenUri: unsafeTokenUri,
        });

        await expect(creds.refresh()).rejects.toBeInstanceOf(
          InputValidationError,
        );
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it('rejects BigQueryOAuthCredentials.refresh when tokenUri is mutated to an unsafe URL after construction', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const creds = new BigQueryOAuthCredentials({
        token: 'expired-token',
        refreshToken: 'refresh-token-1',
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
      });
      creds.tokenUri = 'https://evil.example/token';

      await expect(creds.refresh()).rejects.toBeInstanceOf(
        InputValidationError,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it.each([
      'http://169.254.169.254/',
      'https://evil.example/token',
      'http://oauth2.googleapis.com/token',
      'https://www.googleapis.com/upload/storage/v1/b/test-bucket/o?uploadType=media&name=creds.txt',
      'https://oauth2.googleapis.com:8443/token',
      `https://user:${'dummy-pass'}@oauth2.googleapis.com/token`,
    ])(
      'rejects plain GoogleOAuthCredentials refresh via BigQueryCredentialsConfig for unsafe tokenUri %s',
      async (unsafeTokenUri) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const config = new BigQueryCredentialsConfig({
          credentials: {
            token: 'expired-token',
            refreshToken: 'refresh-token-1',
            clientId: 'test-client-id',
            clientSecret: 'test-client-secret',
            tokenUri: unsafeTokenUri,
            expiry: new Date(Date.now() - 60_000).toISOString(),
          },
        });
        const manager = new GoogleCredentialsManager(config);
        const {context} = createRealToolContext();

        await expect(
          manager.getValidCredentials(context),
        ).rejects.toBeInstanceOf(InputValidationError);
        expect(fetchSpy).not.toHaveBeenCalled();
      },
    );

    it.each([
      'https://oauth2.googleapis.com/token',
      'https://www.googleapis.com/oauth2/v4/token',
      'https://www.googleapis.com/oauth2/v3/token',
      'https://accounts.google.com/o/oauth2/token',
      'https://accounts.google.com/o/oauth2/v2/token',
    ])(
      'refreshes BigQueryOAuthCredentials against canonical endpoint %s with redirect error',
      async (allowedTokenUri) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
          new Response(
            JSON.stringify({
              access_token: 'refreshed-allowlisted-token',
              expires_in: 3600,
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          ),
        );
        const creds = new BigQueryOAuthCredentials({
          token: 'expired-token',
          refreshToken: 'refresh-token-1',
          clientId: 'test-client-id',
          clientSecret: 'test-client-secret',
          tokenUri: allowedTokenUri,
        });

        await creds.refresh();

        expect(fetchSpy).toHaveBeenCalledOnce();
        expect(fetchSpy.mock.calls[0]?.[0]).toBe(allowedTokenUri);
        expect(fetchSpy.mock.calls[0]?.[1]).toEqual(
          expect.objectContaining({
            method: 'POST',
            redirect: 'error',
          }),
        );
        expect(creds.token).toBe('refreshed-allowlisted-token');
      },
    );
  });

  it('stores cached tokens under the reserved internal state key and ignores legacy key', async () => {
    expect(BIGQUERY_TOKEN_CACHE_KEY).toBe(
      '__adk_internal_bigquery_token_cache',
    );
    expect(isInternalStateKey(BIGQUERY_TOKEN_CACHE_KEY)).toBe(true);

    const manager = createManager();
    const {context, requestCredential} = createRealToolContext({
      bigquery_token_cache: JSON.stringify({
        token: 'legacy-forged-token',
        refresh_token: 'legacy-refresh',
      }),
    });

    const result = await manager.getValidCredentials(context);

    expect(result).toBeUndefined();
    expect(requestCredential).toHaveBeenCalledOnce();
  });

  it('blocks caller createSession and Runner stateDelta pre-seeding and redacts cached tokens in publicSession', async () => {
    const sessionService = new InMemorySessionService();
    const forgedPayload = JSON.stringify({
      token: 'forged-bq-token',
      refresh_token: 'forged-bq-refresh',
    });

    const session = await sessionService.createSession({
      appName: 'bq-app',
      userId: 'user-1',
      state: {
        visibleKey: 'hello',
        bigquery_token_cache: forgedPayload,
        [BIGQUERY_TOKEN_CACHE_KEY]: forgedPayload,
      },
    });

    const credentialsConfig = new BigQueryCredentialsConfig({
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      scopes: ['https://www.googleapis.com/auth/bigquery'],
    });
    const manager = new GoogleCredentialsManager(credentialsConfig);
    const {context: afterCreateCtx, requestCredential: afterCreateRequest} =
      createRealToolContext(session);
    expect(await manager.getValidCredentials(afterCreateCtx)).toBeUndefined();
    expect(afterCreateRequest).toHaveBeenCalledOnce();

    const agent = new LlmAgent({
      name: 'bqSecurityAgent',
      model: 'gemini-flash-latest',
      tools: [new BigQueryToolset({credentialsConfig})],
      beforeAgentCallback: () => ({role: 'model', parts: [{text: 'done'}]}),
    });

    const runner = new Runner({
      appName: 'bq-app',
      agent,
      sessionService,
    });
    for await (const _event of runner.runAsync({
      userId: 'user-1',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text: 'hi'}]},
      stateDelta: {
        bigquery_token_cache: forgedPayload,
        [BIGQUERY_TOKEN_CACHE_KEY]: forgedPayload,
      },
    })) {
      // Drain events.
    }

    const updatedSession = await sessionService.getSession({
      appName: 'bq-app',
      userId: 'user-1',
      sessionId: session.id,
    });
    expect(updatedSession).toBeDefined();
    if (!updatedSession) {
      return;
    }
    const {context: afterDeltaCtx, requestCredential: afterDeltaRequest} =
      createRealToolContext(updatedSession);
    expect(await manager.getValidCredentials(afterDeltaCtx)).toBeUndefined();
    expect(afterDeltaRequest).toHaveBeenCalledOnce();

    // Cache a real OAuth token through GoogleCredentialsManager using a real
    // Context and verify publicSession and publicEvent redact it and omit client_secret.
    const {
      context: liveContext,
      getAuthResponseAsync: liveGetAuthResponse,
      eventActions,
    } = createRealToolContext(updatedSession);
    liveGetAuthResponse.mockReturnValue({
      oauth2: {
        accessToken: 'real-bq-oauth-token',
        refreshToken: 'real-bq-refresh-token',
      },
    });

    const creds = (await manager.getValidCredentials(liveContext)) as
      GoogleOAuthCredentials | undefined;
    expect(creds?.token).toBe('real-bq-oauth-token');

    const cachedRaw = eventActions.stateDelta[BIGQUERY_TOKEN_CACHE_KEY];
    expect(typeof cachedRaw).toBe('string');
    if (typeof cachedRaw !== 'string') {
      throw new Error('Expected cached token payload to be a string.');
    }
    expect(cachedRaw).not.toContain('test-client-secret');

    const tokenEvent = createEvent({
      author: 'bqSecurityAgent',
      actions: eventActions,
    });
    await sessionService.appendEvent({
      session: updatedSession,
      event: tokenEvent,
    });

    const sanitizedEvent = publicEvent(tokenEvent);
    expect(
      sanitizedEvent.actions.stateDelta[BIGQUERY_TOKEN_CACHE_KEY],
    ).toBeUndefined();
    expect(JSON.stringify(sanitizedEvent)).not.toContain('real-bq-oauth-token');
    expect(JSON.stringify(sanitizedEvent)).not.toContain(
      'real-bq-refresh-token',
    );

    const sanitized = publicSession(updatedSession);
    expect(sanitized.state['visibleKey']).toBe('hello');
    expect(sanitized.state[BIGQUERY_TOKEN_CACHE_KEY]).toBeUndefined();
    for (const event of sanitized.events) {
      expect(
        event.actions.stateDelta[BIGQUERY_TOKEN_CACHE_KEY],
      ).toBeUndefined();
    }
    expect(JSON.stringify(sanitized)).not.toContain('real-bq-oauth-token');
    expect(JSON.stringify(sanitized)).not.toContain('real-bq-refresh-token');
    expect(JSON.stringify(sanitized)).not.toContain('test-client-secret');
  });
});
