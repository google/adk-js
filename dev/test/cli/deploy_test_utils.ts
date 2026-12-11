/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {EventEmitter} from 'node:events';
import * as path from 'node:path';
import {vi} from 'vitest';

export const IS_WIN32 = process.platform === 'win32';
export const FAKE_WIN_SDK_ROOT = 'C:\\fake-gcloud-sdk';
export const FAKE_WIN_PYTHON = path.join(
  FAKE_WIN_SDK_ROOT,
  'platform',
  'bundledpython',
  'python.exe',
);
export const FAKE_WIN_GCLOUD_PY = path.join(
  FAKE_WIN_SDK_ROOT,
  'lib',
  'gcloud.py',
);
export const FAKE_WIN_GCLOUD_CMD = path.join(
  FAKE_WIN_SDK_ROOT,
  'bin',
  'gcloud.cmd',
);
export const EXPECTED_GCLOUD_CMD = IS_WIN32 ? FAKE_WIN_PYTHON : 'gcloud';

export function toExpectedGcloudArgs(
  subcommandArgs: readonly string[],
  gcloudPyPath = FAKE_WIN_GCLOUD_PY,
): string[] {
  return IS_WIN32
    ? ['-S', gcloudPyPath, ...subcommandArgs]
    : [...subcommandArgs];
}

export function getGcloudSubcommandArgs(
  callArgs: readonly string[],
  gcloudPyPath = FAKE_WIN_GCLOUD_PY,
): string[] {
  return IS_WIN32 && callArgs[0] === '-S' && callArgs[1] === gcloudPyPath
    ? callArgs.slice(2)
    : [...callArgs];
}

export function createSpawnChild({
  exitCode = 0,
  stdout = '',
  stderr = '',
  emitError,
}: {
  readonly exitCode?: number;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly emitError?: Error;
} = {}) {
  const stdoutEmitter = new EventEmitter();
  const stderrEmitter = new EventEmitter();
  return {
    stdout: stdoutEmitter,
    stderr: stderrEmitter,
    on: vi.fn((event: string, cb: (arg: unknown) => void) => {
      if (event === 'error' && emitError) {
        process.nextTick(() => cb(emitError));
      } else if (event === 'close' && !emitError) {
        process.nextTick(() => {
          if (stdout) {
            stdoutEmitter.emit('data', Buffer.from(stdout, 'utf8'));
          }
          if (stderr) {
            stderrEmitter.emit('data', Buffer.from(stderr, 'utf8'));
          }
          cb(exitCode);
        });
      }
    }),
  };
}
