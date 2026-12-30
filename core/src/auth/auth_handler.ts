/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {cloneDeep} from 'lodash-es';

import {tempInternalStateKey} from '../sessions/internal_state.js';
import {State} from '../sessions/state.js';
import {randomUUID} from '../utils/env_aware_utils.js';
import {formatError} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';

import {AuthCredential} from './auth_credential.js';
import {AuthConfig} from './auth_tool.js';
import {authResponseLockKey, runSerialized} from './credential_lock.js';
import {
  authConfigWithoutSecrets,
  credentialWithoutClientSecret,
  withConfiguredClient,
} from './credential_redaction.js';
import {OAuth2CredentialExchanger} from './oauth2/oauth2_credential_exchanger.js';
import {
  createS256CodeChallenge,
  generateCodeVerifier,
} from './oauth2/oauth2_utils.js';

/** The only PKCE code challenge method this handler supports. */
const S256_CODE_CHALLENGE_METHOD = 'S256';

function authResponseStateKey(credentialKey: string): string {
  return tempInternalStateKey(`auth_${credentialKey}`);
}

/**
 * A handler that handles the auth flow in Agent Development Kit to help
 * orchestrates the credential request and response flow (e.g. OAuth flow)
 * This class should only be used by Agent Development Kit.
 */
export class AuthHandler {
  /**
   * @param authConfig The auth config this handler reads. It stays readable
   *     and replaceable after construction; each method reads the current
   *     value.
   */
  constructor(public authConfig: AuthConfig) {}

  /**
   * Returns the stored auth response with the configured OAuth2 client
   * restored onto it.
   *
   * The response may still hold an unredeemed authorization code. Use
   * {@link getAuthResponseAsync} to have it exchanged.
   */
  getAuthResponse(state: State): AuthCredential | undefined {
    const stored = state.get<AuthCredential>(
      authResponseStateKey(this.authConfig.credentialKey),
    );
    return (
      stored && withConfiguredClient(stored, this.authConfig.rawAuthCredential)
    );
  }

  /**
   * Returns the stored auth response, exchanging it for tokens if needed.
   *
   * The tokens replace the stored response, so its single-use authorization
   * code is spent once. Calls with the same credential key and `lockScope` run
   * one at a time, so parallel tool calls do not both redeem it.
   *
   * @param state The session state holding the auth response.
   * @param lockScope Identifies the session that owns the response, so that
   *     exchanges in different sessions do not wait on each other.
   * @return The credential, or `undefined` if there is no response or its
   *     exchange failed. A failed exchange is logged rather than thrown so the
   *     caller can request the credential again.
   */
  async getAuthResponseAsync(
    state: State,
    lockScope: readonly string[] = [],
  ): Promise<AuthCredential | undefined> {
    const {credentialKey} = this.authConfig;
    const lockKey = authResponseLockKey(credentialKey, lockScope);

    return runSerialized(lockKey, async () => {
      const credential = this.getAuthResponse(state);
      if (!credential || !this.isExchangeable(credential)) {
        return credential;
      }

      try {
        const exchanged = await this.exchange(credential);
        state.set(
          authResponseStateKey(credentialKey),
          credentialWithoutClientSecret(exchanged),
        );
        return exchanged;
      } catch (e: unknown) {
        logger.error(`Failed to exchange auth response: ${formatError(e)}`);
        return undefined;
      }
    });
  }

  /**
   * Exchanges the authorization response in {@link authConfig} for tokens,
   * authenticating as the configured OAuth2 client.
   *
   * @return The exchanged credential, or `undefined` if no exchanged credential
   *     is present.
   */
  async exchangeAuthToken(): Promise<AuthCredential | undefined> {
    const {exchangedAuthCredential, rawAuthCredential} = this.authConfig;
    return (
      exchangedAuthCredential &&
      this.exchange(
        withConfiguredClient(exchangedAuthCredential, rawAuthCredential),
      )
    );
  }

