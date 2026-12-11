/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';

const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const ABSOLUTE_AUTHORITY_URI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]/;
const DANGEROUS_SCHEMES = new Set([
  'file:',
  'data:',
  'javascript:',
  'ftp:',
  'jar:',
  'ws:',
  'wss:',
  'vbscript:',
  'gopher:',
]);
const DENIED_NETWORK_HOSTS = new Set([
  'localhost',
  'metadata',
  'metadata.goog',
  'metadata.google',
  'metadata.google.internal',
]);
const HTTP_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const ASCII_DIGITS_RE = /^[0-9]+$/;
const FILES_API_NAME_RE = /^files\/[a-z0-9-]{1,64}$/;
const OPENAI_FILE_ID_RE = /^(?:file|assistant)-[A-Za-z0-9_-]{1,64}$/;
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65535;
const FORBIDDEN_ENCODED_RE = /%(?:25|2e|2f|5c|00)/i;
const SEGMENT_SUFFIX_RE = /[;?#]/;
const MAX_GCS_BUCKET_LABEL_LENGTH = 63;
const GCS_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const OPAQUE_AUTHORITY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const CAMEL_CASE_KEY_RE = /_([a-z0-9])/g;

const DISALLOWED_FILE_URI_MESSAGE =
  'Caller-supplied fileData.fileUri is not allowed by server policy.';

const ALWAYS_DISALLOWED_USER_PART_FIELDS = new Set([
  'functionCall',
  'executableCode',
  'codeExecutionResult',
  'thoughtSignature',
  'toolCall',
  'toolResponse',
]);

const FUNCTION_RESPONSE_FIELD = 'functionResponse';

interface ParseFileUriOptions {
  readonly allowHttpQuery?: boolean;
}

interface ParsedFileUri {
  readonly protocol: string;
  readonly origin: string;
  readonly rawAuthority: string;
  readonly rawPath: string;
}

/**
 * Entry point kind supplied to a {@link FileUriPolicy} callback.
 */
export type FileUriPolicySource =
  'http' | 'reasoning_engine' | 'websocket' | 'a2a' | 'session_init' | 'eval';

/**
 * Contextual metadata passed to a {@link FileUriPolicy} callback when
 * authorizing a caller-supplied file URI.
 */
export interface FileUriPolicyContext {
  /** Optional MIME type declared on the `fileData` part. */
  readonly mimeType?: string;
  /** Network boundary or entry point validating the URI. */
  readonly source?: FileUriPolicySource;
  /** Target application name associated with the request. */
  readonly appName?: string;
  /** Authenticated caller or user identifier, when available. */
  readonly userId?: string;
  /** Session identifier associated with the request, when available. */
  readonly sessionId?: string;
}

/**
 * Policy predicate deciding whether a caller-supplied `fileData.fileUri` may be
 * passed to model backends or downstream tools.
 */
export type FileUriPolicy = (
  uri: string,
  context?: FileUriPolicyContext,
) => boolean | Promise<boolean>;

/**
 * Extracted `fileData.fileUri` entry and optional MIME type collected from an
 * inbound `Content` object.
 */
export interface CollectedFileUri {
  /** Raw `fileUri` string from `fileData`. */
  readonly uri: string;
  /** Non-empty MIME type string when declared on `fileData`. */
  readonly mimeType?: string;
}

/**
 * Options controlling inbound user `Content` part validation in
 * `assertAllowedInboundUserParts`.
 */
export interface InboundUserPartsOptions {
  /**
   * Whether `functionResponse` parts are allowed on inbound user content.
   * Defaults to `true` to permit human-in-the-loop tool resumption.
   */
  readonly allowFunctionResponse?: boolean;
}

/**
 * Fail-closed {@link FileUriPolicy} that rejects all caller-supplied file URIs.
 */
export function denyAllFileUris(
  _uri: string,
  _context?: FileUriPolicyContext,
): boolean {
  return false;
}

function normalizeHttpAuthority(
  rawAuthority: string,
  protocol: 'http:' | 'https:',
): string {
  const lowered = rawAuthority.toLowerCase();
  const defaultPort = protocol === 'https:' ? ':443' : ':80';
  return lowered.endsWith(defaultPort)
    ? lowered.slice(0, -defaultPort.length)
    : lowered;
}

function isDotPathSegment(segment: string): boolean {
  const base = segment.split(SEGMENT_SUFFIX_RE, 1)[0];
  return base === '.' || base === '..';
}

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasDisallowedRawPathSegments(rawPath: string): boolean {
  if (rawPath.length === 0) {
    return false;
  }
  const segments = rawPath.slice(1).split('/');
  for (const segment of segments) {
    if (isDotPathSegment(segment)) {
      return true;
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return true;
    }
    if (
      isDotPathSegment(decoded) ||
      decoded.includes('/') ||
      decoded.includes('\\') ||
      hasAsciiControlChar(decoded)
    ) {
      return true;
    }
  }
  return false;
}

function isValidGcsBucketName(authority: string): boolean {
  return (
    GCS_BUCKET_NAME_RE.test(authority) &&
    !authority.includes('..') &&
    authority
      .split('.')
      .every((label) => label.length <= MAX_GCS_BUCKET_LABEL_LENGTH)
  );
}

function isDeniedNetworkHost(hostname: string): boolean {
  const lowered = hostname.toLowerCase();
  if (
    lowered.length === 0 ||
    lowered.startsWith('.') ||
    lowered.includes('..') ||
    lowered.startsWith('[') ||
    lowered.includes(':')
  ) {
    return true;
  }
  const normalized = lowered.endsWith('.') ? lowered.slice(0, -1) : lowered;
  if (
    normalized.length === 0 ||
    DENIED_NETWORK_HOSTS.has(normalized) ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.metadata.google.internal') ||
    normalized.endsWith('.metadata.goog') ||
    normalized.endsWith('.metadata.google')
  ) {
    return true;
  }
  const lastDot = normalized.lastIndexOf('.');
  const lastLabel = lastDot === -1 ? normalized : normalized.slice(lastDot + 1);
  return ASCII_DIGITS_RE.test(lastLabel) || lastLabel.startsWith('0x');
}

function hasDisallowedQuery(rawQuery: string): boolean {
  if (rawQuery.length === 0) {
    return false;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawQuery);
  } catch {
    return true;
  }
  return hasAsciiControlChar(decoded);
}

