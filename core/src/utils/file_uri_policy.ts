/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';
import {InputValidationError} from '../errors/input_validation_error.js';
import {describeValueType} from './error_utils.js';
import {logger} from './logger.js';
import {
  assertSafeGcsBucketName,
  hasControlChar,
} from './resource_name_validation.js';

const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const ABSOLUTE_AUTHORITY_URI_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/]/;
const DANGEROUS_SCHEMES = new Set([
  'file:',
  'data:',
  'javascript:',
  'ftp:',
  'jar:',
]);
const FORBIDDEN_ENCODED_RE = /%(?:25|2e|2f|5c|00)/i;
const SEGMENT_SUFFIX_RE = /[;?#]/;
const CAMEL_CASE_KEY_RE = /_([a-z0-9])/g;

const DISALLOWED_FILE_URI_MESSAGE =
  'Caller-supplied fileData.fileUri is not allowed by server policy.';
const BLOCKED_FILE_URI_TEXT = '[Blocked file URI]';
const FILE_DATA_FIELDS = ['fileData', 'file_data'] as const;
const FUNCTION_RESPONSE_FIELDS = [
  'functionResponse',
  'function_response',
] as const;

type FileDataFieldName = (typeof FILE_DATA_FIELDS)[number];
type FunctionResponseFieldName = (typeof FUNCTION_RESPONSE_FIELDS)[number];

type ParseResult<T> =
  | {readonly ok: true; readonly value: T}
  | {readonly ok: false; readonly message: string};

const ALWAYS_DISALLOWED_USER_PART_FIELDS = new Set([
  'functionCall',
  'executableCode',
  'codeExecutionResult',
  'thoughtSignature',
  'toolCall',
  'toolResponse',
]);

const FUNCTION_RESPONSE_FIELD = 'functionResponse';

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

/**
 * Validates an optional {@link FileUriPolicy}, defaulting fail-closed to
 * {@link denyAllFileUris}.
 */
export function resolveFileUriPolicy(
  policy: FileUriPolicy | undefined,
  label: string,
): FileUriPolicy {
  if (policy !== undefined && typeof policy !== 'function') {
    throw new TypeError(
      `${label} must be a function, got ${describeValueType(policy)}.`,
    );
  }
  return policy ?? denyAllFileUris;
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
    if (isDotPathSegment(decoded) || hasControlChar(decoded)) {
      return true;
    }
  }
  return false;
}

function parseValidatedFileUri(raw: unknown): ParsedFileUri | undefined {
  if (typeof raw !== 'string' || !PRINTABLE_ASCII_RE.test(raw)) {
    return undefined;
  }
  if (!ABSOLUTE_AUTHORITY_URI_RE.test(raw)) {
    return undefined;
  }
  if (raw.includes('?') || raw.includes('#') || raw.includes('\\')) {
    return undefined;
  }

  const schemeEnd = raw.indexOf('://');
  const scheme = `${raw.slice(0, schemeEnd).toLowerCase()}:`;
  if (DANGEROUS_SCHEMES.has(scheme)) {
    return undefined;
  }

  const afterScheme = raw.slice(schemeEnd + 3);
  const pathStart = afterScheme.indexOf('/');
  const rawAuthority =
    pathStart === -1 ? afterScheme : afterScheme.slice(0, pathStart);
  const rawPath = pathStart === -1 ? '' : afterScheme.slice(pathStart);

  if (rawAuthority.includes('@') || rawAuthority.includes('%')) {
    return undefined;
  }
  if (
    rawPath.includes('//') ||
    FORBIDDEN_ENCODED_RE.test(rawPath) ||
    hasDisallowedRawPathSegments(rawPath)
  ) {
    return undefined;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return undefined;
  }

  if (parsed.hostname === '.' || parsed.hostname === '..') {
    return undefined;
  }

  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
    if (normalizeHttpAuthority(rawAuthority, parsed.protocol) !== parsed.host) {
      return undefined;
    }
  } else {
    if (rawAuthority.includes(':')) {
      return undefined;
    }
    if (parsed.protocol === 'gs:') {
      try {
        assertSafeGcsBucketName(rawAuthority, 'bucket');
      } catch {
        return undefined;
      }
    }
  }

  return {
    protocol: parsed.protocol,
    origin: parsed.origin,
    rawAuthority,
    rawPath,
  };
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
  if (prefix.rawPath === '') {
    return parsedUri.rawPath === '' || parsedUri.rawPath.startsWith('/');
  }
  if (prefix.rawPath.endsWith('/')) {
    return parsedUri.rawPath.startsWith(prefix.rawPath);
  }
  return (
    parsedUri.rawPath === prefix.rawPath ||
    parsedUri.rawPath.startsWith(`${prefix.rawPath}/`)
  );
}

