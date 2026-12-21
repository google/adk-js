/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  InputValidationError,
  isInputValidationError,
} from '../../errors/input_validation_error.js';
import {hasControlChar} from '../../utils/resource_name_validation.js';
import {isStrictlyInside, validatePathSegment} from './path_validation.js';

function isErrorWithCode(e: unknown, ...codes: readonly string[]): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    typeof e.code === 'string' &&
    codes.includes(e.code)
  );
}

/**
 * Resolves `targetPath` through symlinks by walking upward to the nearest
 * existing ancestor via `fs.lstatSync`, resolving it with `fs.realpathSync`,
 * and joining any non-existent trailing segments lexically.
 *
 * @throws {InputValidationError} If `targetPath` hits a symlink loop or
 *     references a dangling symbolic link.
 */
function resolveWithNearestExistingAncestorSync(
  targetPath: string,
  label: string,
): string {
  let current = path.resolve(targetPath);
  const missingTail: string[] = [];

  while (true) {
    try {
      const stat = fs.lstatSync(current);
      try {
        const resolved = fs.realpathSync(current);
        return missingTail.length === 0
          ? resolved
          : path.join(resolved, ...missingTail);
      } catch (e: unknown) {
        if (stat.isSymbolicLink() && isErrorWithCode(e, 'ENOENT', 'ENOTDIR')) {
          throw new InputValidationError(
            `Invalid ${label}: must not reference a dangling symbolic link.`,
            {cause: e},
          );
        }
        throw e;
      }
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      if (isErrorWithCode(e, 'ELOOP')) {
        throw new InputValidationError(
          `Invalid ${label}: too many levels of symbolic links.`,
          {cause: e},
        );
      }
      if (!isErrorWithCode(e, 'ENOENT', 'ENOTDIR')) {
        throw e;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return missingTail.length === 0
          ? current
          : path.join(current, ...missingTail);
      }
      missingTail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * Validates that `value` is a non-empty path without null bytes and returns
 * its resolved absolute path.
 *
 * @throws {InputValidationError} If `value` is empty, whitespace-only, or
 *     contains a null byte.
 */
export function resolveNonEmptyPath(value: string, fieldName: string): string {
  if (value.trim().length === 0) {
    throw new InputValidationError(`${fieldName} must be a non-empty path.`);
  }
  if (value.includes('\x00')) {
    throw new InputValidationError(`${fieldName} must not contain null bytes.`);
  }
  return path.resolve(value);
}

/**
 * Options for {@link dotAdkFolderForAgent}.
 */
export interface DotAdkFolderForAgentOptions {
  /** Directory that contains all agent folders. */
  readonly agentsRoot: string;
  /** Agent application name, optionally dot-delimited for nested agents. */
  readonly appName: string;
}

/**
 * Manages the `.adk` directory paths for a single agent.
 */
export class DotAdkFolder {
  /** Resolved root directory of the agent. */
  readonly agentDir: string;
  /** Resolved `<agentDir>/.adk` directory path. */
  readonly dotAdkDir: string;
  /** Resolved `<agentDir>/.adk/artifacts` directory path. */
  readonly artifactsDir: string;
  /** Resolved `<agentDir>/.adk/session.db` file path. */
  readonly sessionDbPath: string;

  /**
   * Creates a {@link DotAdkFolder} rooted at `agentDir`.
   *
   * @throws {InputValidationError} If `agentDir` is empty or contains a null byte.
   */
  constructor(agentDir: string) {
    this.agentDir = resolveNonEmptyPath(agentDir, 'agentDir');
    this.dotAdkDir = path.join(this.agentDir, '.adk');
    this.artifactsDir = path.join(this.dotAdkDir, 'artifacts');
    this.sessionDbPath = path.join(this.dotAdkDir, 'session.db');
  }
}

function resolveAgentDir({
  agentsRoot,
  appName,
}: DotAdkFolderForAgentOptions): string {
  const resolvedAgentsRoot = resolveNonEmptyPath(agentsRoot, 'agentsRoot');
  if (appName.trim().length === 0) {
    throw new InputValidationError('appName must be a non-empty string.');
  }
  if (hasControlChar(appName)) {
    throw new InputValidationError(
      'appName must not contain control characters.',
    );
  }

  // Validate slash-delimited segments before expanding dotted nested names so
  // traversal sequences like "../escape" cannot collapse into safe paths.
  const resolvedSegments: string[] = [];
  for (const slashSegment of appName.split('/')) {
    if (slashSegment === '' || slashSegment === '.' || slashSegment === '..') {
      throw new InputValidationError(
        `Invalid appName '${appName}': contains invalid path segment.`,
      );
    }
    for (const part of slashSegment.split('.')) {
      if (part === '' || part !== part.trim()) {
        throw new InputValidationError(
          `Invalid appName '${appName}': contains empty or untrimmed segment.`,
        );
      }
      validatePathSegment(part, 'appName');
      resolvedSegments.push(part);
    }
  }

  const realAgentsRoot = resolveWithNearestExistingAncestorSync(
    resolvedAgentsRoot,
    'agentsRoot',
  );
  const realAgentDir = resolveWithNearestExistingAncestorSync(
    path.resolve(realAgentsRoot, ...resolvedSegments),
    'appName',
  );
  if (!isStrictlyInside(realAgentsRoot, realAgentDir)) {
    throw new InputValidationError(
      `Invalid appName '${appName}': resolves outside base directory.`,
    );
  }

  return realAgentDir;
}

/**
 * Resolves a {@link DotAdkFolder} for `appName` under `agentsRoot`.
 *
 * Dotted names (such as `multiAgent.helloWorld`) expand to nested directories
 * under `agentsRoot`. Containment resolves symlinks through the nearest
 * existing ancestor with `fs.realpathSync`; this check is not a kernel sandbox
 * and does not prevent TOCTOU races, hardlinks, or bind mounts.
 *
 * @throws {InputValidationError} If `agentsRoot` or `appName` is invalid,
 *     hits a symlink loop or dangling link, or resolves outside `agentsRoot`.
 */
export function dotAdkFolderForAgent(
  options: DotAdkFolderForAgentOptions,
): DotAdkFolder {
  return new DotAdkFolder(resolveAgentDir(options));
}
