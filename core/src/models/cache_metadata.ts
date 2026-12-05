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

/** Buffer in milliseconds before expiry when a cache is considered expiring soon. */
const CACHE_EXPIRY_BUFFER_MS = 120_000;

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
 * Metadata for context cache associated with LLM requests and responses.
 *
 * Stores cache identification, usage tracking, and lifecycle information in one
 * of two states:
 *
 * 1. Active cache state: `cacheName`, `expireTime`, and `invocationsUsed` are
 *    all populated (`createdAt` is omitted when the cache was created outside
 *    ADK).
 * 2. Fingerprint-only state: `cacheName`, `expireTime`, `invocationsUsed`, and
 *    `createdAt` are `undefined`, and only `fingerprint` and `contentsCount`
 *    are set for prefix matching.
 *
 * Token counts (cached and total) live on `LlmResponse.usageMetadata`.
 */
export interface CacheMetadata {
  /**
   * Full resource name of the cached content (for example,
   * `'projects/123/locations/us-central1/cachedContents/456'`), or `undefined`
   * in fingerprint-only state.
   */
  readonly cacheName?: string;

  /**
   * Unix epoch timestamp in milliseconds when the cache expires, or
   * `undefined` in fingerprint-only state.
   */
  readonly expireTime?: number;

  /**
   * Hexadecimal hash of the cacheable request prefix used to detect changes.
   */
  readonly fingerprint: string;

  /**
   * Number of invocations this cache has been used for, or `undefined` in
   * fingerprint-only state.
   */
  readonly invocationsUsed?: number;

  /**
   * Number of cached contents when an active cache exists, or the length of
   * the cacheable content prefix in fingerprint-only state.
   */
  readonly contentsCount: number;

  /**
   * Unix epoch timestamp in milliseconds when ADK created the cache, or
   * `undefined` in fingerprint-only state or when created outside ADK. ADK only
   * deletes caches it created.
   */
  readonly createdAt?: number;
}

function validateNonNegativeInteger(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${fieldName} must be a non-negative integer.`);
  }
  return value;
}

function validateFiniteNumber(value: unknown, fieldName: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${fieldName} must be a finite number.`);
  }
  return value;
}

/**
 * Creates a validated, immutable {@link CacheMetadata} object.
 *
 * Enforces the active vs. fingerprint-only state invariant and non-negative
 * integer bounds on `contentsCount` and `invocationsUsed`.
 *
 * @param params Fields for the active or fingerprint-only cache metadata.
 * @returns A frozen {@link CacheMetadata} object.
 * @throws {InputValidationError} When required fields are missing, active
 *     state fields are partially populated, or `cacheName` is not a valid
 *     `{id}`, `cachedContents/{id}`,
 *     `locations/{location}/cachedContents/{id}`, or
 *     `projects/{project}/locations/{location}/cachedContents/{id}` resource
 *     name.
 * @throws {RangeError} When counts are negative or non-integer, or timestamps
 *     are non-finite.
 */
export function createCacheMetadata(params: CacheMetadata): CacheMetadata {
  if (typeof params !== 'object' || params === null) {
    throw new InputValidationError('CacheMetadata must be a non-null object.');
  }
  if (
    typeof params.fingerprint !== 'string' ||
    params.fingerprint.length === 0
  ) {
    throw new InputValidationError(
      'CacheMetadata requires a non-empty fingerprint string.',
    );
  }
  if (params.contentsCount === undefined || params.contentsCount === null) {
    throw new InputValidationError('CacheMetadata requires contentsCount.');
  }
  const contentsCount = validateNonNegativeInteger(
    params.contentsCount,
    'contentsCount',
  );

  const hasCacheName = params.cacheName !== undefined;
  const hasExpireTime = params.expireTime !== undefined;
  const hasInvocationsUsed = params.invocationsUsed !== undefined;
  const activeFieldCount =
    Number(hasCacheName) + Number(hasExpireTime) + Number(hasInvocationsUsed);

  if (activeFieldCount !== 0 && activeFieldCount !== 3) {
    throw new InputValidationError(
      'cacheName, expireTime, and invocationsUsed must all be set (active cache) or all be undefined (fingerprint-only state).',
    );
  }

  if (activeFieldCount === 3) {
    const {name: cacheName} = validateCachedContentName(
      params.cacheName,
      'cacheName',
    );
    const expireTime = validateFiniteNumber(params.expireTime, 'expireTime');
    const invocationsUsed = validateNonNegativeInteger(
      params.invocationsUsed,
      'invocationsUsed',
    );
    const createdAt =
      params.createdAt !== undefined
        ? validateFiniteNumber(params.createdAt, 'createdAt')
        : undefined;

    return Object.freeze({
      cacheName,
      expireTime,
      fingerprint: params.fingerprint,
      invocationsUsed,
      contentsCount,
      ...(createdAt !== undefined ? {createdAt} : {}),
    });
  }

  if (params.createdAt !== undefined) {
    throw new InputValidationError(
      'createdAt can only be set for an active cache.',
    );
  }

  return Object.freeze({
    fingerprint: params.fingerprint,
    contentsCount,
  });
}

/**
 * Checks whether an active cache is within 2 minutes of expiring.
 *
 * Returns `false` for fingerprint-only metadata (`expireTime` is `undefined`).
 *
 * @param metadata The cache metadata to inspect.
 * @param nowMs Current Unix epoch timestamp in milliseconds. Defaults to
 *     `Date.now()`.
 * @returns `true` if `nowMs` is past `expireTime - 120_000`.
 */
export function isCacheExpiringSoon(
  metadata: CacheMetadata,
  nowMs = Date.now(),
): boolean {
  if (metadata.expireTime === undefined) {
    return false;
  }
  return nowMs > metadata.expireTime - CACHE_EXPIRY_BUFFER_MS;
}

/**
 * Formats {@link CacheMetadata} as a concise human-readable summary for logs.
 *
 * @param metadata The cache metadata to format.
 * @param nowMs Current Unix epoch timestamp in milliseconds. Defaults to
 *     `Date.now()`.
 * @returns A formatted summary string for active or fingerprint-only state.
 */
export function formatCacheMetadata(
  metadata: CacheMetadata,
  nowMs = Date.now(),
): string {
  if (metadata.cacheName === undefined) {
    return `Fingerprint-only: ${metadata.contentsCount} contents, fingerprint=${metadata.fingerprint.slice(0, 8)}...`;
  }
  const cacheId = metadata.cacheName.split('/').pop() || metadata.cacheName;
  const timeUntilExpiryMinutes =
    ((metadata.expireTime ?? nowMs) - nowMs) / 60_000;
  return `Cache ${cacheId}: used ${metadata.invocationsUsed} invocations, cached ${metadata.contentsCount} contents, expires in ${timeUntilExpiryMinutes.toFixed(1)}min`;
}
