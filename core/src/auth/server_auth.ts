/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OAuth2Client, type TokenPayload} from 'google-auth-library';
import {createHash, timingSafeEqual} from 'node:crypto';
import type {IncomingHttpHeaders} from 'node:http';
import type {A2aUserBuilder} from '../a2a/agent_to_a2a.js';
import {logger} from '../utils/logger.js';

const DEFAULT_BEARER_USER_ID = 'bearer-token';
const DEFAULT_GOOGLE_ID_TOKEN_ISSUERS: readonly string[] = [
  'https://accounts.google.com',
  'accounts.google.com',
];
const DEFAULT_GOOGLE_IAP_ISSUERS: readonly string[] = [
  'https://cloud.google.com/iap',
];
const GOOGLE_PROJECT_SERVICE_ACCOUNT_DOMAIN_SUFFIX = '.iam.gserviceaccount.com';
const GOOGLE_AUTHORITATIVE_EMAIL_DOMAINS: ReadonlySet<string> = new Set([
  'gmail.com',
  'googlemail.com',
]);
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const JWT_CLOCK_SKEW_SECS = 300;
const DEFAULT_IAP_PUBLIC_KEYS_TTL_MS = 5 * 60 * 1000;
const MAX_IAP_PUBLIC_KEYS_TTL_MS = 24 * 60 * 60 * 1000;
const MIN_IAP_KEY_REFRESH_INTERVAL_MS = 60 * 1000;
const A2A_CALLER_KIND_SYMBOL = Symbol.for('google.adk.a2aCallerKind');

// RFC 6750 bearer token grammar restricted to printable non-whitespace ASCII.
const BEARER_HEADER_RE = /^bearer +([\x21-\x7e]+)$/i;
const HEADER_TOKEN_VALUE_RE = /^[\x21-\x7e]+$/;
const COMPACT_JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const CACHE_CONTROL_NO_CACHE_RE =
  /(?:^|[,\s])(?:no-store|no-cache)(?=$|[,\s=])/i;
const CACHE_CONTROL_MAX_AGE_RE = /(?:^|[,\s])max-age=(\d+)(?=$|[,\s])/i;

/**
 * Minimal HTTP request shape consumed by ADK server authenticators.
 *
 * Compatible with Express `Request`, Node `http.IncomingMessage` (including
 * WebSocket upgrade requests), and A2A requests.
 */
export interface AuthRequestLike {
  /** Incoming HTTP headers keyed by header name. */
  readonly headers: IncomingHttpHeaders;
  /** Optional HTTP method (for example, `'GET'` or `'POST'`). */
  readonly method?: string;
  /** Optional request URL or path. */
  readonly url?: string;
}

/**
 * Authenticated principal returned by an {@link AdkRequestAuthenticator}.
 *
 * Distinguishes an individual end user (`kind: 'user'`) from a shared service
 * or backend-for-frontend principal (`kind: 'service'`). Callers with
 * `kind: 'service'` are permitted for any target `userId` by
 * {@link isUserAuthorizedForTarget}, whereas `kind: 'user'` callers are
 * restricted to resources matching their `userId`.
 */
export type AuthenticatedCaller =
  | {
      readonly authenticated: true;
      readonly kind: 'user';
      readonly userId: string;
      readonly claims?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly authenticated: true;
      readonly kind: 'service';
      readonly userId: string;
      readonly claims?: Readonly<Record<string, unknown>>;
    };

/**
 * Framework-agnostic request authenticator returning an
 * {@link AuthenticatedCaller} on success, or `null`/`undefined` when the
 * request is unauthenticated or rejected.
 */
export type AdkRequestAuthenticator = (
  req: AuthRequestLike,
) =>
  | AuthenticatedCaller
  | null
  | undefined
  | Promise<AuthenticatedCaller | null | undefined>;

