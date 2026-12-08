/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Browser-safe `FileUriPolicy` primitives and `Content` `fileData.fileUri`
 * inspection helpers for untrusted network ingress boundaries.
 *
 * This module contains no `node:*` imports so it can be re-exported from both
 * the Node.js and browser entry points of `@google/adk`.
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {toSnakeCaseKey} from './object_notation_utils.js';
import {
  hasAuthorityBackslash,
  hasControlChar,
} from './resource_name_validation.js';

const FILE_URI_DENIED_MESSAGE =
  'Caller-supplied fileData.fileUri is not allowed by server policy.';
const PRINTABLE_ASCII_RE = /^[\x21-\x7e]+$/;
const SCHEME_AUTHORITY_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const DISALLOWED_PERCENT_SEQUENCE_RE = /%(?:25|2e|2f|5c|00)/i;
const UPPERCASE_ASCII_RE = /[A-Z]/;

/**
 * Network ingress entry point that received an untrusted `fileData` part.
 */
export type FileUriPolicySource =
  'http' | 'reasoning_engine' | 'websocket' | 'a2a' | 'session_init' | 'eval';

/**
 * Metadata passed to a {@link FileUriPolicy} callback when evaluating an
 * untrusted caller-supplied `fileData.fileUri`.
 */
export interface FileUriPolicyContext {
  /** Optional MIME type accompanying the `fileData` part, if provided. */
  mimeType?: string;
  /** Entry point that received the untrusted `fileData` part. */
  source?: FileUriPolicySource;
  /** Target application name, when known at the ingress boundary. */
  appName?: string;
  /**
   * Target user ID, when known at the ingress boundary. Only trustworthy for
   * tenant isolation when request authentication is configured; otherwise it
   * is caller-supplied.
   */
  userId?: string;
  /**
   * Target session ID, when known at the ingress boundary. Only trustworthy for
   * tenant isolation when request authentication is configured; otherwise it
   * is caller-supplied.
   */
  sessionId?: string;
}

/**
 * Policy callback that decides whether an untrusted caller-supplied
 * `fileData.fileUri` may be accepted at a network-facing boundary.
 *
 * Return `true` to allow the URI, or `false` to reject it. Throwing an
 * {@link InputValidationError} surfaces its message to callers, so custom
 * policies should avoid echoing untrusted URIs or secrets; any other thrown
 * error fails closed with a generic policy rejection message.
 */
export type FileUriPolicy = (
  uri: string,
  context?: FileUriPolicyContext,
) => boolean | Promise<boolean>;

/**
 * A single `fileData.fileUri` reference extracted from a `Content` payload.
 */
export interface CollectedFileUri {
  /** Caller-supplied URI string from `fileData.fileUri` or `file_data.file_uri`. */
  readonly uri: string;
  /** Optional MIME type accompanying the `fileData` part, if provided. */
  readonly mimeType?: string;
}

