/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthConfig,
  AuthCredential,
  AuthCredentialTypes,
  AuthHandler,
  OAuth2Auth,
  State,
} from '@google/adk';
import {createHash} from 'node:crypto';
import {describe, expect, it, vi} from 'vitest';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';

vi.mock('../../src/auth/oauth2/oauth2_credential_exchanger.js', () => ({
  OAuth2CredentialExchanger: class {
    exchange = vi.fn().mockResolvedValue({
      credential: {
        authType: 'oauth2',
        oauth2: {accessToken: 'mockAccessToken'},
      },
      wasExchanged: true,
    });
  },
}));

/** Builds an authorization-code config whose oauth2 block the test controls. */
function authConfigWithOAuth2(oauth2: OAuth2Auth): AuthConfig {
  return {
    credentialKey: 'testKey',
    authScheme: {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://auth.com',
          tokenUrl: 'https://token.com',
          scopes: {scope1: 'desc'},
        },
      },
    },
    rawAuthCredential: {
      authType: AuthCredentialTypes.OAUTH2,
      oauth2: {
        clientId: 'id',
        clientSecret: 'secret',
        redirectUri: 'https://redirect.com',
        ...oauth2,
      },
    },
  };
}

/** Reads the query parameters off a generated authorization URI. */
function authUriParams(
  credential: AuthCredential | undefined,
): URLSearchParams {
  const authUri = credential?.oauth2?.authUri;
  if (!authUri) {
    expect.fail('expected the generated credential to carry an auth URI');
  }

  return new URL(authUri).searchParams;
}

