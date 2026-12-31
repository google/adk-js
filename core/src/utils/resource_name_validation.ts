/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Platform-neutral validation helpers for filesystem path segments, URL path
 * segments, GCP identifiers and resource names, GCS artifact keys, and
 * SSRF-guarded outbound URLs.
 *
 * This module contains no static `node:*` imports so browser bundles can import
 * its synchronous validators without pulling in Node built-ins.
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {isBrowser} from './env_aware_utils.js';
import {
  isHttpUrl,
  isInternalDomainHostname,
  isIpAddress,
  isLocalhostHostname,
  isNonGlobalAddress,
  normalizeHost,
  resolveHostAddresses,
  stripTrailingDots,
} from './ssrf_guard.js';

const DEFAULT_MAX_URL_SEGMENT_LENGTH = 256;
const DEFAULT_MAX_GCP_RESOURCE_ID_LENGTH = 128;
const MAX_GCP_PROJECT_ID_LENGTH = 128;
const MAX_RESOURCE_NAME_LENGTH = 256;
const MAX_GCP_RESOURCE_PATH_LENGTH = 2048;
const MAX_GCS_BUCKET_LABEL_LENGTH = 63;
/** Maximum allowed hostname length per RFC 1035. */
export const MAX_HOSTNAME_LENGTH = 255;
const USER_NAMESPACE_PREFIX = 'user:';
const RESERVED_METADATA_FILENAME = 'metadata.json';

const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const WHITESPACE_RE = /\s/;
const GCP_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GCP_DOMAIN_LABEL_PATTERN = '[A-Za-z0-9]+(?:-+[A-Za-z0-9]+)*';
/**
 * Regex source for a legacy GCP domain prefix (`example.com`) composed of two
 * or more dot-separated, alphanumeric-bounded labels.
 */
export const GCP_DOMAIN_PREFIX_PATTERN = `${GCP_DOMAIN_LABEL_PATTERN}(?:\\.${GCP_DOMAIN_LABEL_PATTERN})+`;
const GCP_DOMAIN_SCOPED_PROJECT_ID_RE = new RegExp(
  `^${GCP_DOMAIN_PREFIX_PATTERN}:[A-Za-z0-9][A-Za-z0-9._-]*$`,
);
const GCP_LOCATION_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const GCP_RESOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const GCP_RESOURCE_ID_ALLOW_DOT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GCP_COLLECTION_LITERAL_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const GCP_ACTION_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const NUMERIC_ID_RE = /^\d+$/;
/** Pattern matching valid Vertex AI Agent Engine short session IDs. */
export const VERTEX_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,256}$/;

/**
 * Pattern matching safe single-segment identifiers for artifact `appName`,
 * `userId`, and `sessionId` keys.
 *
 * Allows identifier characters such as `+`, `:`, spaces, Unicode, and
 * non-traversal leading dots while rejecting `.`, `..`, empty or
 * whitespace-only values, drive prefixes (`^[A-Za-z]:`), `/`, `\`, and
 * control characters.
 */
export const SAFE_ARTIFACT_SEGMENT_RE =
  /^(?!\.\.?$)(?!\s*$)(?![A-Za-z]:)[^/\\\p{Cc}]{1,256}$/u;

/**
 * Pattern matching valid Google Cloud Storage bucket names.
 */
export const GCS_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;

/** Options for {@link assertSafeUrlSegment}. */
export interface AssertSafeUrlSegmentOptions {
  /** Maximum allowed character length. Defaults to `256`. */
  maxLength?: number;
  /** Whether `:` is permitted in the segment. Defaults to `false`. */
  allowColon?: boolean;
  /**
   * Whether `.` is permitted in the segment (exact `.` and `..` remain
   * rejected). Defaults to `true`.
   */
  allowDot?: boolean;
}

/** Options for {@link assertSafeGcpResourceId}. */
export interface AssertSafeGcpResourceIdOptions {
  /** Whether single dots (`.`) are permitted in the ID. Defaults to `false`. */
  allowDot?: boolean;
  /** Maximum allowed character length. Defaults to `128`. */
  maxLength?: number;
}

/** Parsed components of a Vertex AI Reasoning Engine resource name. */
export interface ReasoningEngineResourceName {
  /** Google Cloud project ID or project number. */
  projectId: string;
  /** Google Cloud location, e.g. `us-central1`. */
  location: string;
  /** Numeric Reasoning Engine ID. */
  reasoningEngineId: string;
}

/** Parsed components of an Agent Engine Sandbox Environment resource name. */
export interface SandboxResourceName {
  /** Google Cloud project ID or project number. */
  projectId: string;
  /** Google Cloud location, e.g. `us-central1`. */
  location: string;
  /** Numeric Reasoning Engine ID. */
  reasoningEngineId: string;
  /** Numeric Sandbox Environment ID. */
  sandboxEnvironmentId: string;
}

