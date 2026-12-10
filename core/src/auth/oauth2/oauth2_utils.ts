/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createHash, randomBytes} from 'node:crypto';

import {InputValidationError} from '../../errors/input_validation_error.js';
import {isJsonObject} from '../../utils/json_utils.js';
import {logger} from '../../utils/logger.js';
import {redactUriPassword} from '../../utils/redact_uri.js';
import {
  assertSafeOutboundUrl,
  hasAuthorityBackslash,
} from '../../utils/resource_name_validation.js';
import {OAuth2Auth} from '../auth_credential.js';

import {AuthScheme, AuthSchemeType} from '../auth_schemes.js';

/**
 * Bytes of entropy behind a generated PKCE code verifier. 36 bytes is a whole
 * number of base64 groups, so it encodes to exactly 48 unreserved characters,
 * inside the 43-128 range RFC 7636 requires, with no modulo bias.
 */
const CODE_VERIFIER_BYTES = 36;

/**
 * Generates a cryptographically secure PKCE code verifier (RFC 7636).
 */
export function generateCodeVerifier(): string {
  return randomBytes(CODE_VERIFIER_BYTES).toString('base64url');
}

/**
 * Derives the S256 PKCE code challenge for a code verifier (RFC 7636): the
 * unpadded base64url encoding of the verifier's SHA-256 digest.
 */
export function createS256CodeChallenge(codeVerifier: string): string {
  return createHash('sha256').update(codeVerifier).digest('base64url');
}

function readOwnNonEmptyString(obj: unknown, key: string): string | undefined {
  if (!isJsonObject(obj) || !Object.hasOwn(obj, key)) {
    return undefined;
  }
  const value = obj[key];
  if (typeof value !== 'string') {
    return undefined;
  }
  return value.trim() || undefined;
}

/**
 * Returns the token endpoint for the given auth scheme.
 */
export function getTokenEndpoint(authScheme: AuthScheme): string | undefined {
  if (!isJsonObject(authScheme) || !Object.hasOwn(authScheme, 'type')) {
    return undefined;
  }

  if (authScheme.type === AuthSchemeType.OPEN_ID_CONNECT) {
    return readOwnNonEmptyString(authScheme, 'tokenEndpoint');
  }

  if (
    authScheme.type === AuthSchemeType.OAUTH2 &&
    Object.hasOwn(authScheme, 'flows') &&
    isJsonObject(authScheme.flows)
  ) {
    const {flows} = authScheme;
    return (
      (Object.hasOwn(flows, 'authorizationCode')
        ? readOwnNonEmptyString(flows.authorizationCode, 'tokenUrl')
        : undefined) ??
      (Object.hasOwn(flows, 'clientCredentials')
        ? readOwnNonEmptyString(flows.clientCredentials, 'tokenUrl')
        : undefined) ??
      (Object.hasOwn(flows, 'password')
        ? readOwnNonEmptyString(flows.password, 'tokenUrl')
        : undefined)
    );
  }

  return undefined;
}

interface OAuth2TokenResponse {
  access_token?: string;
  expires_in?: number;
  id_token?: string;
  refresh_token?: string;
}

function redactFallbackEndpoint(trimmed: string, label: string): string {
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  return schemeMatch
    ? `${schemeMatch[1].toLowerCase()}://<${label}, redacted>`
    : `<${label}, redacted>`;
}

/**
 * Redacts both username and password userinfo components as well as secret
 * query parameters from an outbound token endpoint URI before surfacing it in
 * an error message.
 */
function redactTokenEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  // Avoid passing authority-backslash URLs to `new URL`: WHATWG URL normalizes
  // `\` to `/` and moves `user:secret@` into `url.pathname`, leaving it
  // unredacted.
  if (hasAuthorityBackslash(trimmed)) {
    return redactFallbackEndpoint(trimmed, 'unsafe URI');
  }
  try {
    const url = new URL(endpoint);
    if (url.username) {
      url.username = '***';
    }
    return redactUriPassword(url.toString());
  } catch {
    return redactFallbackEndpoint(trimmed, 'unparseable URI');
  }
}

