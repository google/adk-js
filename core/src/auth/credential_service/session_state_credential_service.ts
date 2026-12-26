/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Context} from '../../agents/context.js';
import {internalStateKey} from '../../sessions/internal_state.js';
import {logger} from '../../utils/logger.js';
import {AuthCredential, isAuthCredential} from '../auth_credential.js';
import {AuthConfig} from '../auth_tool.js';
import {
  credentialWithoutClientSecret,
  withConfiguredClientSecret,
} from '../credential_redaction.js';
import {BaseCredentialService} from './base_credential_service.js';

function credentialStateKey(credentialKey: string): string {
  return internalStateKey(`cred_${credentialKey}`);
}

/**
 * Class for implementation of credential service using session state as the store.
 *
 * Credentials are stored under the reserved `__adk_internal_` state prefix so
 * caller session ingress cannot pre-seed them and `publicSession`/`publicEvent`
 * redact them on egress.
 *
 * Warning: Storing credentials in session state is still insecure for
 * production use. Session state may be persisted in plaintext, logged, or
 * accessible via XSS depending on the runner environment. The agent's OAuth2
 * client secret is stripped before storage and restored from the auth config on
 * load; the end user's own access and refresh tokens are kept in clear text in
 * the underlying session store. Use a secure vault or encrypted storage for
 * production applications.
 */
export class SessionStateCredentialService implements BaseCredentialService {
  loadCredential(
    authConfig: AuthConfig,
    toolContext: Context,
  ): Promise<AuthCredential | undefined> {
    const stored = toolContext.state.get<unknown>(
      credentialStateKey(authConfig.credentialKey),
    );
    if (stored === undefined || stored === null) {
      return Promise.resolve(undefined);
    }
    if (!isAuthCredential(stored)) {
      logger.warn(
        `Ignoring ${typeof stored} stored under the credential key: this store only reads credentials written by saveCredential.`,
      );
      return Promise.resolve(undefined);
    }

    return Promise.resolve(
      withConfiguredClientSecret(stored, authConfig.rawAuthCredential),
    );
  }

  async saveCredential(
    authConfig: AuthConfig,
    toolContext: Context,
  ): Promise<void> {
    if (authConfig.exchangedAuthCredential) {
      toolContext.state.set(
        credentialStateKey(authConfig.credentialKey),
        credentialWithoutClientSecret(authConfig.exchangedAuthCredential),
      );
    }
  }
}
