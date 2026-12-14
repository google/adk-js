/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AuthConfig,
  AuthCredential,
  AuthHandler,
  State,
  tempInternalStateKey,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {bindCredentialResponse} from '../../src/auth/credential_response_binding.js';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{address: '93.184.216.34', family: 4}],
}));

/**
 * The full authorization-code round trip, from the request the agent raises to
 * the token the tool ends up with.
 *
 * Redacting the request event removes the client secret from everything the
 * client can see, which is the point, but the token endpoint still has to be
 * given one. These tests drive the real path end to end so that a redaction
 * that also breaks the login fails here rather than in someone's browser.
 */

const TOKEN_URL = 'https://oauth.example.com/token';
const CLIENT_ID = 'the-client-id';
const CLIENT_SECRET = 'the-client-secret';
const STATE_KEY = tempInternalStateKey('auth_test_key');

type StoredOAuth2 =
  | {
      oauth2?: {
        accessToken?: string;
        authResponseUri?: string;
        clientSecret?: string;
      };
    }
  | undefined;

/** The config as the tool holds it, secret included. */
function toolAuthConfig(): AuthConfig {
  return {
    credentialKey: 'test_key',
    authScheme: {
      type: 'oauth2',
      flows: {
        authorizationCode: {
          authorizationUrl: 'https://oauth.example.com/auth',
          tokenUrl: TOKEN_URL,
          scopes: {profile: 'profile scope'},
        },
      },
    },
    rawAuthCredential: {
      authType: 'oauth2',
      oauth2: {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUri: 'https://app.example.com/callback',
      },
    },
  } as AuthConfig;
}

/**
 * The response the client sends back, reconciled against the request it
 * answers exactly as `AuthPreprocessor` does.
 */
function callbackResponseFor(request: AuthConfig): AuthConfig {
  const response = bindCredentialResponse(request, {
    exchangedAuthCredential: {
      oauth2: {
        authResponseUri: `https://app.example.com/callback?code=the-code&state=${request.exchangedAuthCredential?.oauth2?.state}`,
      },
    },
  });
  expect(response).toBeDefined();

  return response!;
}

