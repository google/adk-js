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
 * Returns a copy of `credential` with the OAuth2 client secret removed.
 *
 * The client secret identifies the agent's own OAuth2 client rather than the
 * end user, so it must not travel to the client or reach a store the client can
 * read. Call sites that still need it for a token request re-attach it from the
 * tool's own configuration with {@link withConfiguredClient}, so dropping it
 * here costs nothing.
 *
 * Every other secret is left intact. For `apiKey`, `http` and `serviceAccount`
 * the secret is the credential itself, so stripping it would store a credential
 * that can no longer authenticate, and the next reader would send an
 * unauthenticated request. Use {@link credentialWithoutSecrets} for a payload
 * the client reads.
 */
export function credentialWithoutClientSecret(
  credential: AuthCredential | undefined,
): AuthCredential | undefined {
  if (!credential) {
    return credential;
  }
  const redacted = structuredClone(credential);
  if (redacted.oauth2) {
    redacted.oauth2.clientSecret = undefined;
  }
  return redacted;
}

/**
 * Returns a copy of `credential` with every secret the agent configured removed.
 *
 * The auth request travels to, and is echoed back by, the client, and is
 * persisted in the session. An API key, an HTTP password or bearer token, any
 * additional HTTP headers, a service account private key and an OAuth2 client
 * secret all belong to the agent rather than to the end user, so none of them
 * are sent. The tool's own configuration still holds them when the credential
 * is finally prepared.
 */
export function credentialWithoutSecrets(
  credential: AuthCredential | undefined,
): AuthCredential | undefined {
  const redacted = credentialWithoutClientSecret(credential);
  if (!redacted) {
    return redacted;
  }
  redacted.apiKey = undefined;
  if (redacted.http) {
    if (redacted.http.credentials) {
      redacted.http.credentials.password = undefined;
      redacted.http.credentials.token = undefined;
    }
    redacted.http.additionalHeaders = undefined;
  }
  if (redacted.serviceAccount?.serviceAccountCredential) {
    // privateKey is a required `string` on the public ServiceAccountCredential
    // interface, so it is emptied rather than set undefined like the others.
    // Both remove the key; making it undefined would mean widening the public
    // field to optional, which is more than this change should carry.
    redacted.serviceAccount.serviceAccountCredential.privateKey = '';
  }
  return redacted;
}

/**
 * Returns `credential` with the configured OAuth2 client identity restored.
 *
 * For a credential that came back through the client, which must not be able to
 * pick which OAuth2 client its token is exchanged for, or where the secret that
 * exchange posts is sent. `configured` is the credential the agent holds, and it
 * wins on both fields. Only fills them in when the caller actually has a
 * configured OAuth2 client, so a credential read back off a redacted request
 * event is left as it was found.
 */
export function withConfiguredClient(
  credential: AuthCredential | undefined,
  configured: AuthCredential | undefined,
): AuthCredential | undefined {
  if (!credential?.oauth2 || !configured?.oauth2) {
    return credential;
  }
  const restored = structuredClone(credential);
  restored.oauth2 = {
    ...restored.oauth2,
    clientId: configured.oauth2.clientId ?? restored.oauth2!.clientId,
    clientSecret:
      configured.oauth2.clientSecret ?? restored.oauth2!.clientSecret,
  };
  return restored;
}

