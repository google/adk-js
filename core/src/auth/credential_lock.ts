/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Session} from '../sessions/session.js';

/** Tail of the in-flight call chain for each lock key. */
const credentialLocks = new Map<string, Promise<void>>();

/**
 * Runs `fn` after every earlier call queued under `key` has settled, so
 * parallel tool calls for one user's credential do not race on a cache miss
 * and exchange or refresh the same token twice.
 */
export async function runSerialized<T>(
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = credentialLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.then(() => current);
  credentialLocks.set(key, tail);

  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (credentialLocks.get(key) === tail) {
      credentialLocks.delete(key);
    }
  }
}

/**
 * Identifies the session that owns an auth response, so that exchanges in
 * different sessions do not wait on each other.
 */
export function sessionLockScope(session: Session): string[] {
  return [session.appName, session.userId, session.id];
}

/** Returns the lock key that guards redeeming one stored auth response. */
export function authResponseLockKey(
  credentialKey: string,
  lockScope: readonly string[],
): string {
  return JSON.stringify(['auth_response', credentialKey, ...lockScope]);
}
