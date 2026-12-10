/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseGoogleCredentialsConfig,
  type BaseGoogleCredentialsConfigOptions,
  type GoogleOAuthCredentials as BaseGoogleOAuthCredentials,
  type GoogleAuthClient,
  type GoogleCredentials,
  type GoogleOAuthCredentialsOptions,
  InputValidationError,
  isGoogleAuthClient,
} from '@google/adk';
import {
  GoogleOAuthCredentialsImpl,
  internalStateKey,
} from '@google/adk/internal';

/**
 * ADK-internal state key used to cache serialized BigQuery OAuth credentials in
 * session state. Prefixed with `__adk_internal_` so caller session ingress
 * cannot pre-seed it and `publicSession`/`publicEvent` redact it on egress.
 */
export const BIGQUERY_TOKEN_CACHE_KEY = internalStateKey(
  'bigquery_token_cache',
);

/**
 * Default OAuth2 scope for BigQuery API requests.
 */
export const BIGQUERY_DEFAULT_SCOPE: readonly string[] = Object.freeze([
  'https://www.googleapis.com/auth/bigquery',
]);

/**
 * OAuth2 scopes requested by default for BigQuery tools.
 */
export const BIGQUERY_SCOPES: readonly string[] = Object.freeze([
  'https://www.googleapis.com/auth/bigquery',
  'https://www.googleapis.com/auth/dataplex.read-write',
]);

/**
 * Structural interface for an authentication client (such as a
 * `google-auth-library` `AuthClient`, `OAuth2Client`, `JWT`, or `GoogleAuth`)
 * that supplies request headers on demand.
 *
 * @deprecated Use `GoogleAuthClient` from `@google/adk` instead.
 */
export type BigQueryAuthClient = GoogleAuthClient;

/**
 * Type guard checking whether a credential object implements
 * `GoogleAuthClient`.
 *
 * @deprecated Use `isGoogleAuthClient` from `@google/adk` instead.
 */
export function isBigQueryAuthClient(
  credentials: unknown,
): credentials is BigQueryAuthClient {
  return isGoogleAuthClient(credentials);
}

/**
 * Google OAuth2 credentials used to authenticate BigQuery requests.
 *
 * @deprecated Use `GoogleOAuthCredentials` from `@google/adk` instead.
 */
export type GoogleOAuthCredentials = BaseGoogleOAuthCredentials;

/**
 * Structural interface matching `google-auth-library`'s `Credentials` token
 * payload. Disallows `GoogleOAuthCredentials` and `GoogleAuthClient` keys so
 * {@link BigQueryCredentials} union branches remain mutually disjoint while
 * accepting `google-auth-library`'s `Credentials`.
 */
export interface GoogleAuthLibraryCredentials {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
  token_type?: string | null;
  id_token?: string | null;
  scope?: string;
  token?: never;
  refreshToken?: never;
  tokenUri?: never;
  clientId?: never;
  clientSecret?: never;
  scopes?: never;
  expiry?: never;
  valid?: never;
  expired?: never;
  refresh?: never;
  toJson?: never;
  getRequestHeaders?: never;
  getAccessToken?: never;
}

/**
 * Credentials accepted by BigQuery tools and client helpers: an OAuth2
 * credential object (`GoogleOAuthCredentials`), a `google-auth-library` token
 * payload (`GoogleAuthLibraryCredentials`), or an auth client that
 * produces request headers (`GoogleAuthClient`).
 *
 * @deprecated Use `GoogleCredentials` from `@google/adk` when passing
 * `GoogleOAuthCredentials` or `GoogleAuthClient` directly.
 */
export type BigQueryCredentials =
  GoogleCredentials | GoogleAuthLibraryCredentials;

function isGoogleAuthLibraryCredentials(
  credentials: unknown,
): credentials is GoogleAuthLibraryCredentials {
  if (typeof credentials !== 'object' || credentials === null) {
    return false;
  }
  if (isGoogleAuthClient(credentials)) {
    return false;
  }
  if (
    'token' in credentials ||
    'refreshToken' in credentials ||
    'valid' in credentials ||
    'expired' in credentials ||
    'refresh' in credentials ||
    'toJson' in credentials
  ) {
    return false;
  }
  return (
    'access_token' in credentials ||
    'refresh_token' in credentials ||
    'expiry_date' in credentials ||
    'token_type' in credentials ||
    'id_token' in credentials ||
    'scope' in credentials
  );
}