/** Options for {@link validateGcpResourcePath}. */
export interface ValidateGcpResourcePathOptions {
  /**
   * Whether the final segment may carry a trailing custom-method `:action`
   * suffix. Defaults to `false`.
   */
  allowedTrailingAction?: boolean;
}

/** Options for {@link validateScopedOperationName}. */
export interface ValidateScopedOperationNameParams {
  /** Raw long-running operation name returned by the service. */
  rawName: unknown;
  /** Configured project ID or numeric project number to enforce when set. */
  configuredProjectId?: string;
  /** Configured location or region to enforce when set. */
  configuredLocation?: string;
  /** Configured Reasoning Engine ID to enforce on engine-scoped paths. */
  configuredReasoningEngineId?: string;
}

/** Parameters for {@link buildGcsArtifactKey}. */
export interface BuildGcsArtifactKeyParams {
  /** Application name. */
  appName: string;
  /** User identifier. */
  userId: string;
  /** Session identifier, required unless `filename` starts with `user:`. */
  sessionId?: string;
  /** Artifact filename, optionally prefixed with `user:`. */
  filename: string;
  /** Optional non-negative integer artifact version. */
  version?: number;
}

/** Options for {@link assertSafeOutboundUrl}. */
export interface AssertSafeOutboundUrlOptions {
  /** Whether to require `https:` instead of allowing `http:` or `https:`. */
  requireHttps?: boolean;
  /**
   * Optional allowlist of permitted hostnames (matched case-insensitively with
   * brackets and trailing dots stripped). SSRF checks still apply.
   */
  allowedHosts?: ReadonlySet<string>;
  /**
   * Whether to allow non-IP hostnames without DNS resolution when running in
   * a non-Node browser runtime. Defaults to `false`.
   */
  allowUnresolvedInBrowser?: boolean;
}

/** Returns whether `value` contains any ASCII control character (`0x00-0x1f`, `0x7f`). */
export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertPositiveInteger(value: unknown, fieldName: string): void {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new InputValidationError(`${fieldName} must be a positive integer.`);
  }
}

function findFirstDelimiterIndex(
  value: string,
  delimiters: readonly string[],
  startIndex: number,
): number {
  let earliest = -1;
  for (const delimiter of delimiters) {
    const idx = value.indexOf(delimiter, startIndex);
    if (idx !== -1 && (earliest === -1 || idx < earliest)) {
      earliest = idx;
    }
  }
  return earliest;
}

/**
 * Extracts the authority section of a trimmed URL string before WHATWG
 * `new URL` normalizes extra slashes, backslashes, or empty userinfo markers.
 */
export function extractUrlAuthority(trimmedUrl: string): string {
  const colonIdx = trimmedUrl.indexOf(':');
  if (colonIdx === -1) {
    return '';
  }
  let authorityStart = colonIdx + 1;
  while (trimmedUrl[authorityStart] === '/') {
    authorityStart++;
  }
  const authorityEnd = findFirstDelimiterIndex(
    trimmedUrl,
    ['/', '?', '#'],
    authorityStart,
  );
  return authorityEnd === -1
    ? trimmedUrl.slice(authorityStart)
    : trimmedUrl.slice(authorityStart, authorityEnd);
}

/**
 * Returns whether the authority section of a trimmed URL string contains a
 * backslash before WHATWG `new URL` can normalize it into a path separator.
 */
export function hasAuthorityBackslash(trimmedUrl: string): boolean {
  return extractUrlAuthority(trimmedUrl).includes('\\');
}

export {stripTrailingDots};

function isHostInAllowlist(
  normalizedHost: string,
  allowedHosts: ReadonlySet<string>,
): boolean {
  for (const entry of allowedHosts) {
    if (typeof entry !== 'string') {
      continue;
    }
    const stripped = stripTrailingDots(entry.trim());
    const unbracketed =
      stripped.startsWith('[') && stripped.endsWith(']')
        ? stripped.slice(1, -1)
        : stripped;
    const candidate = unbracketed.toLowerCase();
    if (candidate && candidate === normalizedHost) {
      return true;
    }
  }
  return false;
}

/**
 * Returns whether a lowercased, trailing-dot-stripped hostname targets a
 * well-known cloud metadata host.
 */
export function isCloudMetadataHostname(normalizedHost: string): boolean {
  return (
    normalizedHost === 'metadata' ||
    normalizedHost === 'metadata.google.internal' ||
    normalizedHost.endsWith('.metadata.google.internal') ||
    normalizedHost === 'metadata.goog' ||
    normalizedHost.endsWith('.metadata.goog')
  );
}

