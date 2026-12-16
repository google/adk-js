/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';
import {fileURLToPath} from 'node:url';

import {InputValidationError} from '../../errors/input_validation_error.js';
import {
  hasControlChar,
  validatePathSegment,
} from '../../utils/resource_name_validation.js';

export {validatePathSegment};

const FILE_URI_PREFIX_RE = /^file:\/\//i;
const ENCODED_BACKSLASH_RE = /%5c/i;

/**
 * Validates that `uri` is a local `file://` URI without credentials, ports,
 * query strings, fragments, backslashes, or control characters and returns its
 * local filesystem path.
 *
 * @throws {InputValidationError} If `uri` is not an absolute local `file://`
 *     URI or contains disallowed components.
 */
export function parseLocalFileUri(uri: string, label = 'file URI'): string {
  if (!FILE_URI_PREFIX_RE.test(uri)) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must use an absolute path (for example, file:///abs/path).`,
    );
  }
  if (
    uri.includes('?') ||
    uri.includes('#') ||
    uri.includes('\\') ||
    ENCODED_BACKSLASH_RE.test(uri) ||
    hasControlChar(uri)
  ) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must not contain query strings, fragments, backslashes, or control characters.`,
    );
  }
  let url: URL;
  try {
    url = new URL(uri);
  } catch (err: unknown) {
    throw new InputValidationError(
      `Invalid ${label}: use an absolute local path (for example, file:///abs/path).`,
      {cause: err},
    );
  }
  const authorityAndPath = uri.slice('file://'.length);
  const firstSlash = authorityAndPath.indexOf('/');
  const authority =
    firstSlash === -1
      ? authorityAndPath
      : authorityAndPath.slice(0, firstSlash);
  if (
    url.username !== '' ||
    url.password !== '' ||
    url.port !== '' ||
    authority.includes('@') ||
    authority.includes(':')
  ) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must not include credentials or a port.`,
    );
  }
  const host = url.hostname.toLowerCase();
  if (host !== '' && host !== 'localhost') {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must target the local filesystem with an absolute path (for example, file:///abs/path).`,
    );
  }
  if (
    firstSlash === -1 ||
    !url.pathname.startsWith('/') ||
    url.pathname.startsWith('//')
  ) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must target the local filesystem with an absolute path (for example, file:///abs/path).`,
    );
  }
  let localPath: string;
  try {
    localPath = fileURLToPath(url);
  } catch (err: unknown) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URI path is not a valid local filesystem path.`,
      {cause: err},
    );
  }
  if (hasControlChar(localPath)) {
    throw new InputValidationError(
      `Invalid ${label}: file:// URIs must not contain control characters.`,
    );
  }
  return localPath;
}

/**
 * Returns whether `target` is lexically inside `baseDir` and is not `baseDir`
 * itself.
 *
 * Both paths should already be absolute. This compares strings after
 * `path.relative`. It does not follow symlinks and is not a sandbox.
 *
 * @param baseDir The absolute directory that must contain `target`.
 * @param target The absolute path to check.
 * @returns `true` if `target` is a strict descendant of `baseDir`.
 */
export function isStrictlyInside(baseDir: string, target: string): boolean {
  const rel = path.relative(baseDir, target);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}