function isProviderFileId(uri: string): boolean {
  return FILES_API_NAME_RE.test(uri) || OPENAI_FILE_ID_RE.test(uri);
}

function parseValidatedFileUri(
  raw: unknown,
  options?: ParseFileUriOptions,
): ParsedFileUri | undefined {
  if (typeof raw !== 'string' || !PRINTABLE_ASCII_RE.test(raw)) {
    return undefined;
  }
  if (!ABSOLUTE_AUTHORITY_URI_RE.test(raw)) {
    return undefined;
  }
  if (raw.includes('#') || raw.includes('\\')) {
    return undefined;
  }

  const schemeEnd = raw.indexOf('://');
  const scheme = `${raw.slice(0, schemeEnd).toLowerCase()}:`;
  if (DANGEROUS_SCHEMES.has(scheme)) {
    return undefined;
  }

  const allowHttpQuery =
    options?.allowHttpQuery === true &&
    (scheme === 'http:' || scheme === 'https:');
  if (!allowHttpQuery && raw.includes('?')) {
    return undefined;
  }

  const afterScheme = raw.slice(schemeEnd + 3);
  const queryStart = allowHttpQuery ? afterScheme.indexOf('?') : -1;
  const beforeQuery =
    queryStart === -1 ? afterScheme : afterScheme.slice(0, queryStart);
  const rawQuery = queryStart === -1 ? '' : afterScheme.slice(queryStart);
  const pathStart = beforeQuery.indexOf('/');
  const rawAuthority =
    pathStart === -1 ? beforeQuery : beforeQuery.slice(0, pathStart);
  const rawPath = pathStart === -1 ? '' : beforeQuery.slice(pathStart);

  if (
    rawAuthority.length === 0 ||
    rawAuthority.includes('@') ||
    rawAuthority.includes('%')
  ) {
    return undefined;
  }
  if (rawPath.includes('//') || FORBIDDEN_ENCODED_RE.test(rawPath)) {
    return undefined;
  }
  if (hasDisallowedRawPathSegments(rawPath) || hasDisallowedQuery(rawQuery)) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }

  if (
    DANGEROUS_SCHEMES.has(parsed.protocol) ||
    parsed.protocol !== scheme ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.hostname === '' ||
    (!allowHttpQuery && parsed.search !== '') ||
    parsed.hash !== ''
  ) {
    return undefined;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (parsed.port !== '') {
      const port = Number(parsed.port);
      if (
        !Number.isInteger(port) ||
        port < MIN_TCP_PORT ||
        port > MAX_TCP_PORT
      ) {
        return undefined;
      }
    }
    const strippedHost = parsed.hostname.endsWith('.')
      ? parsed.hostname.slice(0, -1)
      : parsed.hostname;
    if (
      parsed.origin === 'null' ||
      normalizeHttpAuthority(rawAuthority, parsed.protocol) !== parsed.host ||
      !HTTP_HOSTNAME_RE.test(strippedHost) ||
      isDeniedNetworkHost(parsed.hostname)
    ) {
      return undefined;
    }
  } else {
    if (parsed.port !== '' || rawAuthority.includes(':')) {
      return undefined;
    }
    if (parsed.protocol === 'gs:') {
      if (!isValidGcsBucketName(rawAuthority)) {
        return undefined;
      }
    } else if (
      !OPAQUE_AUTHORITY_RE.test(rawAuthority) ||
      rawAuthority.includes('..') ||
      isDeniedNetworkHost(rawAuthority)
    ) {
      return undefined;
    }
  }

  return {
    protocol: parsed.protocol,
    origin: parsed.origin,
    rawAuthority,
    rawPath,
  };
}