/**
 * Builds a synchronous {@link FileUriPolicy} that permits URIs matching at
 * least one validated scheme, authority, and path-segment prefix.
 *
 * Rejects dangerous schemes, query strings, fragments, backslashes, embedded
 * credentials, non-canonical HTTP(S) authorities, ports on non-HTTP(S) schemes,
 * invalid `gs:` bucket names, and traversal segments.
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

function extractValidatedParts(
  record: Record<string, unknown>,
  fieldLabel: string,
): readonly Record<string, unknown>[] {
  const rawParts = Object.hasOwn(record, 'parts') ? record['parts'] : undefined;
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

function parseOptionalMimeType(
  fileData: Record<string, unknown>,
): ParseResult<string | undefined> {
  const rawCamel = Object.hasOwn(fileData, 'mimeType')
    ? fileData['mimeType']
    : undefined;
  const rawSnake = Object.hasOwn(fileData, 'mime_type')
    ? fileData['mime_type']
    : undefined;
  const camel = rawCamel === null ? undefined : rawCamel;
  const snake = rawSnake === null ? undefined : rawSnake;
  if (camel !== undefined && typeof camel !== 'string') {
    return {ok: false, message: 'fileData.mimeType must be a string.'};
  }
  if (snake !== undefined && typeof snake !== 'string') {
    return {ok: false, message: 'fileData.mime_type must be a string.'};
  }
  if (camel !== undefined && snake !== undefined && camel !== snake) {
    return {
      ok: false,
      message:
        'fileData must not specify conflicting mimeType and mime_type values.',
    };
  }
  const value = camel ?? snake;
  return {
    ok: true,
    value: value !== undefined && value.trim().length > 0 ? value : undefined,
  };
}

function parseFileDataEntries(
  raw: unknown,
  fieldName: FileDataFieldName,
): ParseResult<CollectedFileUri[]> {
  if (!isPlainRecord(raw)) {
    return {ok: false, message: `Part ${fieldName} must be a plain object.`};
  }

  const camelUri = Object.hasOwn(raw, 'fileUri') ? raw['fileUri'] : undefined;
  const snakeUri = Object.hasOwn(raw, 'file_uri') ? raw['file_uri'] : undefined;
  const uriCandidates: readonly (readonly ['fileUri' | 'file_uri', unknown])[] =
    [
      ['fileUri', camelUri],
      ['file_uri', snakeUri],
    ];
  const presentUris = uriCandidates.filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (presentUris.length === 0) {
    return {
      ok: false,
      message: `Part ${fieldName} must specify a non-empty fileUri.`,
    };
  }

  const mimeResult = parseOptionalMimeType(raw);
  if (!mimeResult.ok) {
    return mimeResult;
  }

  const entries: CollectedFileUri[] = [];
  for (const [uriField, uriValue] of presentUris) {
    if (typeof uriValue !== 'string' || uriValue.trim().length === 0) {
      return {
        ok: false,
        message: `fileData.${uriField} must be a non-empty string.`,
      };
    }
    entries.push(
      mimeResult.value !== undefined
        ? {uri: uriValue, mimeType: mimeResult.value}
        : {uri: uriValue},
    );
  }
  return {ok: true, value: entries};
}

function collectFromFileDataField(
  part: Record<string, unknown>,
  fieldName: FileDataFieldName,
  collected: CollectedFileUri[],
): void {
  const raw = Object.hasOwn(part, fieldName) ? part[fieldName] : undefined;
  if (raw === undefined || raw === null) {
    return;
  }
  const parsed = parseFileDataEntries(raw, fieldName);
  if (!parsed.ok) {
    throw new InputValidationError(parsed.message);
  }
  collected.push(...parsed.value);
}

function collectFromFunctionResponseField(
  part: Record<string, unknown>,
  fieldName: FunctionResponseFieldName,
  collected: CollectedFileUri[],
): void {
  const raw = Object.hasOwn(part, fieldName) ? part[fieldName] : undefined;
  if (raw === undefined || raw === null) {
    return;
  }
  if (!isPlainRecord(raw)) {
    throw new InputValidationError(`Part ${fieldName} must be a plain object.`);
  }
  const nestedParts = extractValidatedParts(raw, `${fieldName}.parts`);
  for (const nestedPart of nestedParts) {
    for (const fileField of FILE_DATA_FIELDS) {
      collectFromFileDataField(nestedPart, fileField, collected);
    }
  }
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
    for (const fileField of FILE_DATA_FIELDS) {
      collectFromFileDataField(part, fileField, collected);
    }
    for (const fnField of FUNCTION_RESPONSE_FIELDS) {
      collectFromFunctionResponseField(part, fnField, collected);
    }
  }
  return collected;
}

function buildBasePolicyContext(
  context?: Omit<FileUriPolicyContext, 'mimeType'>,
): Omit<FileUriPolicyContext, 'mimeType'> {
  return {
    ...(context?.source !== undefined ? {source: context.source} : {}),
    ...(context?.appName !== undefined ? {appName: context.appName} : {}),
    ...(context?.userId !== undefined ? {userId: context.userId} : {}),
    ...(context?.sessionId !== undefined ? {sessionId: context.sessionId} : {}),
  };
}

/**
 * Authorizes every `fileData.fileUri` reference inside `content` against
 * `policy`, failing closed unless `policy` strictly returns `true` for every
 * collected URI.
 *
 * Any runtime `mimeType` property passed on `context` is ignored in favor of
 * each `fileData` part's `mimeType`. `InputValidationError` thrown by a custom
 * policy is rethrown directly; any other thrown value is wrapped in a generic
 * `InputValidationError` without echoing caller-supplied URIs.
 *
 * @param content Candidate `Content` object (or `undefined`/`null`).
 * @param policy Policy predicate to evaluate. Defaults to {@link denyAllFileUris}.
 * @param context Caller context forwarded to `policy` alongside each entry's
 *     `mimeType` when present.
 * @throws {InputValidationError} If `policy` is not a function, `content` is
 *     malformed, or any collected URI is denied or throws.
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
  if (entries.length === 0) {
    return;
  }

  const baseContext = buildBasePolicyContext(context);

  for (const {uri, mimeType} of entries) {
    const policyContext: FileUriPolicyContext =
      mimeType !== undefined ? {...baseContext, mimeType} : {...baseContext};
    let allowed: unknown;
    try {
      allowed = await policy(uri, policyContext);
    } catch (err: unknown) {
      if (
        err instanceof InputValidationError ||
        (err instanceof Error && err.name === 'InputValidationError')
      ) {
        throw err;
      }
      throw new InputValidationError(DISALLOWED_FILE_URI_MESSAGE, {cause: err});
    }
    if (allowed !== true) {
      throw new InputValidationError(DISALLOWED_FILE_URI_MESSAGE);
    }
  }
}

/** Options for {@link sanitizeContentFileUris}. */
export interface SanitizeContentFileUrisOptions {
  /** Policy predicate deciding whether file URIs are allowed. Defaults to {@link denyAllFileUris}. */
  readonly policy?: FileUriPolicy;
  /** Caller context forwarded to `policy` alongside each entry's `mimeType`. */
  readonly context?: Omit<FileUriPolicyContext, 'mimeType'>;
}

