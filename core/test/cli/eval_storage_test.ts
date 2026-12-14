/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  GcsEvalSetResultsManager,
  GcsEvalSetsManager,
  getEvalSetsManager,
  type GetEvalSetsManagerOptions,
  InputValidationError,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
} from '@google/adk';
import {
  ADK_EVAL_STORAGE_URI_ENV,
  createEvalManagers,
  type CreateEvalManagersOptions,
  type EvalManagers,
  resolveEvalStorageUri,
} from '@google/adk/internal';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {pathToFileURL} from 'node:url';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const {StorageMock, capturedStorageOptions} = vi.hoisted(() => {
  class FakeBucket {
    constructor(
      readonly name: string,
      private readonly existingBuckets: Set<string>,
    ) {}

    async exists(): Promise<[boolean]> {
      return [this.existingBuckets.has(this.name)];
    }
  }

  class FakeStorage {
    readonly existingBuckets = new Set<string>(['test-bucket', 'env-bucket']);

    bucket(name: string): FakeBucket {
      return new FakeBucket(name, this.existingBuckets);
    }
  }

  const fakeStorage = new FakeStorage();
  const capturedStorageOptions: unknown[] = [];
  const StorageMock = vi.fn(function (options?: unknown) {
    capturedStorageOptions.push(options);
    return fakeStorage;
  });
  return {StorageMock, capturedStorageOptions};
});

vi.mock('@google-cloud/storage', () => ({Storage: StorageMock}));