function isSafeCandidateFileUri(uri: string): boolean {
  return (
    isProviderFileId(uri) ||
    parseValidatedFileUri(uri, {allowHttpQuery: true}) !== undefined
  );
}

function matchesRawPathPrefix(
  rawUriPath: string,
  rawPrefixPath: string,
): boolean {
  if (rawPrefixPath === '') {
    return rawUriPath === '' || rawUriPath.startsWith('/');
  }
  if (rawPrefixPath.endsWith('/')) {
    return rawUriPath.startsWith(rawPrefixPath);
  }
  return (
    rawUriPath === rawPrefixPath || rawUriPath.startsWith(`${rawPrefixPath}/`)
  );
}

function matchesParsedPrefix(
  parsedUri: ParsedFileUri,
  prefix: ParsedFileUri,
): boolean {
  if (parsedUri.protocol !== prefix.protocol) {
    return false;
  }
  if (parsedUri.protocol === 'http:' || parsedUri.protocol === 'https:') {
    if (parsedUri.origin !== prefix.origin) {
      return false;
    }
  } else if (parsedUri.rawAuthority !== prefix.rawAuthority) {
    return false;
  }
  return matchesRawPathPrefix(parsedUri.rawPath, prefix.rawPath);
}

/**
 * Builds a synchronous {@link FileUriPolicy} that permits URIs matching at
 * least one validated scheme/authority/path-segment prefix.
 *
 * Rejects dangerous schemes, `localhost` / `*.localhost`, cloud metadata
 * hostnames, IP address literals, non-canonical hosts or invalid ports, query
 * strings, fragments, credentials, and traversal segments.
 *
 * Static prefix allowlists do not isolate tenants within a shared bucket or
 * path prefix. Multi-tenant deployments should implement a custom
 * {@link FileUriPolicy} that authorizes URIs against `context?.userId` and
 * `context?.sessionId`.
 *
 * @param prefixes Allowed URI prefixes (for example `gs://my-bucket/public/`).
 * @returns Synchronous {@link FileUriPolicy} predicate.
 * @throws {InputValidationError} If `prefixes` is not an array or any prefix
 *     fails URI validation.
 */
