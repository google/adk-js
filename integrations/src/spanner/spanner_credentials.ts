/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseGoogleCredentialsConfig,
  type BaseGoogleCredentialsConfigOptions,
  isGoogleAuthClient,
} from '@google/adk';
import {internalStateKey} from '@google/adk/internal';

/**
 * Session state key used to cache serialized Spanner OAuth2 credentials inside
 * ADK's protected internal state namespace.
 */
export const SPANNER_TOKEN_CACHE_KEY = internalStateKey('spanner_token_cache');

/**
 * Default OAuth2 scopes requested for Cloud Spanner tools.
 */
export const SPANNER_DEFAULT_SCOPE: readonly string[] = Object.freeze([
  'https://www.googleapis.com/auth/spanner.admin',
  'https://www.googleapis.com/auth/spanner.data',
]);

/**
 * Configuration options for {@link SpannerCredentialsConfig}.
 */
export type SpannerCredentialsConfigOptions =
  BaseGoogleCredentialsConfigOptions;

const SPANNER_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.spannerCredentialsConfig',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link SpannerCredentialsConfig}.
 */
export function isSpannerCredentialsConfig(
  obj: unknown,
): obj is SpannerCredentialsConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SPANNER_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[
      SPANNER_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL
    ] === true
  );
}

function resolveSpannerScopes(
  options: SpannerCredentialsConfigOptions,
): string[] {
  if (
    options.credentials !== undefined &&
    !isGoogleAuthClient(options.credentials) &&
    options.credentials.scopes?.length
  ) {
    return [...options.credentials.scopes];
  }
  return options.scopes?.length
    ? [...options.scopes]
    : [...SPANNER_DEFAULT_SCOPE];
}

/**
 * Cloud Spanner credentials configuration extending
 * `BaseGoogleCredentialsConfig` with Spanner default scopes and token cache key.
 */
export class SpannerCredentialsConfig extends BaseGoogleCredentialsConfig {
  readonly [SPANNER_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] = true;

  /**
   * OAuth2 scopes applied for Spanner requests.
   */
  override readonly scopes: string[];

  constructor(options: SpannerCredentialsConfigOptions = {}) {
    const tokenCacheKey = options.tokenCacheKey ?? SPANNER_TOKEN_CACHE_KEY;
    const resolvedScopes = resolveSpannerScopes(options);
    const hasCredentialsOrExternalKey =
      options.credentials !== undefined ||
      options.externalAccessTokenKey !== undefined;

    super({
      ...options,
      scopes: hasCredentialsOrExternalKey ? options.scopes : resolvedScopes,
      tokenCacheKey,
    });

    this.scopes = resolvedScopes;
  }
}
