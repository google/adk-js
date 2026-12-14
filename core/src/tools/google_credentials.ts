/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Context} from '../agents/context.js';
import {AuthCredentialTypes} from '../auth/auth_credential.js';
import type {AuthConfig} from '../auth/auth_tool.js';
import {validateDiscoveryUrl} from '../auth/oauth2/oauth2_discovery.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {
  internalStateKey,
  isInternalStateKey,
} from '../sessions/internal_state.js';
import {formatError} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeOutboundUrl,
  extractUrlAuthority,
} from '../utils/resource_name_validation.js';

/**
 * Default session state key used to cache serialized Google OAuth2
 * credentials inside ADK's protected internal state namespace.
 */
export const GOOGLE_TOKEN_CACHE_KEY = internalStateKey('google_token_cache');

const GOOGLE_OAUTH_AUTHORIZATION_URL =
  'https://accounts.google.com/o/oauth2/auth';
const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const CANONICAL_GOOGLE_TOKEN_URLS: ReadonlySet<string> = new Set([
  GOOGLE_OAUTH_TOKEN_URL,
  'https://oauth2.mtls.googleapis.com/token',
  'https://www.googleapis.com/oauth2/v4/token',
  'https://www.googleapis.com/oauth2/v3/token',
  'https://accounts.google.com/o/oauth2/token',
  'https://accounts.google.com/o/oauth2/v2/token',
]);

/**
 * Clock-skew and in-flight leeway subtracted from token expiry checks, matching
 * ADK's `isTokenExpired` default (60 seconds).
 */
const TOKEN_EXPIRY_LEEWAY_MS = 60_000;

const DANGEROUS_PROTOTYPE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
]);

const BASE_GOOGLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.baseGoogleCredentialsConfig',
);
const GOOGLE_OAUTH_CREDENTIALS_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleOAuthCredentials',
);
const GOOGLE_OAUTH_REFRESH_ERROR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleOAuthRefreshError',
);
const GOOGLE_CREDENTIALS_MANAGER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleCredentialsManager',
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function validateTokenEndpointSyntax(tokenUri: string): void {
  if (!validateDiscoveryUrl(tokenUri)) {
    throw new InputValidationError(
      'OAuth2 token endpoint URL failed security validation.',
    );
  }
  if (tokenUri.includes('?') || tokenUri.includes('#')) {
    throw new InputValidationError(
      'OAuth2 token endpoint URL failed security validation: query strings and fragments are not allowed.',
    );
  }
  if (extractUrlAuthority(tokenUri.trim()).includes('@')) {
    throw new InputValidationError(
      'OAuth2 token endpoint URL failed security validation: embedded credentials are not allowed.',
    );
  }
}

/**
 * Normalizes a {@link BaseGoogleCredentialsConfig.tokenCacheKey} into an
 * unscoped internal key for `AuthConfig.credentialKey`.
 *
 * `AuthHandler` stores auth responses under a `temp:`-scoped state key
 * derived from `credentialKey`, and `isInternalStateKey` strips only one scope
 * prefix. Mapping scoped keys into an unscoped `internalStateKey(...)` keeps
 * the stored auth response key inside ADK's redacted internal namespace.
 */
function toAuthCredentialKey(tokenCacheKey: string): string {
  if (tokenCacheKey.startsWith('user:')) {
    return internalStateKey(`user_${tokenCacheKey.slice('user:'.length)}`);
  }
  if (tokenCacheKey.startsWith('temp:')) {
    return internalStateKey(`temp_${tokenCacheKey.slice('temp:'.length)}`);
  }
  if (tokenCacheKey.startsWith('app:')) {
    return internalStateKey(`app_${tokenCacheKey.slice('app:'.length)}`);
  }
  return isInternalStateKey(tokenCacheKey)
    ? tokenCacheKey
    : internalStateKey(tokenCacheKey);
}

function normalizeExpiry(
  expiry?: string | number | Date,
  expiresAt?: number,
): string | undefined {
  if (expiry !== undefined) {
    if (typeof expiry === 'string') {
      const parsed = Date.parse(expiry);
      return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
    }
    if (typeof expiry === 'number' && Number.isFinite(expiry)) {
      return new Date(expiry).toISOString();
    }
    if (expiry instanceof Date && !Number.isNaN(expiry.getTime())) {
      return expiry.toISOString();
    }
    return undefined;
  }
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt)) {
    return new Date(expiresAt).toISOString();
  }
  return undefined;
}

