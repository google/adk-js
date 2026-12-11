/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';

import {InputValidationError} from '../errors/input_validation_error.js';

const ARTIFACT_URI_PREFIX = 'artifact://';

/**
 * Maximum number of `artifact://` references a single lookup may follow before
 * failing, preventing infinite recursion on self-referential or cyclic chains.
 */
export const MAX_ARTIFACT_REFERENCE_DEPTH = 5;

const RESERVED_PATH_SEGMENTS = [
  'apps',
  'artifacts',
  'sessions',
  'users',
  'versions',
] as const;
const RESERVED_SEGMENTS_LOOKAHEAD = `(?!/(?:${RESERVED_PATH_SEGMENTS.join('|')})/)`;
const PATH_SEGMENT_PATTERN = `(?:${RESERVED_SEGMENTS_LOOKAHEAD}.)+?`;

const SESSION_SCOPED_ARTIFACT_URI_RE = new RegExp(
  `^artifact://apps/(${PATH_SEGMENT_PATTERN})/users/(${PATH_SEGMENT_PATTERN})/sessions/(${PATH_SEGMENT_PATTERN})/artifacts/(.+)/versions/(\\d+)$`,
);
const USER_SCOPED_ARTIFACT_URI_RE = new RegExp(
  `^artifact://apps/(${PATH_SEGMENT_PATTERN})/users/(${PATH_SEGMENT_PATTERN})/artifacts/(.+)/versions/(\\d+)$`,
);

/** Parsed components of an `artifact://` URI. */
export interface ParsedArtifactUri {
  /** Application identifier owning the artifact. */
  readonly appName: string;
  /** User identifier owning the artifact. */
  readonly userId: string;
  /** Session identifier, or `undefined` when the URI is user-scoped. */
  readonly sessionId?: string;
  /** Artifact filename within its scope (may contain `/`). */
  readonly filename: string;
  /** Non-negative integer version number. */
  readonly version: number;
}

/** Parameters for {@link getArtifactUri}. */
export interface GetArtifactUriParams {
  /** Application identifier. */
  appName: string;
  /** User identifier. */
  userId: string;
  /** Artifact filename. */
  filename: string;
  /** Artifact version number. */
  version: number;
  /** Optional session identifier. Omit for user-scoped artifacts. */
  sessionId?: string;
}

/** Parameters for {@link validateArtifactReferenceScope}. */
export interface ValidateArtifactReferenceScopeParams {
  /** Caller's application identifier. */
  appName: string;
  /** Caller's user identifier. */
  userId: string;
  /** Caller's session identifier, if any. */
  sessionId?: string;
  /** Parsed target artifact URI to validate. */
  parsedUri: ParsedArtifactUri;
}

/** Parameters for {@link resolveArtifactReference}. */
export interface ResolveArtifactReferenceParams {
  /** The `artifact://` URI held by the artifact being resolved. */
  fileUri: string;
  /** Caller's application identifier. */
  appName: string;
  /** Caller's user identifier. */
  userId: string;
  /** Caller's session identifier, if any. */
  sessionId?: string;
  /** Remaining hops allowed before rejecting cyclic or deep chains. */
  remainingDepth: number;
}

/** Parameters for {@link validateArtifactPayload}. */
export interface ValidateArtifactPayloadParams {
  /** Artifact `Part` payload to validate. */
  artifact: Part;
  /** Caller's application identifier for `artifact://` reference validation. */
  appName: string;
  /** Caller's user identifier for `artifact://` reference validation. */
  userId: string;
  /** Caller's session identifier, if any, for `artifact://` reference validation. */
  sessionId?: string;
}

/**
 * Discriminated result produced by {@link validateArtifactPayload} with
 * narrowed fields for the matched `Part` payload kind.
 */
export type ValidatedArtifactPayload =
  | {
      /** Payload variant holding binary `inlineData`. */
      readonly kind: 'inlineData';
      /** Base64-encoded binary payload. */
      readonly data: string;
      /** Optional MIME type of the binary payload. */
      readonly mimeType?: string;
      /** Optional display name of the binary payload. */
      readonly displayName?: string;
    }
  | {
      /** Payload variant holding plain text. */
      readonly kind: 'text';
      /** Text content of the artifact. */
      readonly text: string;
    }
  | {
      /** Payload variant holding an external or `artifact://` `fileData` URI. */
      readonly kind: 'fileData';
      /** Target URI for the file data. */
      readonly fileUri: string;
      /** Optional MIME type recorded on `fileData`. */
      readonly mimeType?: string;
      /** Optional display name recorded on `fileData`. */
      readonly displayName?: string;
      /** Whether `fileUri` is an `artifact://` reference. */
      readonly isReference: boolean;
    };

/**
 * Parses a session-scoped or user-scoped `artifact://` URI.
 *
 * @param uri The artifact URI to parse.
 * @return A {@link ParsedArtifactUri} if valid, or `undefined` otherwise.
 */
export function parseArtifactUri(uri: string): ParsedArtifactUri | undefined {
  if (!uri || !uri.startsWith(ARTIFACT_URI_PREFIX)) {
    return undefined;
  }

  const sessionMatch = SESSION_SCOPED_ARTIFACT_URI_RE.exec(uri);
  if (sessionMatch) {
    const version = Number(sessionMatch[5]);
    if (!Number.isSafeInteger(version)) {
      return undefined;
    }
    return {
      appName: sessionMatch[1],
      userId: sessionMatch[2],
      sessionId: sessionMatch[3],
      filename: sessionMatch[4],
      version,
    };
  }

  const userMatch = USER_SCOPED_ARTIFACT_URI_RE.exec(uri);
  if (userMatch) {
    const version = Number(userMatch[4]);
    if (!Number.isSafeInteger(version)) {
      return undefined;
    }
    return {
      appName: userMatch[1],
      userId: userMatch[2],
      filename: userMatch[3],
      version,
    };
  }

  return undefined;
}

