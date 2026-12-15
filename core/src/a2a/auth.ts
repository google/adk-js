/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bearerTokenAuthenticator,
  toA2aUserBuilder,
} from '../auth/server_auth.js';
import type {A2aUserBuilder} from './agent_to_a2a.js';

/** A shared secret identifies a deployment, not an individual principal. */
const AUTHENTICATED_USER_NAME = 'a2a-bearer-token';

/**
 * Builds an {@link A2aUserBuilder} that authenticates A2A requests against a
 * shared bearer token.
 *
 * Callers must send `Authorization: Bearer <token>`; the credential is
 * compared against `token` in constant time, and a request with a missing,
 * malformed or incorrect one is rejected before the agent or any of its tools
 * is invoked. Serve the surface over HTTPS, or the secret travels in clear
 * text on every call.
 *
 * ```ts
 * const token = process.env.MY_TOKEN;
 * if (!token) {
 *   throw new Error('MY_TOKEN is not set');
 * }
 * toA2a(agent, {authentication: bearerTokenUserBuilder(token)});
 * ```
 *
 * A rejected request surfaces as whatever the `@a2a-js/sdk` handler produces
 * for a failing `UserBuilder`, which is an HTTP 500 rather than a 401. The
 * guarantee here is that the agent is never reached, not that the caller gets
 * a particular status code.
 *
 * @param token The shared secret callers must present; surrounding whitespace
 *   is trimmed, because HTTP strips it from header values anyway.
 * @throws If `token` is empty, contains only whitespace, or contains
 *   non-printable, whitespace, or non-ASCII characters.
 */
export function bearerTokenUserBuilder(token: string): A2aUserBuilder {
  const expected = token.trim();
  if (!expected) {
    throw new Error(
      'bearerTokenUserBuilder: an empty A2A bearer token is not a valid ' +
        'authenticator. Supply a real shared secret, or configure no token ' +
        'at all to run the A2A surface unauthenticated.',
    );
  }

  return toA2aUserBuilder(
    bearerTokenAuthenticator(expected, {userId: AUTHENTICATED_USER_NAME}),
  );
}