/**
 * Validates that a caller-supplied identifier is a safe single path segment and
 * cannot traverse directories.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 *
 * @param value The caller-supplied identifier. Non-string values are rejected.
 * @param fieldName Human-readable field name used in error messages.
 * @throws {InputValidationError} If `value` is not a non-empty string, or if it
 *     contains a null byte, a path separator, a drive prefix, or is `.` or `..`.
 */
export function validatePathSegment(value: string, fieldName: string): void {
  if (typeof value !== 'string' || !value) {
    throw new InputValidationError(`${fieldName} must not be empty.`);
  }
  if (value.includes('\x00')) {
    throw new InputValidationError(`${fieldName} must not contain null bytes.`);
  }
  if (value.includes('/') || value.includes('\\')) {
    throw new InputValidationError(
      `${fieldName} '${value}' must not contain path separators.`,
    );
  }
  if (WINDOWS_DRIVE_RE.test(value)) {
    throw new InputValidationError(
      `${fieldName} '${value}' must not be drive-qualified.`,
    );
  }
  if (value === '.' || value === '..') {
    throw new InputValidationError(
      `${fieldName} '${value}' must not contain traversal segments.`,
    );
  }
}

/**
 * Returns whether `value` is a safe single-segment, session-scoped artifact
 * filename without a `user:` namespace prefix, leading or trailing whitespace,
 * control characters, path separators, drive prefixes, traversal segments,
 * dot-only names, or the reserved `metadata.json` name.
 *
 * This is a lexical check on the string only. It does not resolve symlinks and
 * is not a sandbox.
 */
export function isSafeSessionArtifactFilename(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value !== value.trim() ||
    value.toLowerCase().startsWith(USER_NAMESPACE_PREFIX) ||
    hasControlChar(value)
  ) {
    return false;
  }
  try {
    validatePathSegment(value, 'filename');
  } catch {
    return false;
  }
  const normalizedName = value.replace(/[ .]+$/, '').toLowerCase();
  return (
    normalizedName.length > 0 && normalizedName !== RESERVED_METADATA_FILENAME
  );
}

/**
 * Validates that `value` is a safe single URL path segment without traversal,
 * delimiters, whitespace, control characters, or percent-encoding (`%`).
 *
 * @throws {InputValidationError} If validation fails.
 */
export function assertSafeUrlSegment(
  value: unknown,
  fieldName: string,
  options?: AssertSafeUrlSegmentOptions,
): string {
  const maxLength = options?.maxLength ?? DEFAULT_MAX_URL_SEGMENT_LENGTH;
  assertPositiveInteger(maxLength, 'maxLength');

  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${fieldName} must be a non-empty string.`);
  }
  if (value.length > maxLength) {
    throw new InputValidationError(
      `${fieldName} must not exceed ${maxLength} characters.`,
    );
  }
  if (hasControlChar(value) || WHITESPACE_RE.test(value)) {
    throw new InputValidationError(
      `${fieldName} must not contain control characters or whitespace.`,
    );
  }
  if (
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('?') ||
    value.includes('#')
  ) {
    throw new InputValidationError(
      `${fieldName} contains disallowed URL characters.`,
    );
  }
  if (value.includes('%')) {
    throw new InputValidationError(`${fieldName} must not contain '%'.`);
  }
  if (!(options?.allowColon ?? false) && value.includes(':')) {
    throw new InputValidationError(`${fieldName} must not contain ':'.`);
  }
  const allowDot = options?.allowDot ?? true;
  if (!allowDot && value.includes('.')) {
    throw new InputValidationError(`${fieldName} must not contain '.'.`);
  }
  if (value === '.' || value === '..') {
    throw new InputValidationError(`${fieldName} must not be '.' or '..'.`);
  }
  return value;
}

function isSafeGcpProjectId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_GCP_PROJECT_ID_LENGTH &&
    !value.includes('..') &&
    (GCP_PROJECT_ID_RE.test(value) ||
      GCP_DOMAIN_SCOPED_PROJECT_ID_RE.test(value))
  );
}

/**
 * Validates a Google Cloud project ID, legacy domain-scoped project ID, or
 * numeric project number.
 *
 * @throws {InputValidationError} If `value` is not a valid GCP project ID.
 */
export function assertSafeGcpProjectId(
  value: unknown,
  label = 'projectId',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (!isSafeGcpProjectId(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must be 1 to ${MAX_GCP_PROJECT_ID_LENGTH} characters matching ${GCP_PROJECT_ID_RE.source} or a domain-scoped project ID without '..'.`,
    );
  }
  return value;
}