/**
 * Constructs an `artifact://` URI for a session-scoped or user-scoped artifact.
 *
 * @param params Coordinates identifying the artifact version.
 * @return The formatted `artifact://` URI.
 */
export function getArtifactUri({
  appName,
  userId,
  filename,
  version,
  sessionId,
}: GetArtifactUriParams): string {
  if (sessionId) {
    return `artifact://apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts/${filename}/versions/${version}`;
  }
  return `artifact://apps/${appName}/users/${userId}/artifacts/${filename}/versions/${version}`;
}

/**
 * Checks whether a `Part` is an `artifact://` reference.
 *
 * @param artifact The part to check.
 * @return `true` if `artifact.fileData.fileUri` starts with `artifact://`.
 */
export function isArtifactRef(
  artifact: Part,
): artifact is Part & {fileData: {fileUri: string}} {
  const fileUri = artifact?.fileData?.fileUri;
  return typeof fileUri === 'string' && fileUri.startsWith(ARTIFACT_URI_PREFIX);
}

/**
 * Checks whether an artifact part is the empty `application/octet-stream`
 * marker written by session rewind to represent a deleted artifact.
 */
export function isRewindTombstone(artifact: Part): boolean {
  const inlineData = artifact.inlineData;
  if (
    !inlineData ||
    inlineData.mimeType !== 'application/octet-stream' ||
    inlineData.data !== ''
  ) {
    return false;
  }

  for (const [key, value] of Object.entries(artifact)) {
    if (key !== 'inlineData' && value !== undefined) {
      return false;
    }
  }

  for (const [key, value] of Object.entries(inlineData)) {
    if (key !== 'mimeType' && key !== 'data' && value !== undefined) {
      return false;
    }
  }

  return true;
}

/**
 * Ensures an `artifact://` reference cannot escape the caller's app, user, or
 * session scope.
 *
 * @throws {InputValidationError} When the target lies outside the caller scope.
 */
export function validateArtifactReferenceScope({
  appName,
  userId,
  sessionId,
  parsedUri,
}: ValidateArtifactReferenceScopeParams): void {
  if (parsedUri.appName !== appName || parsedUri.userId !== userId) {
    throw new InputValidationError(
      'Artifact references must stay within the same app and user scope.',
    );
  }
  if (parsedUri.sessionId !== undefined && parsedUri.sessionId !== sessionId) {
    throw new InputValidationError(
      'Session-scoped artifact references must stay within the same session scope.',
    );
  }
}

/**
 * Validates an `artifact://` reference URI and recursion budget before
 * following it.
 *
 * @throws {InputValidationError} When `remainingDepth` is exhausted, the URI is
 *     malformed, or the target lies outside the caller's scope.
 */
export function resolveArtifactReference({
  fileUri,
  appName,
  userId,
  sessionId,
  remainingDepth,
}: ResolveArtifactReferenceParams): ParsedArtifactUri {
  if (remainingDepth <= 0) {
    throw new InputValidationError(
      `Exceeded maximum recursion depth resolving artifact reference: ${fileUri}`,
    );
  }
  const parsedUri = parseArtifactUri(fileUri);
  if (!parsedUri) {
    throw new InputValidationError(
      `Invalid artifact reference URI: ${fileUri}`,
    );
  }
  validateArtifactReferenceScope({
    appName,
    userId,
    sessionId,
    parsedUri,
  });
  return parsedUri;
}

/**
 * Validates an artifact `Part` payload and any `artifact://` reference scope
 * before persistence, returning a discriminated representation with narrowed
 * fields.
 *
 * @throws {InputValidationError} When the payload lacks valid content, has a
 *     malformed `artifact://` URI, or references another scope.
 */
export function validateArtifactPayload({
  artifact,
  appName,
  userId,
  sessionId,
}: ValidateArtifactPayloadParams): ValidatedArtifactPayload {
  if (artifact.inlineData != null) {
    if (artifact.inlineData.data == null) {
      throw new InputValidationError('Artifact inlineData must contain data.');
    }
    return {
      kind: 'inlineData',
      data: artifact.inlineData.data,
      mimeType: artifact.inlineData.mimeType,
      displayName: artifact.inlineData.displayName,
    };
  }

  if (artifact.text != null) {
    return {
      kind: 'text',
      text: artifact.text,
    };
  }

  if (artifact.fileData != null) {
    const fileUri = artifact.fileData.fileUri;
    if (!fileUri) {
      throw new InputValidationError('Artifact fileData must have a fileUri.');
    }
    const isReference = isArtifactRef(artifact);
    if (isReference) {
      resolveArtifactReference({
        fileUri,
        appName,
        userId,
        sessionId,
        remainingDepth: MAX_ARTIFACT_REFERENCE_DEPTH,
      });
    }
    return {
      kind: 'fileData',
      fileUri,
      mimeType: artifact.fileData.mimeType,
      displayName: artifact.fileData.displayName,
      isReference,
    };
  }

  throw new InputValidationError(
    'Artifact must have either inlineData or text content.',
  );
}
