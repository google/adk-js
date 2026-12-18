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
 * Session state key used to cache serialized Bigtable OAuth2 credentials inside
 * ADK's protected internal state namespace.
 */
export const BIGTABLE_TOKEN_CACHE_KEY = internalStateKey(
  'bigtable_token_cache',
);

/**
 * Default OAuth2 scopes requested for Cloud Bigtable tools.
 */
export const BIGTABLE_DEFAULT_SCOPE: readonly string[] = Object.freeze([
  'https://www.googleapis.com/auth/bigtable.admin',
  'https://www.googleapis.com/auth/bigtable.data',
]);

/**
 * Configuration options for {@link BigtableCredentialsConfig}.
 */
export type BigtableCredentialsConfigOptions =
  BaseGoogleCredentialsConfigOptions;

const BIGTABLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigtableCredentialsConfig',
);

/**
 * Type guard checking whether an object is an instance of
 * {@link BigtableCredentialsConfig}.
 */
export function isBigtableCredentialsConfig(
  obj: unknown,
): obj is BigtableCredentialsConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGTABLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL in obj &&
    obj[BIGTABLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] === true
  );
}

function resolveBigtableScopes(
  options: BigtableCredentialsConfigOptions,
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
    : [...BIGTABLE_DEFAULT_SCOPE];
}

/**
 * Cloud Bigtable credentials configuration extending
 * `BaseGoogleCredentialsConfig` with Bigtable default scopes and token cache key.
 */
export class BigtableCredentialsConfig extends BaseGoogleCredentialsConfig {
  readonly [BIGTABLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] = true;

  /**
   * OAuth2 scopes applied for Bigtable requests.
   */
  override readonly scopes: string[];

  constructor(options: BigtableCredentialsConfigOptions = {}) {
    const tokenCacheKey = options.tokenCacheKey ?? BIGTABLE_TOKEN_CACHE_KEY;
    const resolvedScopes = resolveBigtableScopes(options);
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