/**
 * Structural interface for an authentication client (such as a
 * `google-auth-library` `AuthClient`, `OAuth2Client`, `JWT`, or `GoogleAuth`)
 * that supplies request headers on demand.
 */
export interface GoogleAuthClient {
  /**
   * Returns HTTP request headers for authenticating a Google API request.
   */
  getRequestHeaders(
    url?: string | URL,
  ): Promise<Headers | Record<string, string>> | Record<string, string>;

  /**
   * Optional method returning an access token for the current credentials.
   */
  getAccessToken?: () => Promise<
    {token?: string | null} | string | null | undefined
  >;
}

/**
 * Type guard checking whether a credential value implements
 * {@link GoogleAuthClient}.
 */
export function isGoogleAuthClient(
  credentials: unknown,
): credentials is GoogleAuthClient {
  return (
    typeof credentials === 'object' &&
    credentials !== null &&
    'getRequestHeaders' in credentials &&
    typeof credentials.getRequestHeaders === 'function'
  );
}

/**
 * Google OAuth2 credentials used to authenticate Google API requests.
 */
export interface GoogleOAuthCredentials {
  /** OAuth2 access token. */
  token?: string;
  /** OAuth2 refresh token used to obtain a new access token when expired. */
  refreshToken?: string;
  /** Token endpoint URI used to refresh tokens. */
  tokenUri?: string;
  /** OAuth2 client ID associated with the credentials. */
  clientId?: string;
  /** OAuth2 client secret associated with the credentials. */
  clientSecret?: string;
  /** OAuth2 scopes granted to or requested by the credentials. */
  scopes?: string[];
  /** ISO-8601 timestamp string indicating when the access token expires. */
  expiry?: string;
  /** Whether the credentials are currently valid and non-expired. */
  valid?: boolean;
  /** Whether the access token has expired. */
  expired?: boolean;
  /** Refreshes the access token using the refresh token. */
  refresh?: () => void | Promise<void>;
  /** Serializes the credentials to a JSON string for session caching. */
  toJson?: () => string;

  /** Disallows `google-auth-library` `Credentials` keys on OAuth credentials. */
  access_token?: never;
  refresh_token?: never;
  expiry_date?: never;
  token_type?: never;
  id_token?: never;
  scope?: never;
  /** Disallows {@link GoogleAuthClient} keys on OAuth credentials. */
  getRequestHeaders?: never;
  getAccessToken?: never;
}

/**
 * Credentials accepted by Google API tools: an OAuth2 credential object
 * ({@link GoogleOAuthCredentials}) or an auth client that produces request
 * headers ({@link GoogleAuthClient}).
 */
export type GoogleCredentials = GoogleOAuthCredentials | GoogleAuthClient;

/**
 * Raised when refreshing Google OAuth2 credentials fails due to missing
 * refresh fields, an error HTTP response, or a malformed token payload.
 */
export class GoogleOAuthRefreshError extends Error {
  readonly [GOOGLE_OAUTH_REFRESH_ERROR_SIGNATURE_SYMBOL] = true;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GoogleOAuthRefreshError';
    Object.setPrototypeOf(this, GoogleOAuthRefreshError.prototype);
  }
}

/**
 * Type guard checking whether a value is a {@link GoogleOAuthRefreshError}.
 */