describe('AuthHandler', () => {
  describe('getAuthResponse', () => {
    it('returns credential from state when internal temp auth key is present', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      };
      const handler = new AuthHandler(authConfig);
      const state = new State({
        [tempInternalStateKey('auth_testKey')]: {
          authType: 'apiKey',
          apiKey: 'testToken',
        },
      });

      const response = handler.getAuthResponse(state);

      expect(response).toEqual({
        authType: 'apiKey',
        apiKey: 'testToken',
      });
    });

    it('returns undefined when internal temp auth key is not present', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      const response = handler.getAuthResponse(state);

      expect(response).toBeUndefined();
    });

    it('ignores legacy unprefixed temp:key entries in state', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      };
      const handler = new AuthHandler(authConfig);
      const state = new State({
        'temp:testKey': {authType: 'apiKey', apiKey: 'forgedToken'},
      });

      const response = handler.getAuthResponse(state);

      expect(response).toBeUndefined();
    });

    it('restores the configured OAuth2 client onto the stored response', () => {
      // The stored response came back through the client, so it holds no
      // secret. The client identity is the agent's, and the configured
      // credential is the only authority for it.
      const handler = new AuthHandler({
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'configured-id', clientSecret: 'configured'},
        },
      });
      const state = new State({
        [tempInternalStateKey('auth_testKey')]: {
          authType: 'oauth2',
          oauth2: {authCode: 'code-1', clientId: 'client-supplied-id'},
        },
      });

      const response = handler.getAuthResponse(state);

      expect(response?.oauth2?.clientId).toBe('configured-id');
      expect(response?.oauth2?.clientSecret).toBe('configured');
      expect(response?.oauth2?.authCode).toBe('code-1');
    });
  });

  describe('hasAuthResponse', () => {
    it('reports a stored response without exchanging it', () => {
      const handler = new AuthHandler({
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      });

      expect(handler.hasAuthResponse(new State())).toBe(false);
      expect(
        handler.hasAuthResponse(
          new State({
            [tempInternalStateKey('auth_testKey')]: {
              authType: 'apiKey',
              apiKey: 'testToken',
            },
          }),
        ),
      ).toBe(true);
    });
  });

  describe('parseAndStoreAuthResponse', () => {
    it('stores exchangedAuthCredential when present for non-oauth2', async () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'testToken',
        },
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await handler.parseAndStoreAuthResponse(state);

      expect(state.get(tempInternalStateKey('auth_testKey'))).toEqual({
        authType: 'apiKey',
        apiKey: 'testToken',
      });
      expect(state.get('temp:testKey')).toBeUndefined();
    });

    it('returns early if scheme type is not oauth2 or openIdConnect', async () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await handler.parseAndStoreAuthResponse(state);

      expect(state.get(tempInternalStateKey('auth_testKey'))).toBeUndefined();
    });

    it('stores exchangedCredential.credential for oauth2 when exchange happens', async () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id', clientSecret: 'secret'},
        },
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {authCode: '123'},
        },
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await handler.parseAndStoreAuthResponse(state);

      expect(state.get(tempInternalStateKey('auth_testKey'))).toEqual({
        authType: 'oauth2',
        oauth2: {accessToken: 'mockAccessToken', clientSecret: undefined},
      });
      expect(state.get('temp:testKey')).toBeUndefined();
    });

    it('stores the response unexchanged when no client secret is available', async () => {
      // The LlmAgent path: AuthPreprocessor reads this config back off the
      // redacted adk_request_credential event, so there is no secret to
      // authenticate a token request with. The code is kept for the tool,
      // which still holds the configured credential, to redeem.
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id'},
        },
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {authCode: '123'},
        },
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await handler.parseAndStoreAuthResponse(state);

      expect(state.get(tempInternalStateKey('auth_testKey'))).toEqual({
        authType: 'oauth2',
        oauth2: {authCode: '123', clientId: 'id', clientSecret: undefined},
      });
    });

    it('throws when credentialKey is an empty string', async () => {
      const authConfig: AuthConfig = {
        credentialKey: '',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'testToken',
        },
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await expect(handler.parseAndStoreAuthResponse(state)).rejects.toThrow(
        'credentialKey is empty.',
      );
      expect(state.get(tempInternalStateKey('auth_'))).toBeUndefined();
      expect(state.hasDelta()).toBe(false);
    });

    it('throws when an untyped config omits credentialKey', async () => {
      // Mirrors the unchecked cast of client-supplied args in
      // auth_preprocessor.
      const authConfig = {
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'testToken',
        },
      } as AuthConfig;
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await expect(handler.parseAndStoreAuthResponse(state)).rejects.toThrow(
        'credentialKey is empty.',
      );
      expect(state.get(tempInternalStateKey('auth_undefined'))).toBeUndefined();
      expect(state.hasDelta()).toBe(false);
    });

    it('throws before exchanging an oauth2 credential', async () => {
      const authConfig: AuthConfig = {
        credentialKey: '',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {authCode: '123'},
        },
      };
      const handler = new AuthHandler(authConfig);
      const state = new State();

      await expect(handler.parseAndStoreAuthResponse(state)).rejects.toThrow(
        'credentialKey is empty.',
      );
      expect(state.hasDelta()).toBe(false);
    });
  });

  describe('generateAuthRequest', () => {
    it('returns original config if scheme type is not oauth2 or openIdConnect', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      };
      const handler = new AuthHandler(authConfig);

      const request = handler.generateAuthRequest();

      expect(request).toEqual(authConfig);
    });

    it('returns original config if exchangedAuthCredential.oauth2.authUri is present', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        exchangedAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {authUri: 'https://auth.com'},
        },
      };
      const handler = new AuthHandler(authConfig);

      const request = handler.generateAuthRequest();

      expect(request).toEqual(authConfig);
    });

    it('throws if rawAuthCredential is missing for oauth2', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
      };
      const handler = new AuthHandler(authConfig);

      expect(() => handler.generateAuthRequest()).toThrow(
        'Auth Scheme oauth2 requires authCredential.',
      );
    });

    it('throws if rawAuthCredential.oauth2 is missing', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'testToken',
        },
      };
      const handler = new AuthHandler(authConfig);

      expect(() => handler.generateAuthRequest()).toThrow(
        'Auth Scheme oauth2 requires oauth2 in authCredential.',
      );
    });

    it('returns updated config if rawAuthCredential.oauth2.authUri is present', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {authUri: 'https://auth.com'},
        },
      };
      const handler = new AuthHandler(authConfig);

      const request = handler.generateAuthRequest();

      expect(request.exchangedAuthCredential).toEqual(
        authConfig.rawAuthCredential,
      );
    });

    it('throws if clientId or clientSecret are missing', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id'},
        },
      };
      const handler = new AuthHandler(authConfig);

      expect(() => handler.generateAuthRequest()).toThrow(
        'Auth Scheme oauth2 requires both clientId and clientSecret in authCredential.oauth2.',
      );
    });

    it('returns config with exchangedAuthCredential set to generated auth URI', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id', clientSecret: 'secret'},
        },
      };
      const handler = new AuthHandler(authConfig);

      const request = handler.generateAuthRequest();

      expect(request.exchangedAuthCredential).toBeDefined();
      expect(request.exchangedAuthCredential?.oauth2?.authUri).toContain(
        'https://auth.com',
      );
    });
  });

  // The request travels to the client in an adk_request_credential call and is
  // kept in session history, so none of the agent's own secrets may ride along.
  describe('generateAuthRequest redaction', () => {
    /** Builds a non-interactive config around `credential`. */
    function requestFor(credential: AuthCredential): AuthConfig {
      return new AuthHandler({
        credentialKey: 'testKey',
        authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
        rawAuthCredential: credential,
        exchangedAuthCredential: credential,
      }).generateAuthRequest();
    }

    it('redacts the OAuth2 client secret and keeps the client id', () => {
      const request = new AuthHandler(
        authConfigWithOAuth2({}),
      ).generateAuthRequest();

      expect(request.rawAuthCredential?.oauth2?.clientSecret).toBeUndefined();
      expect(
        request.exchangedAuthCredential?.oauth2?.clientSecret,
      ).toBeUndefined();
      expect(request.rawAuthCredential?.oauth2?.clientId).toBe('id');
    });

    it('redacts an api key', () => {
      const request = requestFor({
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'configured-api-key',
      });

      expect(request.rawAuthCredential?.apiKey).toBeUndefined();
      expect(request.exchangedAuthCredential?.apiKey).toBeUndefined();
    });

    it('redacts an HTTP basic password and keeps the username', () => {
      const request = requestFor({
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'basic',
          credentials: {username: 'the-user', password: 'the-password'},
        },
      });

      expect(
        request.rawAuthCredential?.http?.credentials.password,
      ).toBeUndefined();
      expect(request.rawAuthCredential?.http?.credentials.username).toBe(
        'the-user',
      );
    });

    it('redacts an HTTP bearer token', () => {
      const request = requestFor({
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {token: 'the-bearer-token'},
        },
      });

      expect(
        request.rawAuthCredential?.http?.credentials.token,
      ).toBeUndefined();
      expect(
        request.exchangedAuthCredential?.http?.credentials.token,
      ).toBeUndefined();
      // The scheme itself is not a secret and the client is told it.
      expect(request.rawAuthCredential?.http?.scheme).toBe('bearer');
    });

    it('redacts additional HTTP headers, which can carry a secret of their own', () => {
      const request = requestFor({
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {token: 'the-bearer-token'},
          additionalHeaders: {'X-Api-Secret': 'header-secret'},
        },
      });

      expect(
        request.rawAuthCredential?.http?.additionalHeaders,
      ).toBeUndefined();
      expect(
        request.exchangedAuthCredential?.http?.additionalHeaders,
      ).toBeUndefined();
    });

    it('redacts a service account private key and keeps the rest', () => {
      const request = requestFor({
        authType: AuthCredentialTypes.SERVICE_ACCOUNT,
        serviceAccount: {
          serviceAccountCredential: {
            type: 'service_account',
            projectId: 'the-project',
            privateKeyId: 'the-key-id',
            privateKey: '-----BEGIN PRIVATE KEY-----secret',
            clientEmail: 'sa@the-project.iam.gserviceaccount.com',
            clientId: 'the-client-id',
            authUri: 'https://accounts.google.com/o/oauth2/auth',
            tokenUri: 'https://oauth2.googleapis.com/token',
            authProviderX509CertUrl:
              'https://www.googleapis.com/oauth2/v1/certs',
            clientX509CertUrl:
              'https://www.googleapis.com/robot/v1/metadata/x509/sa',
            universeDomain: 'googleapis.com',
          },
        },
      });

      const credential =
        request.rawAuthCredential?.serviceAccount?.serviceAccountCredential;
      expect(credential?.privateKey).toBe('');
      expect(credential?.clientEmail).toBe(
        'sa@the-project.iam.gserviceaccount.com',
      );
    });

    it('leaves the credentials the handler holds untouched', () => {
      const authConfig = authConfigWithOAuth2({});

      new AuthHandler(authConfig).generateAuthRequest();

      expect(authConfig.rawAuthCredential?.oauth2?.clientSecret).toBe('secret');
    });
  });

  describe('generateAuthUri', () => {
    it('generates auth URI for oauth2 scheme with flows', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            authorizationCode: {
              authorizationUrl: 'https://auth.com',
              tokenUrl: 'https://token.com',
              scopes: {scope1: 'desc'},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {
            clientId: 'id',
            clientSecret: 'secret',
            redirectUri: 'https://redirect.com',
          },
        },
      };
      const handler = new AuthHandler(authConfig);

      const uri = handler.generateAuthUri();

      expect(uri).toBeDefined();
      expect(uri?.oauth2?.authUri).toContain('https://auth.com');
      expect(uri?.oauth2?.authUri).toContain('client_id=id');
      expect(uri?.oauth2?.authUri).toContain(
        'redirect_uri=https%3A%2F%2Fredirect.com',
      );
      expect(uri?.oauth2?.authUri).toContain('scope=scope1');
      expect(uri?.oauth2?.authUri).not.toContain('secret');
      expect(uri?.oauth2?.state).toBeDefined();
    });

    it('throws if authorization endpoint is missing', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: '',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id'},
        },
      };
      const handler = new AuthHandler(authConfig);

      expect(() => handler.generateAuthUri()).toThrow(
        'Authorization endpoint not configured in auth scheme.',
      );
    });

    it('generates auth URI for scheme with authorizationEndpoint (OpenIdConnect)', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'openIdConnect',
          authorizationEndpoint: 'https://oidc-auth.com',
          scopes: ['openid'],
          tokenEndpoint: '',
          openIdConnectUrl: 'https://oidc-auth.com',
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id', redirectUri: 'https://redirect.com'},
        },
      };
      const handler = new AuthHandler(authConfig);

      const uri = handler.generateAuthUri();

      expect(uri).toBeDefined();
      expect(uri?.oauth2?.authUri).toContain('https://oidc-auth.com');
    });

    it('returns original credential if rawAuthCredential or oauth2 is missing', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {type: 'oauth2', flows: {}},
      };
      const handler = new AuthHandler(authConfig);

      const uri = handler.generateAuthUri();

      expect(uri).toBeUndefined();
    });

    it('uses tokenUrl as fallback for authorizationEndpoint if authorizationUrl is missing', () => {
      const authConfig: AuthConfig = {
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: 'https://token.com',
              scopes: {},
            },
          },
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id'},
        },
      };
      const handler = new AuthHandler(authConfig);

      const uri = handler.generateAuthUri();

      expect(uri).toBeDefined();
      expect(uri?.oauth2?.authUri).toContain('https://token.com');
    });

    it('emits the S256 code challenge and its method when PKCE is requested', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'S256'}),
      );

      const params = authUriParams(handler.generateAuthUri());

      expect(params.get('code_challenge_method')).toBe('S256');
      expect(params.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    it('emits a code challenge that is the SHA-256 of the returned verifier', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'S256'}),
      );

      const uri = handler.generateAuthUri();
      const verifier = uri?.oauth2?.codeVerifier;
      if (!verifier) {
        expect.fail('expected the generated credential to carry a verifier');
      }

      expect(authUriParams(uri).get('code_challenge')).toBe(
        createHash('sha256').update(verifier).digest('base64url'),
      );
    });

    it('generates a 48-character verifier when the credential supplies none', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'S256'}),
      );

      const uri = handler.generateAuthUri();

      expect(uri?.oauth2?.codeVerifier).toHaveLength(48);
      expect(uri?.oauth2?.codeVerifier).toMatch(/^[A-Za-z0-9\-._~]+$/);
    });

    it('does not repeat a generated verifier across calls', () => {
      const first = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'S256'}),
      ).generateAuthUri();
      const second = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'S256'}),
      ).generateAuthUri();

      expect(first?.oauth2?.codeVerifier).not.toBe(
        second?.oauth2?.codeVerifier,
      );
    });

    it('reuses a supplied codeVerifier instead of generating one', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({
          codeChallengeMethod: 'S256',
          codeVerifier: 'supplied-verifier',
        }),
      );

      const uri = handler.generateAuthUri();

      expect(uri?.oauth2?.codeVerifier).toBe('supplied-verifier');
      expect(authUriParams(uri).get('code_challenge')).toBe(
        createHash('sha256').update('supplied-verifier').digest('base64url'),
      );
    });

    it('throws for a code challenge method other than S256', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({codeChallengeMethod: 'plain'}),
      );

      expect(() => handler.generateAuthUri()).toThrow(
        /Unsupported codeChallengeMethod: plain/,
      );
    });

    it('throws for an unsupported method even when the endpoint is missing', () => {
      const handler = new AuthHandler({
        credentialKey: 'testKey',
        authScheme: {
          type: 'oauth2',
          flows: {clientCredentials: {tokenUrl: '', scopes: {}}},
        },
        rawAuthCredential: {
          authType: AuthCredentialTypes.OAUTH2,
          oauth2: {clientId: 'id', codeChallengeMethod: 'plain'},
        },
      });

      expect(() => handler.generateAuthUri()).toThrow(
        /Unsupported codeChallengeMethod: plain/,
      );
    });

    it('omits the PKCE params when no method is requested', () => {
      const handler = new AuthHandler(authConfigWithOAuth2({}));

      const params = authUriParams(handler.generateAuthUri());

      expect(params.get('code_challenge')).toBeNull();
      expect(params.get('code_challenge_method')).toBeNull();
    });

    it('omits the PKCE params for a verifier without a method', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({codeVerifier: 'supplied-verifier'}),
      );

      const uri = handler.generateAuthUri();
      const params = authUriParams(uri);

      expect(params.get('code_challenge')).toBeNull();
      expect(params.get('code_challenge_method')).toBeNull();
      expect(uri?.oauth2?.codeVerifier).toBe('supplied-verifier');
    });

    it('forwards the audience when the credential sets one', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({audience: 'https://api.example.com'}),
      );

      const params = authUriParams(handler.generateAuthUri());

      expect(params.get('audience')).toBe('https://api.example.com');
    });

    it('omits the audience when the credential sets none', () => {
      const handler = new AuthHandler(authConfigWithOAuth2({}));

      expect(
        authUriParams(handler.generateAuthUri()).get('audience'),
      ).toBeNull();
    });

    it('defaults prompt to consent when omitted or empty', () => {
      const omittedParams = authUriParams(
        new AuthHandler(authConfigWithOAuth2({})).generateAuthUri(),
      );
      const emptyParams = authUriParams(
        new AuthHandler(authConfigWithOAuth2({prompt: ''})).generateAuthUri(),
      );

      expect(omittedParams.get('prompt')).toBe('consent');
      expect(emptyParams.get('prompt')).toBe('consent');
    });

    it('forwards custom prompt alongside audience when set', () => {
      const handler = new AuthHandler(
        authConfigWithOAuth2({
          audience: 'https://api.example.com',
          prompt: 'none',
        }),
      );

      const params = authUriParams(handler.generateAuthUri());

      expect(params.get('audience')).toBe('https://api.example.com');
      expect(params.get('prompt')).toBe('none');
    });

    it('forwards the nonce when the credential sets one', () => {
      const handler = new AuthHandler(authConfigWithOAuth2({nonce: 'n-0S6'}));

      const params = authUriParams(handler.generateAuthUri());

      expect(params.get('nonce')).toBe('n-0S6');
    });

    it('omits the nonce when the credential sets none', () => {
      const handler = new AuthHandler(authConfigWithOAuth2({}));

      expect(authUriParams(handler.generateAuthUri()).get('nonce')).toBeNull();
    });

    it('does not write the generated verifier back onto the raw credential', () => {
      const authConfig = authConfigWithOAuth2({codeChallengeMethod: 'S256'});
      const handler = new AuthHandler(authConfig);

      const uri = handler.generateAuthUri();

      expect(uri?.oauth2?.codeVerifier).toBeDefined();
      expect(
        authConfig.rawAuthCredential?.oauth2?.codeVerifier,
      ).toBeUndefined();
      expect(authConfig.rawAuthCredential?.oauth2?.authUri).toBeUndefined();
    });
  });
});