/**
 * Validates a Google Cloud location or region identifier.
 *
 * @throws {InputValidationError} If `value` is not a valid GCP location.
 */
export function assertSafeGcpLocation(
  value: unknown,
  label = 'location',
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (!GCP_LOCATION_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must be 1 to 64 characters matching ${GCP_LOCATION_RE.source}.`,
    );
  }
  return value;
}

/**
 * Validates a single-segment Google Cloud resource identifier against an
 * alphanumeric-prefixed allowlist.
 *
 * @throws {InputValidationError} If `value` fails validation.
 */
export function assertSafeGcpResourceId(
  value: unknown,
  label: string,
  options?: AssertSafeGcpResourceIdOptions,
): string {
  const maxLength = options?.maxLength ?? DEFAULT_MAX_GCP_RESOURCE_ID_LENGTH;
  assertPositiveInteger(maxLength, 'maxLength');

  if (typeof value !== 'string' || value.length === 0) {
    throw new InputValidationError(`${label} must be a non-empty string.`);
  }
  if (value.length > maxLength) {
    throw new InputValidationError(
      `${label} must not exceed ${maxLength} characters.`,
    );
  }
  const allowDot = options?.allowDot ?? false;
  if (allowDot) {
    if (value.includes('..') || !GCP_RESOURCE_ID_ALLOW_DOT_RE.test(value)) {
      throw new InputValidationError(
        `Invalid ${label}: must match ${GCP_RESOURCE_ID_ALLOW_DOT_RE.source} without '..'.`,
      );
    }
  } else if (!GCP_RESOURCE_ID_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: must match ${GCP_RESOURCE_ID_RE.source}.`,
    );
  }
  return value;
}

function parseEngineNameParts(
  name: unknown,
  expectedSegments: number,
  resourceLabel: string,
  expectedFormat: string,
): {parts: string[]; parsed: ReasoningEngineResourceName} {
  if (typeof name !== 'string' || name.length === 0) {
    throw new InputValidationError(
      `${resourceLabel} must be a non-empty string.`,
    );
  }
  if (name.length > MAX_RESOURCE_NAME_LENGTH) {
    throw new InputValidationError(
      `${resourceLabel} must not exceed ${MAX_RESOURCE_NAME_LENGTH} characters.`,
    );
  }
  const parts = name.split('/');
  if (
    parts.length !== expectedSegments ||
    parts[0] !== 'projects' ||
    parts[2] !== 'locations' ||
    parts[4] !== 'reasoningEngines'
  ) {
    throw new InputValidationError(
      `${resourceLabel} must match '${expectedFormat}'.`,
    );
  }
  const projectId = assertSafeGcpProjectId(parts[1], 'projectId');
  const location = assertSafeGcpLocation(parts[3], 'location');
  const reasoningEngineId = parts[5];
  if (!NUMERIC_ID_RE.test(reasoningEngineId)) {
    throw new InputValidationError('reasoningEngineId must be numeric.');
  }
  return {parts, parsed: {projectId, location, reasoningEngineId}};
}

/**
 * Validates that an artifact segment (`appName`, `userId`, or `sessionId`)
 * matches {@link SAFE_ARTIFACT_SEGMENT_RE}.
 *
 * @throws {InputValidationError} If `value` is not a string matching
 *     {@link SAFE_ARTIFACT_SEGMENT_RE}.
 */
export function assertSafeArtifactSegment(
  value: unknown,
  label: string,
): string {
  if (typeof value !== 'string' || !SAFE_ARTIFACT_SEGMENT_RE.test(value)) {
    throw new InputValidationError(
      `Invalid ${label}: value contains disallowed characters.`,
    );
  }
  return value;
}

/**
 * Validates that `value` is a valid Google Cloud Storage bucket name.
 *
 * @throws {InputValidationError} If `value` is not a valid GCS bucket name.
 */
export function assertSafeGcsBucketName(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !GCS_BUCKET_NAME_RE.test(value) ||
    value.includes('..') ||
    value.split('.').some((part) => part.length > MAX_GCS_BUCKET_LABEL_LENGTH)
  ) {
    throw new InputValidationError(
      `Invalid ${label}: must be a valid Google Cloud Storage bucket name.`,
    );
  }
  return value;
}

/**
 * Parses and validates a Vertex AI Reasoning Engine resource name of the form
 * `projects/{projectId}/locations/{location}/reasoningEngines/{reasoningEngineId}`.
 *
 * @throws {InputValidationError} If `name` is malformed or exceeds 256 characters.
 */
export function parseReasoningEngineResourceName(
  name: unknown,
): ReasoningEngineResourceName {
  return parseEngineNameParts(
    name,
    6,
    'Reasoning engine resource name',
    'projects/{project}/locations/{location}/reasoningEngines/{id}',
  ).parsed;
}