/** Options for {@link bearerTokenAuthenticator}. */
export interface BearerTokenAuthenticatorOptions {
  /**
   * Caller identifier returned on authenticated requests.
   *
   * Defaults to `'bearer-token'` when `bindToUser` is `false` or omitted;
   * required and must be non-empty when `bindToUser` is `true`.
   */
  readonly userId?: string;
  /**
   * When `true`, marks the authenticated caller as `kind: 'user'` bound to
   * `userId` instead of `kind: 'service'`.
   */
  readonly bindToUser?: boolean;
}

/** Options for {@link googleIdTokenAuthenticator}. */
export interface GoogleIdTokenAuthenticatorOptions {
  /** Expected JWT audience (`aud` claim) or list of allowed audiences. */
  readonly audience: string | readonly string[];
  /**
   * Allowed JWT issuers (`iss` claim).
   *
   * Defaults to `['https://accounts.google.com', 'accounts.google.com']`. When
   * supplying a custom `oauth2Client` with non-default issuers, configure that
   * `OAuth2Client` with matching `issuers` so `verifyIdToken` accepts them.
   */
  readonly allowedIssuers?: readonly string[];
  /** Optional case-insensitive allowlist of permitted email addresses. */
  readonly allowedEmails?: readonly string[];
  /**
   * Optional case-insensitive allowlist of permitted domains matched against
   * the Google Workspace hosted domain (`hd`) claim.
   *
   * When `hd` is absent, falls back to the domain part of `email` only for
   * single-tenant project service account domains
   * (`<project>.iam.gserviceaccount.com`) and Google consumer domains
   * (`gmail.com`, `googlemail.com`). Unmanaged external emails and multi-tenant
   * default service account domains are rejected; use `allowedEmails` to
   * allowlist specific service accounts.
   */
  readonly allowedDomains?: readonly string[];
  /**
   * Claim used as `AuthenticatedCaller.userId`.
   *
   * Defaults to `'sub'`.
   */
  readonly userIdClaim?: 'sub' | 'email';
  /**
   * Whether `email_verified === true` is required.
   *
   * Defaults to `true` when `userIdClaim === 'email'` or when `allowedEmails`
   * or `allowedDomains` is configured; otherwise `false`.
   */
  readonly requireVerifiedEmail?: boolean;
  /**
   * Optional `OAuth2Client` instance used for token verification.
   *
   * When combined with non-default `allowedIssuers`, construct the client with
   * matching `issuers`.
   */
  readonly oauth2Client?: OAuth2Client;
}

/** Options for {@link googleIapAuthenticator}. */
export interface GoogleIapAuthenticatorOptions {
  /** Expected IAP JWT audience (`aud` claim) or list of allowed audiences. */
  readonly audience: string | readonly string[];
  /**
   * Allowed IAP JWT issuers (`iss` claim).
   *
   * Defaults to `['https://cloud.google.com/iap']`.
   */
  readonly allowedIssuers?: readonly string[];
  /** Optional case-insensitive allowlist of permitted email addresses. */
  readonly allowedEmails?: readonly string[];
  /**
   * Optional case-insensitive allowlist of permitted domains matched against
   * `hd` when present, or the domain part of `email` when `hd` is absent.
   *
   * Standard Google Cloud IAP JWT assertions omit `hd`; restrict IAP IAM
   * policies to your Google Workspace organization or use `allowedEmails`.
   */
  readonly allowedDomains?: readonly string[];
  /**
   * Claim used as `AuthenticatedCaller.userId`.
   *
   * Defaults to `'sub'`.
   */
  readonly userIdClaim?: 'sub' | 'email';
  /** Optional `OAuth2Client` instance used to fetch IAP keys and verify JWTs. */
  readonly oauth2Client?: OAuth2Client;
}

type DomainMatchMode = 'hd-or-google-authoritative-email' | 'hd-or-email';
type EmailVerificationMode =
  'require-true' | 'reject-explicit-false' | 'ignore';

