/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError, validatePathSegment} from '@google/adk';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {describe, expect, it} from 'vitest';
import {
  isStrictlyInside,
  parseLocalFileUri,
} from '../../../src/cli/utils/path_validation.js';

describe('validatePathSegment', () => {
  it.each([undefined, null, 123, {}])(
    'throws InputValidationError for the non-string value %j',
    (value) => {
      expect(() =>
        validatePathSegment(value as unknown as string, 'appName'),
      ).toThrow(new InputValidationError('appName must not be empty.'));
    },
  );

  it('accepts a plain name', () => {
    expect(() => validatePathSegment('my_agent', 'appName')).not.toThrow();
  });

  it('accepts a name starting with two dots that is not ..', () => {
    expect(() => validatePathSegment('..child', 'appName')).not.toThrow();
  });

  it.each([
    ['an empty string', ''],
    ['a null byte', 'my\x00agent'],
    ['a forward slash', 'a/b'],
    ['a backslash', 'a\\b'],
    ['a drive prefix', 'C:evil'],
    ['single dot', '.'],
    ['double dot', '..'],
  ])('throws InputValidationError for %s', (_label, value) => {
    expect(() => validatePathSegment(value, 'appName')).toThrow(
      InputValidationError,
    );
  });
});

describe('isStrictlyInside', () => {
  const baseDir = path.resolve('/base');

  it.each([
    ['a direct child', path.join(baseDir, 'child'), true],
    ['a nested child', path.join(baseDir, 'a', 'b'), true],
    ['a child that starts with two dots', path.join(baseDir, '..child'), true],
    ['the base directory itself', baseDir, false],
    ['the parent directory', path.dirname(baseDir), false],
    ['a sibling directory', path.resolve('/base_sibling'), false],
    ['a path outside through ..', path.resolve(baseDir, '../other'), false],
  ])('returns the expected result for %s', (_label, target, expected) => {
    expect(isStrictlyInside(baseDir, target)).toBe(expected);
  });
});

describe('parseLocalFileUri', () => {
  it('parses local file:/// and file://localhost/ URIs case-insensitively', () => {
    const absPath = path.resolve('/tmp/adk-local-store');
    const fileUri = pathToFileURL(absPath).href;

    expect(parseLocalFileUri(fileUri)).toBe(absPath);
    expect(parseLocalFileUri(fileUri.replace(/^file:/, 'FILE:'))).toBe(absPath);
    expect(
      parseLocalFileUri(fileUri.replace(/^file:\/\//, 'file://localhost')),
    ).toBe(absPath);
  });

  it('rejects opaque file: URIs including embedded :// substrings', () => {
    expect(() => parseLocalFileUri('file:foo://a/b')).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri('file:/tmp/foo://a/b')).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri('file:/tmp/a')).toThrow(
      InputValidationError,
    );
  });

  it('rejects remote hosts, UNC double-slash paths, credentials, ports, missing paths, queries, fragments, backslashes, and control chars', () => {
    const fileUri = pathToFileURL(path.resolve('/tmp/adk-local-store')).href;

    expect(() =>
      parseLocalFileUri('file://example.com/shared/evals', 'eval storage URI'),
    ).toThrow(InputValidationError);
    expect(() => parseLocalFileUri('file:////server/share/dir')).toThrow(
      InputValidationError,
    );
    expect(() =>
      parseLocalFileUri('file://localhost//server/share/dir'),
    ).toThrow(InputValidationError);
    expect(() => parseLocalFileUri('file://')).toThrow(InputValidationError);
    expect(() => parseLocalFileUri('file://localhost')).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri('file://./relative')).toThrow(
      /absolute path/i,
    );
    let thrown: unknown;
    try {
      parseLocalFileUri(
        fileUri.replace(/^file:\/\//, 'file://user:secret-pass@localhost'),
      );
    } catch (err: unknown) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(InputValidationError);
    if (thrown instanceof InputValidationError) {
      expect(thrown.message).not.toContain('secret-pass');
    }
    expect(() =>
      parseLocalFileUri(fileUri.replace(/^file:\/\//, 'file://localhost:8080')),
    ).toThrow(InputValidationError);
    expect(() => parseLocalFileUri(`${fileUri}?query=1`)).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri(`${fileUri}#frag`)).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri(`${fileUri}/foo%2Fbar`)).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri(`${fileUri}/foo%5Cbar`)).toThrow(
      /backslashes/i,
    );
    expect(() => parseLocalFileUri(`${fileUri}/foo%5cbar`)).toThrow(
      /backslashes/i,
    );
    expect(() => parseLocalFileUri(`${fileUri}/bad%00path`)).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri('file://\\example.com/share/evals')).toThrow(
      /backslashes/i,
    );
    expect(() => parseLocalFileUri('file://localhost\\tmp/evals')).toThrow(
      InputValidationError,
    );
    expect(() => parseLocalFileUri(`${fileUri}\\child`)).toThrow(
      InputValidationError,
    );
  });
});
