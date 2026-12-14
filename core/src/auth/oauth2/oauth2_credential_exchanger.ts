/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {getErrorMessage} from '../../utils/error_utils.js';
import {isJsonObject} from '../../utils/json_utils.js';
import {logger} from '../../utils/logger.js';
import {assertSafeOutboundUrl} from '../../utils/resource_name_validation.js';
import {AuthCredential} from '../auth_credential.js';
import {
  AuthScheme,
  getOAuthGrantTypeFromFlow,
  isOpenIdConnectWithConfig,
  OAuthGrantType,
} from '../auth_schemes.js';
import {
  BaseCredentialExchanger,
  CredentialExchangeError,
  ExchangeResult,
} from '../exchanger/base_credential_exchanger.js';
import {
  createOAuth2TokenRequestBody,
  fetchOAuth2Tokens,
  getTokenEndpoint,
  parseAuthorizationCode,
} from './oauth2_utils.js';

/**
 * Exchanges OAuth2 credentials from authorization responses using standard fetch.
 */
export class OAuth2CredentialExchanger implements BaseCredentialExchanger {
  async exchange({
    authCredential,
    authScheme,
  }: {
    authCredential: AuthCredential;
    authScheme?: AuthScheme;
  }): Promise<ExchangeResult> {
    if (!authScheme) {
      throw new CredentialExchangeError(
        'authScheme is required for OAuth2 credential exchange',
      );
    }

    if (authCredential.oauth2?.accessToken) {
      return {
        credential: authCredential,
        wasExchanged: false,
      };
    }

    const grantType = determineGrantType(authScheme);

    if (grantType === OAuthGrantType.CLIENT_CREDENTIALS) {
      return exchangeClientCredentials({authCredential, authScheme});
    }

    if (grantType === OAuthGrantType.AUTHORIZATION_CODE) {
      return exchangeAuthorizationCode({authCredential, authScheme});
    }

    logger.warn(`Unsupported OAuth2 grant type: ${grantType}`);
    return {
      credential: authCredential,
      wasExchanged: false,
    };
  }
}

export function determineGrantType(
  authScheme: AuthScheme,
): OAuthGrantType | undefined {
  if (!isJsonObject(authScheme)) {
    return undefined;
  }

  if (
    Object.hasOwn(authScheme, 'flows') &&
    'flows' in authScheme &&
    authScheme.flows
  ) {
    return getOAuthGrantTypeFromFlow(authScheme.flows);
  }

  const grantTypesSupported =
    Object.hasOwn(authScheme, 'grantTypesSupported') &&
    'grantTypesSupported' in authScheme &&
    Array.isArray(authScheme.grantTypesSupported)
      ? authScheme.grantTypesSupported
      : undefined;
  if (
    isOpenIdConnectWithConfig(authScheme) ||
    grantTypesSupported !== undefined
  ) {
    return grantTypesSupported?.includes(OAuthGrantType.CLIENT_CREDENTIALS)
      ? OAuthGrantType.CLIENT_CREDENTIALS
      : OAuthGrantType.AUTHORIZATION_CODE;
  }

  return undefined;
}

export async function exchangeClientCredentials({
  authCredential,
  authScheme,
}: {
  authCredential: AuthCredential;
  authScheme: AuthScheme;
}): Promise<ExchangeResult> {
  const tokenEndpoint = getTokenEndpoint(authScheme);
  if (!tokenEndpoint) {
    throw new CredentialExchangeError(
      'Token endpoint not found in auth scheme.',
    );
  }

  if (
    !authCredential.oauth2?.clientId ||
    !authCredential.oauth2?.clientSecret
  ) {
    throw new CredentialExchangeError(
      'clientId and clientSecret are required for client credentials exchange.',
    );
  }

  try {
    const validatedEndpoint = await assertSafeOutboundUrl(tokenEndpoint, {
      requireHttps: true,
      allowUnresolvedInBrowser: true,
    });

    const body = createOAuth2TokenRequestBody({
      grantType: 'client_credentials',
      clientId: authCredential.oauth2.clientId,
      clientSecret: authCredential.oauth2.clientSecret,
    });

    const oauth2Auth = await fetchOAuth2Tokens(validatedEndpoint.href, body);

    return {
      credential: {
        ...authCredential,
        oauth2: {
          ...authCredential.oauth2,
          ...oauth2Auth,
        },
      },
      wasExchanged: true,
    };
  } catch (error: unknown) {
    throw new CredentialExchangeError(
      `Failed to exchange tokens: ${getErrorMessage(error)}`,
      {cause: error},
    );
  }
}

export async function exchangeAuthorizationCode({
  authCredential,
  authScheme,
}: {
  authCredential: AuthCredential;
  authScheme: AuthScheme;
}): Promise<ExchangeResult> {
  const tokenEndpoint = getTokenEndpoint(authScheme);
  if (!tokenEndpoint) {
    throw new CredentialExchangeError(
      'Token endpoint not found in auth scheme.',
    );
  }

  // A public client posts no secret and authenticates the token request with
  // PKCE, so only the client id and the code are required here.
  if (
    !authCredential.oauth2?.clientId ||
    (!authCredential.oauth2?.authCode &&
      !authCredential.oauth2?.authResponseUri)
  ) {
    throw new CredentialExchangeError(
      'clientId and either authCode or authResponseUri are required for authorization code exchange.',
    );
  }

  let code: string | undefined;
  if (authCredential.oauth2.state) {
    if (!authCredential.oauth2.authResponseUri) {
      throw new CredentialExchangeError(
        'authResponseUri is required for state validation when state is set.',
      );
    }
    let url: URL;
    try {
      url = new URL(authCredential.oauth2.authResponseUri);
    } catch {
      // Omit `{cause: e}` and the runtime's error message because JS engines
      // (e.g. Node's `ERR_INVALID_URL` `.input` or SpiderMonkey's `TypeError`)
      // can embed the raw `authResponseUri` (including `?code=...`).
      throw new CredentialExchangeError(
        'Failed to parse authResponseUri for state validation: Invalid URL.',
      );
    }
    const receivedState = url.searchParams.get('state') || undefined;
    if (authCredential.oauth2.state !== receivedState) {
      throw new CredentialExchangeError(
        'State mismatch detected. Potential CSRF attack.',
      );
    }
    code = parseAuthorizationCode(authCredential.oauth2.authResponseUri);
  } else {
    code = authCredential.oauth2.authCode;
    if (!code && authCredential.oauth2.authResponseUri) {
      code = parseAuthorizationCode(authCredential.oauth2.authResponseUri);
    }
  }

  if (!code) {
    throw new CredentialExchangeError(
      'Authorization code not found in auth response.',
    );
  }

  try {
    const validatedEndpoint = await assertSafeOutboundUrl(tokenEndpoint, {
      requireHttps: true,
      allowUnresolvedInBrowser: true,
    });

    const body = createOAuth2TokenRequestBody({
      grantType: 'authorization_code',
      clientId: authCredential.oauth2.clientId,
      clientSecret: authCredential.oauth2.clientSecret,
      code,
      redirectUri: authCredential.oauth2.redirectUri,
      codeVerifier: authCredential.oauth2.codeVerifier,
    });

    const oauth2Auth = await fetchOAuth2Tokens(validatedEndpoint.href, body);

    return {
      credential: {
        ...authCredential,
        oauth2: {
          ...authCredential.oauth2,
          ...oauth2Auth,
        },
      },
      wasExchanged: true,
    };
  } catch (error: unknown) {
    throw new CredentialExchangeError(
      `Failed to exchange tokens: ${getErrorMessage(error)}`,
      {cause: error},
    );
  }
}