/** Reads the oauth2 block of a request's exchanged credential. */
function exchangedOAuth2(request: AuthConfig): OAuth2Auth {
  const oauth2 = request.exchangedAuthCredential?.oauth2;
  if (!oauth2) {
    expect.fail('expected the request to carry an exchanged oauth2 credential');
  }

  return oauth2;
}

describe('AuthHandler authConfig property', () => {
  it('reads back the config passed to the constructor', () => {
    const authConfig = authConfigWithOAuth2({});
    const handler = new AuthHandler(authConfig);

    expect(handler.authConfig).toBe(authConfig);
  });

  it('uses a config assigned after construction', () => {
    const handler = new AuthHandler(authConfigWithOAuth2({}));
    const replacement: AuthConfig = {
      credentialKey: 'replacementKey',
      authScheme: {type: 'apiKey', name: 'X-API-Key', in: 'header'},
    };

    handler.authConfig = replacement;

    expect(handler.authConfig).toBe(replacement);
    expect(handler.generateAuthRequest()).toEqual(replacement);
  });
});

describe('AuthHandler generateAuthRequest copies', () => {
  it('returns a copy of a config whose scheme is not interactive', () => {
    const authConfig: AuthConfig = {
      credentialKey: 'testKey',
      authScheme: {type: 'apiKey', name: 'testKey', in: 'header'},
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'testToken',
      },
    };
    const handler = new AuthHandler(authConfig);

    const request = handler.generateAuthRequest();

    expect(request).not.toBe(authConfig);
    // Equal but for the redacted api key, which is the agent's own secret.
    expect(request).toEqual({
      ...authConfig,
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: undefined,
      },
    });
    expect(request.exchangedAuthCredential).not.toBe(
      authConfig.exchangedAuthCredential,
    );
  });

  it('returns a copy of a config whose exchanged credential has an auth URI', () => {
    const authConfig: AuthConfig = {
      ...authConfigWithOAuth2({}),
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {authUri: 'https://auth.com/existing'},
      },
    };
    const handler = new AuthHandler(authConfig);

    const request = handler.generateAuthRequest();

    expect(request).not.toBe(authConfig);
    expect(request).toEqual({
      ...authConfig,
      rawAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        apiKey: undefined,
        oauth2: {
          clientId: 'id',
          clientSecret: undefined,
          redirectUri: 'https://redirect.com',
        },
      },
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        apiKey: undefined,
        oauth2: {authUri: 'https://auth.com/existing'},
      },
    });

    exchangedOAuth2(request).authResponseUri = 'https://redirect.com/?code=abc';
    expect(
      authConfig.exchangedAuthCredential?.oauth2?.authResponseUri,
    ).toBeUndefined();
  });

  it('returns a redacted copy of the raw credential when it already has an auth URI', () => {
    const authConfig = authConfigWithOAuth2({
      authUri: 'https://auth.com/prebuilt',
    });
    const handler = new AuthHandler(authConfig);

    const request = handler.generateAuthRequest();

    expect(request.exchangedAuthCredential).not.toBe(
      authConfig.rawAuthCredential,
    );
    expect(request.exchangedAuthCredential).toEqual({
      ...authConfig.rawAuthCredential,
      apiKey: undefined,
      oauth2: {
        ...authConfig.rawAuthCredential?.oauth2,
        clientSecret: undefined,
      },
    });
    expect(request.credentialKey).toBe('testKey');
  });

  it('leaves the raw credential unchanged when the request is filled in', () => {
    const authConfig = authConfigWithOAuth2({
      authUri: 'https://auth.com/prebuilt',
    });
    const handler = new AuthHandler(authConfig);

    const request = handler.generateAuthRequest();
    exchangedOAuth2(request).authResponseUri = 'https://redirect.com/?code=abc';

    expect(
      authConfig.rawAuthCredential?.oauth2?.authResponseUri,
    ).toBeUndefined();
  });
});

