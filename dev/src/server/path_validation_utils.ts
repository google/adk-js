/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, validatePathSegment} from '@google/adk';

const USER_NAMESPACE_PREFIX = 'user:';

/**
 * Validates that a caller-supplied request identifier is a safe single path
 * segment both raw and after trimming, rejecting empty, blank, traversal,
 * null-byte, separator, and drive-qualified values.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 *
 * @param value Caller-supplied path segment.
 * @param fieldName Human-readable field name used in error messages.
 * @throws {InputValidationError} If `value` (raw or trimmed) fails path-segment
 *     validation.
 */
export function validateRequestPathSegment(
  value: string,
  fieldName: string,
): void {
  validatePathSegment(value, fieldName);
  const trimmed = value.trim();
  if (trimmed !== value) {
    validatePathSegment(trimmed, fieldName);
  }
}

/**
 * Returns whether `value` contains any ASCII control character (`0x00-0x1f`,
 * `0x7f`).
 */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 0x2f /* '/' */) {
    end--;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Validates that `url` is a non-empty `http:` or `https:` base URL without
 * control characters, backslashes, embedded credentials, query strings, or
 * fragments, and strips any trailing slashes.
 *
 * @param url Caller-supplied server URL.
 * @param fieldName Human-readable field name used in error messages.
 * @returns The canonicalized URL string without trailing slashes.
 * @throws {InputValidationError} If `url` fails validation.
 */
export function validateServerUrl(
  url: unknown,
  fieldName = 'serverUrl',
): string {
  if (typeof url !== 'string' || url.trim().length === 0) {
    throw new InputValidationError(
      `${fieldName} must be a non-empty http or https URL.`,
    );
  }
  if (hasControlChar(url)) {
    throw new InputValidationError(
      `${fieldName} must not contain control characters.`,
    );
  }
  if (url.includes('\\')) {
    throw new InputValidationError(
      `${fieldName} must not contain backslashes.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new InputValidationError(
      `${fieldName} must be a valid http or https URL.`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InputValidationError(
      `${fieldName} must use the http: or https: protocol.`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InputValidationError(
      `${fieldName} must not contain embedded credentials.`,
    );
  }
  if (
    parsed.search !== '' ||
    parsed.hash !== '' ||
    parsed.href.includes('?') ||
    parsed.href.includes('#')
  ) {
    throw new InputValidationError(
      `${fieldName} must not include a query string or fragment.`,
    );
  }
  return stripTrailingSlashes(parsed.href);
}

const HTTP_OR_HTTPS_PREFIX_RE = /^https?:\/\//i;
const RFC3986_PATH_SEGMENT_RE =
  /^(?:[A-Za-z0-9._~!$&'()*+,;=:@-]|%[0-9A-Fa-f]{2})+$/;

/**
 * Validates and normalizes a reverse-proxy root-relative URL prefix for
 * {@link AdkApiServer}.
 *
 * Trims surrounding whitespace and strips trailing slashes, treating `undefined`,
 * `''`, and `'/'` as unset (`undefined`). Rejects non-root-relative values,
 * control characters, interior whitespace, `'//'`, backslashes, query strings,
 * fragments, characters requiring percent-encoding on the wire, malformed `%`
 * escapes, and `.` / `..` / encoded separator path segments.
 *
 * @throws {InputValidationError} If `rawUrlPrefix` fails validation.
 */
export function validateUrlPrefix(rawUrlPrefix: unknown): string | undefined {
  if (rawUrlPrefix === undefined || rawUrlPrefix === '') {
    return undefined;
  }
  if (typeof rawUrlPrefix !== 'string' || hasControlChar(rawUrlPrefix)) {
    throw new InputValidationError(
      'urlPrefix must be a string without control characters.',
    );
  }
  const trimmed = rawUrlPrefix.trim();
  if (!trimmed) {
    throw new InputValidationError('urlPrefix must not be blank.');
  }
  if (!trimmed.startsWith('/')) {
    throw new InputValidationError(
      "urlPrefix must start with '/' if provided.",
    );
  }
  if (trimmed.includes('//')) {
    throw new InputValidationError('urlPrefix must not contain "//".');
  }
  const normalized = stripTrailingSlashes(trimmed);
  if (!normalized) {
    return undefined;
  }
  for (const segment of normalized.slice(1).split('/')) {
    if (!RFC3986_PATH_SEGMENT_RE.test(segment)) {
      throw new InputValidationError(
        'urlPrefix segments must contain only RFC 3986 path characters or valid %XX escapes.',
      );
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new InputValidationError(
        'urlPrefix contains invalid percent-encoding.',
      );
    }
    if (
      decoded === '.' ||
      decoded === '..' ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      hasControlChar(decoded)
    ) {
      throw new InputValidationError(
        'urlPrefix must not contain ".", "..", encoded separators, or encoded control characters.',
      );
    }
  }
  return normalized;
}

/**
 * Validates and trims Web UI `logoText` and `logoImageUrl` configuration when
 * the debug UI is enabled.
 *
 * Requires both values to be non-empty trimmed strings without control
 * characters, and restricts `logoImageUrl` to `http:` / `https:` URLs (without
 * embedded credentials or backslashes) or safe relative paths without `//`,
 * `\\`, or traversal segments.
 *
 * @throws {InputValidationError} If either logo field is missing, empty,
 *     contains control characters, or uses a disallowed URL/path form.
 */
export function validateLogoConfig(
  rawLogoText: unknown,
  rawLogoImageUrl: unknown,
): {logoText: string; logoImageUrl: string} {
  if (typeof rawLogoText !== 'string' || typeof rawLogoImageUrl !== 'string') {
    throw new InputValidationError(
      'Both --logo-text and --logo-image-url must be defined when using logo config.',
    );
  }
  if (hasControlChar(rawLogoText)) {
    throw new InputValidationError(
      'logoText must not contain control characters.',
    );
  }
  if (hasControlChar(rawLogoImageUrl)) {
    throw new InputValidationError(
      'logoImageUrl must not contain control characters.',
    );
  }

  const logoText = rawLogoText.trim();
  const logoImageUrl = rawLogoImageUrl.trim();
  if (logoText.length === 0 || logoImageUrl.length === 0) {
    throw new InputValidationError(
      'Both --logo-text and --logo-image-url must be defined as non-empty strings when using logo config.',
    );
  }

  return {
    logoText,
    logoImageUrl: validateLogoImageUrl(logoImageUrl),
  };
}

function validateLogoImageUrl(trimmedUrl: string): string {
  if (trimmedUrl.includes('\\')) {
    throw new InputValidationError(
      'logoImageUrl must not contain backslashes.',
    );
  }

  if (trimmedUrl.startsWith('/') || trimmedUrl.startsWith('./')) {
    if (trimmedUrl.includes('//')) {
      throw new InputValidationError(
        'logoImageUrl relative paths must not contain "//".',
      );
    }
    const pathOnly = trimmedUrl.split(/[?#]/, 1)[0];
    if (pathOnly === '/' || pathOnly === './') {
      throw new InputValidationError(
        'logoImageUrl relative path must not be empty.',
      );
    }
    const relativeBody = pathOnly.startsWith('./')
      ? pathOnly.slice(2)
      : pathOnly.slice(1);
    if (relativeBody.split('/').some((seg) => seg === '.' || seg === '..')) {
      throw new InputValidationError(
        'logoImageUrl relative path must not contain traversal segments.',
      );
    }
    let resolved: URL;
    try {
      resolved = new URL(trimmedUrl, 'https://example.invalid');
    } catch {
      throw new InputValidationError(
        'logoImageUrl must be a valid http: or https: URL or safe relative path.',
      );
    }
    if (resolved.origin !== 'https://example.invalid') {
      throw new InputValidationError(
        'logoImageUrl relative path must stay on the same origin.',
      );
    }
    return trimmedUrl;
  }

  if (!HTTP_OR_HTTPS_PREFIX_RE.test(trimmedUrl)) {
    throw new InputValidationError(
      'logoImageUrl must be an http: or https: URL or a safe relative path.',
    );
  }
  const afterScheme = trimmedUrl.slice(trimmedUrl.indexOf('://') + 3);
  const authority = afterScheme.split(/[/?#]/, 1)[0];
  if (authority.includes('@')) {
    throw new InputValidationError(
      'logoImageUrl must not contain embedded credentials.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmedUrl);
  } catch {
    throw new InputValidationError(
      'logoImageUrl must be a valid http: or https: URL.',
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new InputValidationError(
      'logoImageUrl must use the http: or https: protocol.',
    );
  }
  if (parsed.hostname.length === 0) {
    throw new InputValidationError('logoImageUrl must include a hostname.');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new InputValidationError(
      'logoImageUrl must not contain embedded credentials.',
    );
  }
  return trimmedUrl;
}

/**
 * Validates that `value` is a safe single path segment and percent-encodes it
 * for interpolation into a request URL path.
 *
 * @param value Caller-supplied path segment.
 * @param fieldName Human-readable field name used in error messages.
 * @returns The URI-encoded path segment.
 * @throws {InputValidationError} If `value` fails path-segment validation.
 */
export function encodePathSegment(value: string, fieldName: string): string {
  validateRequestPathSegment(value, fieldName);
  return encodeURIComponent(value);
}

/**
 * Validates that a caller-supplied artifact name is a safe relative path of
 * `/`-separated segments, allowing at most one leading `user:` namespace
 * prefix.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 *
 * @param value Caller-supplied artifact name.
 * @param fieldName Human-readable field name used in error messages.
 * @throws {InputValidationError} If `value` is not a non-empty string, has
 *     leading or trailing whitespace, repeats the `user:` prefix, or contains
 *     empty, `.`, or `..` segments, null bytes, backslashes, or drive prefixes.
 */
export function validateArtifactNameSegment(
  value: string,
  fieldName = 'artifactName',
): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${fieldName} must not be empty.`);
  }
  if (value !== value.trim()) {
    throw new InputValidationError(
      `${fieldName} must not have leading or trailing whitespace.`,
    );
  }
  const remainder = value.startsWith(USER_NAMESPACE_PREFIX)
    ? value.slice(USER_NAMESPACE_PREFIX.length)
    : value;
  if (remainder.length === 0) {
    throw new InputValidationError(`${fieldName} must not be empty.`);
  }
  if (remainder !== remainder.trim()) {
    throw new InputValidationError(
      `${fieldName} must not have leading or trailing whitespace.`,
    );
  }
  if (remainder.startsWith(USER_NAMESPACE_PREFIX)) {
    throw new InputValidationError(
      `${fieldName} must not contain repeated '${USER_NAMESPACE_PREFIX}' prefixes.`,
    );
  }
  for (const segment of remainder.split('/')) {
    validateRequestPathSegment(segment, fieldName);
  }
}