/**
 * Parses and validates an Agent Engine Sandbox Environment resource name of the
 * form `projects/{projectId}/locations/{location}/reasoningEngines/{reasoningEngineId}/sandboxEnvironments/{sandboxEnvironmentId}`.
 *
 * @throws {InputValidationError} If `name` is malformed or exceeds 256 characters.
 */
export function parseSandboxResourceName(name: unknown): SandboxResourceName {
  const {parts, parsed} = parseEngineNameParts(
    name,
    8,
    'Sandbox resource name',
    'projects/{project}/locations/{location}/reasoningEngines/{id}/sandboxEnvironments/{sandboxId}',
  );
  if (parts[6] !== 'sandboxEnvironments') {
    throw new InputValidationError(
      "Sandbox resource name must match 'projects/{project}/locations/{location}/reasoningEngines/{id}/sandboxEnvironments/{sandboxId}'.",
    );
  }
  const sandboxEnvironmentId = parts[7];
  if (!NUMERIC_ID_RE.test(sandboxEnvironmentId)) {
    throw new InputValidationError('sandboxEnvironmentId must be numeric.');
  }
  return {...parsed, sandboxEnvironmentId};
}

/**
 * Builds a validated Google Cloud resource name from `[literal, id]` pairs.
 *
 * @throws {InputValidationError} If `segments` is empty or any collection
 *     literal or resource ID is invalid.
 */
export function buildGcpResourceName(
  segments: ReadonlyArray<readonly [literal: string, id: string]>,
): string {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new InputValidationError('segments must be a non-empty array.');
  }

  const formatted: string[] = [];
  for (const segment of segments) {
    if (!Array.isArray(segment) || segment.length !== 2) {
      throw new InputValidationError(
        'Each resource name segment must be a [literal, id] tuple.',
      );
    }
    const [literal, id] = segment;
    if (
      typeof literal !== 'string' ||
      !GCP_COLLECTION_LITERAL_RE.test(literal)
    ) {
      throw new InputValidationError(
        `Invalid resource collection literal: must match ${GCP_COLLECTION_LITERAL_RE.source}.`,
      );
    }
    let validatedId: string;
    if (literal === 'projects') {
      validatedId = assertSafeGcpProjectId(id, 'projectId');
    } else if (literal === 'locations') {
      validatedId = assertSafeGcpLocation(id, 'location');
    } else {
      validatedId = assertSafeGcpResourceId(id, literal, {allowDot: true});
    }
    formatted.push(`${literal}/${validatedId}`);
  }
  return formatted.join('/');
}

/**
 * Validates a relative Google Cloud resource path for length, strict segment
 * characters, traversal, injection, and disallowed delimiter characters.
 *
 * When the path starts with `projects/`, the second segment may use a legacy
 * domain-scoped project ID (`{domain}:{project}`, e.g.
 * `projects/google.com:my-proj`). In two-segment `projects/<segment>` paths,
 * any `<segment>` matching a valid domain-scoped project ID (such as
 * `projects/my.proj:cancel`) is accepted as a project ID before trailing-action
 * parsing, even when `allowedTrailingAction` is `false`.
 *
 * @throws {InputValidationError} If `path` fails validation.
 */
export function validateGcpResourcePath(
  path: unknown,
  options?: ValidateGcpResourcePathOptions,
): string {
  if (typeof path !== 'string' || path.length === 0) {
    throw new InputValidationError('Resource path must be a non-empty string.');
  }
  if (path.length > MAX_GCP_RESOURCE_PATH_LENGTH) {
    throw new InputValidationError(
      `Resource path must not exceed ${MAX_GCP_RESOURCE_PATH_LENGTH} characters.`,
    );
  }
  if (hasControlChar(path) || WHITESPACE_RE.test(path)) {
    throw new InputValidationError(
      'Resource path must not contain control characters or whitespace.',
    );
  }
  if (
    path.includes('\\') ||
    path.includes('?') ||
    path.includes('#') ||
    path.includes('%')
  ) {
    throw new InputValidationError(
      'Resource path contains disallowed URL characters.',
    );
  }

  const segments = path.split('/');
  const allowTrailingAction = options?.allowedTrailingAction ?? false;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.length === 0) {
      throw new InputValidationError(
        'Resource path must not contain empty segments.',
      );
    }
    if (segment === '.' || segment === '..') {
      throw new InputValidationError(
        'Resource path must not contain traversal segments.',
      );
    }
    const colonIndex = segment.indexOf(':');
    if (colonIndex !== -1) {
      if (
        i === 1 &&
        segments[0] === 'projects' &&
        isSafeGcpProjectId(segment)
      ) {
        continue;
      }
      if (i !== segments.length - 1 || !allowTrailingAction) {
        throw new InputValidationError("Resource path must not contain ':'.");
      }
      if (segments.length < 2) {
        throw new InputValidationError(
          'Resource path with a trailing action must contain at least two segments.',
        );
      }
      if (segment.indexOf(':', colonIndex + 1) !== -1) {
        throw new InputValidationError(
          'Resource path must contain at most one trailing action.',
        );
      }
      const base = segment.slice(0, colonIndex);
      const action = segment.slice(colonIndex + 1);
      if (
        base.length === 0 ||
        base.includes('..') ||
        !GCP_RESOURCE_ID_ALLOW_DOT_RE.test(base)
      ) {
        throw new InputValidationError(
          'Resource path segment before trailing action is invalid.',
        );
      }
      if (!GCP_ACTION_RE.test(action)) {
        throw new InputValidationError(
          'Resource path trailing action is invalid.',
        );
      }
    } else if (
      segment.includes('..') ||
      !GCP_RESOURCE_ID_ALLOW_DOT_RE.test(segment)
    ) {
      throw new InputValidationError(
        'Resource path contains invalid segment characters.',
      );
    }
  }

  return path;
}

