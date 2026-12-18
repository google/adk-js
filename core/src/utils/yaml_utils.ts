/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as yaml from 'js-yaml';
import * as fs from 'node:fs/promises';
import {NotFoundError} from '../errors/not_found_error.js';

/**
 * Reads a UTF-8 YAML file and returns the parsed document.
 *
 * @throws {NotFoundError} If the path does not exist or is not a regular file.
 */
export async function loadYamlFile(filePath: string): Promise<unknown> {
  const stats = await fs.stat(filePath).catch((error: unknown) => {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? error.code
        : undefined;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new NotFoundError(`YAML file not found: ${filePath}`, {
        cause: error,
      });
    }
    throw error;
  });
  if (!stats.isFile()) {
    throw new NotFoundError(`YAML file not found: ${filePath}`);
  }
  // js-yaml v5 throws on empty input in yaml.load(); loadAll() returns [].
  const [doc, ...rest] = yaml.loadAll(await fs.readFile(filePath, 'utf-8'), {
    filename: filePath,
  });
  if (rest.length > 0) {
    throw new yaml.YAMLException(
      `expected a single document in "${filePath}", but found more`,
    );
  }
  return doc;
}