describe('eval_storage', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-eval-storage-'));
    vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-project');
    capturedStorageOptions.length = 0;
    StorageMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tempDir, {recursive: true, force: true});
  });

  it('resolves explicit evalStorageUri before ADK_EVAL_STORAGE_URI', () => {
    expect(resolveEvalStorageUri()).toBeUndefined();
    expect(resolveEvalStorageUri('   ')).toBeUndefined();

    vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, '  gs://env-bucket  ');
    expect(resolveEvalStorageUri()).toBe('gs://env-bucket');
    expect(resolveEvalStorageUri('')).toBe('gs://env-bucket');
    expect(resolveEvalStorageUri('  gs://explicit-bucket  ')).toBe(
      'gs://explicit-bucket',
    );
  });

  describe('getEvalSetsManager', () => {
    it('returns LocalEvalSetsManager when evalStorageUri and env var are unset or empty', async () => {
      const manager = await getEvalSetsManager({agentsDir: tempDir});
      expect(manager).toBeInstanceOf(LocalEvalSetsManager);

      vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, '   ');
      const emptyArgManager = await getEvalSetsManager({
        evalStorageUri: '',
        agentsDir: tempDir,
      });
      expect(emptyArgManager).toBeInstanceOf(LocalEvalSetsManager);
    });

    it('returns GcsEvalSetsManager for gs:// URIs and forwards storageOptions', async () => {
      const options: GetEvalSetsManagerOptions = {
        evalStorageUri: 'gs://test-bucket',
        agentsDir: tempDir,
        storageOptions: {projectId: 'explicit-project'},
      };

      const manager = await getEvalSetsManager(options);

      expect(manager).toBeInstanceOf(GcsEvalSetsManager);
      expect(StorageMock).toHaveBeenCalledTimes(1);
      expect(capturedStorageOptions[0]).toEqual({
        projectId: 'explicit-project',
      });
    });

    it('falls back to ADK_EVAL_STORAGE_URI when evalStorageUri is omitted', async () => {
      vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, 'gs://env-bucket');

      const manager = await getEvalSetsManager({agentsDir: tempDir});

      expect(manager).toBeInstanceOf(GcsEvalSetsManager);
      expect(StorageMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('createEvalManagers', () => {
    it('returns local managers under agentsDir when URI and env var are unset', async () => {
      const managers: EvalManagers = await createEvalManagers({
        agentsDir: tempDir,
      });
      expect(managers.evalSetsManager).toBeInstanceOf(LocalEvalSetsManager);
      expect(managers.evalSetResultsManager).toBeInstanceOf(
        LocalEvalSetResultsManager,
      );

      await managers.evalSetsManager.createEvalSet('appA', 'setA');
      const saved = await managers.evalSetResultsManager.saveEvalSetResult({
        appName: 'appA',
        evalSetId: 'setA',
        evalCaseResults: [],
      });
      expect(
        fs.existsSync(path.join(tempDir, 'appA', 'setA.evalset.json')),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(
            tempDir,
            'appA',
            '.adk',
            'eval_history',
            `${saved.evalSetResultName}.evalset_result.json`,
          ),
        ),
      ).toBe(true);
    });

    it('returns GCS managers for gs:// URIs and forwards storageOptions', async () => {
      const options: CreateEvalManagersOptions = {
        evalStorageUri: 'gs://test-bucket',
        agentsDir: tempDir,
        storageOptions: {projectId: 'explicit-project'},
      };
      const managers = await createEvalManagers(options);
      expect(managers.evalSetsManager).toBeInstanceOf(GcsEvalSetsManager);
      expect(managers.evalSetResultsManager).toBeInstanceOf(
        GcsEvalSetResultsManager,
      );
      expect(StorageMock).toHaveBeenCalledTimes(1);
      expect(capturedStorageOptions[0]).toEqual({
        projectId: 'explicit-project',
      });
    });

    it('creates nested directories for file:// and file://localhost URIs and prefers explicit URI over env', async () => {
      const envTarget = path.join(tempDir, 'env-store');
      vi.stubEnv(ADK_EVAL_STORAGE_URI_ENV, pathToFileURL(envTarget).href);

      const envManagers = await createEvalManagers({agentsDir: tempDir});
      await envManagers.evalSetsManager.createEvalSet('appA', 'envSet');
      expect(
        fs.existsSync(path.join(envTarget, 'appA', 'envSet.evalset.json')),
      ).toBe(true);
      expect(fs.existsSync(path.join(tempDir, 'appA'))).toBe(false);

      const explicitTarget = path.join(tempDir, 'nested', 'explicit-store');
      const explicitManagers = await createEvalManagers({
        evalStorageUri: pathToFileURL(explicitTarget).href.replace(
          /^file:\/\//,
          'file://localhost',
        ),
        agentsDir: tempDir,
      });
      await explicitManagers.evalSetsManager.createEvalSet(
        'appA',
        'explicitSet',
      );
      const saved =
        await explicitManagers.evalSetResultsManager.saveEvalSetResult({
          appName: 'appA',
          evalSetId: 'explicitSet',
          evalCaseResults: [],
        });
      expect(
        fs.existsSync(
          path.join(explicitTarget, 'appA', 'explicitSet.evalset.json'),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(
          path.join(
            explicitTarget,
            'appA',
            '.adk',
            'eval_history',
            `${saved.evalSetResultName}.evalset_result.json`,
          ),
        ),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(envTarget, 'appA', 'explicitSet.evalset.json')),
      ).toBe(false);
    });

    it('delegates file:// validation and rejects unsupported or malformed URIs without leaking secrets', async () => {
      const tempDirUri = pathToFileURL(tempDir).href;
      const opaqueSubdir = path.join(tempDir, 'opaque://a/b');

      await expect(
        createEvalManagers({
          evalStorageUri: tempDirUri.replace(
            /^file:\/\//,
            'file://user:secret-pass@localhost',
          ),
          agentsDir: tempDir,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof InputValidationError &&
          !err.message.includes('secret-pass')
        );
      });

      await expect(
        createEvalManagers({
          evalStorageUri: `file:${opaqueSubdir}`,
          agentsDir: tempDir,
        }),
      ).rejects.toThrow(InputValidationError);
      expect(fs.existsSync(opaqueSubdir)).toBe(false);

      await expect(
        createEvalManagers({
          evalStorageUri: 's3://user:secret-pass@my-bucket/evals',
          agentsDir: tempDir,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof InputValidationError &&
          !err.message.includes('secret-pass') &&
          err.message.includes('s3:')
        );
      });

      await expect(
        createEvalManagers({
          evalStorageUri: 'not-a-valid-uri-secret-token',
          agentsDir: tempDir,
        }),
      ).rejects.toSatisfy((err: unknown) => {
        return (
          err instanceof InputValidationError &&
          !err.message.includes('not-a-valid-uri-secret-token')
        );
      });
    });
  });
});