/**
 * Returns whether a resource `candidateProjectId` matches
 * `configuredProjectId`, allowing a numeric project number returned by GCP to
 * match a configured non-numeric project ID.
 */
export function matchesConfiguredProject(
  candidateProjectId: string,
  configuredProjectId: string,
): boolean {
  return (
    candidateProjectId === configuredProjectId ||
    (!NUMERIC_ID_RE.test(configuredProjectId) &&
      NUMERIC_ID_RE.test(candidateProjectId))
  );
}

/**
 * Validates that a long-running operation name matches
 * `operations/{operationId}`, `projects/{project}/locations/{location}/operations/{operationId}`,
 * or `projects/{project}/locations/{location}/reasoningEngines/{reasoningEngineId}/.../operations/{operationId}`
 * and belongs to the configured project, location, and reasoning engine.
 *
 * In session-scoped operation paths
 * (`.../sessions/{sessionId}/operations/{operationId}`), `{sessionId}` may
 * begin with `_` or `-` (matching `^[A-Za-z0-9_-]{1,256}$`).
 *
 * @throws {InputValidationError} If `rawName` is malformed or outside the
 *     configured project, location, or reasoning engine scope.
 */
export function validateScopedOperationName({
  rawName,
  configuredProjectId,
  configuredLocation,
  configuredReasoningEngineId,
}: ValidateScopedOperationNameParams): string {
  const operationName =
    typeof rawName === 'string' ? rawName : validateGcpResourcePath(rawName);
  const parts = operationName.split('/');
  if (
    parts.length === 10 &&
    parts[0] === 'projects' &&
    parts[2] === 'locations' &&
    parts[4] === 'reasoningEngines' &&
    parts[6] === 'sessions' &&
    parts[8] === 'operations'
  ) {
    validateGcpResourcePath(parts.slice(0, 6).join('/'));
    if (!VERTEX_SESSION_ID_RE.test(parts[7])) {
      throw new InputValidationError(
        'Resource path contains invalid session ID characters.',
      );
    }
    assertSafeGcpResourceId(parts[9], 'operationId', {allowDot: true});
  } else {
    validateGcpResourcePath(operationName);
  }

  if (parts[0] === 'operations') {
    if (parts.length !== 2) {
      throw new InputValidationError(
        "Relative operation name must match 'operations/{operationId}'.",
      );
    }
    assertSafeGcpResourceId(parts[1], 'operationId', {allowDot: true});
    return operationName;
  }

  if (parts[0] === 'projects') {
    if (
      parts.length < 6 ||
      parts[2] !== 'locations' ||
      parts[parts.length - 2] !== 'operations'
    ) {
      throw new InputValidationError(
        "Operation name starting with 'projects/' must match 'projects/{project}/locations/{location}/.../operations/{operationId}'.",
      );
    }
    const projectId = assertSafeGcpProjectId(parts[1], 'projectId');
    const location = assertSafeGcpLocation(parts[3], 'location');
    assertSafeGcpResourceId(parts[parts.length - 1], 'operationId', {
      allowDot: true,
    });
    if (configuredLocation && location !== configuredLocation) {
      throw new InputValidationError(
        `Operation location '${location}' does not match configured location '${configuredLocation}'.`,
      );
    }
    if (
      configuredProjectId &&
      !matchesConfiguredProject(projectId, configuredProjectId)
    ) {
      throw new InputValidationError(
        `Operation project '${projectId}' does not match configured project '${configuredProjectId}'.`,
      );
    }
    if (parts.length > 6) {
      if (
        parts[4] !== 'reasoningEngines' ||
        parts.length < 8 ||
        parts.length % 2 !== 0
      ) {
        throw new InputValidationError(
          "Operation name starting with 'projects/' must match 'projects/{project}/locations/{location}/operations/{operationId}' or 'projects/{project}/locations/{location}/reasoningEngines/{reasoningEngineId}/.../operations/{operationId}'.",
        );
      }
      const operationEngineId = assertSafeGcpResourceId(
        parts[5],
        'reasoningEngineId',
      );
      if (
        configuredReasoningEngineId &&
        operationEngineId !== configuredReasoningEngineId
      ) {
        throw new InputValidationError(
          `Operation reasoning engine '${operationEngineId}' does not match configured reasoning engine '${configuredReasoningEngineId}'.`,
        );
      }
    }
    return operationName;
  }

  throw new InputValidationError(
    "Operation name must match 'operations/{operationId}' or 'projects/{project}/locations/{location}/.../operations/{operationId}'.",
  );
}

