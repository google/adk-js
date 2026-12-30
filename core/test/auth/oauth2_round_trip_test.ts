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
  State,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {bindCredentialResponse} from '../../src/auth/credential_response_binding.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';

vi.mock('node:dns/promises', () => ({
  lookup: async () => [{address: '93.184.216.34', family: 4}],
}));

const STATE_KEY = tempInternalStateKey('auth_test_key');

/** The config as the tool holds it, secret included. */
const TOOL_AUTH_CONFIG: AuthConfig = {
  credentialKey: 'test_key',
  authScheme: {
    type: 'oauth2',
    flows: {
      authorizationCode: {
        authorizationUrl: 'https://oauth.example.com/auth',
        tokenUrl: 'https://oauth.example.com/token',
        scopes: {profile: 'profile scope'},
      },
    },
  },
  rawAuthCredential: {
    authType: AuthCredentialTypes.OAUTH2,
    oauth2: {
      clientId: 'the-client-id',
      clientSecret: 'the-client-secret',
      redirectUri: 'https://app.example.com/callback',
    },
  },
};

/**
 * Raises a request, answers it as a client would, and stores the answer the way
 * `AuthPreprocessor` does, from the redacted request alone.
 */
async function signIn(): Promise<State> {
  const request = new AuthHandler(TOOL_AUTH_CONFIG).generateAuthRequest();
  const issuedState = request.exchangedAuthCredential?.oauth2?.state;
  const response = bindCredentialResponse(request, {
    exchangedAuthCredential: {
      oauth2: {
        authResponseUri: `https://app.example.com/callback?code=the-code&state=${issuedState}`,
      },
    },
  });
  if (!response) {
    expect.fail('expected the callback to answer the request');
  }

  const state = new State();
  await new AuthHandler(response).parseAndStoreAuthResponse(state);
  return state;
}

describe('OAuth2 authorization-code round trip through a redacted request', () => {
  // Rejects a token request that does not authenticate as the configured
  // client, so a redaction that breaks the login fails here.
  const tokenEndpoint = vi.fn(async (_url: string, init: {body: string}) => {
    const secret = new URLSearchParams(init.body).get('client_secret');
    return secret === 'the-client-secret'
      ? new Response(JSON.stringify({access_token: 'the-access-token'}))
      : new Response(JSON.stringify({error: 'invalid_client'}), {status: 401});
  });

  beforeEach(() => {
    tokenEndpoint.mockClear();
    vi.stubGlobal('fetch', tokenEndpoint);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('redeems the code with the configured client when the tool reads it', async () => {
    const state = await signIn();
    expect(tokenEndpoint).not.toHaveBeenCalled();

    const handler = new AuthHandler(TOOL_AUTH_CONFIG);
    const credential = await handler.getAuthResponseAsync(state);

    expect(credential?.oauth2?.accessToken).toBe('the-access-token');
    const stored = state.get<AuthCredential>(STATE_KEY);
    expect(stored?.oauth2?.accessToken).toBe('the-access-token');
    expect(stored?.oauth2).not.toHaveProperty('clientSecret');
    expect(handler.getAuthResponse(state)?.oauth2?.accessToken).toBe(
      'the-access-token',
    );
  });

  it('spends the code once when parallel tool calls read it', async () => {
    const state = await signIn();

    const credentials = await Promise.all(
      Array.from({length: 3}, () =>
        new AuthHandler(TOOL_AUTH_CONFIG).getAuthResponseAsync(state),
      ),
    );

    expect(credentials.map((c) => c?.oauth2?.accessToken)).toEqual(
      Array(3).fill('the-access-token'),
    );
    expect(tokenEndpoint).toHaveBeenCalledOnce();
  });

  it('returns undefined when the exchange fails, and recovers', async () => {
    const state = await signIn();
    tokenEndpoint.mockRejectedValueOnce(new Error('transient failure'));
    const handler = new AuthHandler(TOOL_AUTH_CONFIG);

    expect(await handler.getAuthResponseAsync(state)).toBeUndefined();
    expect(
      (await handler.getAuthResponseAsync(state))?.oauth2?.accessToken,
    ).toBe('the-access-token');
  });
});