describe('AuthHandler generateAuthUri optional parameters', () => {
  it('omits redirect_uri when the credential has no redirectUri', () => {
    const authConfig = authConfigWithOAuth2({redirectUri: undefined});
    const handler = new AuthHandler(authConfig);

    const params = authUriParams(handler.generateAuthUri());

    expect(params.has('redirect_uri')).toBe(false);
    expect(params.get('client_id')).toBe('id');
    expect(params.get('scope')).toBe('scope1');
  });

  it('omits scope when the scheme lists no scopes', () => {
    const authConfig: AuthConfig = {
      ...authConfigWithOAuth2({}),
      authScheme: {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://auth.com',
            tokenUrl: 'https://token.com',
            scopes: {},
          },
        },
      },
    };
    const handler = new AuthHandler(authConfig);

    const params = authUriParams(handler.generateAuthUri());

    expect(params.has('scope')).toBe(false);
    expect(params.get('redirect_uri')).toBe('https://redirect.com');
  });
});

describe('AuthHandler exchangeAuthToken', () => {
  it('exchanges the credential in exchangedAuthCredential and returns the resulting credential', async () => {
    const authConfig: AuthConfig = {
      ...authConfigWithOAuth2({}),
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {authCode: 'auth-code-1'},
      },
    };
    const handler = new AuthHandler(authConfig);

    const exchanged = await handler.exchangeAuthToken();

    expect(exchanged).toEqual({
      authType: 'oauth2',
      oauth2: {accessToken: 'mockAccessToken'},
    });
  });

  it('returns undefined when exchangedAuthCredential is not set', async () => {
    const handler = new AuthHandler(authConfigWithOAuth2({}));

    const exchanged = await handler.exchangeAuthToken();

    expect(exchanged).toBeUndefined();
  });
});