async function isPartFileDataAllowed(
  record: Record<string, unknown>,
  policy: FileUriPolicy,
  baseContext: Omit<FileUriPolicyContext, 'mimeType'>,
): Promise<boolean> {
  const entries: CollectedFileUri[] = [];
  for (const field of FILE_DATA_FIELDS) {
    const raw = Object.hasOwn(record, field) ? record[field] : undefined;
    if (raw === undefined || raw === null) {
      continue;
    }
    const parsed = parseFileDataEntries(raw, field);
    if (!parsed.ok) {
      return false;
    }
    entries.push(...parsed.value);
  }
  if (entries.length === 0) {
    return true;
  }

  for (const {uri, mimeType} of entries) {
    const policyContext: FileUriPolicyContext =
      mimeType !== undefined ? {...baseContext, mimeType} : {...baseContext};
    let allowed: unknown;
    try {
      allowed = await policy(uri, policyContext);
    } catch {
      return false;
    }
    if (allowed !== true) {
      return false;
    }
  }
  return true;
}

type SanitizedFunctionResponseResult =
  | {readonly malformed: true}
  | {
      readonly malformed: false;
      readonly modified: boolean;
      readonly blockedCount: number;
      readonly value: Record<string, unknown>;
    };

async function sanitizeFunctionResponseField(
  rawFnResponse: unknown,
  policy: FileUriPolicy,
  baseContext: Omit<FileUriPolicyContext, 'mimeType'>,
): Promise<SanitizedFunctionResponseResult> {
  if (!isPlainRecord(rawFnResponse)) {
    logger.warn(
      'Blocked malformed functionResponse payload under file URI policy.',
    );
    return {malformed: true};
  }
  const rawParts = Object.hasOwn(rawFnResponse, 'parts')
    ? rawFnResponse['parts']
    : undefined;
  if (rawParts === undefined || rawParts === null) {
    return {
      malformed: false,
      modified: false,
      blockedCount: 0,
      value: rawFnResponse,
    };
  }
  if (!Array.isArray(rawParts)) {
    logger.warn(
      'Blocked malformed functionResponse.parts payload under file URI policy.',
    );
    const {parts: _omitted, ...rest} = rawFnResponse;
    return {malformed: false, modified: true, blockedCount: 1, value: rest};
  }

  const keptParts: Record<string, unknown>[] = [];
  let blockedCount = 0;
  for (let i = 0; i < rawParts.length; i++) {
    const nestedPart: unknown = rawParts[i];
    if (!isPlainRecord(nestedPart)) {
      blockedCount++;
      logger.warn(
        'Blocked malformed nested part inside functionResponse under file URI policy.',
      );
      continue;
    }
    if (await isPartFileDataAllowed(nestedPart, policy, baseContext)) {
      keptParts.push(nestedPart);
    } else {
      blockedCount++;
      logger.warn(
        'Blocked disallowed nested fileData URI in functionResponse under file URI policy.',
      );
    }
  }

  if (blockedCount === 0) {
    return {
      malformed: false,
      modified: false,
      blockedCount: 0,
      value: rawFnResponse,
    };
  }

  const {parts: _omitted, ...rest} = rawFnResponse;
  return {
    malformed: false,
    modified: true,
    blockedCount,
    value: keptParts.length > 0 ? {...rest, parts: keptParts} : rest,
  };
}