/**
 * Validates artifact key components and constructs a GCS object key matching
 * {@link GcsArtifactService}'s layout.
 *
 * Rejects `sessionId: 'user'` for non-`user:` filenames to prevent aliasing
 * user-scoped artifacts, while allowing it for `user:`-prefixed filenames.
 *
 * @throws {InputValidationError} If any key component fails validation.
 */
export function buildGcsArtifactKey(params: BuildGcsArtifactKeyParams): string {
  if (typeof params !== 'object' || params === null) {
    throw new InputValidationError('params must be an object.');
  }
  const {filename, version} = params;
  const appName = assertSafeArtifactSegment(params.appName, 'appName');
  const userId = assertSafeArtifactSegment(params.userId, 'userId');

  if (typeof filename !== 'string' || filename.length === 0) {
    throw new InputValidationError('filename must be a non-empty string.');
  }
  if (hasControlChar(filename) || filename.includes('\\')) {
    throw new InputValidationError('filename contains disallowed characters.');
  }

  const isUser = filename.startsWith(USER_NAMESPACE_PREFIX);
  const cleanFilename = isUser
    ? filename.slice(USER_NAMESPACE_PREFIX.length)
    : filename;

  if (cleanFilename.length === 0 || cleanFilename.startsWith('/')) {
    throw new InputValidationError('filename must be a valid relative path.');
  }

  for (const segment of cleanFilename.split('/')) {
    if (segment.length === 0 || segment === '.' || segment === '..') {
      throw new InputValidationError(
        'filename must not contain empty or traversal segments.',
      );
    }
  }

  const sessionId =
    !isUser || params.sessionId !== undefined
      ? assertSafeArtifactSegment(params.sessionId, 'sessionId')
      : undefined;
  if (!isUser && sessionId === 'user') {
    throw new InputValidationError(
      "Invalid sessionId: 'user' is reserved for user-scoped artifacts.",
    );
  }

  if (version !== undefined) {
    if (
      typeof version !== 'number' ||
      !Number.isInteger(version) ||
      version < 0
    ) {
      throw new InputValidationError('version must be a non-negative integer.');
    }
  }

  const prefix = isUser
    ? `${appName}/${userId}/user/${cleanFilename}`
    : `${appName}/${userId}/${sessionId}/${cleanFilename}`;
  return version !== undefined ? `${prefix}/${version}` : prefix;
}

/**
 * A validated outbound URL together with the IP addresses its hostname
 * resolved to during validation.
 *
 * `addresses` holds every address `node:dns/promises` returned for the host
 * (or the literal itself when the host is an IP literal); all of them were
 * checked to be globally routable. It is empty only when validation ran in a
 * non-Node browser runtime with `allowUnresolvedInBrowser`, where no DNS
 * lookup was possible. Pass it to `fetchWithPinnedAddresses` so the transport
 * connects to the address that was validated instead of re-resolving the
 * hostname at connect time (DNS-rebinding TOCTOU).
 */
export interface ResolvedSafeOutboundUrl {
  /** The validated URL. */
  url: URL;
  /** Validated IP addresses for the URL host, or `[]` when unresolved. */
  addresses: string[];
}

