/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';
import {inspect} from 'node:util';

import {
  AuthCredential,
  AuthCredentialTypes,
  AuthScheme,
  CredentialExchangeError,
  InputValidationError,
  OAuth2CredentialExchanger,
  OAuthGrantType,
  type OpenIdConnectWithConfig,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  determineGrantType,
  exchangeAuthorizationCode,
  exchangeClientCredentials,
} from '../../../src/auth/oauth2/oauth2_credential_exchanger.js';
import * as oauth2Utils from '../../../src/auth/oauth2/oauth2_utils.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

vi.mock('../../../src/auth/oauth2/oauth2_utils.js', () => ({
  getTokenEndpoint: vi.fn(),
  fetchOAuth2Tokens: vi.fn(),
  parseAuthorizationCode: vi.fn(),
  createOAuth2TokenRequestBody: vi.fn(),
}));

describe('OAuth2CredentialExchanger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
  describe('exchange', () => {
    it('throws CredentialExchangeError if authScheme is missing', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential = {} as AuthCredential;

      await expect(exchanger.exchange({authCredential})).rejects.toThrow(
        CredentialExchangeError,
      );
    });

    it('returns early if accessToken is already present and wasExchanged is false', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential = {
        oauth2: {accessToken: 'existing-token'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      const result = await exchanger.exchange({authCredential, authScheme});

      expect(result.wasExchanged).toBe(false);
      expect(result.credential).toBe(authCredential);
    });

    it('logs warning and returns if grant type is unsupported', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential = {oauth2: {}} as AuthCredential;
      const authScheme = {
        flows: {
          implicit: {}, // Unsupported for exchange by this exchanger usually, if determineGrantType returns undefined
        },
      } as AuthScheme;

      const result = await exchanger.exchange({authCredential, authScheme});

      expect(result.wasExchanged).toBe(false);
      expect(result.credential).toBe(authCredential);
    });

    it('delegates to exchangeClientCredentials when grant type is client credentials', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret'},
      } as AuthCredential;
      const authScheme = {
        flows: {
          clientCredentials: {},
        },
      } as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchanger.exchange({authCredential, authScheme});

      expect(result.wasExchanged).toBe(true);
      expect(result.credential.oauth2?.accessToken).toBe('new-token');
    });

    it('delegates to exchangeAuthorizationCode when grant type is authorization code', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
      } as AuthCredential;
      const authScheme = {
        flows: {
          authorizationCode: {},
        },
      } as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchanger.exchange({authCredential, authScheme});

      expect(result.wasExchanged).toBe(true);
      expect(result.credential.oauth2?.accessToken).toBe('new-token');
    });

    it('exchanges a client-credentials OAuth2 scheme with grant_type client_credentials', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential: AuthCredential = {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {
          clientId: 'test-client-id',
          clientSecret: 'test-client-secret',
        },
      };
      const authScheme: AuthScheme = {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'https://example.com/token',
            scopes: {read: 'Read access', write: 'Write access'},
          },
        },
      };

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.createOAuth2TokenRequestBody).mockReturnValue(
        new URLSearchParams({grant_type: 'client_credentials'}),
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        accessToken: 'client-access-token',
        expiresIn: 3600,
      });

      const result = await exchanger.exchange({authCredential, authScheme});

      expect(oauth2Utils.createOAuth2TokenRequestBody).toHaveBeenCalledWith({
        grantType: 'client_credentials',
        clientId: 'test-client-id',
        clientSecret: 'test-client-secret',
      });
      expect(result.wasExchanged).toBe(true);
      expect(result.credential.oauth2?.accessToken).toBe('client-access-token');
    });

    it('throws CredentialExchangeError when client-credentials token fetch fails', async () => {
      const exchanger = new OAuth2CredentialExchanger();
      const authCredential: AuthCredential = {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {
          clientId: 'test-client-id',
          clientSecret: 'test-client-secret',
        },
      };
      const authScheme: AuthScheme = {
        type: 'oauth2',
        flows: {
          clientCredentials: {
            tokenUrl: 'https://example.com/token',
            scopes: {read: 'Read access'},
          },
        },
      };

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        new Error('Client credentials fetch failed'),
      );

      await expect(
        exchanger.exchange({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });
  });

  describe('determineGrantType', () => {
    it('returns CLIENT_CREDENTIALS if flows has clientCredentials', () => {
      const authScheme = {
        flows: {
          clientCredentials: {},
        },
      } as AuthScheme;

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.CLIENT_CREDENTIALS,
      );
    });

    it('returns AUTHORIZATION_CODE if flows has authorizationCode', () => {
      const authScheme = {
        flows: {
          authorizationCode: {},
        },
      } as AuthScheme;

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.AUTHORIZATION_CODE,
      );
    });

    it('returns CLIENT_CREDENTIALS for OpenIdConnect with client_credentials in grantTypesSupported', () => {
      const authScheme = {
        grantTypesSupported: ['client_credentials'],
      } as AuthScheme;

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.CLIENT_CREDENTIALS,
      );
    });

    it('returns AUTHORIZATION_CODE for OpenIdConnect without client_credentials in grantTypesSupported', () => {
      const authScheme = {
        grantTypesSupported: ['authorization_code'],
      } as AuthScheme;

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.AUTHORIZATION_CODE,
      );
    });

    it('returns undefined if no flows or grantTypesSupported', () => {
      const authScheme = {} as AuthScheme;

      expect(determineGrantType(authScheme)).toBeUndefined();
    });

    it('defaults to AUTHORIZATION_CODE for OpenIdConnectWithConfig when grantTypesSupported is omitted', () => {
      const authScheme: OpenIdConnectWithConfig = {
        type: 'openIdConnect',
        openIdConnectUrl:
          'https://example.com/.well-known/openid-configuration',
        authorizationEndpoint: 'https://example.com/auth',
        tokenEndpoint: 'https://example.com/token',
        scopes: ['openid'],
      };

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.AUTHORIZATION_CODE,
      );
    });

    it('returns CLIENT_CREDENTIALS for OpenIdConnectWithConfig when grantTypesSupported includes client_credentials', () => {
      const authScheme: OpenIdConnectWithConfig = {
        type: 'openIdConnect',
        openIdConnectUrl:
          'https://example.com/.well-known/openid-configuration',
        authorizationEndpoint: 'https://example.com/auth',
        tokenEndpoint: 'https://example.com/token',
        grantTypesSupported: ['authorization_code', 'client_credentials'],
      };

      expect(determineGrantType(authScheme)).toBe(
        OAuthGrantType.CLIENT_CREDENTIALS,
      );
    });

    it('returns undefined for plain openIdConnect scheme without endpoints or grantTypesSupported', () => {
      const authScheme: AuthScheme = {
        type: 'openIdConnect',
        openIdConnectUrl:
          'https://example.com/.well-known/openid-configuration',
      };

      expect(determineGrantType(authScheme)).toBeUndefined();
    });

    it('ignores prototype-inherited flows and grantTypesSupported', () => {
      const inheritedFlows: unknown = Object.create({
        flows: {clientCredentials: {}},
      });
      const inheritedGrants: unknown = Object.create({
        grantTypesSupported: ['client_credentials'],
      });

      expect(determineGrantType(inheritedFlows as AuthScheme)).toBeUndefined();
      expect(determineGrantType(inheritedGrants as AuthScheme)).toBeUndefined();
    });
  });

  describe('exchangeClientCredentials', () => {
    it('throws CredentialExchangeError if token endpoint is missing', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(undefined);

      await expect(
        exchangeClientCredentials({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('throws CredentialExchangeError if clientId or clientSecret is missing', async () => {
      const authCredential = {oauth2: {}} as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      await expect(
        exchangeClientCredentials({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('calls fetchOAuth2Tokens and returns updated credential', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;
      const mockTokens = {accessToken: 'new-token', expiresIn: 3600};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.createOAuth2TokenRequestBody).mockReturnValue(
        new URLSearchParams(),
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchangeClientCredentials({
        authCredential,
        authScheme,
      });

      expect(result.wasExchanged).toBe(true);
      expect(result.credential.oauth2?.accessToken).toBe('new-token');
    });

    it('throws CredentialExchangeError if fetchOAuth2Tokens fails', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        new Error('Network error'),
      );

      await expect(
        exchangeClientCredentials({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('throws CredentialExchangeError if fetchOAuth2Tokens fails with non-Error', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        'String error',
      );

      await expect(
        exchangeClientCredentials({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });
  });

  describe('exchangeAuthorizationCode', () => {
    it('throws CredentialExchangeError if token endpoint is missing', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(undefined);

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('throws CredentialExchangeError if required fields are missing', async () => {
      const authCredential = {oauth2: {clientId: 'id'}} as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('parses code from authResponseUri if authCode is missing', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: 'https://callback?code=abc',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.parseAuthorizationCode).mockReturnValue('abc');
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchangeAuthorizationCode({
        authCredential,
        authScheme,
      });

      expect(result.wasExchanged).toBe(true);
      expect(oauth2Utils.parseAuthorizationCode).toHaveBeenCalledWith(
        'https://callback?code=abc',
      );
    });

    it('throws if no code found in authResponseUri', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: 'https://callback',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.parseAuthorizationCode).mockReturnValue(undefined);

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('calls fetchOAuth2Tokens and returns updated credential', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchangeAuthorizationCode({
        authCredential,
        authScheme,
      });

      expect(result.wasExchanged).toBe(true);
      expect(result.credential.oauth2?.accessToken).toBe('new-token');
    });

    it('throws CredentialExchangeError if fetchOAuth2Tokens fails', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        new Error('Network error'),
      );

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('throws CredentialExchangeError if fetchOAuth2Tokens fails with non-Error', async () => {
      const authCredential = {
        oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        'String error',
      );

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
    });

    it('throws CredentialExchangeError if state in authResponseUri does not match expected state', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: 'https://callback?code=abc&state=wrong',
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.parseAuthorizationCode).mockReturnValue('abc');

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow('State mismatch detected');
    });

    it('throws CredentialExchangeError when state is set and only bare authCode is provided', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authCode: 'bare-code',
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow(CredentialExchangeError);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('throws CredentialExchangeError when state is set and authResponseUri omits state', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: 'https://callback?code=abc',
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow('State mismatch detected');
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('throws CredentialExchangeError when state is set and authResponseUri is malformed without leaking URI params', async () => {
      const secretCode = ['secret', 'auth', 'code'].join('-');
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: `not-a-valid-url?code=${secretCode}&state=expected-state`,
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      let caught: unknown;
      try {
        await exchangeAuthorizationCode({authCredential, authScheme});
      } catch (e: unknown) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(CredentialExchangeError);
      expect((caught as Error).message).toContain(
        'Failed to parse authResponseUri for state validation',
      );
      expect((caught as Error).message).not.toContain(secretCode);
      expect((caught as Error).cause).toBeUndefined();
      expect(inspect(caught)).not.toContain(secretCode);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('uses a static error message so runtime URL parse errors embedding the input URI cannot leak credentials', async () => {
      const secretCode = ['spidermonkey', 'auth', 'code'].join('-');
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: `not-a-valid-url?code=${secretCode}&state=expected-state`,
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      const OriginalURL = globalThis.URL;
      class SpiderMonkeyLikeURL extends OriginalURL {
        constructor(url: string | URL, base?: string | URL) {
          if (typeof url === 'string' && url.startsWith('not-a-valid-url')) {
            throw new TypeError(`URL constructor: ${url} is not a valid URL.`);
          }
          super(url, base);
        }
      }
      vi.stubGlobal('URL', SpiderMonkeyLikeURL);

      try {
        let caught: unknown;
        try {
          await exchangeAuthorizationCode({authCredential, authScheme});
        } catch (e: unknown) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(CredentialExchangeError);
        expect((caught as Error).message).toBe(
          'Failed to parse authResponseUri for state validation: Invalid URL.',
        );
        expect((caught as Error).message).not.toContain(secretCode);
        expect((caught as Error).cause).toBeUndefined();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('ignores bare authCode when state is set and authResponseUri carries no code', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authCode: 'bare-code',
          authResponseUri: 'https://callback?state=expected-state',
          state: 'expected-state',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.parseAuthorizationCode).mockReturnValue(undefined);

      await expect(
        exchangeAuthorizationCode({authCredential, authScheme}),
      ).rejects.toThrow('Authorization code not found in auth response.');
      expect(oauth2Utils.parseAuthorizationCode).toHaveBeenCalledWith(
        'https://callback?state=expected-state',
      );
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('succeeds if state in authResponseUri matches expected state', async () => {
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authResponseUri: 'https://callback?code=abc&state=correct',
          state: 'correct',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.parseAuthorizationCode).mockReturnValue('abc');
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      const result = await exchangeAuthorizationCode({
        authCredential,
        authScheme,
      });

      expect(result.wasExchanged).toBe(true);
    });

    it('passes codeVerifier to createOAuth2TokenRequestBody', async () => {
      const authCredential = {
        authType: 'oauth2',
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          authCode: 'code',
          codeVerifier: 'verifier-123',
        },
      } as AuthCredential;
      const authScheme = {} as AuthScheme;
      const mockTokens = {accessToken: 'new-token'};

      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue(mockTokens);

      await exchangeAuthorizationCode({authCredential, authScheme});

      expect(oauth2Utils.createOAuth2TokenRequestBody).toHaveBeenCalledWith(
        expect.objectContaining({
          codeVerifier: 'verifier-123',
        }),
      );
    });
  });

  describe('outbound tokenEndpoint SSRF protection', () => {
    const unsafeEndpoints = [
      'http://auth.example.com/token',
      'https://169.254.169.254/latest/meta-data/',
      'http://169.254.169.254/computeMetadata/v1/',
      'https://localhost/token',
      'http://localhost/token',
      'https://service.local/token',
      'https://intranet.internal/token',
      'https://10.0.0.1/token',
      'https://127.0.0.1/token',
    ];

    it.each(unsafeEndpoints)(
      'rejects unsafe tokenEndpoint %j in exchangeClientCredentials with CredentialExchangeError before constructing body or fetching',
      async (endpoint) => {
        const authCredential = {
          oauth2: {clientId: 'id', clientSecret: 'secret'},
        } as AuthCredential;
        const authScheme = {} as AuthScheme;
        vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(endpoint);

        let caught: unknown;
        try {
          await exchangeClientCredentials({authCredential, authScheme});
        } catch (error: unknown) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(CredentialExchangeError);
        expect((caught as Error).cause).toBeInstanceOf(InputValidationError);
        expect(oauth2Utils.createOAuth2TokenRequestBody).not.toHaveBeenCalled();
        expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
      },
    );

    it.each(unsafeEndpoints)(
      'rejects unsafe tokenEndpoint %j in exchangeAuthorizationCode with CredentialExchangeError before constructing body or fetching',
      async (endpoint) => {
        const authCredential = {
          oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
        } as AuthCredential;
        const authScheme = {} as AuthScheme;
        vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(endpoint);

        let caught: unknown;
        try {
          await exchangeAuthorizationCode({authCredential, authScheme});
        } catch (error: unknown) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(CredentialExchangeError);
        expect((caught as Error).cause).toBeInstanceOf(InputValidationError);
        expect(oauth2Utils.createOAuth2TokenRequestBody).not.toHaveBeenCalled();
        expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
      },
    );

    it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5'])(
      'rejects tokenEndpoint resolving to non-global IP %j with CredentialExchangeError in both grant exchanges',
      async (ip) => {
        vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
          'https://auth.example.com/token',
        );

        lookupMock.mockResolvedValueOnce([{address: ip, family: 4}]);
        await expect(
          exchangeClientCredentials({
            authCredential: {
              oauth2: {clientId: 'id', clientSecret: 'secret'},
            } as AuthCredential,
            authScheme: {} as AuthScheme,
          }),
        ).rejects.toThrow(CredentialExchangeError);

        lookupMock.mockResolvedValueOnce([{address: ip, family: 4}]);
        await expect(
          exchangeAuthorizationCode({
            authCredential: {
              oauth2: {
                clientId: 'id',
                clientSecret: 'secret',
                authCode: 'code',
              },
            } as AuthCredential,
            authScheme: {} as AuthScheme,
          }),
        ).rejects.toThrow(CredentialExchangeError);
        expect(oauth2Utils.createOAuth2TokenRequestBody).not.toHaveBeenCalled();
        expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
      },
    );

    it('wraps transient DNS resolution errors in CredentialExchangeError without fetching', async () => {
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://auth.example.com/token',
      );

      lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));
      await expect(
        exchangeClientCredentials({
          authCredential: {
            oauth2: {clientId: 'id', clientSecret: 'secret'},
          } as AuthCredential,
          authScheme: {} as AuthScheme,
        }),
      ).rejects.toThrow(CredentialExchangeError);

      lookupMock.mockRejectedValueOnce(new Error('EAI_AGAIN'));
      await expect(
        exchangeAuthorizationCode({
          authCredential: {
            oauth2: {
              clientId: 'id',
              clientSecret: 'secret',
              authCode: 'code',
            },
          } as AuthCredential,
          authScheme: {} as AuthScheme,
        }),
      ).rejects.toThrow(CredentialExchangeError);

      expect(oauth2Utils.createOAuth2TokenRequestBody).not.toHaveBeenCalled();
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('allows hostname-based HTTPS token exchange in non-Node browsers without Node DNS', async () => {
      lookupMock.mockRejectedValue(new Error('DNS unavailable in browser'));
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://auth.example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        accessToken: 'browser-token',
      });

      const originalProcess = globalThis.process;
      vi.stubGlobal('window', {});
      vi.stubGlobal('process', {env: {}});
      let clientResult;
      let authCodeResult;
      try {
        clientResult = await exchangeClientCredentials({
          authCredential: {
            oauth2: {clientId: 'id', clientSecret: 'secret'},
          } as AuthCredential,
          authScheme: {} as AuthScheme,
        });
        authCodeResult = await exchangeAuthorizationCode({
          authCredential: {
            oauth2: {clientId: 'id', clientSecret: 'secret', authCode: 'code'},
          } as AuthCredential,
          authScheme: {} as AuthScheme,
        });
      } finally {
        vi.stubGlobal('process', originalProcess);
      }

      expect(clientResult.wasExchanged).toBe(true);
      expect(clientResult.credential.oauth2?.accessToken).toBe('browser-token');
      expect(authCodeResult.wasExchanged).toBe(true);
      expect(authCodeResult.credential.oauth2?.accessToken).toBe(
        'browser-token',
      );
      expect(lookupMock).not.toHaveBeenCalled();
    });
  });
});