export function isGoogleOAuthRefreshError(
  obj: unknown,
): obj is GoogleOAuthRefreshError {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_OAUTH_REFRESH_ERROR_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_OAUTH_REFRESH_ERROR_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Options for constructing {@link GoogleOAuthCredentials} instances.
 */
export interface GoogleOAuthCredentialsOptions {
  /** OAuth2 access token. */
  token?: string;
  /** OAuth2 refresh token. */
  refreshToken?: string;
  /**
   * Token endpoint URI. Accepts any SSRF-validated HTTPS endpoint (not only
   * Google token endpoints), while cached session credentials remain pinned
   * to `'https://oauth2.googleapis.com/token'`. Defaults to
   * `'https://oauth2.googleapis.com/token'`.
   */
  tokenUri?: string;
  /** OAuth2 client ID. */
  clientId?: string;
  /** OAuth2 client secret. */
  clientSecret?: string;
  /** OAuth2 scopes associated with the credential. */
  scopes?: readonly string[];
  /** Access token expiry as an ISO-8601 string, epoch milliseconds, or `Date`. */
  expiry?: string | number | Date;
  /** Access token expiry in epoch milliseconds (`OAuth2Auth.expiresAt`). */
  expiresAt?: number;
  /** Whether the credential is currently valid. */
  valid?: boolean;
  /** Whether the credential is expired. */
  expired?: boolean;
  /** Optional custom refresh callback used to obtain a fresh token. */
  refreshHandler?: () => Promise<{
    token: string;
    refreshToken?: string;
    expiry?: string | number | Date;
    expiresAt?: number;
    expiresIn?: number;
  }>;
}

/**
 * Serialized form of OAuth2 credentials stored in the session cache. Uses the
 * field names of Google's authorized user JSON format and omits `client_secret`.
 */
interface SerializedOAuthCredentials {
  token?: string;
  refresh_token?: string;
  token_uri?: string;
  client_id?: string;
  scopes?: string[];
  expiry?: string;
}

function serializeCredentials(creds: GoogleOAuthCredentials): string {
  if (creds.toJson) {
    return creds.toJson();
  }
  const serialized: SerializedOAuthCredentials = {
    token: creds.token,
    refresh_token: creds.refreshToken,
    token_uri: creds.tokenUri ?? GOOGLE_OAUTH_TOKEN_URL,
    client_id: creds.clientId,
    scopes: creds.scopes ? [...creds.scopes] : undefined,
    expiry: creds.expiry,
  };
  return JSON.stringify(serialized);
}

function isExpiryPastWithLeeway(expiry: string | undefined): boolean {
  if (expiry === undefined) {
    return false;
  }
  const expiryMs = Date.parse(expiry);
  if (Number.isNaN(expiryMs)) {
    return false;
  }
  return expiryMs - TOKEN_EXPIRY_LEEWAY_MS <= Date.now();
}

function isCredentialsExpired(creds: GoogleOAuthCredentials): boolean {
  return creds.expired ?? isExpiryPastWithLeeway(creds.expiry);
}

function isCredentialsValid(creds: GoogleOAuthCredentials): boolean {
  return creds.valid ?? (Boolean(creds.token) && !isCredentialsExpired(creds));
}

function isOAuthCredentialObject(creds: GoogleOAuthCredentials): boolean {
  return (
    isGoogleOAuthCredentialsImpl(creds) ||
    creds.token !== undefined ||
    creds.refreshToken !== undefined ||
    creds.tokenUri !== undefined ||
    creds.clientId !== undefined ||
    creds.clientSecret !== undefined ||
    creds.expiry !== undefined ||
    creds.scopes !== undefined
  );
}

/**
 * Type guard checking whether a value is a {@link GoogleOAuthCredentialsImpl}.
 */
export function isGoogleOAuthCredentialsImpl(
  obj: unknown,
): obj is GoogleOAuthCredentialsImpl {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_OAUTH_CREDENTIALS_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_OAUTH_CREDENTIALS_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Concrete OAuth2 credentials implementation for Google API tools.
 */
export class GoogleOAuthCredentialsImpl implements GoogleOAuthCredentials {
  readonly [GOOGLE_OAUTH_CREDENTIALS_SIGNATURE_SYMBOL] = true;

  token?: string;
  refreshToken?: string;
  tokenUri: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  expiry?: string;
  private explicitExpired?: boolean;
  private explicitValid?: boolean;
  private readonly refreshHandler?: GoogleOAuthCredentialsOptions['refreshHandler'];

  constructor(options: GoogleOAuthCredentialsOptions = {}) {
    this.token = options.token;
    this.refreshToken = options.refreshToken;
    this.tokenUri = options.tokenUri ?? GOOGLE_OAUTH_TOKEN_URL;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.scopes = options.scopes ? [...options.scopes] : undefined;
    this.expiry = normalizeExpiry(options.expiry, options.expiresAt);
    this.explicitExpired = options.expired;
    this.explicitValid = options.valid;
    this.refreshHandler = options.refreshHandler;
  }

  /**
   * Whether the access token has expired. Computed from {@link expiry} with a
   * 60-second leeway unless explicitly overridden.
   */
  get expired(): boolean {
    if (this.explicitExpired !== undefined) {
      return this.explicitExpired;
    }
    return isExpiryPastWithLeeway(this.expiry);
  }

  set expired(value: boolean) {
    this.explicitExpired = value;
  }

  /**
   * Whether the credentials have a non-empty access token and are not expired.
   */
  get valid(): boolean {
    if (this.explicitValid !== undefined) {
      return this.explicitValid;
    }
    return Boolean(this.token) && !this.expired;
  }

  set valid(value: boolean) {
    this.explicitValid = value;
  }

  /**
   * Refreshes the OAuth2 access token using the configured refresh handler or
   * token endpoint. Accepts any SSRF-validated HTTPS `tokenUri` (skipping DNS
   * resolution for Google's canonical OAuth2 token endpoints), while cached
   * session credentials created via {@link GoogleCredentialsManager} remain
   * pinned to `'https://oauth2.googleapis.com/token'`.
   */
  async refresh(): Promise<void> {
    if (this.refreshHandler) {
      const refreshed = await this.refreshHandler();
      this.token = refreshed.token;
      if (refreshed.refreshToken !== undefined) {
        this.refreshToken = refreshed.refreshToken;
      }
      if (refreshed.expiry !== undefined || refreshed.expiresAt !== undefined) {
        this.expiry = normalizeExpiry(refreshed.expiry, refreshed.expiresAt);
      } else if (
        typeof refreshed.expiresIn === 'number' &&
        Number.isFinite(refreshed.expiresIn)
      ) {
        this.expiry = new Date(
          Date.now() + refreshed.expiresIn * 1000,
        ).toISOString();
      } else {
        this.expiry = undefined;
      }
      this.explicitExpired = undefined;
      this.explicitValid = undefined;
      return;
    }

    validateTokenEndpointSyntax(this.tokenUri);
    if (!this.refreshToken) {
      throw new GoogleOAuthRefreshError(
        'Cannot refresh credentials without a refresh token.',
      );
    }
    if (!this.clientId || !this.clientSecret) {
      throw new GoogleOAuthRefreshError(
        'Cannot refresh credentials without clientId and clientSecret.',
      );
    }

    let validatedTokenUrl: URL;
    if (CANONICAL_GOOGLE_TOKEN_URLS.has(this.tokenUri)) {
      validatedTokenUrl = new URL(this.tokenUri);
    } else {
      try {
        validatedTokenUrl = await assertSafeOutboundUrl(this.tokenUri, {
          requireHttps: true,
          allowUnresolvedInBrowser: true,
        });
      } catch (error: unknown) {
        if (error instanceof InputValidationError) {
          throw new InputValidationError(
            `OAuth2 token endpoint URL failed security validation: ${error.message}`,
            {cause: error},
          );
        }
        throw error;
      }
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.refreshToken,
      client_id: this.clientId,
      client_secret: this.clientSecret,
    });
    const response = await fetch(validatedTokenUrl.href, {
      method: 'POST',
      headers: {'Content-Type': 'application/x-www-form-urlencoded'},
      body: body.toString(),
      redirect: 'error',
    });
    if (!response.ok) {
      throw new GoogleOAuthRefreshError(
        `Failed to refresh OAuth2 token: HTTP ${response.status}.`,
      );
    }

    let rawPayload: unknown;
    try {
      rawPayload = await response.json();
    } catch (error: unknown) {
      throw new GoogleOAuthRefreshError(
        'Token refresh response was not valid JSON.',
        {cause: error},
      );
    }
    if (!isPlainObject(rawPayload)) {
      throw new GoogleOAuthRefreshError(
        'Token refresh response must be a JSON object.',
      );
    }

    const accessToken = optionalString(rawPayload['access_token']);
    if (!accessToken) {
      throw new GoogleOAuthRefreshError(
        'Token refresh response did not contain access_token.',
      );
    }

    this.token = accessToken;
    const refreshToken = optionalString(rawPayload['refresh_token']);
    if (refreshToken !== undefined && refreshToken.length > 0) {
      this.refreshToken = refreshToken;
    }
    const expiresIn = optionalNumber(rawPayload['expires_in']);
    const rawExpiry = rawPayload['expiry'];
    const rawExpiresAt = optionalNumber(rawPayload['expires_at']);
    if (expiresIn !== undefined) {
      this.expiry = new Date(Date.now() + expiresIn * 1000).toISOString();
    } else if (typeof rawExpiry === 'string' || typeof rawExpiry === 'number') {
      this.expiry = normalizeExpiry(rawExpiry);
    } else if (rawExpiresAt !== undefined) {
      this.expiry = normalizeExpiry(undefined, rawExpiresAt);
    } else {
      this.expiry = undefined;
    }
    this.explicitExpired = undefined;
    this.explicitValid = undefined;
  }

  /**
   * Serializes the credentials to a JSON string for session caching without
   * persisting `client_secret`.
   */
  toJson(): string {
    const serialized: SerializedOAuthCredentials = {
      token: this.token,
      refresh_token: this.refreshToken,
      token_uri: this.tokenUri,
      client_id: this.clientId,
      scopes: this.scopes ? [...this.scopes] : undefined,
      expiry: this.expiry,
    };
    return JSON.stringify(serialized);
  }
}

/**
 * Configuration options for {@link BaseGoogleCredentialsConfig}.
 */
export interface BaseGoogleCredentialsConfigOptions {
  /**
   * Existing auth credentials or auth client. Mutually exclusive with
   * `externalAccessTokenKey`, `clientId`, `clientSecret`, and `scopes`.
   */
  credentials?: GoogleCredentials;

  /**
   * Session state key holding an external OAuth2 access token. Mutually
   * exclusive with `credentials`, `clientId`, `clientSecret`, and `scopes`.
   */
  externalAccessTokenKey?: string;

  /** OAuth2 client ID used for the interactive OAuth2 flow. */
  clientId?: string;

  /** OAuth2 client secret used for the interactive OAuth2 flow. */
  clientSecret?: string;

  /** OAuth2 scopes to request. */
  scopes?: readonly string[];

  /**
   * Session state key used to cache OAuth2 credentials. Must belong to ADK's
   * internal state namespace (`'__adk_internal_*'`, `'user:__adk_internal_*'`,
   * or `'temp:__adk_internal_*'`) and must not use the `app:` scope prefix.
   * Defaults to `'__adk_internal_google_token_cache'`.
   */
  tokenCacheKey?: string;
}

/**
 * Type guard checking whether an object is an instance of
 * {@link BaseGoogleCredentialsConfig}.
 */
export function isBaseGoogleCredentialsConfig(
  obj: unknown,
): obj is BaseGoogleCredentialsConfig {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_GOOGLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL in obj &&
    obj[BASE_GOOGLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Base Google Credentials Configuration for Google API tools.
 */
export class BaseGoogleCredentialsConfig {
  readonly [BASE_GOOGLE_CREDENTIALS_CONFIG_SIGNATURE_SYMBOL] = true;

  credentials?: GoogleCredentials;
  externalAccessTokenKey?: string;
  clientId?: string;
  clientSecret?: string;
  scopes?: string[];
  readonly tokenCacheKey: string;

  constructor(options: BaseGoogleCredentialsConfigOptions = {}) {
    const hasScopes = Boolean(options.scopes?.length);

    if (options.credentials !== undefined) {
      if (
        options.externalAccessTokenKey !== undefined ||
        options.clientId !== undefined ||
        options.clientSecret !== undefined ||
        hasScopes
      ) {
        throw new Error(
          'If credentials are provided, externalAccessTokenKey, clientId, clientSecret, and scopes must not be provided.',
        );
      }
    } else if (options.externalAccessTokenKey !== undefined) {
      if (
        typeof options.externalAccessTokenKey !== 'string' ||
        options.externalAccessTokenKey.trim().length === 0
      ) {
        throw new Error('externalAccessTokenKey must be a non-empty string.');
      }
      if (DANGEROUS_PROTOTYPE_KEYS.has(options.externalAccessTokenKey.trim())) {
        throw new Error(
          `externalAccessTokenKey cannot be a reserved key: ${options.externalAccessTokenKey}.`,
        );
      }
      if (
        options.clientId !== undefined ||
        options.clientSecret !== undefined ||
        hasScopes
      ) {
        throw new Error(
          'If externalAccessTokenKey is provided, clientId, clientSecret, and scopes must not be provided.',
        );
      }
    } else if (!options.clientId || !options.clientSecret) {
      throw new Error(
        'Must provide one of credentials, externalAccessTokenKey, or clientId and clientSecret pair.',
      );
    }

    let resolvedTokenCacheKey = GOOGLE_TOKEN_CACHE_KEY;
    if (options.tokenCacheKey !== undefined) {
      if (typeof options.tokenCacheKey !== 'string') {
        throw new Error('tokenCacheKey must be a non-empty string.');
      }
      const trimmed = options.tokenCacheKey.trim();
      if (trimmed.length === 0) {
        throw new Error('tokenCacheKey must be a non-empty string.');
      }
      if (DANGEROUS_PROTOTYPE_KEYS.has(trimmed)) {
        throw new Error(
          `tokenCacheKey cannot be a reserved key: ${options.tokenCacheKey}.`,
        );
      }
      if (trimmed.startsWith('app:')) {
        throw new Error(
          'tokenCacheKey cannot use the app: prefix because cached credentials must not be shared across users.',
        );
      }
      if (!isInternalStateKey(trimmed)) {
        throw new Error(
          "tokenCacheKey must belong to ADK internal state (prefix with '__adk_internal_', 'user:__adk_internal_', or 'temp:__adk_internal_').",
        );
      }
      resolvedTokenCacheKey = trimmed;
    }

    this.credentials = options.credentials;
    this.externalAccessTokenKey = options.externalAccessTokenKey;
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.scopes = options.scopes ? [...options.scopes] : undefined;
    this.tokenCacheKey = resolvedTokenCacheKey;

    if (
      this.credentials !== undefined &&
      !isGoogleAuthClient(this.credentials)
    ) {
      this.clientId = this.credentials.clientId;
      this.clientSecret = this.credentials.clientSecret;
      if (this.credentials.scopes) {
        this.scopes = [...this.credentials.scopes];
      }
    }
  }
}

/**
 * Type guard checking whether an object is an instance of
 * {@link GoogleCredentialsManager}.
 */
export function isGoogleCredentialsManager(
  obj: unknown,
): obj is GoogleCredentialsManager {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_CREDENTIALS_MANAGER_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_CREDENTIALS_MANAGER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Manages Google API credentials with automatic refresh, session-state
 * caching, and OAuth2 authorization code flow handling.
 */
export class GoogleCredentialsManager {
  readonly [GOOGLE_CREDENTIALS_MANAGER_SIGNATURE_SYMBOL] = true;

  private readonly inFlightRefreshes = new Map<
    string,
    Promise<GoogleOAuthCredentials | undefined>
  >();
  private readonly objectIds = new WeakMap<object, number>();
  private nextObjectId = 1;

  constructor(readonly credentialsConfig: BaseGoogleCredentialsConfig) {}

  private getObjectId(obj: object | undefined): string {
    if (!obj) {
      return 'none';
    }
    let id = this.objectIds.get(obj);
    if (id === undefined) {
      id = this.nextObjectId++;
      this.objectIds.set(obj, id);
    }
    return String(id);
  }

  /**
   * Builds a {@link GoogleOAuthCredentials} instance from parsed cache JSON in
   * Google's authorized user format, pinning `tokenUri` to Google's OAuth2
   * token endpoint rather than trusting `data['token_uri']`.
   */
  fromAuthorizedUserInfo(
    data: Record<string, unknown>,
    scopes?: readonly string[],
  ): GoogleOAuthCredentials {
    const rawScopes = data['scopes'];
    const resolvedScopes = Array.isArray(rawScopes)
      ? rawScopes.filter((s): s is string => typeof s === 'string')
      : scopes
        ? [...scopes]
        : this.credentialsConfig.scopes
          ? [...this.credentialsConfig.scopes]
          : undefined;
    const rawExpiry = data['expiry'];
    const rawExpiresAt = optionalNumber(data['expires_at']);
    const expiry =
      typeof rawExpiry === 'string' || typeof rawExpiry === 'number'
        ? normalizeExpiry(rawExpiry)
        : normalizeExpiry(undefined, rawExpiresAt);

    return this.createOAuthCredentials({
      token: optionalString(data['token']),
      refreshToken: optionalString(data['refresh_token']),
      tokenUri: GOOGLE_OAUTH_TOKEN_URL,
      clientId:
        optionalString(data['client_id']) ?? this.credentialsConfig.clientId,
      clientSecret:
        optionalString(data['client_secret']) ??
        this.credentialsConfig.clientSecret,
      scopes: resolvedScopes,
      ...(expiry !== undefined ? {expiry} : {}),
    });
  }

  /**
   * Creates a {@link GoogleOAuthCredentials} instance from the given options.
   */
  createOAuthCredentials(
    options: GoogleOAuthCredentialsOptions,
  ): GoogleOAuthCredentials {
    return new GoogleOAuthCredentialsImpl(options);
  }

  /**
   * Retrieves valid credentials from state cache, existing config, token
   * refresh, or an interactive OAuth2 authorization code flow.
   *
   * @returns The credentials, or `undefined` while user authorization is pending.
   */
  async getValidCredentials(
    toolContext?: Context,
  ): Promise<GoogleCredentials | undefined> {
    const externalAccessTokenKey =
      this.credentialsConfig.externalAccessTokenKey;
    if (externalAccessTokenKey !== undefined) {
      const accessToken = toolContext?.state.get<unknown>(
        externalAccessTokenKey,
      );
      if (typeof accessToken === 'string' && accessToken.length > 0) {
        return this.createOAuthCredentials({token: accessToken});
      }
      throw new Error(
        `externalAccessTokenKey is provided but no access token found in toolContext.state with key ${externalAccessTokenKey}.`,
      );
    }

    const cacheKey = this.credentialsConfig.tokenCacheKey;
    const credsJson = toolContext?.state.get<unknown>(cacheKey);
    let creds: GoogleCredentials | undefined;
    let fromCache = false;

    if (typeof credsJson === 'string' && credsJson.length > 0) {
      try {
        const credsData: unknown = JSON.parse(credsJson);
        if (!isPlainObject(credsData)) {
          throw new Error('Cached credentials JSON must be an object.');
        }
        creds = this.fromAuthorizedUserInfo(
          credsData,
          this.credentialsConfig.scopes,
        );
        fromCache = true;
      } catch (error: unknown) {
        logger.debug(
          'Failed to deserialize cached Google credentials; discarding cached state.',
          formatError(error),
        );
        creds = undefined;
      }
    }

    if (!creds) {
      creds = this.credentialsConfig.credentials;
    }

    if (!creds) {
      return this.performOAuthFlow(toolContext);
    }

    if (isGoogleAuthClient(creds)) {
      return creds;
    }

    if (!isOAuthCredentialObject(creds)) {
      if (!isCredentialsValid(creds) && typeof creds.refresh === 'function') {
        try {
          await creds.refresh();
        } catch (error: unknown) {
          logger.debug(
            'Non-OAuth credential refresh failed:',
            formatError(error),
          );
        }
      }
      return creds;
    }

    if (isCredentialsValid(creds)) {
      return creds;
    }

    if (
      (isCredentialsExpired(creds) || !creds.token) &&
      creds.refreshToken !== undefined &&
      creds.refreshToken.length > 0
    ) {
      const refreshed = await this.refreshWithDeduplication(
        creds,
        fromCache,
        cacheKey,
        toolContext,
      );
      if (refreshed) {
        return refreshed;
      }
    }

    return this.performOAuthFlow(toolContext);
  }

  private async refreshWithDeduplication(
    creds: GoogleOAuthCredentials,
    fromCache: boolean,
    cacheKey: string,
    toolContext?: Context,
  ): Promise<GoogleOAuthCredentials | undefined> {
    const cacheScope =
      toolContext?.invocationContext?.session?.state ?? toolContext?.state;
    const scopeId = fromCache
      ? `cache:${this.getObjectId(cacheScope)}:${cacheKey}`
      : `cred:${this.getObjectId(creds)}`;
    const dedupeKey = `${scopeId}:${creds.refreshToken ?? ''}`;

    const existing = this.inFlightRefreshes.get(dedupeKey);
    if (existing) {
      return existing;
    }

    const promise = this.refreshCredentials(
      creds,
      fromCache,
      cacheKey,
      toolContext,
    ).finally(() => {
      if (this.inFlightRefreshes.get(dedupeKey) === promise) {
        this.inFlightRefreshes.delete(dedupeKey);
      }
    });
    this.inFlightRefreshes.set(dedupeKey, promise);
    return promise;
  }

  private async refreshCredentials(
    creds: GoogleOAuthCredentials,
    fromCache: boolean,
    cacheKey: string,
    toolContext?: Context,
  ): Promise<GoogleOAuthCredentials | undefined> {
    try {
      if (typeof creds.refresh === 'function') {
        await creds.refresh();
      } else {
        const tokenUri = creds.tokenUri ?? GOOGLE_OAUTH_TOKEN_URL;
        const isGoogleTokenUri = CANONICAL_GOOGLE_TOKEN_URLS.has(tokenUri);
        const clientId =
          creds.clientId ??
          (isGoogleTokenUri ? this.credentialsConfig.clientId : undefined);
        const clientSecret =
          creds.clientSecret ??
          (isGoogleTokenUri ? this.credentialsConfig.clientSecret : undefined);
        const impl = new GoogleOAuthCredentialsImpl({
          token: creds.token,
          refreshToken: creds.refreshToken,
          tokenUri,
          clientId,
          clientSecret,
          scopes: creds.scopes,
          expiry: creds.expiry,
        });
        await impl.refresh();
        creds.token = impl.token;
        creds.expiry = impl.expiry;
        if (impl.refreshToken !== undefined) {
          creds.refreshToken = impl.refreshToken;
        }
        if ('valid' in creds) {
          creds.valid = impl.valid;
        }
        if ('expired' in creds) {
          creds.expired = impl.expired;
        }
      }

      if (isCredentialsValid(creds)) {
        // Only write back credentials that came from this user's session
        // cache. Developer-configured credentials must not be copied into
        // end-user session state.
        if (fromCache) {
          toolContext?.state.set(cacheKey, serializeCredentials(creds));
        }
        return creds;
      }
    } catch (error: unknown) {
      if (!isGoogleOAuthRefreshError(error)) {
        throw error;
      }
      logger.warn(
        'Failed to refresh expired Google credentials:',
        formatError(error),
      );
    }

    return undefined;
  }

  private async performOAuthFlow(
    toolContext?: Context,
  ): Promise<GoogleOAuthCredentials | undefined> {
    if (!toolContext) {
      return undefined;
    }

    const scopesMap: Record<string, string> = {};
    for (const scope of this.credentialsConfig.scopes ?? []) {
      Object.defineProperty(scopesMap, scope, {
        value: `Access to ${scope}`,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    const authConfig: AuthConfig = {
      credentialKey: toAuthCredentialKey(this.credentialsConfig.tokenCacheKey),
      authScheme: {
        type: 'oauth2',
        flows: {
          authorizationCode: {
            authorizationUrl: GOOGLE_OAUTH_AUTHORIZATION_URL,
            tokenUrl: GOOGLE_OAUTH_TOKEN_URL,
            scopes: scopesMap,
          },
        },
      },
      rawAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {
          clientId: this.credentialsConfig.clientId,
          clientSecret: this.credentialsConfig.clientSecret,
        },
      },
    };

    // The async variant, because this reads `oauth2.accessToken` straight off
    // the result: the sign-in response is stored unexchanged when the request
    // event it came back through carried no client secret, and only this
    // completes that exchange.
    const authResponse = await toolContext.getAuthResponseAsync(authConfig);
    if (authResponse) {
      const oauth2 = authResponse.oauth2;
      if (!oauth2) {
        throw new Error('The OAuth response has no OAuth2 credential.');
      }
      const expiry =
        oauth2.expiresAt !== undefined
          ? normalizeExpiry(undefined, oauth2.expiresAt)
          : typeof oauth2.expiresIn === 'number' &&
              Number.isFinite(oauth2.expiresIn)
            ? new Date(Date.now() + oauth2.expiresIn * 1000).toISOString()
            : undefined;
      const creds = this.createOAuthCredentials({
        token: oauth2.accessToken,
        refreshToken: oauth2.refreshToken,
        tokenUri: GOOGLE_OAUTH_TOKEN_URL,
        clientId: this.credentialsConfig.clientId,
        clientSecret: this.credentialsConfig.clientSecret,
        scopes: this.credentialsConfig.scopes
          ? [...this.credentialsConfig.scopes]
          : undefined,
        ...(expiry !== undefined ? {expiry} : {}),
      });

      toolContext.state.set(
        this.credentialsConfig.tokenCacheKey,
        serializeCredentials(creds),
      );

      return creds;
    }

    toolContext.requestCredential(authConfig);
    return undefined;
  }
}