  private async exchange(credential: AuthCredential): Promise<AuthCredential> {
    const result = await new OAuth2CredentialExchanger().exchange({
      authCredential: credential,
      authScheme: this.authConfig.authScheme,
    });
    return result.credential;
  }

  /**
   * Stores the auth response in the session state, without its client secret.
   *
   * The response is exchanged for tokens first when the config has the client
   * secret that takes. A config read back off a redacted auth request has none,
   * so the response is stored as is and {@link getAuthResponseAsync} completes
   * the exchange with the caller's config.
   *
   * @param state The session state to store the credential in.
   * @throws Error: If the auth config has no credentialKey.
   */
  async parseAndStoreAuthResponse(state: State): Promise<void> {
    if (!this.authConfig.credentialKey) {
      throw new Error('credentialKey is empty.');
    }

    const credentialKey = authResponseStateKey(this.authConfig.credentialKey);

    const {authScheme, exchangedAuthCredential, rawAuthCredential} =
      this.authConfig;
    if (!['oauth2', 'openIdConnect'].includes(authScheme.type)) {
      state.set(credentialKey, exchangedAuthCredential);

      return;
    }

    if (exchangedAuthCredential) {
      const response = withConfiguredClient(
        exchangedAuthCredential,
        rawAuthCredential,
      );
      const credential = this.isExchangeable(response)
        ? await this.exchange(response)
        : response;
      state.set(credentialKey, credentialWithoutClientSecret(credential));
    }
  }

  /** Whether `credential` still needs a token exchange, and can do one. */
  private isExchangeable({oauth2}: AuthCredential): boolean {
    return (
      ['oauth2', 'openIdConnect'].includes(this.authConfig.authScheme.type) &&
      Boolean(oauth2?.clientId && oauth2.clientSecret && !oauth2.accessToken)
    );
  }

  /**
   * Builds the auth request to send to the client.
   *
   * The result is always a deep copy, so a caller that fills in the response,
   * for example `exchangedAuthCredential.oauth2.authResponseUri`, leaves the
   * handler's credentials unchanged. It carries none of the secrets the agent
   * configured, because it is sent to the client and kept in session history.
   *
   * @return The auth config to request from the client.
   * @throws Error: If an OAuth2 or OpenID Connect scheme has no raw
   *     credential, no `oauth2` on it, or no client ID and secret.
   */
  generateAuthRequest(): AuthConfig {
    return authConfigWithoutSecrets(this.buildAuthRequest());
  }

  private buildAuthRequest(): AuthConfig {
    const authSchemeType = this.authConfig.authScheme.type;

    if (!['oauth2', 'openIdConnect'].includes(authSchemeType)) {
      return this.authConfig;
    }

    if (this.authConfig.exchangedAuthCredential?.oauth2?.authUri) {
      return this.authConfig;
    }

    if (!this.authConfig.rawAuthCredential) {
      throw new Error(`Auth Scheme ${authSchemeType} requires authCredential.`);
    }

    if (!this.authConfig.rawAuthCredential.oauth2) {
      throw new Error(
        `Auth Scheme ${authSchemeType} requires oauth2 in authCredential.`,
      );
    }

    if (this.authConfig.rawAuthCredential.oauth2.authUri) {
      return {
        credentialKey: this.authConfig.credentialKey,
        authScheme: this.authConfig.authScheme,
        rawAuthCredential: this.authConfig.rawAuthCredential,
        exchangedAuthCredential: cloneDeep(this.authConfig.rawAuthCredential),
      };
    }

    if (
      !this.authConfig.rawAuthCredential.oauth2.clientId ||
      !this.authConfig.rawAuthCredential.oauth2.clientSecret
    ) {
      throw new Error(
        `Auth Scheme ${authSchemeType} requires both clientId and clientSecret in authCredential.oauth2.`,
      );
    }

    return {
      credentialKey: this.authConfig.credentialKey,
      authScheme: this.authConfig.authScheme,
      rawAuthCredential: this.authConfig.rawAuthCredential,
      exchangedAuthCredential: this.generateAuthUri(),
    };
  }