/**
 * Runtime JWT payload extending `google-auth-library`'s `TokenPayload` with
 * standard `nbf` and Google Cloud Identity Platform (`gcip`) claims that exist
 * at runtime but are omitted from `TokenPayload`.
 */
interface GoogleJwtPayload extends TokenPayload {
  readonly nbf?: unknown;
  readonly gcip?: unknown;
}

interface JwtClaimPolicy {
  readonly allowedEmailSet: ReadonlySet<string> | undefined;
  readonly allowedDomainSet: ReadonlySet<string> | undefined;
  readonly domainMatchMode: DomainMatchMode;
  readonly userIdClaim: 'sub' | 'email';
  readonly emailVerificationMode: EmailVerificationMode;
}

function isNonArrayObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isNonArrayObject(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/**
 * Checks whether an authenticated caller may access resources owned by
 * `targetUserId`.
 */
export function isUserAuthorizedForTarget(
  caller: AuthenticatedCaller,
  targetUserId: string,
): boolean {
  if (!isNonArrayObject(caller) || caller.authenticated !== true) {
    return false;
  }
  switch (caller.kind) {
    case 'service':
      return true;
    case 'user':
      return (
        typeof caller.userId === 'string' &&
        typeof targetUserId === 'string' &&
        caller.userId.trim().length > 0 &&
        caller.userId === targetUserId
      );
    default: {
      const exhaustive: never = caller;
      const raw: unknown = exhaustive;
      const rawKind =
        isNonArrayObject(raw) && 'kind' in raw ? raw.kind : undefined;
      const kindLabel = typeof rawKind === 'string' ? rawKind : typeof rawKind;
      throw new Error(`Unknown AuthenticatedCaller kind: ${kindLabel}`);
    }
  }
}

/**
 * Compares two strings in constant time by comparing their SHA-256 digests so
 * neither secret content nor byte length leaks through timing.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const left = createHash('sha256').update(a, 'utf8').digest();
  const right = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(left, right);
}

/**
 * Extracts the bearer credential from an HTTP `Authorization` header using
 * case-insensitive RFC 6750 `Bearer` scheme parsing.
 */
export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | undefined {
  if (typeof authorizationHeader !== 'string') {
    return undefined;
  }
  const match = BEARER_HEADER_RE.exec(authorizationHeader);
  return match ? match[1] : undefined;
}

function getSingleHeader(
  headers: IncomingHttpHeaders | undefined,
  lowerName: string,
): string | undefined {
  if (!isNonArrayObject(headers)) {
    return undefined;
  }
  let matched: string | undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined || key.toLowerCase() !== lowerName) {
      continue;
    }
    if (typeof value !== 'string' || matched !== undefined) {
      return undefined;
    }
    matched = value;
  }
  return matched;
}

function normalizeStringList(params: {
  readonly raw: unknown;
  readonly optionName: string;
  readonly callerName: string;
  readonly allowSingleString?: boolean;
  readonly lowercase?: boolean;
  readonly requireNonEmpty?: boolean;
}): string[] {
  const {
    raw,
    optionName,
    callerName,
    allowSingleString = false,
    lowercase = false,
    requireNonEmpty = false,
  } = params;
  const items: unknown =
    allowSingleString && typeof raw === 'string' ? [raw] : raw;
  if (!Array.isArray(items)) {
    const expected = allowSingleString
      ? 'a non-empty string or array of strings'
      : 'an array of strings';
    throw new TypeError(`${callerName}: ${optionName} must be ${expected}.`);
  }
  const unique = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') {
      throw new TypeError(
        `${callerName}: ${optionName} entries must be strings.`,
      );
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      unique.add(lowercase ? trimmed.toLowerCase() : trimmed);
    }
  }
  if (requireNonEmpty && unique.size === 0) {
    throw new Error(
      `${callerName}: ${optionName} must contain at least one non-empty value.`,
    );
  }
  return [...unique];
}