interface ParsedFileUri {
  readonly protocol: string;
  readonly origin: string;
  readonly rawAuthority: string;
  readonly rawPath: string;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isObjectRecord(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function getOwnPropertiesBySnakeKey(
  record: Record<string, unknown>,
  snakeKey: string,
): unknown[] {
  const values: unknown[] = [];
  for (const key of Object.getOwnPropertyNames(record)) {
    if (toSnakeCaseKey(key) === snakeKey) {
      values.push(record[key]);
    }
  }
  return values;
}

function parseAndValidateUri(raw: unknown): ParsedFileUri | null {
  if (typeof raw !== 'string' || !PRINTABLE_ASCII_RE.test(raw)) {
    return null;
  }
  if (
    raw.includes('?') ||
    raw.includes('#') ||
    raw.includes('\\') ||
    hasAuthorityBackslash(raw) ||
    DISALLOWED_PERCENT_SEQUENCE_RE.test(raw)
  ) {
    return null;
  }
  if (!SCHEME_AUTHORITY_RE.test(raw)) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }

  if (
    parsed.hostname === '' ||
    parsed.username !== '' ||
    parsed.password !== ''
  ) {
    return null;
  }

  const schemeSepIndex = raw.indexOf('://');
  const afterScheme = raw.slice(schemeSepIndex + 3);
  const firstSlashIndex = afterScheme.indexOf('/');
  const rawAuthority =
    firstSlashIndex === -1
      ? afterScheme
      : afterScheme.slice(0, firstSlashIndex);
  const rawPath =
    firstSlashIndex === -1 ? '' : afterScheme.slice(firstSlashIndex);

  if (
    rawAuthority.length === 0 ||
    rawAuthority.includes('@') ||
    rawAuthority.includes('%')
  ) {
    return null;
  }

  const protocol = parsed.protocol;
  const isHttpScheme = protocol === 'http:' || protocol === 'https:';
  if (isHttpScheme) {
    const defaultPort = protocol === 'https:' ? '443' : '80';
    const lowerAuthority = rawAuthority.toLowerCase();
    if (
      lowerAuthority !== parsed.host &&
      lowerAuthority !== `${parsed.hostname}:${defaultPort}`
    ) {
      return null;
    }
  } else {
    if (rawAuthority.includes(':')) {
      return null;
    }
    if (protocol === 'gs:' && UPPERCASE_ASCII_RE.test(rawAuthority)) {
      return null;
    }
  }

  if (rawPath !== '') {
    const segments = rawPath.slice(1).split('/');
    for (const segment of segments) {
      const rawMatrixBase = segment.split(';', 1)[0];
      if (rawMatrixBase === '.' || rawMatrixBase === '..') {
        return null;
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        return null;
      }
      const decodedMatrixBase = decoded.split(';', 1)[0];
      if (
        decodedMatrixBase === '.' ||
        decodedMatrixBase === '..' ||
        decoded.includes('/') ||
        decoded.includes('\\') ||
        decoded.includes('?') ||
        decoded.includes('#') ||
        hasControlChar(decoded)
      ) {
        return null;
      }
    }
  }

  return {
    protocol,
    origin: parsed.origin,
    rawAuthority,
    rawPath,
  };
}

function matchesPrefix(
  candidate: ParsedFileUri,
  prefix: ParsedFileUri,
): boolean {
  if (candidate.protocol !== prefix.protocol) {
    return false;
  }
  const isHttpScheme =
    prefix.protocol === 'http:' || prefix.protocol === 'https:';
  if (isHttpScheme) {
    if (candidate.origin !== prefix.origin) {
      return false;
    }
  } else if (candidate.rawAuthority !== prefix.rawAuthority) {
    return false;
  }

  if (prefix.rawPath === '') {
    return candidate.rawPath === '' || candidate.rawPath.startsWith('/');
  }
  if (prefix.rawPath.endsWith('/')) {
    return candidate.rawPath.startsWith(prefix.rawPath);
  }
  return (
    candidate.rawPath === prefix.rawPath ||
    candidate.rawPath.startsWith(`${prefix.rawPath}/`)
  );
}

/**
 * Default fail-closed {@link FileUriPolicy} that rejects every caller-supplied
 * `fileData.fileUri`.
 */
export const denyAllFileUris: FileUriPolicy = () => false;

/**
 * Builds an opt-in {@link FileUriPolicy} that allows caller-supplied
 * `fileData.fileUri` values matching at least one validated URI prefix (for
 * example, `['gs://my-public-uploads/', 'https://generativelanguage.googleapis.com/v1beta/files/']`).
 *
 * Static prefix allowlists do **not** isolate tenants from each other within a
 * shared bucket or prefix. Multi-tenant deployments requiring per-user
 * isolation should implement a custom {@link FileUriPolicy} that checks
 * `context?.userId` or `context?.sessionId` (note that `userId` and `sessionId`
 * are only trustworthy for tenant isolation when request authentication is
 * configured; otherwise they are caller-supplied).
 *
 * @param prefixes Allowed URI prefixes. An empty array is accepted and denies
 *     all URIs.
 * @returns A synchronous {@link FileUriPolicy} enforcing strict scheme,
 *     authority, and path-segment boundaries.
 * @throws {InputValidationError} If `prefixes` is not an array or any prefix is
 *     malformed or unsafe.
 */
export function allowFileUriPrefixes(
  prefixes: readonly string[],
): FileUriPolicy {
  if (!Array.isArray(prefixes)) {
    throw new InputValidationError(
      'Invalid file URI prefixes: expected an array of strings.',
    );
  }

  const normalizedPrefixes: ParsedFileUri[] = [];
  for (const prefix of prefixes) {
    const parsed = parseAndValidateUri(prefix);
    if (parsed === null) {
      throw new InputValidationError('Invalid file URI prefix.');
    }
    normalizedPrefixes.push(parsed);
  }

  if (normalizedPrefixes.length === 0) {
    return denyAllFileUris;
  }

  return (uri: string): boolean => {
    const parsedCandidate = parseAndValidateUri(uri);
    if (parsedCandidate === null) {
      return false;
    }
    for (const prefix of normalizedPrefixes) {
      if (matchesPrefix(parsedCandidate, prefix)) {
        return true;
      }
    }
    return false;
  };
}

function collectFileDataObject(
  rawFileData: unknown,
  collected: CollectedFileUri[],
): void {
  if (!isObjectRecord(rawFileData)) {
    throw new InputValidationError('Invalid fileData: expected an object.');
  }

  const rawUris: unknown[] = [];
  for (const value of getOwnPropertiesBySnakeKey(rawFileData, 'file_uri')) {
    if (value !== undefined && value !== null) {
      rawUris.push(value);
    }
  }

  if (rawUris.length === 0) {
    throw new InputValidationError(
      'Invalid fileData: fileUri must be a non-empty string.',
    );
  }

  let mimeType: string | undefined;
  let hasNullishMime = false;
  for (const value of getOwnPropertiesBySnakeKey(rawFileData, 'mime_type')) {
    if (value === undefined || value === null) {
      hasNullishMime = true;
      continue;
    }
    if (typeof value !== 'string') {
      throw new InputValidationError(
        'Invalid fileData: mimeType must be a string.',
      );
    }
    if (mimeType !== undefined && mimeType !== value) {
      throw new InputValidationError(
        'Invalid fileData: conflicting mimeType values.',
      );
    }
    mimeType = value;
  }
  if (hasNullishMime && mimeType !== undefined) {
    throw new InputValidationError(
      'Invalid fileData: conflicting mimeType values.',
    );
  }

  for (const rawUri of rawUris) {
    if (typeof rawUri !== 'string' || rawUri.trim().length === 0) {
      throw new InputValidationError(
        'Invalid fileData: fileUri must be a non-empty string.',
      );
    }
    collected.push(
      mimeType !== undefined ? {uri: rawUri, mimeType} : {uri: rawUri},
    );
  }
}

function collectPartFileData(
  part: Record<string, unknown>,
  collected: CollectedFileUri[],
): void {
  for (const rawFileData of getOwnPropertiesBySnakeKey(part, 'file_data')) {
    if (rawFileData !== undefined && rawFileData !== null) {
      collectFileDataObject(rawFileData, collected);
    }
  }
}

function collectFunctionResponseFileData(
  rawFnResponse: unknown,
  collected: CollectedFileUri[],
): void {
  if (rawFnResponse === undefined || rawFnResponse === null) {
    return;
  }
  if (!isObjectRecord(rawFnResponse)) {
    throw new InputValidationError(
      'Invalid functionResponse: expected an object.',
    );
  }

  for (const fnParts of getOwnPropertiesBySnakeKey(rawFnResponse, 'parts')) {
    if (fnParts === undefined || fnParts === null) {
      continue;
    }
    if (!Array.isArray(fnParts)) {
      throw new InputValidationError(
        'Invalid functionResponse.parts: expected an array.',
      );
    }
    for (const fnPart of fnParts) {
      if (!isObjectRecord(fnPart)) {
        throw new InputValidationError(
          'Invalid functionResponse.parts entry: expected an object.',
        );
      }
      collectPartFileData(fnPart, collected);
    }
  }
}

/**
 * Synchronously validates the structure of an untrusted `Content` object and
 * extracts every `fileData.fileUri` (across camelCase, `snake_case`,
 * PascalCase, kebab-case, and other key notations normalized by session
 * persistence), including entries nested under `functionResponse.parts`.
 *
 * @param content Untrusted `Content` payload (may be `undefined` or `null`).
 * @returns Extracted URI and optional MIME type entries in traversal order.
 * @throws {InputValidationError} If `content`, `parts`, `functionResponse`,
 *     `fileData`, or `fileUri` has an invalid structure.
 */
export function collectContentFileUris(content: unknown): CollectedFileUri[] {
  if (content === undefined || content === null) {
    return [];
  }
  if (!isPlainRecord(content)) {
    throw new InputValidationError('Invalid content: expected an object.');
  }

  const collected: CollectedFileUri[] = [];
  for (const parts of getOwnPropertiesBySnakeKey(content, 'parts')) {
    if (parts === undefined || parts === null) {
      continue;
    }
    if (!Array.isArray(parts)) {
      throw new InputValidationError(
        'Invalid content.parts: expected an array.',
      );
    }
    for (const part of parts) {
      if (!isPlainRecord(part)) {
        throw new InputValidationError(
          'Invalid content.parts entry: expected an object.',
        );
      }
      collectPartFileData(part, collected);
      for (const rawFnResponse of getOwnPropertiesBySnakeKey(
        part,
        'function_response',
      )) {
        collectFunctionResponseFileData(rawFnResponse, collected);
      }
    }
  }
  return collected;
}

/**
 * Validates every `fileData.fileUri` in an untrusted `Content` payload against
 * `policy`, failing closed on any denial or unexpected error.
 *
 * If a custom `policy` throws an {@link InputValidationError}, that error is
 * rethrown so its message can be returned to the caller; custom policies
 * should avoid echoing untrusted URIs or secrets in the message. Any other
 * error thrown by `policy` is converted into a generic
 * {@link InputValidationError}.
 *
 * @param content Untrusted `Content` payload.
 * @param policy Policy callback to evaluate each extracted URI. Defaults to
 *     {@link denyAllFileUris}.
 * @param context Optional boundary metadata forwarded to `policy`.
 * @throws {InputValidationError} If `policy` is not a function, `content` is
 *     structurally invalid, or any `fileData.fileUri` is rejected.
 */
export async function assertAllowedContentFileUris(
  content: unknown,
  policy: FileUriPolicy = denyAllFileUris,
  context?: Omit<FileUriPolicyContext, 'mimeType'>,
): Promise<void> {
  if (typeof policy !== 'function') {
    throw new InputValidationError(
      'Invalid fileUriPolicy: expected a function.',
    );
  }

  const entries = collectContentFileUris(content);
  for (const {uri, mimeType} of entries) {
    const policyContext: FileUriPolicyContext = {
      ...context,
      ...(mimeType !== undefined ? {mimeType} : {}),
    };
    let allowed: boolean;
    try {
      allowed = await policy(uri, policyContext);
    } catch (error: unknown) {
      if (error instanceof InputValidationError) {
        throw error;
      }
      throw new InputValidationError(FILE_URI_DENIED_MESSAGE);
    }
    if (allowed !== true) {
      throw new InputValidationError(FILE_URI_DENIED_MESSAGE);
    }
  }
}