describe('oauth2 authorization-code round trip', () => {
  let tokenRequests: URLSearchParams[];

  beforeEach(() => {
    tokenRequests = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: {body?: unknown}) => {
        const params = new URLSearchParams(String(init?.body ?? ''));
        tokenRequests.push(params);
        // A confidential client that does not authenticate its token request
        // is rejected, so model that rather than assuming success. A client
        // that sends no secret at all is a public client, authenticating with
        // the PKCE verifier instead.
        const secret = params.get('client_secret');
        if (secret !== null && secret !== CLIENT_SECRET) {
          return new Response(JSON.stringify({error: 'invalid_client'}), {
            status: 401,
            headers: {'content-type': 'application/json'},
          });
        }
        if (secret === null && !params.get('code_verifier')) {
          return new Response(JSON.stringify({error: 'invalid_client'}), {
            status: 401,
            headers: {'content-type': 'application/json'},
          });
        }
        return new Response(
          JSON.stringify({access_token: 'the-access-token', expires_in: 3600}),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('keeps the client secret out of the request the client receives', () => {
    const request = new AuthHandler(toolAuthConfig()).generateAuthRequest();

    expect(
      request.exchangedAuthCredential?.oauth2?.clientSecret,
    ).toBeUndefined();
    expect(request.rawAuthCredential?.oauth2?.clientSecret).toBeUndefined();
    // The client still gets what it needs to run the flow.
    expect(request.exchangedAuthCredential?.oauth2?.authUri).toContain(
      `client_id=${CLIENT_ID}`,
    );
  });

  it('exchanges the code for a token using the configured client secret', async () => {
    // Step 1: the agent raises the request. This is what reaches the client.
    const request = new AuthHandler(toolAuthConfig()).generateAuthRequest();

    // Step 2: the client answers with the redirect it landed on.
    const response = callbackResponseFor(request);

    const state = new State({});
    // The tool's own config is the authority for the client identity, so the
    // handler is given it the same way the tool holds it. This is the workflow
    // and direct-call path, where the configured credential is still at hand.
    await new AuthHandler({
      ...response,
      rawAuthCredential: toolAuthConfig().rawAuthCredential,
    }).parseAndStoreAuthResponse(state);

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].get('client_id')).toBe(CLIENT_ID);
    expect(tokenRequests[0].get('client_secret')).toBe(CLIENT_SECRET);
    expect(tokenRequests[0].get('code')).toBe('the-code');

    const stored = state.get(STATE_KEY) as StoredOAuth2;
    expect(stored?.oauth2?.accessToken).toBe('the-access-token');
    // The stored copy lives in session state, so it keeps no secret either.
    expect(stored?.oauth2?.clientSecret).toBeUndefined();
  });

  it('defers the exchange when the config it was handed carries no secret', async () => {
    // The LlmAgent path: the config comes back off the request event, so it has
    // been redacted and there is no secret to authenticate a token request
    // with. Attempting the exchange anyway is what broke the login.
    const request = new AuthHandler(toolAuthConfig()).generateAuthRequest();
    const response = callbackResponseFor(request);

    const state = new State({});
    await new AuthHandler(response).parseAndStoreAuthResponse(state);

    // No token request went out, and nothing threw.
    expect(tokenRequests).toHaveLength(0);

    // The authorization code is kept, so the tool can finish the exchange with
    // the credential it holds.
    const stored = state.get(STATE_KEY) as StoredOAuth2;
    expect(stored?.oauth2?.authResponseUri).toContain('code=the-code');
    expect(stored?.oauth2?.clientSecret).toBeUndefined();
  });

  it('completes the deferred exchange when the tool reads the response back', async () => {
    const request = new AuthHandler(toolAuthConfig()).generateAuthRequest();
    const response = callbackResponseFor(request);

    const state = new State({});
    await new AuthHandler(response).parseAndStoreAuthResponse(state);
    expect(tokenRequests).toHaveLength(0);

    // The tool reads the response back through its own config, which is where
    // the client secret comes from.
    const credential = await new AuthHandler(
      toolAuthConfig(),
    ).getAuthResponseAsync(state);

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].get('client_secret')).toBe(CLIENT_SECRET);
    expect(credential?.oauth2?.accessToken).toBe('the-access-token');

    // The code was spent once: a second read returns the stored token without
    // another token request, and what is stored keeps no secret.
    const stored = state.get(STATE_KEY) as StoredOAuth2;
    expect(stored?.oauth2?.accessToken).toBe('the-access-token');
    expect(stored?.oauth2?.clientSecret).toBeUndefined();

    const again = await new AuthHandler(toolAuthConfig()).getAuthResponseAsync(
      state,
    );
    expect(tokenRequests).toHaveLength(1);
    expect(again?.oauth2?.accessToken).toBe('the-access-token');
  });

  it('reports a failed exchange as a credential with no token rather than throwing', async () => {
    const request = new AuthHandler(toolAuthConfig()).generateAuthRequest();
    const response = callbackResponseFor(request);

    const state = new State({});
    await new AuthHandler(response).parseAndStoreAuthResponse(state);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('transient token endpoint failure');
      }),
    );

    // By the time a tool runs, the credential request it answers is already
    // marked consumed, so throwing here would strand the sign-in instead of
    // letting the tool ask for a fresh one.
    const credential = await new AuthHandler(
      toolAuthConfig(),
    ).getAuthResponseAsync(state);

    expect(credential?.oauth2?.accessToken).toBeUndefined();
    // The stored response is left alone, so nothing was spent.
    const stored = state.get(STATE_KEY) as StoredOAuth2;
    expect(stored?.oauth2?.authResponseUri).toContain('code=the-code');
  });

  it('exchanges for a public client that has no secret to send', async () => {
    const publicConfig: AuthConfig = {
      ...toolAuthConfig(),
      rawAuthCredential: {
        authType: 'oauth2',
        oauth2: {
          clientId: CLIENT_ID,
          redirectUri: 'https://app.example.com/callback',
          codeChallengeMethod: 'S256',
        },
      } as AuthCredential,
    };

    // A public client cannot be asked for a secret it does not have, so the
    // sign-in response is stored and read back with the same config.
    const state = new State({});
    const requested = new AuthHandler(publicConfig).generateAuthUri();
    const response = callbackResponseFor({
      ...publicConfig,
      exchangedAuthCredential: requested,
    });
    await new AuthHandler({
      ...response,
      rawAuthCredential: publicConfig.rawAuthCredential,
    }).parseAndStoreAuthResponse(state);

    const credential = await new AuthHandler(publicConfig).getAuthResponseAsync(
      state,
    );

    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].get('client_id')).toBe(CLIENT_ID);
    // No empty client_secret, which an authorization server reads as a
    // confidential client failing to authenticate.
    expect(tokenRequests[0].has('client_secret')).toBe(false);
    expect(tokenRequests[0].get('code_verifier')).toBeTruthy();
    expect(credential?.oauth2?.accessToken).toBe('the-access-token');
  });
});