function parseOptionalLowercaseSet(params: {
  readonly raw: unknown;
  readonly optionName: string;
  readonly callerName: string;
}): Set<string> | undefined {
  if (params.raw === undefined) {
    return undefined;
  }
  return new Set(
    normalizeStringList({
      raw: params.raw,
      optionName: params.optionName,
      callerName: params.callerName,
      lowercase: true,
    }),
  );
}

function parseGoogleJwtConfig(params: {
  readonly options:
    GoogleIdTokenAuthenticatorOptions | GoogleIapAuthenticatorOptions;
  readonly defaultIssuers: readonly string[];
  readonly callerName: string;
  readonly domainMatchMode: DomainMatchMode;
  readonly requireVerifiedEmail?: boolean;
  readonly defaultEmailVerificationModeWhenEmailChecked: Exclude<
    EmailVerificationMode,
    'ignore'
  >;
}) {
  const {
    options,
    defaultIssuers,
    callerName,
    domainMatchMode,
    requireVerifiedEmail,
    defaultEmailVerificationModeWhenEmailChecked,
  } = params;
  if (!isNonArrayObject(options)) {
    throw new TypeError(`${callerName}: options must be an object.`);
  }
  if (
    requireVerifiedEmail !== undefined &&
    typeof requireVerifiedEmail !== 'boolean'
  ) {
    throw new TypeError(
      `${callerName}: requireVerifiedEmail must be a boolean.`,
    );
  }
  const audienceValues = normalizeStringList({
    raw: options.audience,
    optionName: 'audience',
    callerName,
    allowSingleString: true,
    requireNonEmpty: true,
  });
  const issuerValues =
    options.allowedIssuers !== undefined
      ? normalizeStringList({
          raw: options.allowedIssuers,
          optionName: 'allowedIssuers',
          callerName,
          allowSingleString: true,
          requireNonEmpty: true,
        })
      : [...defaultIssuers];
  const allowedEmailSet = parseOptionalLowercaseSet({
    raw: options.allowedEmails,
    optionName: 'allowedEmails',
    callerName,
  });
  const allowedDomainSet = parseOptionalLowercaseSet({
    raw: options.allowedDomains,
    optionName: 'allowedDomains',
    callerName,
  });
  const userIdClaim =
    options.userIdClaim === undefined ? 'sub' : options.userIdClaim;
  if (userIdClaim !== 'sub' && userIdClaim !== 'email') {
    throw new TypeError(`${callerName}: userIdClaim must be 'sub' or 'email'.`);
  }
  const emailRulesActive =
    userIdClaim === 'email' ||
    allowedEmailSet !== undefined ||
    allowedDomainSet !== undefined;
  let emailVerificationMode: EmailVerificationMode;
  if (requireVerifiedEmail === true) {
    emailVerificationMode = 'require-true';
  } else if (requireVerifiedEmail === false) {
    emailVerificationMode = 'ignore';
  } else {
    emailVerificationMode = emailRulesActive
      ? defaultEmailVerificationModeWhenEmailChecked
      : 'ignore';
  }
  const client =
    options.oauth2Client ?? new OAuth2Client({issuers: [...issuerValues]});

  return {
    client,
    audienceValues,
    issuerValues,
    policy: {
      allowedEmailSet,
      allowedDomainSet,
      domainMatchMode,
      userIdClaim,
      emailVerificationMode,
    } satisfies JwtClaimPolicy,
  };
}

function isGoogleAuthoritativeEmailDomain(domain: string): boolean {
  if (GOOGLE_AUTHORITATIVE_EMAIL_DOMAINS.has(domain)) {
    return true;
  }
  if (
    !domain.endsWith(GOOGLE_PROJECT_SERVICE_ACCOUNT_DOMAIN_SUFFIX) ||
    domain.length <= GOOGLE_PROJECT_SERVICE_ACCOUNT_DOMAIN_SUFFIX.length
  ) {
    return false;
  }
  return DNS_LABEL_RE.test(
    domain.slice(
      0,
      domain.length - GOOGLE_PROJECT_SERVICE_ACCOUNT_DOMAIN_SUFFIX.length,
    ),
  );
}

