/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {defineStateProperty} from './internal_state.js';
import {State} from './state.js';

/**
 * State delta entries split into application, user, and session scopes.
 */
export interface ExtractedStateDelta {
  /** Application-scoped state entries with the `app:` prefix removed. */
  app: Record<string, unknown>;
  /** User-scoped state entries with the `user:` prefix removed. */
  user: Record<string, unknown>;
  /** Session-scoped state entries, excluding `temp:` keys. */
  session: Record<string, unknown>;
}

/**
 * Extracts application, user, and session state deltas from a state record.
 *
 * Keys prefixed with `app:` or `user:` have their prefixes stripped into the
 * respective buckets, keys prefixed with `temp:` are omitted, and all other
 * keys are placed in `session`.
 *
 * Each returned bucket is a plain object populated with `Object.defineProperty`
 * so an own `__proto__` key remains a safe own data property. Callers merging
 * returned buckets onto plain objects should use `Object.defineProperty`,
 * object spread, or a null-prototype target rather than `Object.assign`, which
 * invokes the inherited `__proto__` setter.
 */
export function extractStateDelta(
  state?: Record<string, unknown>,
): ExtractedStateDelta {
  const deltas: ExtractedStateDelta = {app: {}, user: {}, session: {}};
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    return deltas;
  }

  for (const [key, value] of Object.entries(state)) {
    if (key.startsWith(State.APP_PREFIX)) {
      defineStateProperty(
        deltas.app,
        key.slice(State.APP_PREFIX.length),
        value,
      );
    } else if (key.startsWith(State.USER_PREFIX)) {
      defineStateProperty(
        deltas.user,
        key.slice(State.USER_PREFIX.length),
        value,
      );
    } else if (!key.startsWith(State.TEMP_PREFIX)) {
      defineStateProperty(deltas.session, key, value);
    }
  }

  return deltas;
}