export function allowFileUriPrefixes(
  prefixes: readonly string[],
): (uri: string, context?: FileUriPolicyContext) => boolean {
  if (!Array.isArray(prefixes)) {
    throw new InputValidationError('File URI prefixes must be an array.');
  }
  const parsedPrefixes: ParsedFileUri[] = [];
  for (let i = 0; i < prefixes.length; i++) {
    const parsed = parseValidatedFileUri(prefixes[i]);
    if (!parsed) {
      throw new InputValidationError('Invalid file URI prefix.');
    }
    parsedPrefixes.push(parsed);
  }

  return (uri: string, _context?: FileUriPolicyContext): boolean => {
    const parsedUri = parseValidatedFileUri(uri);
    if (!parsedUri) {
      return false;
    }
    return parsedPrefixes.some((prefix) =>
      matchesParsedPrefix(parsedUri, prefix),
    );
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function extractValidatedParts(
  record: Record<string, unknown>,
  fieldLabel: string,
): readonly Record<string, unknown>[] {
  const rawParts = getOwn(record, 'parts');
  if (rawParts === undefined || rawParts === null) {
    return [];
  }
  if (!Array.isArray(rawParts)) {
    throw new InputValidationError(`${fieldLabel} must be an array.`);
  }
  const parts: Record<string, unknown>[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const part: unknown = rawParts[i];
    if (!isPlainRecord(part)) {
      throw new InputValidationError(
        `Each entry in ${fieldLabel} must be a plain object.`,
      );
    }
    parts.push(part);
  }
  return parts;
}

function extractOptionalMimeType(
  fileData: Record<string, unknown>,
): string | undefined {
  const camel = getOwn(fileData, 'mimeType');
  const snake = getOwn(fileData, 'mime_type');
  if (camel !== undefined && camel !== null && typeof camel !== 'string') {
    throw new InputValidationError('fileData.mimeType must be a string.');
  }
  if (snake !== undefined && snake !== null && typeof snake !== 'string') {
    throw new InputValidationError('fileData.mime_type must be a string.');
  }
  if (camel !== undefined && snake !== undefined && camel !== snake) {
    throw new InputValidationError(
      'fileData must not specify conflicting mimeType and mime_type values.',
    );
  }
  const value = camel ?? snake;
  if (typeof value === 'string' && value.trim().length > 0) {
    return value;
  }
  return undefined;
}

function collectUriSpelling(
  value: unknown,
  fieldName: 'fileUri' | 'file_uri',
  mimeType: string | undefined,
  collected: CollectedFileUri[],
): void {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InputValidationError(
      `fileData.${fieldName} must be a non-empty string.`,
    );
  }
  collected.push(
    mimeType !== undefined ? {uri: value, mimeType} : {uri: value},
  );
}

function collectFromFileDataField(
  part: Record<string, unknown>,
  fieldName: 'fileData' | 'file_data',
  collected: CollectedFileUri[],
): void {
  const raw = getOwn(part, fieldName);
  if (raw === undefined || raw === null) {
    return;
  }
  if (!isPlainRecord(raw)) {
    throw new InputValidationError(`Part ${fieldName} must be a plain object.`);
  }

  const camelUri = getOwn(raw, 'fileUri');
  const snakeUri = getOwn(raw, 'file_uri');
  const hasCamel = camelUri !== undefined && camelUri !== null;
  const hasSnake = snakeUri !== undefined && snakeUri !== null;

  if (!hasCamel && !hasSnake) {
    throw new InputValidationError(
      `Part ${fieldName} must specify a non-empty fileUri.`,
    );
  }

  const mimeType = extractOptionalMimeType(raw);
  if (hasCamel) {
    collectUriSpelling(camelUri, 'fileUri', mimeType, collected);
  }
  if (hasSnake) {
    collectUriSpelling(snakeUri, 'file_uri', mimeType, collected);
  }
}

function collectFromFunctionResponseField(
  part: Record<string, unknown>,
  fieldName: 'functionResponse' | 'function_response',
  collected: CollectedFileUri[],
): void {
  const raw = getOwn(part, fieldName);
  if (raw === undefined || raw === null) {
    return;
  }
  if (!isPlainRecord(raw)) {
    throw new InputValidationError(`Part ${fieldName} must be a plain object.`);
  }
  const nestedParts = extractValidatedParts(raw, `${fieldName}.parts`);
  for (const nestedPart of nestedParts) {
    collectFromFileDataField(nestedPart, 'fileData', collected);
    collectFromFileDataField(nestedPart, 'file_data', collected);
  }
}

function isInputValidationError(error: unknown): error is InputValidationError {
  return (
    error instanceof InputValidationError ||
    (error instanceof Error && error.name === 'InputValidationError')
  );
}

/**
 * Collects and validates `fileData.fileUri` references from an inbound
 * `Content` payload, including nested `functionResponse.parts`.
 *
 * Inspects both `camelCase` and `snake_case` own properties to prevent
 * dual-spelling smuggling across wire representations, treating `undefined` or
 * `null` `parts` (top-level or nested) as empty.
 *
 * @param content Candidate `Content` object (or `undefined`/`null`).
 * @returns Collected file URIs with optional MIME types.
 * @throws {InputValidationError} If `content`, `parts`, `fileData`,
 *     `functionResponse`, `fileUri`, or `mimeType` values are malformed or
 *     conflicting.
 */
export function collectContentFileUris(content: unknown): CollectedFileUri[] {
  if (content === undefined || content === null) {
    return [];
  }
  if (!isPlainRecord(content)) {
    throw new InputValidationError('Content must be a plain object.');
  }
  const parts = extractValidatedParts(content, 'content.parts');
  const collected: CollectedFileUri[] = [];
  for (const part of parts) {
    collectFromFileDataField(part, 'fileData', collected);
    collectFromFileDataField(part, 'file_data', collected);
    collectFromFunctionResponseField(part, 'functionResponse', collected);
    collectFromFunctionResponseField(part, 'function_response', collected);
  }
  return collected;
}

function buildPolicyContext(
  context: Omit<FileUriPolicyContext, 'mimeType'> | undefined,
  mimeType: string | undefined,
): FileUriPolicyContext {
  return {
    ...(context?.source !== undefined ? {source: context.source} : {}),
    ...(context?.appName !== undefined ? {appName: context.appName} : {}),
    ...(context?.userId !== undefined ? {userId: context.userId} : {}),
    ...(context?.sessionId !== undefined ? {sessionId: context.sessionId} : {}),
    ...(mimeType !== undefined ? {mimeType} : {}),
  };
}

/**
 * Authorizes every `fileData.fileUri` reference inside `content` against
 * `policy`, failing closed unless `policy` strictly returns `true` for every
 * collected URI.
 *
 * Before invoking `policy`, rejects never-safe URIs (dangerous schemes,
 * whitespace or control characters, fragments, backslashes, userinfo or
 * percent-encoded authorities, `localhost` / cloud metadata hostnames / IP
 * literals, non-canonical authorities or invalid ports, `//`, raw/encoded dot
 * or path-parameter traversal segments, malformed percent escapes, and
 * non-HTTP(S) query strings) with `InputValidationError`. Unlike
 * {@link allowFileUriPrefixes}, this pre-check permits `http:` / `https:` query
 * strings (such as signed download URLs, still rejecting fragments,
 * backslashes, malformed percent escapes, and encoded control characters) and
 * well-formed provider file IDs (`files/<id>`, `file-<id>`, `assistant-<id>`)
 * so custom policies can authorize them. Any runtime `mimeType` property
 * passed on `context` is ignored in favor of the `fileData` part's `mimeType`.
 *
 * @param content Candidate `Content` object (or `undefined`/`null`).
 * @param policy Policy predicate to evaluate. Defaults to {@link denyAllFileUris}.
 * @param context Caller context forwarded to `policy` alongside each entry's
 *     `mimeType` when present.
 * @throws {InputValidationError} If `policy` is not a function, `content` is
 *     malformed, or any collected URI is unsafe, denied, or throws.
 */
export async function assertAllowedContentFileUris(
  content: unknown,
  policy: FileUriPolicy = denyAllFileUris,
  context?: Omit<FileUriPolicyContext, 'mimeType'>,
): Promise<void> {
  if (typeof policy !== 'function') {
    throw new InputValidationError('File URI policy must be a function.');
  }
  const entries = collectContentFileUris(content);
  for (const {uri} of entries) {
    if (!isSafeCandidateFileUri(uri)) {
      throw new InputValidationError(DISALLOWED_FILE_URI_MESSAGE);
    }
  }
  for (const {uri, mimeType} of entries) {
    const policyContext = buildPolicyContext(context, mimeType);
    let allowed: unknown;
    try {
      allowed = await policy(uri, policyContext);
    } catch (err: unknown) {
      if (isInputValidationError(err)) {
        throw err;
      }
      throw new InputValidationError(DISALLOWED_FILE_URI_MESSAGE, {cause: err});
    }
    if (allowed !== true) {
      throw new InputValidationError(DISALLOWED_FILE_URI_MESSAGE);
    }
  }
}

function normalizeKeyToCamelCase(key: string): string {
  return key.replace(CAMEL_CASE_KEY_RE, (_match, char: string) =>
    char.toUpperCase(),
  );
}

/**
 * Validates that an inbound user `Content` payload does not carry forged
 * model-generated or tool-control `Part` fields.
 *
 * Rejects `functionCall`, `executableCode`, `codeExecutionResult`,
 * `thoughtSignature`, `toolCall`, `toolResponse` (across `camelCase`,
 * `snake_case`, and mixed snake/camel spellings), `thought: true` (and
 * non-boolean `thought` values), and `functionResponse` when
 * `options?.allowFunctionResponse` is `false`.
 *
 * @param content Candidate `Content` object (or `undefined`/`null`).
 * @param options Validation options.
 * @throws {InputValidationError} If `content` is malformed or any part
 *     contains a disallowed field.
 */
export function assertAllowedInboundUserParts(
  content: unknown,
  options?: InboundUserPartsOptions,
): void {
  if (content === undefined || content === null) {
    return;
  }
  if (!isPlainRecord(content)) {
    throw new InputValidationError('Content must be a plain object.');
  }
  const parts = extractValidatedParts(content, 'content.parts');
  const allowFunctionResponse = options?.allowFunctionResponse ?? true;

  for (const part of parts) {
    for (const key of Object.getOwnPropertyNames(part)) {
      const value = part[key];
      if (value === undefined || value === null) {
        continue;
      }
      const canonicalKey = normalizeKeyToCamelCase(key);
      if (
        ALWAYS_DISALLOWED_USER_PART_FIELDS.has(canonicalKey) ||
        (!allowFunctionResponse && canonicalKey === FUNCTION_RESPONSE_FIELD)
      ) {
        throw new InputValidationError(
          `Inbound user content part must not contain '${canonicalKey}'.`,
        );
      }
    }
    const thought = getOwn(part, 'thought');
    if (thought !== undefined && thought !== null) {
      if (typeof thought !== 'boolean') {
        throw new InputValidationError(
          "Inbound user content part 'thought' field must be a boolean.",
        );
      }
      if (thought) {
        throw new InputValidationError(
          "Inbound user content part must not set 'thought' to true.",
        );
      }
    }
  }
}
