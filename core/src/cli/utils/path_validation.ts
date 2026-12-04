/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as path from 'node:path';

export {validatePathSegment} from '../../utils/resource_name_validation.js';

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