/**
 * Normalizes a {@link BigQueryCredentials} value into either a
 * `GoogleAuthClient` or a `GoogleOAuthCredentials` object. Existing
 * `GoogleOAuthCredentials` and `GoogleAuthClient` instances are returned as-is;
 * `google-auth-library` `Credentials` objects are converted into
 * `GoogleOAuthCredentialsImpl`.
 */
export function normalizeBigQueryCredentials(
  credentials: BigQueryCredentials,
  options?: {clientId?: string; clientSecret?: string},
): BaseGoogleOAuthCredentials | GoogleAuthClient {
  if (isGoogleAuthClient(credentials)) {
    return credentials;
  }
  if (isGoogleAuthLibraryCredentials(credentials)) {
    const token =
      typeof credentials.access_token === 'string' &&
      credentials.access_token.length > 0
        ? credentials.access_token
        : undefined;
    const refreshToken =
      typeof credentials.refresh_token === 'string' &&
      credentials.refresh_token.length > 0
        ? credentials.refresh_token
        : undefined;
    const expiresAt =
      typeof credentials.expiry_date === 'number' &&
      Number.isFinite(credentials.expiry_date)
        ? credentials.expiry_date
        : undefined;
    const scopes =
      typeof credentials.scope === 'string' &&
      credentials.scope.trim().length > 0
        ? credentials.scope.trim().split(/\s+/)
        : undefined;
    return new GoogleOAuthCredentialsImpl({
      ...(token !== undefined ? {token} : {}),
      ...(refreshToken !== undefined ? {refreshToken} : {}),
      ...(expiresAt !== undefined ? {expiresAt} : {}),
      ...(scopes !== undefined ? {scopes} : {}),
      ...(options?.clientId !== undefined ? {clientId: options.clientId} : {}),
      ...(options?.clientSecret !== undefined
        ? {clientSecret: options.clientSecret}
        : {}),
    });
  }
  return credentials;
}

/**
 * Options for constructing {@link BigQueryOAuthCredentials}.
 *
 * @deprecated Use `GoogleOAuthCredentialsOptions` from `@google/adk` instead.
 */
export type BigQueryOAuthCredentialsOptions = GoogleOAuthCredentialsOptions;

/**
 * Concrete OAuth2 credentials implementation for BigQuery tools.
 *
 * @deprecated Use `GoogleOAuthCredentials` and `GoogleCredentialsManager`
 *     from `@google/adk` instead.
 */
export class BigQueryOAuthCredentials extends GoogleOAuthCredentialsImpl {}

/**
 * Configuration options for {@link BigQueryCredentialsConfig}.
 */
export interface BigQueryCredentialsConfigOptions extends Omit<
  BaseGoogleCredentialsConfigOptions,
  'credentials' | 'tokenCacheKey'
> {
  /**
   * Pre-existing Google OAuth2 credentials or `google-auth-library` client.
   * Mutually exclusive with `externalAccessTokenKey` and `scopes`. Also
   * mutually exclusive with `clientId` and `clientSecret`, except when
   * providing a `google-auth-library` `GoogleAuthLibraryCredentials`
   * payload that needs `clientId` and `clientSecret` to refresh expired
   * tokens.
   */
  credentials?: BigQueryCredentials;

  /**
   * Session state key holding an external OAuth2 access token. Mutually
   * exclusive with `credentials`, `clientId`, `clientSecret`, and `scopes`.
   *
   * Security: Applications accepting untrusted `stateDelta` or initial session
   * state must populate this key server-side rather than from caller input.
   */
  externalAccessTokenKey?: string;

  /**
   * OAuth2 scopes to request. Defaults to {@link BIGQUERY_SCOPES} when omitted
   * or empty.
   */
  scopes?: readonly string[];
}

const ALLOWED_BIGQUERY_CREDENTIALS_CONFIG_KEYS: ReadonlySet<string> = new Set(
  Object.keys({
    credentials: undefined,
    externalAccessTokenKey: undefined,
    clientId: undefined,
    clientSecret: undefined,
    scopes: undefined,
  } satisfies Record<keyof BigQueryCredentialsConfigOptions, undefined>),
);

const BIGQUERY_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.bigQueryCredentialsConfig',
);

/**
 * Type guard to check if an object is an instance of
 * {@link BigQueryCredentialsConfig}.
 */
export function isBigQueryCredentialsConfig(
  obj: unknown,
): obj is BigQueryCredentialsConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BIGQUERY_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL in obj &&
    obj[BIGQUERY_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] === true
  );
}

