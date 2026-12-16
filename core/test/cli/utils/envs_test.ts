/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InputValidationError,
  loadDotenvForAgent,
  walkToRootUntilFound,
} from '@google/adk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {ADK_DISABLE_LOAD_DOTENV_ENV_VAR} from '../../../src/cli/utils/envs.js';
import {logger} from '../../../src/utils/logger.js';

describe('cli/utils/envs', () => {
  let tempDir: string;

  beforeEach(() => {
    vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, undefined);
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-envs-test-'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, {recursive: true, force: true});
    delete process.env['ADK_TEST_ENV_KEY_1'];
    delete process.env['ADK_TEST_ENV_KEY_2'];
    delete process.env['ADK_TEST_ENV_QUOTED'];
    delete process.env['ADK_TEST_ENV_SINGLE'];
    delete process.env['ADK_TEST_OUTSIDE_SECRET'];
  });

  describe('walkToRootUntilFound', () => {
    it('finds a .env file in the starting directory', () => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'ADK_TEST_ENV_KEY_1=1\n');

      expect(walkToRootUntilFound(tempDir)).toBe(path.resolve(envPath));
    });

    it('walks up parent directories until the file is found', () => {
      const envPath = path.join(tempDir, '.env');
      fs.writeFileSync(envPath, 'ADK_TEST_ENV_KEY_1=parent\n');
      const nestedDir = path.join(tempDir, 'a', 'b', 'c');
      fs.mkdirSync(nestedDir, {recursive: true});

      expect(walkToRootUntilFound(nestedDir)).toBe(path.resolve(envPath));
    });

    it('supports a custom filename', () => {
      const customPath = path.join(tempDir, '.env.custom');
      fs.writeFileSync(customPath, 'ADK_TEST_ENV_KEY_1=custom\n');
      const nestedDir = path.join(tempDir, 'nested');
      fs.mkdirSync(nestedDir, {recursive: true});

      expect(walkToRootUntilFound(nestedDir, '.env.custom')).toBe(
        path.resolve(customPath),
      );
    });

    it('ignores a directory that has the target filename', () => {
      const dirNamedEnv = path.join(tempDir, 'child', '.env');
      fs.mkdirSync(dirNamedEnv, {recursive: true});
      const parentEnv = path.join(tempDir, '.env');
      fs.writeFileSync(parentEnv, 'ADK_TEST_ENV_KEY_1=file\n');

      expect(walkToRootUntilFound(path.join(tempDir, 'child'))).toBe(
        path.resolve(parentEnv),
      );
    });

    it('returns empty string when reaching root without finding the file', () => {
      expect(
        walkToRootUntilFound(tempDir, '.nonexistent_adk_env_file_xyz'),
      ).toBe('');
    });
  });

  describe('loadDotenvForAgent', () => {
    it('loads .env variables and overrides existing process.env values', () => {
      process.env['ADK_TEST_ENV_KEY_1'] = 'old_value';
      const agentDir = path.join(tempDir, 'my_agent');
      fs.mkdirSync(agentDir, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, '.env'),
        [
          '# Comment line',
          'ADK_TEST_ENV_KEY_1=new_value # inline comment',
          'export ADK_TEST_ENV_KEY_2 = exported_val',
          'ADK_TEST_ENV_QUOTED="line1\\nline2"',
          "ADK_TEST_ENV_SINGLE='single quoted # not comment'",
        ].join('\n'),
      );

      loadDotenvForAgent('my_agent', tempDir);

      expect(process.env['ADK_TEST_ENV_KEY_1']).toBe('new_value');
      expect(process.env['ADK_TEST_ENV_KEY_2']).toBe('exported_val');
      expect(process.env['ADK_TEST_ENV_QUOTED']).toBe('line1\nline2');
      expect(process.env['ADK_TEST_ENV_SINGLE']).toBe(
        'single quoted # not comment',
      );
    });

    it('accepts an agent file path and walks up from its directory', () => {
      const agentDir = path.join(tempDir, 'file_agent');
      fs.mkdirSync(agentDir, {recursive: true});
      const agentFile = path.join(agentDir, 'agent.ts');
      fs.writeFileSync(agentFile, '');
      fs.writeFileSync(path.join(tempDir, '.env'), 'ADK_TEST_ENV_KEY_1=root\n');

      loadDotenvForAgent(agentFile);

      expect(process.env['ADK_TEST_ENV_KEY_1']).toBe('root');
    });

    it('succeeds without throwing when no .env file exists', () => {
      expect(() =>
        loadDotenvForAgent(
          'missing_agent',
          tempDir,
          '.nonexistent_adk_env_file_xyz',
        ),
      ).not.toThrow();
    });
  });

  describe('loadDotenvForAgent logging', () => {
    let infoMessages: unknown[][];
    let originalInfo: typeof logger.info;

    beforeEach(() => {
      infoMessages = [];
      originalInfo = logger.info;
      logger.info = (...args: unknown[]) => {
        infoMessages.push(args);
      };
    });

    afterEach(() => {
      logger.info = originalInfo;
    });

    it('logs a single Loaded message when a dotenv file is found', () => {
      const agentDir = path.join(tempDir, 'logged_agent');
      fs.mkdirSync(agentDir, {recursive: true});
      const envPath = path.join(agentDir, '.env');
      fs.writeFileSync(envPath, 'ADK_TEST_ENV_KEY_1=1\n');

      loadDotenvForAgent('logged_agent', tempDir);

      expect(infoMessages).toEqual([
        [`Loaded .env file for logged_agent at ${path.resolve(envPath)}`],
      ]);
    });

    it('logs a single message when no dotenv file is found', () => {
      loadDotenvForAgent(
        'missing_agent',
        tempDir,
        '.nonexistent_adk_env_file_xyz',
      );

      expect(infoMessages).toEqual([
        ['No .nonexistent_adk_env_file_xyz file found for missing_agent'],
      ]);
    });
  });

  describe('loadDotenvForAgent input validation', () => {
    let parentDir: string;

    beforeEach(() => {
      parentDir = path.join(tempDir, 'parent');
      fs.mkdirSync(path.join(parentDir, 'valid_agent'), {recursive: true});
      fs.mkdirSync(path.join(tempDir, 'outside'), {recursive: true});
      fs.writeFileSync(
        path.join(tempDir, '.env'),
        'ADK_TEST_OUTSIDE_SECRET=root\n',
      );
      fs.writeFileSync(
        path.join(tempDir, 'outside', '.env'),
        'ADK_TEST_OUTSIDE_SECRET=outside\n',
      );
    });

    it.each([
      '',
      '.',
      '..',
      '../outside',
      '../../etc',
      'sub/nested',
      'sub\\nested',
      'C:evil',
      'bad\x00name',
    ])('rejects agentName %j when agentParentFolder is given', (agentName) => {
      expect(() => loadDotenvForAgent(agentName, parentDir)).toThrow(
        InputValidationError,
      );
      expect(process.env['ADK_TEST_OUTSIDE_SECRET']).toBeUndefined();
    });

    it.each([
      '',
      '.',
      '..',
      '../outside/agent.ts',
      'foo/../../outside',
      'bad\x00name',
    ])(
      'rejects agentName %j when agentParentFolder is omitted',
      (agentName) => {
        expect(() => loadDotenvForAgent(agentName)).toThrow(
          InputValidationError,
        );
        expect(process.env['ADK_TEST_OUTSIDE_SECRET']).toBeUndefined();
      },
    );

    it.each(['', '.', '..', '../.env', 'sub/.env', 'sub\\.env', '.env\x00'])(
      'rejects filename %j',
      (filename) => {
        expect(() =>
          loadDotenvForAgent('valid_agent', parentDir, filename),
        ).toThrow(InputValidationError);
        expect(process.env['ADK_TEST_OUTSIDE_SECRET']).toBeUndefined();
      },
    );

    it.each(['', 'bad\x00dir'])(
      'rejects agentParentFolder %j',
      (agentParentFolder) => {
        expect(() =>
          loadDotenvForAgent('valid_agent', agentParentFolder),
        ).toThrow(InputValidationError);
        expect(process.env['ADK_TEST_OUTSIDE_SECRET']).toBeUndefined();
      },
    );

    it('accepts an agentName that starts with two dots', () => {
      fs.mkdirSync(path.join(parentDir, '..hidden_agent'));
      fs.writeFileSync(
        path.join(parentDir, '..hidden_agent', '.env'),
        'ADK_TEST_ENV_KEY_1=hidden\n',
      );

      loadDotenvForAgent('..hidden_agent', parentDir);

      expect(process.env['ADK_TEST_ENV_KEY_1']).toBe('hidden');
    });
  });

  describe('ADK_DISABLE_LOAD_DOTENV', () => {
    beforeEach(() => {
      const agentDir = path.join(tempDir, 'testAgent');
      fs.mkdirSync(agentDir, {recursive: true});
      fs.writeFileSync(
        path.join(agentDir, '.env'),
        'ADK_TEST_ENV_KEY_1=loaded_value\n',
      );
    });

    it('skips loading .env and logs a skip message when ADK_DISABLE_LOAD_DOTENV is enabled', () => {
      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '1');
      const infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});

      try {
        loadDotenvForAgent('testAgent', tempDir);

        expect(process.env['ADK_TEST_ENV_KEY_1']).toBeUndefined();
        expect(infoSpy).toHaveBeenCalledWith(
          `Skipping .env loading because ${ADK_DISABLE_LOAD_DOTENV_ENV_VAR} is enabled.`,
        );
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('loads .env when ADK_DISABLE_LOAD_DOTENV is disabled', () => {
      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '0');

      loadDotenvForAgent('testAgent', tempDir);

      expect(process.env['ADK_TEST_ENV_KEY_1']).toBe('loaded_value');
    });

    it('still validates agentName and filename when ADK_DISABLE_LOAD_DOTENV is enabled', () => {
      vi.stubEnv(ADK_DISABLE_LOAD_DOTENV_ENV_VAR, '1');

      expect(() => loadDotenvForAgent('../outside', tempDir)).toThrow(
        InputValidationError,
      );
      expect(() =>
        loadDotenvForAgent('validAgent', tempDir, '../.env'),
      ).toThrow(InputValidationError);
    });
  });
});
