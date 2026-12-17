/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adkPublic from '@google/adk';
import * as adkInternal from '@google/adk/internal';
import {YAMLException} from 'js-yaml';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {NotFoundError} from '../../src/errors/not_found_error.js';
import {loadYamlFile} from '../../src/utils/yaml_utils.js';

describe('loadYamlFile', () => {
  let tempDir: string;

  async function writeYaml(name: string, content: string): Promise<string> {
    const filePath = path.join(tempDir, name);
    await fs.writeFile(filePath, content, 'utf-8');
    return filePath;
  }

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yaml-utils-test-'));
  });

  afterEach(async () => {
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  it('is exported from @google/adk/internal and omitted from @google/adk', () => {
    expect(adkInternal.loadYamlFile).toBe(loadYamlFile);
    expect(Object.hasOwn(adkPublic, 'loadYamlFile')).toBe(false);
  });

  it('rejects with NotFoundError containing the path when missing', async () => {
    const missingPath = path.join(tempDir, 'absent.yaml');
    await expect(loadYamlFile(missingPath)).rejects.toMatchObject({
      name: 'NotFoundError',
      message: `YAML file not found: ${missingPath}`,
      cause: expect.objectContaining({code: 'ENOENT'}),
    });
  });

  it('rejects with NotFoundError when the path is a directory', async () => {
    await expect(loadYamlFile(tempDir)).rejects.toThrow(NotFoundError);
    await expect(loadYamlFile(tempDir)).rejects.toThrow(
      `YAML file not found: ${tempDir}`,
    );
  });

  it.each([
    {
      name: 'scalars with their YAML types',
      yaml: 'name: agent\nage: 30\nactive: true\nmissing: null\n',
      expected: {name: 'agent', age: 30, active: true, missing: null},
    },
    {
      name: 'nested mappings and sequences',
      yaml: 'agent:\n  name: root\n  tools:\n    - one\n    - two\n',
      expected: {agent: {name: 'root', tools: ['one', 'two']}},
    },
    {name: 'an empty file as undefined', yaml: '', expected: undefined},
    {
      name: 'UTF-8 content',
      yaml: 'name: 你好世界\n',
      expected: {name: '你好世界'},
    },
  ])('parses $name', async ({yaml, expected}) => {
    const file = await writeYaml('input.yaml', yaml);
    await expect(loadYamlFile(file)).resolves.toEqual(expected);
  });

  it('rejects documents with object-construction tags', async () => {
    const file = await writeYaml('unsafe.yaml', 'v: !!js/function "() => 1"\n');
    await expect(loadYamlFile(file)).rejects.toThrow(YAMLException);
  });

  it('rejects multi-document YAML streams', async () => {
    const file = await writeYaml('multi.yaml', '---\na: 1\n---\nb: 2\n');
    await expect(loadYamlFile(file)).rejects.toThrow(YAMLException);
    await expect(loadYamlFile(file)).rejects.toThrow(file);
  });
});
