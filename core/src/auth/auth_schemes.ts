/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OpenAPIV3} from 'openapi-types';

import {isJsonObject} from '../utils/json_utils.js';

type Oauth2Flow = OpenAPIV3.OAuth2SecurityScheme['flows'];

/**
 * OpenIdConnectWithConfig extends OpenIdSecurityScheme with additional
 * configuration options.
 */
export interface OpenIdConnectWithConfig
  extends OpenAPIV3.OpenIdSecurityScheme {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  userinfoEndpoint?: string;
  revocationEndpoint?: string;
  tokenEndpointAuthMethodsSupported?: string[];
  grantTypesSupported?: string[];
  scopes?: string[];
}

/**
 * OAuth2 scheme that incorporates auto-discovery for endpoints.
 */
export interface ExtendedOAuth2 extends OpenAPIV3.OAuth2SecurityScheme {
  /** Issuer URL used for OAuth2 metadata auto-discovery. */
  issuerUrl?: string;
}

/**
 * AuthSchemes contains SecuritySchemes from OpenAPI 3.0, an extra flattened
 * {@link OpenIdConnectWithConfig}, and {@link ExtendedOAuth2}.
 */
export type AuthScheme =
  OpenAPIV3.SecuritySchemeObject | OpenIdConnectWithConfig | ExtendedOAuth2;

/**
 * The OpenAPI security scheme types an {@link AuthScheme} can declare.
 *
 * The values are the exact strings of the OpenAPI `type` field, so a member
 * compares equal to `authScheme.type` and can be enumerated at runtime with
 * `Object.values(AuthSchemeType)`.
 */
export enum AuthSchemeType {
  API_KEY = 'apiKey',
  HTTP = 'http',
  OAUTH2 = 'oauth2',
  OPEN_ID_CONNECT = 'openIdConnect',
}

/**
 * Type guard to check if a value is an {@link OpenIdConnectWithConfig}.
 */
export function isOpenIdConnectWithConfig(
  authScheme: unknown,
): authScheme is OpenIdConnectWithConfig {
  return (
    isJsonObject(authScheme) &&
    Object.hasOwn(authScheme, 'type') &&
    authScheme['type'] === AuthSchemeType.OPEN_ID_CONNECT &&
    Object.hasOwn(authScheme, 'authorizationEndpoint') &&
    typeof authScheme['authorizationEndpoint'] === 'string' &&
    Object.hasOwn(authScheme, 'tokenEndpoint') &&
    typeof authScheme['tokenEndpoint'] === 'string'
  );
}

/**
 * Represents the OAuth2 flow (or grant type).
 */
export enum OAuthGrantType {
  CLIENT_CREDENTIALS = 'client_credentials',
  AUTHORIZATION_CODE = 'authorization_code',
  IMPLICIT = 'implicit',
  PASSWORD = 'password',
}

/**
 * Converts an OAuthFlows object to a OAuthGrantType.
 */
export function getOAuthGrantTypeFromFlow(
  flow: Oauth2Flow,
): OAuthGrantType | undefined {
  if (flow.clientCredentials) {
    return OAuthGrantType.CLIENT_CREDENTIALS;
  }

  if (flow.authorizationCode) {
    return OAuthGrantType.AUTHORIZATION_CODE;
  }

  if (flow.implicit) {
    return OAuthGrantType.IMPLICIT;
  }

  if (flow.password) {
    return OAuthGrantType.PASSWORD;
  }

  return undefined;
}