/**
 * Validates that an outbound URL uses an allowed HTTP(S) scheme, has no
 * embedded credentials or backslash in its authority, satisfies any
 * `allowedHosts` restriction, does not target blocked internal or metadata
 * hostnames, and resolves exclusively to globally routable IP addresses.
 *
 * This check performs pre-flight DNS resolution in Node.js (including Node SSR
 * and jsdom environments where `window` is defined alongside
 * `process.versions.node`) and is not a sandbox. True non-Node browsers cannot
 * resolve hostnames via `node:dns/promises`, so when
 * `allowUnresolvedInBrowser` is `true` in a non-Node browser runtime, non-IP
 * hostname checks are limited to lexical validation, `allowedHosts`, blocked
 * hostnames (`localhost`, cloud metadata, `*.local`, `*.internal`), and IP
 * literals. Because `fetch()` resolves DNS again at connect time, callers
 * remain exposed to DNS-rebinding TOCTOU unless they pin the resolved IP on
 * the transport (see {@link ResolvedSafeOutboundUrl}). Callers must also pass
 * `redirect: 'error'` or `redirect: 'manual'` and re-validate each redirect
 * target so a validated host cannot redirect to a private or metadata address.
 *
 * @throws {InputValidationError} If the URL is malformed, carries embedded
 *     credentials, uses a disallowed scheme or host, or resolves to a
 *     non-global IP address.
 */
export async function resolveSafeOutboundUrl(
  urlStr: unknown,
  options?: AssertSafeOutboundUrlOptions,
): Promise<ResolvedSafeOutboundUrl> {
  if (typeof urlStr !== 'string' || urlStr.trim().length === 0) {
    throw new InputValidationError('Outbound URL must be a non-empty string.');
  }
  if (hasControlChar(urlStr)) {
    throw new InputValidationError(
      'Outbound URL must not contain control characters.',
    );
  }

  const trimmed = urlStr.trim();
  if (hasAuthorityBackslash(trimmed)) {
    throw new InputValidationError(
      'Outbound URL authority must not contain backslashes.',
    );
  }

  let url: URL;
  try {
    url = new URL(urlStr);
  } catch {
    throw new InputValidationError('Invalid outbound URL.');
  }

  if (options?.requireHttps ? url.protocol !== 'https:' : !isHttpUrl(url)) {
    throw new InputValidationError(
      `Disallowed outbound URL protocol: ${url.protocol}`,
    );
  }

  if (url.username || url.password) {
    throw new InputValidationError(
      'Outbound URL must not contain embedded credentials.',
    );
  }

  const rawHost = normalizeHost(url.hostname).toLowerCase();
  const host = stripTrailingDots(rawHost);
  if (!host) {
    throw new InputValidationError('Outbound URL must include a hostname.');
  }
  if (rawHost.length > MAX_HOSTNAME_LENGTH) {
    throw new InputValidationError(
      `Outbound URL hostname must not exceed ${MAX_HOSTNAME_LENGTH} characters.`,
    );
  }

  if (
    options?.allowedHosts !== undefined &&
    !isHostInAllowlist(host, options.allowedHosts)
  ) {
    throw new InputValidationError(
      `Outbound URL host '${host}' is not allowed.`,
    );
  }

  if (
    isLocalhostHostname(host) ||
    isCloudMetadataHostname(host) ||
    isInternalDomainHostname(host)
  ) {
    throw new InputValidationError(`Blocked outbound URL host '${host}'.`);
  }

  if (isIpAddress(host) && isNonGlobalAddress(host)) {
    throw new InputValidationError(
      `Blocked non-global outbound IP address '${host}'.`,
    );
  }

  if (
    options?.allowUnresolvedInBrowser &&
    isBrowser() &&
    (typeof process === 'undefined' ||
      process === null ||
      typeof process.versions?.node !== 'string') &&
    !isIpAddress(host)
  ) {
    return {url, addresses: []};
  }

  let addresses: string[];
  try {
    addresses = await resolveHostAddresses(rawHost);
  } catch (err: unknown) {
    throw new InputValidationError(
      `Failed to resolve outbound URL host '${host}'.`,
      {cause: err},
    );
  }

  if (addresses.some(isNonGlobalAddress)) {
    throw new InputValidationError(
      `Blocked outbound URL host '${host}': resolves to a non-global IP address.`,
    );
  }

  return {url, addresses};
}

/**
 * Validates an outbound URL exactly like {@link resolveSafeOutboundUrl} and
 * returns the validated `URL`.
 *
 * Prefer {@link resolveSafeOutboundUrl} for new callers that send the URL over
 * the network: it additionally returns the IP addresses the hostname resolved
 * to, which the transport must pin to close the DNS-rebinding TOCTOU window
 * between validation and connect time.
 *
 * @throws {InputValidationError} If the URL is malformed, carries embedded
 *     credentials, uses a disallowed scheme or host, or resolves to a
 *     non-global IP address.
 */
export async function assertSafeOutboundUrl(
  urlStr: unknown,
  options?: AssertSafeOutboundUrlOptions,
): Promise<URL> {
  return (await resolveSafeOutboundUrl(urlStr, options)).url;
}