/**
 * Fetches OAuth2 tokens from the endpoint using the given body.
 */
export async function fetchOAuth2Tokens(
  endpoint: string,
  body: URLSearchParams,
): Promise<OAuth2Auth> {
  // Guard against SSRF with HTTPS, credential-free, and DNS-resolving checks
  // so callers cannot point tokenUrl at a private or cloud-metadata address.
  let validatedEndpoint: URL;
  try {
    validatedEndpoint = await assertSafeOutboundUrl(endpoint, {
      requireHttps: true,
      allowUnresolvedInBrowser: true,
    });
  } catch (error: unknown) {
    if (error instanceof InputValidationError) {
      throw new Error(
        `SSRF protection: OAuth2 token endpoint '${redactTokenEndpoint(endpoint)}' is not allowed: ${error.message}`,
        {cause: error},
      );
    }
    throw error;
  }
  try {
    const response = await fetch(validatedEndpoint.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: body.toString(),
      // Never follow redirects: the SSRF blocklist only validates `endpoint`,
      // so a validated host that responds with a 3xx could otherwise redirect
      // this credential-bearing POST (client_secret/refresh_token) to a
      // private/cloud-metadata address (CWE-918).
      redirect: 'error',
    });

    if (!response.ok) {
      throw new Error(`Token request failed with status ${response.status}`);
    }

    const data = (await response.json()) as OAuth2TokenResponse;

    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token,
      idToken: data.id_token,
      expiresIn: data.expires_in,
      expiresAt: data.expires_in
        ? Date.now() + data.expires_in * 1000
        : undefined,
    };
  } catch (e) {
    logger.error(`Failed to fetch OAuth2 tokens: ${e}`);
    throw e;
  }
}

/**
 * Parses the authorization code from an authorization response URI.
 */
export function parseAuthorizationCode(uri: string): string | undefined {
  try {
    const url = new URL(uri);
    return url.searchParams.get('code') || undefined;
  } catch {
    logger.warn(`Failed to parse authorization URI ${redactUriPassword(uri)}`);
    return undefined;
  }
}

/**
 * Parameters for a Client Credentials token request.
 */
export interface ClientCredentialsParams {
  grantType: 'client_credentials';
  clientId: string;
  clientSecret: string;
}

/**
 * Parameters for an Authorization Code token request.
 */
export interface AuthorizationCodeParams {
  grantType: 'authorization_code';
  clientId: string;
  /**
   * The client secret, omitted for a public client.
   *
   * A public client has no secret to post and authenticates the token request
   * with PKCE instead, so sending an empty `client_secret` would only make the
   * request look like a confidential client failing to authenticate.
   */
  clientSecret?: string;
  code: string;
  redirectUri?: string;
  codeVerifier?: string;
}

/**
 * Parameters for a Refresh Token request.
 */
export interface RefreshTokenParams {
  grantType: 'refresh_token';
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

/**
 * Parameters for creating an OAuth2 token request body.
 */
export type OAuth2TokenRequestParams =
  ClientCredentialsParams | AuthorizationCodeParams | RefreshTokenParams;

/**
 * Creates URLSearchParams for an OAuth2 token request.
 */
export function createOAuth2TokenRequestBody(
  params: OAuth2TokenRequestParams,
): URLSearchParams {
  const body = new URLSearchParams();
  body.set('grant_type', params.grantType);
  body.set('client_id', params.clientId);
  if (params.clientSecret !== undefined) {
    body.set('client_secret', params.clientSecret);
  }

  if (params.grantType === 'authorization_code') {
    body.set('code', params.code);
    if (params.redirectUri) {
      body.set('redirect_uri', params.redirectUri);
    }
    if (params.codeVerifier) {
      body.set('code_verifier', params.codeVerifier);
    }
  } else if (params.grantType === 'refresh_token') {
    body.set('refresh_token', params.refreshToken);
  }

  return body;
}

export function isTokenExpired(token: OAuth2Auth, leeway = 60): boolean {
  if (typeof token.expiresAt !== 'number') {
    return false;
  }

  const expirationThreshold = token.expiresAt - leeway * 1000;

  return expirationThreshold < Date.now();
}