  /**
   * Generates an response containing the auth uri for user to sign in.
   *
   * When the credential requests PKCE, the URI also carries the S256 code
   * challenge derived from the credential's code verifier, and the returned
   * credential carries the verifier the later token exchange must send.
   *
   * The URI leaves out `redirect_uri` when the credential has no
   * `redirectUri`, so the provider uses the redirect registered for the
   * client, leaves out `scope` when the scheme lists no scopes, and sets
   * `prompt` to `oauth2.prompt` or `'consent'` when omitted or empty.
   *
   * @return An AuthCredential object containing the auth URI and state.
   * @throws Error: If the authorization endpoint is not configured in the
   *     auth scheme, or the credential requests a code challenge method other
   *     than 'S256'.
   */
  generateAuthUri(): AuthCredential | undefined {
    const authScheme = this.authConfig.authScheme;
    const authCredential = this.authConfig.rawAuthCredential;

    if (!authCredential || !authCredential.oauth2) {
      return authCredential;
    }

    const oauth2 = authCredential.oauth2;
    const codeChallengeMethod = oauth2.codeChallengeMethod;
    if (
      codeChallengeMethod &&
      codeChallengeMethod !== S256_CODE_CHALLENGE_METHOD
    ) {
      throw new Error(
        `Unsupported codeChallengeMethod: ${codeChallengeMethod}. Only '${S256_CODE_CHALLENGE_METHOD}' is supported.`,
      );
    }

    let authorizationEndpoint = '';
    let scopes: string[] = [];

    if ('authorizationEndpoint' in authScheme) {
      authorizationEndpoint = authScheme.authorizationEndpoint;
      scopes = authScheme.scopes || [];
    } else if (authScheme.type === 'oauth2' && authScheme.flows) {
      const flows = authScheme.flows;
      const flow =
        flows.implicit ||
        flows.authorizationCode ||
        flows.clientCredentials ||
        flows.password;

      if (flow) {
        if ('authorizationUrl' in flow && flow.authorizationUrl) {
          authorizationEndpoint = flow.authorizationUrl;
        } else if ('tokenUrl' in flow && flow.tokenUrl) {
          authorizationEndpoint = flow.tokenUrl;
        }

        if (flow.scopes) {
          scopes = Object.keys(flow.scopes);
        }
      }
    }

    if (!authorizationEndpoint) {
      throw new Error('Authorization endpoint not configured in auth scheme.');
    }

    const state = randomUUID();
    const url = new URL(authorizationEndpoint);
    url.searchParams.set('client_id', oauth2.clientId || '');
    if (oauth2.redirectUri) {
      url.searchParams.set('redirect_uri', oauth2.redirectUri);
    }
    url.searchParams.set('response_type', 'code');
    if (scopes.length > 0) {
      url.searchParams.set('scope', scopes.join(' '));
    }
    url.searchParams.set('state', state);
    url.searchParams.set('access_type', 'offline');
    url.searchParams.set('prompt', oauth2.prompt || 'consent');

    if (oauth2.audience) {
      url.searchParams.set('audience', oauth2.audience);
    }
    if (oauth2.nonce) {
      url.searchParams.set('nonce', oauth2.nonce);
    }

    // A verifier without a requested method stays off the URI: the provider
    // has no challenge to bind it to, so advertising one would be a lie.
    let codeVerifier = oauth2.codeVerifier;
    if (codeChallengeMethod) {
      codeVerifier ??= generateCodeVerifier();
      url.searchParams.set(
        'code_challenge',
        createS256CodeChallenge(codeVerifier),
      );
      url.searchParams.set('code_challenge_method', codeChallengeMethod);
    }

    const exchangedAuthCredential: AuthCredential = {
      ...authCredential,
      oauth2: {
        ...oauth2,
        authUri: url.toString(),
        state,
        codeVerifier,
      },
    };

    return exchangedAuthCredential;
  }
}