function authConfigWithoutSecrets(config: AuthConfig): AuthConfig {
  return {
    ...config,
    rawAuthCredential: credentialWithoutSecrets(config.rawAuthCredential),
    exchangedAuthCredential: credentialWithoutSecrets(
      config.exchangedAuthCredential,
    ),
  };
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
   * Returns whether an auth response is stored, without exchanging it.
   *
   * For callers that only need to know whether the user has signed in. Unlike
   * {@link getAuthResponseAsync} this never issues a token request.
   */
  hasAuthResponse(state: State): boolean {
    return (
      state.get<AuthCredential>(
        authResponseStateKey(this.authConfig.credentialKey),
      ) !== undefined
    );
  }

  /**
   * Returns the stored auth response, with the configured OAuth2 client
   * restored onto it.
   *
   * The stored response carries no client secret, because the auth request it
   * answers went through the client. The secret configured on this handler's
   * auth config is re-attached here, so a caller that runs its own exchanger
   * can reach the token endpoint without ever trusting the client's copy of the
   * agent's client identity.
   *
   * The response may still hold an unredeemed authorization code, since the
   * deferred exchange needs a secret this handler only has when the caller
   * supplied the tool's own config. Callers that can await should use
   * {@link getAuthResponseAsync}, which completes that exchange.
   */
  getAuthResponse(state: State): AuthCredential | undefined {
    const stored = state.get<AuthCredential>(
      authResponseStateKey(this.authConfig.credentialKey),
    );

    return withConfiguredClient(stored, this.authConfig.rawAuthCredential);
  }

  /**
   * Same as {@link getAuthResponse}, completing a deferred token exchange.
   *
   * When the stored response still holds an authorization code, this exchanges
   * it for tokens with the configured client and writes the result back, so the
   * code is spent once and later reads get the token. What goes back into
   * session state keeps no client secret.
   *
   * A failed exchange is reported as a credential that still has no access
   * token, rather than as an exception. An exchange failure is transient far
   * more often than it is fatal, and by the time a tool runs the credential
   * request it answers has already been marked consumed, so throwing here would
   * strand the sign-in instead of letting the tool ask for a fresh one. Callers
   * must therefore check for the token they need, exactly as they must after
   * {@link getAuthResponse}.
   *
   * @param state The session state holding the auth response.
   * @return The credential, exchanged for tokens when it needed to be.
   */
  async getAuthResponseAsync(
    state: State,
  ): Promise<AuthCredential | undefined> {
    const credentialKey = authResponseStateKey(this.authConfig.credentialKey);
    const credential = withConfiguredClient(
      state.get<AuthCredential>(credentialKey),
      this.authConfig.rawAuthCredential,
    );
    if (!this.isExchangeable(credential, {allowPublic: true})) {
      return credential;
    }

    const exchanger = new OAuth2CredentialExchanger();
    let exchanged: AuthCredential;
    try {
      ({credential: exchanged} = await exchanger.exchange({
        authCredential: credential,
        authScheme: this.authConfig.authScheme,
      }));
    } catch (e: unknown) {
      logger.error(
        `Failed to exchange the stored auth response: ${formatError(e)}`,
      );
      return credential;
    }
    state.set(credentialKey, credentialWithoutClientSecret(exchanged));

    return exchanged;
  }

  /**
   * Exchanges the authorization response in {@link authConfig} for tokens.
   *
   * The configured OAuth2 client is restored onto the response first, so the
   * token request authenticates as the agent's own client rather than as
   * whatever client identity came back through the end user's browser.
   *
   * @return The exchanged credential, or `undefined` if no exchanged credential
   *     is present.
   */
  async exchangeAuthToken(): Promise<AuthCredential | undefined> {
    const credential = withConfiguredClient(
      this.authConfig.exchangedAuthCredential,
      this.authConfig.rawAuthCredential,
    );
    if (!credential) {
      return undefined;
    }

    const exchanger = new OAuth2CredentialExchanger();
    const exchangedCredential = await exchanger.exchange({
      authCredential: credential,
      authScheme: this.authConfig.authScheme,
    });
    return exchangedCredential.credential;
  }

  /**
   * Stores the exchanged credential in the session state.
   *
   * Exchanges the authorization response for tokens first when it can. It
   * cannot when no client secret is available, which is the ordinary case on
   * the `LlmAgent` path: `AuthPreprocessor` reads this config back off the
   * `adk_request_credential` event, and that event is redacted. The
   * authorization response is then stored unexchanged, and the exchange is
   * completed by {@link getAuthResponseAsync} or by the caller's own exchanger,
   * both of which run with the tool's configured credential. Issuing the token
   * request here without a secret would only earn an `invalid_client`.
   *
   * What is stored never carries the client secret, since session state is
   * readable by the client.
   *
   * @param state The session state to store the credential in.
   * @throws Error: If the auth config has no credentialKey.
   */
  async parseAndStoreAuthResponse(state: State): Promise<void> {
    if (!this.authConfig.credentialKey) {
      throw new Error('credentialKey is empty.');
    }

    const credentialKey = authResponseStateKey(this.authConfig.credentialKey);

    const authSchemeType = this.authConfig.authScheme.type;
    if (!['oauth2', 'openIdConnect'].includes(authSchemeType)) {
      state.set(credentialKey, this.authConfig.exchangedAuthCredential);

      return;
    }

    const credential = withConfiguredClient(
      this.authConfig.exchangedAuthCredential,
      this.authConfig.rawAuthCredential,
    );
    if (!credential) {
      return;
    }

    state.set(
      credentialKey,
      credentialWithoutClientSecret(
        this.isExchangeable(credential)
          ? await this.exchangeAuthToken()
          : credential,
      ),
    );
  }

  /**
   * Returns whether `credential` still needs, and is able to do, a token
   * exchange.
   *
   * @param options.allowPublic Whether a client that holds no secret still
   *     counts as exchangeable. Public clients authenticate the token request
   *     with PKCE rather than a secret, so the exchange is theirs to make;
   *     a confidential client with no secret to post has nothing to gain from
   *     trying.
   */
  private isExchangeable(
    credential: AuthCredential | undefined,
    options: {allowPublic?: boolean} = {},
  ): credential is AuthCredential {
    const authSchemeType = this.authConfig.authScheme.type;
    if (!['oauth2', 'openIdConnect'].includes(authSchemeType)) {
      return false;
    }

    const oauth2 = credential?.oauth2;
    if (!oauth2 || oauth2.accessToken || !oauth2.clientId) {
      return false;
    }
    if (!oauth2.authCode && !oauth2.authResponseUri) {
      return false;
    }

    return Boolean(oauth2.clientSecret || options.allowPublic);
  }

  /**
   * Builds the auth request to send to the client.
   *
   * The result is always a new object, and its `exchangedAuthCredential` is
   * never an object held by {@link authConfig}. A caller that fills in the
   * response, for example `exchangedAuthCredential.oauth2.authResponseUri`,
   * therefore leaves the handler's credentials unchanged.
   *
   * When the config is returned as is, because the scheme is not OAuth2 or
   * OpenID Connect or the exchanged credential already has an auth URI, the
   * result is a deep copy of the whole config. In the other branches only the
   * credentials are guaranteed independent: `authScheme` is the handler's own
   * object.
   *
   * Both credentials on the result are redacted by
   * {@link credentialWithoutSecrets}, because this config is sent to the client
   * in an `adk_request_credential` function call and kept in session history.
   * The client still gets the scheme, the client id and the generated auth URI,
   * which is all it needs to run the sign-in.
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
      return cloneDeep(this.authConfig);
    }

    if (this.authConfig.exchangedAuthCredential?.oauth2?.authUri) {
      return cloneDeep(this.authConfig);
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