function hasFalseEmailVerified(record: Record<string, unknown>): boolean {
  return (
    Object.hasOwn(record, 'email_verified') &&
    record['email_verified'] !== undefined &&
    record['email_verified'] !== true
  );
}

function hasExplicitUnverifiedEmail(
  payload: GoogleJwtPayload & Record<string, unknown>,
): boolean {
  if (hasFalseEmailVerified(payload)) {
    return true;
  }
  return (
    Object.hasOwn(payload, 'gcip') &&
    isPlainObject(payload.gcip) &&
    hasFalseEmailVerified(payload.gcip)
  );
}

function verifyGoogleJwtClaims(
  payload: GoogleJwtPayload | undefined,
  policy: JwtClaimPolicy,
): AuthenticatedCaller | null {
  if (!isPlainObject(payload)) {
    return null;
  }
  // `google-auth-library` coerces string `iat`/`exp` claims via `Number()`,
  // so enforce finite numeric timestamps explicitly.
  if (
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp)
  ) {
    return null;
  }
  if (Object.hasOwn(payload, 'nbf') && payload.nbf !== undefined) {
    if (
      typeof payload.nbf !== 'number' ||
      !Number.isFinite(payload.nbf) ||
      Date.now() / 1000 + JWT_CLOCK_SKEW_SECS < payload.nbf
    ) {
      return null;
    }
  }
  if (
    policy.emailVerificationMode === 'require-true' &&
    (payload.email_verified !== true || hasExplicitUnverifiedEmail(payload))
  ) {
    return null;
  }
  if (
    policy.emailVerificationMode === 'reject-explicit-false' &&
    hasExplicitUnverifiedEmail(payload)
  ) {
    return null;
  }

  const normalizedEmail =
    typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (
    policy.allowedEmailSet !== undefined &&
    (!normalizedEmail || !policy.allowedEmailSet.has(normalizedEmail))
  ) {
    return null;
  }

  if (policy.allowedDomainSet !== undefined) {
    const hostedDomain =
      typeof payload.hd === 'string' ? payload.hd.trim().toLowerCase() : '';
    let effectiveDomain: string | undefined;
    if (hostedDomain.length > 0) {
      effectiveDomain = hostedDomain;
    } else {
      const emailParts = normalizedEmail.split('@');
      const emailDomain =
        emailParts.length === 2 && emailParts[0] && emailParts[1]
          ? emailParts[1]
          : undefined;
      if (
        emailDomain &&
        (policy.domainMatchMode === 'hd-or-email' ||
          isGoogleAuthoritativeEmailDomain(emailDomain))
      ) {
        effectiveDomain = emailDomain;
      }
    }
    if (!effectiveDomain || !policy.allowedDomainSet.has(effectiveDomain)) {
      return null;
    }
  }

  const rawUserId =
    policy.userIdClaim === 'email' ? payload.email : payload.sub;
  const userId = typeof rawUserId === 'string' ? rawUserId.trim() : '';
  if (!userId) {
    return null;
  }

  const claims: Readonly<Record<string, unknown>> = Object.freeze({...payload});
  return {
    authenticated: true,
    kind: 'user',
    userId,
    claims,
  };
}

/**
 * Creates a request authenticator that verifies an `Authorization: Bearer`
 * shared secret in constant time.
 *
 * Surrounding whitespace on `token` is trimmed; the trimmed token must contain
 * only printable non-whitespace ASCII characters so it can be presented in an
 * RFC 6750 `Bearer` credential. By default, authenticated callers are marked
 * `kind: 'service'` (permitted for any target `userId` by
 * {@link isUserAuthorizedForTarget}) because a shared bearer token identifies a
 * deployment or backend-for-frontend rather than an individual user. Pass
 * `{bindToUser: true, userId}` to bind the token to a single end user
 * (`kind: 'user'`).
 */
