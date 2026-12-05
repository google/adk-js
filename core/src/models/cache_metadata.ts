/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Buffer in seconds before expiration when checking if a cache expires soon. */
const CACHE_EXPIRY_BUFFER_SECONDS = 120;

/**
 * Metadata describing the context cache associated with an LLM request or
 * response.
 *
 * Supports two states:
 * 1. Active cache state: `cacheName`, `expireTime`, and `invocationsUsed` are
 *    all defined.
 * 2. Fingerprint-only state: `cacheName`, `expireTime`, and `invocationsUsed`
 *    are all `undefined`.
 */
export interface CacheMetadata {
  /** Full resource name of the active cached content, if one exists. */
  cacheName?: string;

  /** Cache expiration time as a Unix epoch timestamp in seconds. */
  expireTime?: number;

  /** Hash of cacheable contents used to detect prefix matches across turns. */
  fingerprint: string;

  /** Number of invocations that have reused this active cache. */
  invocationsUsed?: number;

  /** Number of cached or cacheable contents covered by this metadata. */
  contentsCount: number;

  /** Creation time as a Unix epoch timestamp in seconds, when created by ADK. */
  createdAt?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateNonNegativeInteger(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(
      `CacheMetadata.${field} must be a finite non-negative safe integer.`,
    );
  }
}

function validateFiniteNumber(value: unknown, field: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(
      `CacheMetadata.${field} must be a finite number (Unix timestamp in seconds).`,
    );
  }
}

/**
 * Validates that {@link CacheMetadata} satisfies the active-vs-fingerprint-only
 * invariant and field constraints.
 *
 * @param metadata Cache metadata object to validate.
 */
export function validateCacheMetadata(metadata: CacheMetadata): void {
  if (!isPlainObject(metadata)) {
    throw new TypeError('CacheMetadata must be a plain object.');
  }

  if (typeof metadata.fingerprint !== 'string') {
    throw new TypeError('CacheMetadata.fingerprint must be a string.');
  }

  validateNonNegativeInteger(metadata.contentsCount, 'contentsCount');

  const hasCacheName = metadata.cacheName !== undefined;
  const hasExpireTime = metadata.expireTime !== undefined;
  const hasInvocationsUsed = metadata.invocationsUsed !== undefined;

  if (hasCacheName !== hasExpireTime || hasCacheName !== hasInvocationsUsed) {
    throw new Error(
      'CacheMetadata.cacheName, expireTime, and invocationsUsed must all be defined (active cache) or all be undefined (fingerprint-only state).',
    );
  }

  if (hasCacheName) {
    if (
      typeof metadata.cacheName !== 'string' ||
      metadata.cacheName.trim().length === 0
    ) {
      throw new Error('CacheMetadata.cacheName must be a non-empty string.');
    }
    validateFiniteNumber(metadata.expireTime, 'expireTime');
    validateNonNegativeInteger(metadata.invocationsUsed, 'invocationsUsed');
  }

  if (metadata.createdAt !== undefined) {
    validateFiniteNumber(metadata.createdAt, 'createdAt');
  }
}

/**
 * Validates and freezes a shallow copy of {@link CacheMetadata}.
 *
 * @param metadata Cache metadata values to validate and freeze.
 * @returns A frozen, validated {@link CacheMetadata} object.
 */
export function createCacheMetadata(
  metadata: CacheMetadata,
): Readonly<CacheMetadata> {
  validateCacheMetadata(metadata);

  return Object.freeze({
    fingerprint: metadata.fingerprint,
    contentsCount: metadata.contentsCount,
    ...(metadata.cacheName !== undefined
      ? {
          cacheName: metadata.cacheName,
          expireTime: metadata.expireTime,
          invocationsUsed: metadata.invocationsUsed,
        }
      : {}),
    ...(metadata.createdAt !== undefined
      ? {createdAt: metadata.createdAt}
      : {}),
  });
}

/**
 * Returns whether an active cache is within the 2-minute expiration buffer.
 *
 * @param metadata Cache metadata to inspect.
 * @param nowSeconds Optional current Unix epoch timestamp in seconds.
 * @returns `true` if `expireTime` is defined and `nowSeconds` exceeds
 *     `expireTime - 120`, otherwise `false`.
 */
export function isCacheExpiringSoon(
  metadata: CacheMetadata,
  nowSeconds?: number,
): boolean {
  if (metadata.expireTime == null) {
    return false;
  }
  const currentSeconds = nowSeconds ?? Date.now() / 1000;
  return currentSeconds > metadata.expireTime - CACHE_EXPIRY_BUFFER_SECONDS;
}
