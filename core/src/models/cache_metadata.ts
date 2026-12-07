/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  validateGcpResourcePath,
} from '../utils/resource_name_validation.js';

/** Buffer in seconds before expiration when checking if a cache expires soon. */
const CACHE_EXPIRY_BUFFER_SECONDS = 120;

/** Parsed components of a Gemini or Vertex AI cached content resource name. */
export interface ParsedCachedContentName {
  /** Validated cached content resource name. */
  readonly name: string;
  /** Google Cloud project ID or project number, when present. */
  readonly projectId?: string;
  /** Google Cloud location, when present. */
  readonly location?: string;
  /** Single-segment cached content identifier. */
  readonly cacheId: string;
}

/**
 * Validates that `value` matches one of the four `@google/genai` cached
 * content resource-name formats: `{id}`, `cachedContents/{id}`,
 * `locations/{location}/cachedContents/{id}`, or
 * `projects/{project}/locations/{location}/cachedContents/{id}`.
 *
 * @param value The resource name to validate.
 * @param fieldName Field name used in validation errors.
 * @returns Parsed resource name components.
 * @throws {InputValidationError} If `value` is not a valid cached content
 *     resource name.
 */
export function validateCachedContentName(
  value: unknown,
  fieldName = 'cacheName',
): ParsedCachedContentName {
  const safePath = validateGcpResourcePath(value);
  const parts = safePath.split('/');

  if (parts.length === 1) {
    const cacheId = assertSafeGcpResourceId(parts[0], 'cachedContentId', {
      allowDot: true,
    });
    return {name: safePath, cacheId};
  }

  if (parts.length === 2 && parts[0] === 'cachedContents') {
    const cacheId = assertSafeGcpResourceId(parts[1], 'cachedContentId', {
      allowDot: true,
    });
    return {name: safePath, cacheId};
  }

  if (
    parts.length === 4 &&
    parts[0] === 'locations' &&
    parts[2] === 'cachedContents'
  ) {
    const location = assertSafeGcpLocation(parts[1], 'location');
    const cacheId = assertSafeGcpResourceId(parts[3], 'cachedContentId', {
      allowDot: true,
    });
    return {name: safePath, location, cacheId};
  }

  if (
    parts.length === 6 &&
    parts[0] === 'projects' &&
    parts[2] === 'locations' &&
    parts[4] === 'cachedContents'
  ) {
    const projectId = assertSafeGcpProjectId(parts[1], 'projectId');
    const location = assertSafeGcpLocation(parts[3], 'location');
    const cacheId = assertSafeGcpResourceId(parts[5], 'cachedContentId', {
      allowDot: true,
    });
    return {name: safePath, projectId, location, cacheId};
  }

  throw new InputValidationError(
    `${fieldName} must match '{id}', 'cachedContents/{id}', 'locations/{location}/cachedContents/{id}', or 'projects/{project}/locations/{location}/cachedContents/{id}'.`,
  );
}

/**
 * Metadata describing the context cache associated with an LLM request or
 * response.
 *
 * Supports two states:
 * 1. Active cache state: `cacheName`, `expireTime`, and `invocationsUsed` are
 *    all defined (`createdAt` is omitted when the cache was created outside
 *    ADK).
 * 2. Fingerprint-only state: `cacheName`, `expireTime`, `invocationsUsed`, and
 *    `createdAt` are all `undefined`.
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
 * @throws {TypeError} When `metadata` is not a plain object or `fingerprint`
 *     is not a string.
 * @throws {RangeError} When counts are not finite non-negative safe integers
 *     or timestamps are not finite numbers.
 * @throws {InputValidationError} When `fingerprint` is empty, active fields
 *     are partially populated, `createdAt` is set on fingerprint-only
 *     metadata, or `cacheName` is not a valid cached content resource name.
 */
export function validateCacheMetadata(metadata: CacheMetadata): void {
  if (!isPlainObject(metadata)) {
    throw new TypeError('CacheMetadata must be a plain object.');
  }

  if (typeof metadata.fingerprint !== 'string') {
    throw new TypeError('CacheMetadata.fingerprint must be a string.');
  }

  if (metadata.fingerprint.length === 0) {
    throw new InputValidationError(
      'CacheMetadata.fingerprint must be a non-empty string.',
    );
  }

  validateNonNegativeInteger(metadata.contentsCount, 'contentsCount');

  const hasCacheName = metadata.cacheName !== undefined;
  const hasExpireTime = metadata.expireTime !== undefined;
  const hasInvocationsUsed = metadata.invocationsUsed !== undefined;

  if (hasCacheName !== hasExpireTime || hasCacheName !== hasInvocationsUsed) {
    throw new InputValidationError(
      'CacheMetadata.cacheName, expireTime, and invocationsUsed must all be defined (active cache) or all be undefined (fingerprint-only state).',
    );
  }

  if (hasCacheName) {
    if (
      typeof metadata.cacheName !== 'string' ||
      metadata.cacheName.trim().length === 0
    ) {
      throw new InputValidationError(
        'CacheMetadata.cacheName must be a non-empty string.',
      );
    }
    validateCachedContentName(metadata.cacheName, 'cacheName');
    validateFiniteNumber(metadata.expireTime, 'expireTime');
    validateNonNegativeInteger(metadata.invocationsUsed, 'invocationsUsed');
  }

  if (metadata.createdAt !== undefined) {
    validateFiniteNumber(metadata.createdAt, 'createdAt');
    if (!hasCacheName) {
      throw new InputValidationError(
        'CacheMetadata.createdAt can only be set for an active cache.',
      );
    }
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

/**
 * Formats {@link CacheMetadata} as a concise human-readable summary for logs.
 *
 * @param metadata The cache metadata to format.
 * @param nowSeconds Optional current Unix epoch timestamp in seconds.
 *     Defaults to `Date.now() / 1000`.
 * @returns A formatted summary string for active or fingerprint-only state.
 */
export function formatCacheMetadata(
  metadata: CacheMetadata,
  nowSeconds?: number,
): string {
  if (metadata.cacheName === undefined) {
    return `Fingerprint-only: ${metadata.contentsCount} contents, fingerprint=${metadata.fingerprint.slice(0, 8)}...`;
  }
  const currentSeconds = nowSeconds ?? Date.now() / 1000;
  const cacheId = metadata.cacheName.split('/').pop() || metadata.cacheName;
  const timeUntilExpiryMinutes =
    ((metadata.expireTime ?? currentSeconds) - currentSeconds) / 60;
  return `Cache ${cacheId}: used ${metadata.invocationsUsed} invocations, cached ${metadata.contentsCount} contents, expires in ${timeUntilExpiryMinutes.toFixed(1)}min`;
}