function buildBaseCredentialsConfigOptions(
  options: BigQueryCredentialsConfigOptions,
): BaseGoogleCredentialsConfigOptions {
  if (
    options.credentials !== undefined &&
    isGoogleAuthLibraryCredentials(options.credentials)
  ) {
    if (
      options.externalAccessTokenKey !== undefined ||
      Boolean(options.scopes?.length)
    ) {
      throw new Error(
        'If credentials are provided, externalAccessTokenKey and scopes must not be provided.',
      );
    }
    if (
      (options.clientId !== undefined) !==
      (options.clientSecret !== undefined)
    ) {
      throw new Error(
        'When providing clientId or clientSecret alongside google-auth-library Credentials, both clientId and clientSecret must be provided.',
      );
    }
    if (
      options.clientId !== undefined &&
      options.clientSecret !== undefined &&
      (!options.clientId.trim() || !options.clientSecret.trim())
    ) {
      throw new Error(
        'clientId and clientSecret cannot be empty when provided alongside google-auth-library Credentials.',
      );
    }
    const normalizedCredentials = normalizeBigQueryCredentials(
      options.credentials,
      {
        clientId: options.clientId,
        clientSecret: options.clientSecret,
      },
    );
    return {
      credentials: normalizedCredentials,
      tokenCacheKey: BIGQUERY_TOKEN_CACHE_KEY,
    };
  }

  if (
    options.credentials === undefined &&
    options.externalAccessTokenKey === undefined &&
    (!options.clientId?.trim() || !options.clientSecret?.trim())
  ) {
    throw new Error(
      'Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair.',
    );
  }

  return {
    ...options,
    credentials:
      options.credentials !== undefined
        ? normalizeBigQueryCredentials(options.credentials)
        : undefined,
    tokenCacheKey: BIGQUERY_TOKEN_CACHE_KEY,
  };
}

// BaseGoogleCredentialsConfig declares `credentials` as an own data property;
// widening only the setter lets callers assign GoogleAuthLibraryCredentials
// after construction while keeping reads typed as GoogleCredentials.
type BaseGoogleCredentialsConfigWithMutableCredentials = Omit<
  BaseGoogleCredentialsConfig,
  'credentials'
> & {
  get credentials(): GoogleCredentials | undefined;
  set credentials(value: BigQueryCredentials | undefined);
};

const BaseGoogleCredentialsConfigBase = BaseGoogleCredentialsConfig as {
  new (
    options?: BaseGoogleCredentialsConfigOptions,
  ): BaseGoogleCredentialsConfigWithMutableCredentials;
  prototype: BaseGoogleCredentialsConfigWithMutableCredentials;
};

/**
 * Configuration for Google BigQuery API authentication in `GoogleTool`,
 * {@link BigQueryTool}, and {@link BigQueryToolset}.
 */
export class BigQueryCredentialsConfig extends BaseGoogleCredentialsConfigBase {
  readonly [BIGQUERY_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] = true;

  /**
   * OAuth2 scopes to request or apply.
   */
  override scopes: string[];

  constructor(options: BigQueryCredentialsConfigOptions = {}) {
    if (
      typeof options !== 'object' ||
      options === null ||
      Array.isArray(options)
    ) {
      throw new TypeError(
        'BigQueryCredentialsConfig options must be a plain object.',
      );
    }
    const unknownKeys = Object.keys(options).filter(
      (key) => !ALLOWED_BIGQUERY_CREDENTIALS_CONFIG_KEYS.has(key),
    );
    if (unknownKeys.length > 0) {
      throw new InputValidationError(
        `Unknown BigQueryCredentialsConfig option(s): ${unknownKeys.join(', ')}.`,
      );
    }
    const baseOptions = buildBaseCredentialsConfigOptions(options);
    super(baseOptions);

    let currentCredentials = this.credentials;
    Object.defineProperty(this, 'credentials', {
      get: () => currentCredentials,
      set: (value: BigQueryCredentials | undefined) => {
        currentCredentials =
          value !== undefined && isGoogleAuthLibraryCredentials(value)
            ? normalizeBigQueryCredentials(value, {
                clientId: this.clientId,
                clientSecret: this.clientSecret,
              })
            : value;
      },
      enumerable: true,
      configurable: true,
    });

    const resolvedScopes =
      currentCredentials !== undefined &&
      !isGoogleAuthClient(currentCredentials)
        ? currentCredentials.scopes
        : options.scopes;
    this.scopes = resolvedScopes?.length
      ? [...resolvedScopes]
      : [...BIGQUERY_SCOPES];
  }
}