export function bearerTokenAuthenticator(
  token: string,
  options?: BearerTokenAuthenticatorOptions,
): AdkRequestAuthenticator {
  if (typeof token !== 'string') {
    throw new TypeError('bearerTokenAuthenticator: token must be a string.');
  }
  const expected = token.trim();
  if (!expected) {
    throw new Error(
      'bearerTokenAuthenticator: token must be a non-empty string.',
    );
  }
  if (!HEADER_TOKEN_VALUE_RE.test(expected)) {
    throw new Error(
      'bearerTokenAuthenticator: token must contain only printable ' +
        'non-whitespace ASCII characters.',
    );
  }
  if (options !== undefined && !isNonArrayObject(options)) {
    throw new TypeError('bearerTokenAuthenticator: options must be an object.');
  }
  if (
    options?.bindToUser !== undefined &&
    typeof options.bindToUser !== 'boolean'
  ) {
    throw new TypeError(
      'bearerTokenAuthenticator: bindToUser must be a boolean.',
    );
  }

  const bindToUser = options?.bindToUser === true;
  let userId = DEFAULT_BEARER_USER_ID;
  if (options?.userId !== undefined) {
    if (typeof options.userId !== 'string') {
      throw new TypeError('bearerTokenAuthenticator: userId must be a string.');
    }
    userId = options.userId.trim();
    if (!userId) {
      throw new Error(
        'bearerTokenAuthenticator: userId must be a non-empty string when provided.',
      );
    }
  } else if (bindToUser) {
    throw new Error(
      'bearerTokenAuthenticator: userId is required when bindToUser is true.',
    );
  }

  return (req: AuthRequestLike): AuthenticatedCaller | null => {
    const presented = extractBearerToken(
      getSingleHeader(req?.headers, 'authorization'),
    );
    const matches = timingSafeEqualStrings(presented ?? '', expected);
    if (presented === undefined || !matches) {
      return null;
    }
    return {
      authenticated: true,
      kind: bindToUser ? 'user' : 'service',
      userId,
    };
  };
}

/**
 * Creates a request authenticator that verifies Google OpenID Connect (OIDC)
 * ID tokens presented in `Authorization: Bearer <id_token>` using
 * `google-auth-library`'s `OAuth2Client`.
 */
export function googleIdTokenAuthenticator(
  options: GoogleIdTokenAuthenticatorOptions,
): AdkRequestAuthenticator {
  const {client, audienceValues, issuerValues, policy} = parseGoogleJwtConfig({
    options,
    defaultIssuers: DEFAULT_GOOGLE_ID_TOKEN_ISSUERS,
    callerName: 'googleIdTokenAuthenticator',
    domainMatchMode: 'hd-or-google-authoritative-email',
    requireVerifiedEmail: options?.requireVerifiedEmail,
    defaultEmailVerificationModeWhenEmailChecked: 'require-true',
  });
  // `OAuth2Client.verifyIdToken` validates `iss` against `client.issuers`
  // instead of taking an `issuers` parameter, and default `OAuth2Client`
  // instances also accept `googleapis.com`.
  const customClientIssuerSet =
    options.oauth2Client !== undefined ? new Set(issuerValues) : undefined;
  const audience =
    audienceValues.length === 1 ? audienceValues[0] : [...audienceValues];

  return async (req: AuthRequestLike): Promise<AuthenticatedCaller | null> => {
    const idToken = extractBearerToken(
      getSingleHeader(req?.headers, 'authorization'),
    );
    if (!idToken || !COMPACT_JWT_RE.test(idToken)) {
      return null;
    }
    let payload: TokenPayload | undefined;
    try {
      const ticket = await client.verifyIdToken({idToken, audience});
      payload = ticket.getPayload();
    } catch {
      logger.debug('Google ID token verification failed.');
      return null;
    }
    if (
      customClientIssuerSet !== undefined &&
      (typeof payload?.iss !== 'string' ||
        !customClientIssuerSet.has(payload.iss))
    ) {
      return null;
    }
    return verifyGoogleJwtClaims(payload, policy);
  };
}