/**
 * Sanitizes `fileData.fileUri` references across a `Content` payload without
 * mutating the input.
 *
 * Replaces disallowed or malformed top-level `fileData` parts with
 * `{text: '[Blocked file URI]'}`, strips disallowed nested
 * `functionResponse.parts[].fileData` entries alongside sibling placeholder
 * text parts, and never echoes blocked URIs into warnings or replacement text.
 * Returns the original `content` reference when no part is modified.
 */
export async function sanitizeContentFileUris(
  content: Content,
  options: SanitizeContentFileUrisOptions = {},
): Promise<Content> {
  const policy = resolveFileUriPolicy(
    options.policy,
    'sanitizeContentFileUris policy',
  );
  const parts = content.parts;
  if (parts === undefined || parts === null) {
    return content;
  }
  if (!Array.isArray(parts)) {
    logger.warn(
      'Blocked malformed content.parts payload under file URI policy.',
    );
    return {
      ...content,
      parts: [{text: BLOCKED_FILE_URI_TEXT}],
    };
  }
  if (parts.length === 0) {
    return content;
  }

  const baseContext = buildBasePolicyContext(options.context);
  const sanitizedParts: Part[] = [];
  let modified = false;

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const rawPart: unknown = part;
    if (!isPlainRecord(rawPart)) {
      modified = true;
      logger.warn('Blocked malformed content part under file URI policy.');
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      continue;
    }

    if (!(await isPartFileDataAllowed(rawPart, policy, baseContext))) {
      modified = true;
      logger.warn('Blocked disallowed fileData URI under file URI policy.');
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      continue;
    }

    let updatedPart: Part = part;
    let partMalformed = false;
    let blockedNestedCount = 0;

    for (const field of FUNCTION_RESPONSE_FIELDS) {
      if (!Object.hasOwn(rawPart, field)) {
        continue;
      }
      const rawFnResponse = rawPart[field];
      if (rawFnResponse === undefined || rawFnResponse === null) {
        continue;
      }
      const result = await sanitizeFunctionResponseField(
        rawFnResponse,
        policy,
        baseContext,
      );
      if (result.malformed) {
        partMalformed = true;
        break;
      }
      if (result.modified) {
        updatedPart = {...updatedPart, [field]: result.value};
        blockedNestedCount += result.blockedCount;
        modified = true;
      }
    }

    if (partMalformed) {
      modified = true;
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
      continue;
    }

    sanitizedParts.push(updatedPart);
    for (let j = 0; j < blockedNestedCount; j++) {
      sanitizedParts.push({text: BLOCKED_FILE_URI_TEXT});
    }
  }

  if (!modified) {
    return content;
  }

  return {
    ...content,
    parts: sanitizedParts,
  };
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
      const canonicalKey = key.replace(
        CAMEL_CASE_KEY_RE,
        (_match, char: string) => char.toUpperCase(),
      );
      if (
        ALWAYS_DISALLOWED_USER_PART_FIELDS.has(canonicalKey) ||
        (!allowFunctionResponse && canonicalKey === FUNCTION_RESPONSE_FIELD)
      ) {
        throw new InputValidationError(
          `Inbound user content part must not contain '${canonicalKey}'.`,
        );
      }
    }
    const thought = Object.hasOwn(part, 'thought')
      ? part['thought']
      : undefined;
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
