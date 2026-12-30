/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {cloneDeep} from 'lodash-es';

import {AuthCredential} from './auth_credential.js';
import {AuthConfig} from './auth_tool.js';

/**
 * Returns a copy of `credential` with the OAuth2 client secret removed.
 *
 * The client secret identifies the agent's OAuth2 client, not the end user, so
 * it must not reach session state even though credentials are stored under the
 * `__adk_internal_` state prefix (which `publicSession` and `publicEvent`
 * redact on egress). Call sites that need it for a token request restore it
 * from the tool's own configuration.
 */
export function credentialWithoutClientSecret(
  credential: AuthCredential,
): AuthCredential {
  const redacted = cloneDeep(credential);
  if (redacted.oauth2) {
    delete redacted.oauth2.clientSecret;
  }
  return redacted;
}

/**
 * Returns a copy of `credential` with the configured OAuth2 client secret
 * restored from `rawCredential`.
 */
export function withConfiguredClientSecret(
  credential: AuthCredential,
  rawCredential?: AuthCredential,
): AuthCredential {
  const restored = cloneDeep(credential);
  if (restored.oauth2 && rawCredential?.oauth2) {
    if (rawCredential.oauth2.clientSecret !== undefined) {
      restored.oauth2.clientSecret = rawCredential.oauth2.clientSecret;
    } else {
      delete restored.oauth2.clientSecret;
    }
  }
  return restored;
}

/**
 * Returns a copy of `credential` with the whole configured OAuth2 client
 * restored from `rawCredential`.
 *
 * For a credential that came back through the client, which must not pick the
 * OAuth2 client its code is redeemed for.
 */
export function withConfiguredClient(
  credential: AuthCredential,
  rawCredential?: AuthCredential,
): AuthCredential {
  const restored = withConfiguredClientSecret(credential, rawCredential);
  if (restored.oauth2 && rawCredential?.oauth2) {
    if (rawCredential.oauth2.clientId !== undefined) {
      restored.oauth2.clientId = rawCredential.oauth2.clientId;
    } else {
      delete restored.oauth2.clientId;
    }
  }
  return restored;
}

function deleteConfiguredSecrets(credential: AuthCredential | undefined): void {
  if (!credential) {
    return;
  }
  delete credential.apiKey;
  delete credential.serviceAccount;
  if (credential.oauth2) {
    delete credential.oauth2.clientSecret;
    delete credential.oauth2.accessToken;
    delete credential.oauth2.refreshToken;
    delete credential.oauth2.idToken;
    delete credential.oauth2.authCode;
    delete credential.oauth2.authResponseUri;
  }
  if (credential.http) {
    delete credential.http.credentials?.password;
    delete credential.http.credentials?.token;
    delete credential.http.additionalHeaders;
  }
}

/**
 * Returns a deep copy of `authConfig` without the secrets the agent configured.
 *
 * An auth request is sent to the client and kept in session history, so it
 * carries only what the client needs to answer it.
 */
export function authConfigWithoutSecrets(authConfig: AuthConfig): AuthConfig {
  const redacted = cloneDeep(authConfig);
  deleteConfiguredSecrets(redacted.rawAuthCredential);
  deleteConfiguredSecrets(redacted.exchangedAuthCredential);
  return redacted;
}