type IapPublicKeysResult = Awaited<
  ReturnType<OAuth2Client['getIapPublicKeysAsync']>
>;
type IapPublicKeys = IapPublicKeysResult['pubkeys'];

function extractJwtHeaderKid(jwt: string): string | undefined {
  if (!COMPACT_JWT_RE.test(jwt)) {
    return undefined;
  }
  try {
    const decoded = Buffer.from(jwt.split('.')[0], 'base64url').toString(
      'utf8',
    );
    const parsed: unknown = JSON.parse(decoded);
    if (
      isPlainObject(parsed) &&
      Object.hasOwn(parsed, 'kid') &&
      typeof parsed['kid'] === 'string' &&
      parsed['kid'].trim().length > 0
    ) {
      return parsed['kid'];
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isValidIapPublicKeys(value: unknown): value is IapPublicKeys {
  if (!isPlainObject(value)) {
    return false;
  }
  const entries = Object.entries(value);
  return (
    entries.length > 0 &&
    entries.every(
      ([, keyMaterial]) =>
        typeof keyMaterial === 'string' && keyMaterial.trim().length > 0,
    )
  );
}

function parseIapCacheTtlMs(res: IapPublicKeysResult['res']): number {
  const cacheControl =
    typeof res?.headers?.get === 'function'
      ? res.headers.get('cache-control')
      : null;
  if (!cacheControl) {
    return DEFAULT_IAP_PUBLIC_KEYS_TTL_MS;
  }
  if (CACHE_CONTROL_NO_CACHE_RE.test(cacheControl)) {
    return 0;
  }
  const match = CACHE_CONTROL_MAX_AGE_RE.exec(cacheControl);
  if (!match) {
    return DEFAULT_IAP_PUBLIC_KEYS_TTL_MS;
  }
  const seconds = Number(match[1]);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return 0;
  }
  return Math.min(seconds * 1000, MAX_IAP_PUBLIC_KEYS_TTL_MS);
}

class IapPublicKeyCache {
  private cachedKeys: IapPublicKeys | undefined;
  private expiresAtMs = 0;
  private lastRefreshAttemptAtMs = -Infinity;
  private inFlight: Promise<IapPublicKeys> | undefined;

  constructor(private readonly client: OAuth2Client) {}

  async getKeys(kid: string): Promise<IapPublicKeys> {
    const now = Date.now();
    if (this.cachedKeys !== undefined && now < this.expiresAtMs) {
      if (Object.hasOwn(this.cachedKeys, kid)) {
        return this.cachedKeys;
      }
      if (this.inFlight !== undefined) {
        return this.inFlight;
      }
      if (now - this.lastRefreshAttemptAtMs < MIN_IAP_KEY_REFRESH_INTERVAL_MS) {
        return this.cachedKeys;
      }
      this.lastRefreshAttemptAtMs = now;
    }
    return this.fetchKeys();
  }

  private fetchKeys(): Promise<IapPublicKeys> {
    this.inFlight ??= this.loadKeys().finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async loadKeys(): Promise<IapPublicKeys> {
    const {pubkeys, res} = await this.client.getIapPublicKeys();
    if (!isValidIapPublicKeys(pubkeys)) {
      throw new Error('Invalid IAP public keys response.');
    }
    const fetchedAt = Date.now();
    const ttlMs = parseIapCacheTtlMs(res);
    this.lastRefreshAttemptAtMs = fetchedAt;
    if (ttlMs > 0) {
      this.cachedKeys = pubkeys;
      this.expiresAtMs = fetchedAt + ttlMs;
    } else {
      this.cachedKeys = undefined;
      this.expiresAtMs = 0;
    }
    return pubkeys;
  }
}

/**
 * Creates a request authenticator that verifies Google Cloud Identity-Aware
 * Proxy (IAP) signed JWT assertions from `X-Goog-IAP-JWT-Assertion` using
 * `google-auth-library`'s `OAuth2Client`.
 *
 * IAP public keys are cached per authenticator instance according to the
 * response `Cache-Control` `max-age` directive (with a bounded fallback TTL
 * and rate-limited refresh on unknown `kid`). Explicit `email_verified: false`
 * (including `gcip.email_verified: false`) claims are rejected whenever
 * email-based rules are active. Unsigned `X-Goog-Authenticated-User-Email`
 * and `X-Goog-Authenticated-User-Id` headers are never trusted.
 */
export function googleIapAuthenticator(
  options: GoogleIapAuthenticatorOptions,
): AdkRequestAuthenticator {
  const {client, audienceValues, issuerValues, policy} = parseGoogleJwtConfig({
    options,
    defaultIssuers: DEFAULT_GOOGLE_IAP_ISSUERS,
    callerName: 'googleIapAuthenticator',
    domainMatchMode: 'hd-or-email',
    // Standard IAP assertions omit `email_verified`, but explicit false values
    // must be rejected whenever email-based rules are active.
    defaultEmailVerificationModeWhenEmailChecked: 'reject-explicit-false',
  });
  const keyCache = new IapPublicKeyCache(client);
  const audience =
    audienceValues.length === 1 ? audienceValues[0] : [...audienceValues];

  return async (req: AuthRequestLike): Promise<AuthenticatedCaller | null> => {
    // Trust only the signed IAP JWT assertion, never unsigned user headers.
    const assertion = getSingleHeader(req?.headers, 'x-goog-iap-jwt-assertion');
    const kid = assertion ? extractJwtHeaderKid(assertion) : undefined;
    if (!assertion || !kid) {
      return null;
    }
    let payload: TokenPayload | undefined;
    try {
      const pubkeys = await keyCache.getKeys(kid);
      const ticket = await client.verifySignedJwtWithCertsAsync(
        assertion,
        pubkeys,
        audience,
        [...issuerValues],
      );
      payload = ticket.getPayload();
    } catch {
      logger.debug('Google Cloud IAP JWT verification failed.');
      return null;
    }
    return verifyGoogleJwtClaims(payload, policy);
  };
}

/**
 * Reads the caller kind attached by {@link toA2aUserBuilder}, or `undefined`
 * when the object was produced by another `UserBuilder`.
 */
export function getA2aCallerKind(
  user: unknown,
): AuthenticatedCaller['kind'] | undefined {
  if (!isNonArrayObject(user)) {
    return undefined;
  }
  const kind = Reflect.get(user, A2A_CALLER_KIND_SYMBOL);
  return kind === 'user' || kind === 'service' ? kind : undefined;
}

/**
 * Adapts an {@link AdkRequestAuthenticator} to `@a2a-js/sdk`'s `UserBuilder`
 * hook.
 */
export function toA2aUserBuilder(
  authenticator: AdkRequestAuthenticator,
): A2aUserBuilder {
  if (typeof authenticator !== 'function') {
    throw new TypeError('toA2aUserBuilder: authenticator must be a function.');
  }
  return async (req) => {
    const caller = await authenticator(req);
    const userName =
      isNonArrayObject(caller) && typeof caller.userId === 'string'
        ? caller.userId.trim()
        : '';
    if (
      !isNonArrayObject(caller) ||
      caller.authenticated !== true ||
      (caller.kind !== 'user' && caller.kind !== 'service') ||
      !userName
    ) {
      throw new Error('A2A request rejected: missing or invalid credentials.');
    }
    const user = {isAuthenticated: true, userName};
    Object.defineProperty(user, A2A_CALLER_KIND_SYMBOL, {
      value: caller.kind,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return user;
  };
}
