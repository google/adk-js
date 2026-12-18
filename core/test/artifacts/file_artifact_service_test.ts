/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FileArtifactService, type LoadArtifactRequest} from '@google/adk';
import {Part} from '@google/genai';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  assertInsideRoot,
  assertSafeSegment,
  checkStorableOnWindows,
  getAppUserRoot,
  getSessionArtifactsDir,
} from '../../src/artifacts/file_artifact_service.js';
import {InputValidationError} from '../../src/errors/input_validation_error.js';
import {
  runArtifactReferenceAndValidationTests,
  runArtifactServiceTests,
} from './artifact_service_test_utils.js';

describe('FileArtifactService', () => {
  let rootDir: string;

  runArtifactServiceTests(
    async () => {
      rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-artifacts-test-'));
      await fs.mkdir(rootDir, {recursive: true});
      return new FileArtifactService(rootDir);
    },
    async () => {
      if (rootDir) {
        await fs.rm(rootDir, {recursive: true, force: true});
      }
    },
  );

  // Reuses the rootDir that the shared suite above creates before each test.
  runArtifactReferenceAndValidationTests(
    async () => new FileArtifactService(rootDir),
    async () => {},
  );

  describe('reserved metadata filenames', () => {
    const key = {appName: 'app', userId: 'user', sessionId: 'session'};

    it.each([
      'metadata.json',
      'Metadata.JSON',
      'nested/metadata.json',
      'user:metadata.json',
      'METADATA.JSON. ',
      'nested/metadata.json...',
      'private-sentinel/metadata.json',
    ])('rejects saving %s before creating any files', async (filename) => {
      const service = new FileArtifactService(rootDir);
      const artifacts: Part[] = [
        {text: 'hello'},
        {inlineData: {data: 'aGVsbG8=', mimeType: 'text/plain'}},
        {fileData: {fileUri: 'gs://bucket/report'}},
      ];
      for (const artifact of artifacts) {
        const failure = service.saveArtifact({...key, filename, artifact});
        await expect(failure).rejects.toBeInstanceOf(InputValidationError);
        await expect(failure).rejects.toThrow('reserved for version metadata');
        await expect(failure).rejects.not.toThrow('private-sentinel');
      }
      expect(await fs.readdir(rootDir)).toEqual([]);
    });

    it.each([
      'note.json',
      'metadata.json.txt',
      'nested/metadata.json/report.txt',
    ])('keeps the standard payload layout for %s', async (filename) => {
      const service = new FileArtifactService(rootDir);
      const artifactKey = {...key, filename};
      await service.saveArtifact({...artifactKey, artifact: {text: 'hello'}});
      expect(await service.loadArtifact(artifactKey)).toEqual({text: 'hello'});
      const metadata = await service.getArtifactVersion(artifactKey);
      expect(metadata).not.toHaveProperty('contentFileName');
      expect(
        metadata?.canonicalUri?.endsWith('/' + path.basename(filename)),
      ).toBe(true);
    });

    it.each(['metadata.json', 'nested/Metadata.JSON', 'user:metadata.json'])(
      'allows reading, listing and deleting legacy %s records',
      async (filename) => {
        const userRoot = getAppUserRoot({rootDir, ...key});
        const scopeRoot = filename.startsWith('user:')
          ? path.join(userRoot, 'artifacts')
          : getSessionArtifactsDir(userRoot, key.sessionId);
        const relativeName = filename.replace(/^user:/, '');
        const versionDir = path.join(scopeRoot, relativeName, 'versions', '0');
        await fs.mkdir(versionDir, {recursive: true});
        const metadata = {
          fileName: filename,
          version: 0,
          fileUri: 'gs://bucket/legacy',
          mimeType: 'text/plain',
        };
        await fs.writeFile(
          path.join(versionDir, 'metadata.json'),
          JSON.stringify(metadata),
        );
        const expectedVersion = {
          version: 0,
          canonicalUri: pathToFileURL(
            path.join(versionDir, path.basename(relativeName)),
          ).toString(),
          mimeType: metadata.mimeType,
          customMetadata: {},
        };
        const service = new FileArtifactService(rootDir);
        const artifactKey = {...key, filename};
        expect(await service.loadArtifact(artifactKey)).toEqual({
          fileData: {fileUri: metadata.fileUri, mimeType: metadata.mimeType},
        });
        expect(await service.listArtifactKeys(key)).toEqual([filename]);
        expect(await service.listVersions(artifactKey)).toEqual([0]);
        expect(await service.getArtifactVersion(artifactKey)).toEqual(
          expectedVersion,
        );
        expect(await service.listArtifactVersions(artifactKey)).toEqual([
          expectedVersion,
        ]);
        await service.deleteArtifact(artifactKey);
        expect(await service.listArtifactKeys(key)).toEqual([]);
      },
    );
  });

  describe('Windows-unstorable names', () => {
    const key = {appName: 'app', userId: 'user', sessionId: 'session'};
    const unstorableNames = [
      'meeting 10:30.txt',
      'a*b.txt',
      'notes/a?b',
      'x\u0001y',
      'notes.',
      'dir /a.txt',
      'NUL',
      'com1',
      'sub/Aux',
      'con.txt',
      'nul .txt',
    ];

    it.each(unstorableNames)('rejects %j on win32', (value) => {
      expect(() => checkStorableOnWindows(value, 'filename', 'win32')).toThrow(
        InputValidationError,
      );
    });

    it.each([
      'console.txt',
      'notes/v1.2/report.txt',
      'a/./b.txt',
      'report.txt',
      'con\u00a0.txt',
    ])('allows %j on win32', (value) => {
      expect(() =>
        checkStorableOnWindows(value, 'filename', 'win32'),
      ).not.toThrow();
    });

    it.each(['linux', 'darwin'] as const)(
      'does not restrict names on %s',
      (platform) => {
        for (const value of unstorableNames) {
          expect(() =>
            checkStorableOnWindows(value, 'filename', platform),
          ).not.toThrow();
        }
      },
    );

    it('reports the offending characters without raw control bytes', () => {
      expect(() =>
        checkStorableOnWindows('a?b:\u0001?', 'filename', 'win32'),
      ).toThrow(
        '[FileArtifactService] filename "a?b:\\u0001?" cannot be stored on Windows: it contains "\\u0001:?", which Windows does not allow in file names.',
      );
    });

    describe('saveArtifact on win32', () => {
      const originalPlatform = Object.getOwnPropertyDescriptor(
        process,
        'platform',
      )!;

      beforeEach(() => {
        Object.defineProperty(process, 'platform', {value: 'win32'});
      });

      afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform);
      });

      it.each<[field: string, overrides: Record<string, string>]>([
        ['userId', {userId: 'alice.'}],
        ['userId', {userId: 'NUL'}],
        ['sessionId', {sessionId: 's?1'}],
        ['sessionId', {sessionId: 'com1'}],
        ['appName', {appName: 'my|app'}],
        ['filename', {filename: 'meeting 10:30.txt'}],
        ['filename', {filename: 'user:notes/a*b.txt'}],
        ['filename', {filename: 'notes.'}],
        ['filename', {filename: 'sub/Aux'}],
      ])(
        'rejects an unstorable %s %j before creating any files',
        async (field, overrides) => {
          const service = new FileArtifactService(rootDir);
          const failure = service.saveArtifact({
            ...key,
            filename: 'report.txt',
            ...overrides,
            artifact: {text: 'hello'},
          });
          await expect(failure).rejects.toBeInstanceOf(InputValidationError);
          await expect(failure).rejects.toThrow(
            new RegExp(
              `^\\[FileArtifactService\\] ${field} ".*" cannot be stored on Windows`,
            ),
          );
          expect(await fs.readdir(rootDir)).toEqual([]);
        },
      );

      it.each<[filename: string, sessionId: string]>([
        ['user:notes/report.txt', 's?1'],
        [' report.txt\n', 'session'],
      ])('saves %j with sessionId %j', async (filename, sessionId) => {
        const service = new FileArtifactService(rootDir);
        expect(
          await service.saveArtifact({
            ...key,
            sessionId,
            filename,
            artifact: {text: 'hello'},
          }),
        ).toBe(0);
      });
    });

    it.skipIf(process.platform === 'win32')(
      'still saves names with colons on other platforms',
      async () => {
        const service = new FileArtifactService(rootDir);
        const request = {...key, filename: 'report_2026-10-30T11:22:32.txt'};
        expect(
          await service.saveArtifact({...request, artifact: {text: 'hello'}}),
        ).toBe(0);
        expect(await service.loadArtifact(request)).toEqual({text: 'hello'});
      },
    );

    it.runIf(process.platform === 'win32')(
      'rejects names with colons on Windows instead of failing in mkdir',
      async () => {
        const service = new FileArtifactService(rootDir);
        const failure = service.saveArtifact({
          ...key,
          filename: 'report_2026-10-30T11:22:32.txt',
          artifact: {text: 'hello'},
        });
        await expect(failure).rejects.toBeInstanceOf(InputValidationError);
        await expect(failure).rejects.toThrow(
          'which Windows does not allow in file names',
        );
      },
    );
  });

  describe('fileData storage', () => {
    it('stores fileData as a metadata-only pointer with no content file', async () => {
      rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-artifacts-test-'));
      const service = new FileArtifactService(rootDir);
      const appName = 'test-app';
      const userId = 'test-user';
      const sessionId = 'test-session';

      try {
        await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename: 'report.pdf',
          artifact: {
            fileData: {
              fileUri: 'gs://my-bucket/report.pdf',
              mimeType: 'application/pdf',
            },
          },
        });

        const versionDir = path.join(
          getSessionArtifactsDir(
            getAppUserRoot({rootDir, appName, userId}),
            sessionId,
          ),
          'report.pdf',
          'versions',
          '0',
        );
        const entries = await fs.readdir(versionDir);

        expect(entries).toEqual(['metadata.json']);

        const loaded = await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'report.pdf',
        });
        expect(loaded?.fileData?.fileUri).toBe('gs://my-bucket/report.pdf');
        expect(loaded?.fileData?.mimeType).toBe('application/pdf');
      } finally {
        await fs.rm(rootDir, {recursive: true, force: true});
      }
    });
  });

  describe('path security', () => {
    it('rejects traversal attempts', async () => {
      rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-artifacts-test-'));
      const service = new FileArtifactService(rootDir);
      const appName = 'test-app';
      const userId = 'test-user';
      const sessionId = 'test-session';

      try {
        await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename: '../../secret.txt',
          artifact: {text: '.'},
        });
        expect.fail('Should have thrown');
      } catch (e: unknown) {
        expect((e as Error).message).toContain('escapes storage directory');
      } finally {
        await fs.rm(rootDir, {recursive: true, force: true});
      }
    });

    it('allows filenames that only start with two dots', async () => {
      rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-artifacts-test-'));
      const service = new FileArtifactService(rootDir);
      const appName = 'test-app';
      const userId = 'test-user';
      const sessionId = 'test-session';

      try {
        for (const filename of ['..notes.txt', '..drafts/report.txt']) {
          await service.saveArtifact({
            appName,
            userId,
            sessionId,
            filename,
            artifact: {text: filename},
          });
          const loaded = await service.loadArtifact({
            appName,
            userId,
            sessionId,
            filename,
          });
          expect(loaded?.text).toBe(filename);
        }

        const keys = await service.listArtifactKeys({
          appName,
          userId,
          sessionId,
        });
        expect(keys.sort()).toEqual(['..drafts/report.txt', '..notes.txt']);
      } finally {
        await fs.rm(rootDir, {recursive: true, force: true});
      }
    });

    const ROOT = '/tmp/adk-test-root';
    const userRoot = (userId: string) =>
      getAppUserRoot({rootDir: ROOT, appName: 'app', userId});

    describe('assertSafeSegment - valid inputs', () => {
      it('allows a plain alphanumeric userId', () => {
        expect(() => userRoot('alice')).not.toThrow();
      });
      it('allows a UUID as userId', () => {
        expect(() =>
          userRoot('550e8400-e29b-41d4-a716-446655440000'),
        ).not.toThrow();
      });
      it('allows an email-style userId', () => {
        expect(() => userRoot('user.name@org')).not.toThrow();
      });
      it('allows a plain alphanumeric sessionId', () => {
        expect(() =>
          getSessionArtifactsDir(
            `${ROOT}/apps/app/users/alice`,
            'session-abc123',
          ),
        ).not.toThrow();
      });
      it('allows literal percent characters in appName, userId, and sessionId while staying inside root', () => {
        expect(
          getAppUserRoot({
            rootDir: ROOT,
            appName: 'org%2Fapp',
            userId: 'team%2Fproject',
          }),
        ).toBe(path.join(ROOT, 'apps', 'org%2Fapp', 'users', 'team%2Fproject'));
        expect(
          getSessionArtifactsDir(`${ROOT}/apps/app/users/alice`, 'sess%2F1'),
        ).toBe(
          path.join(
            ROOT,
            'apps',
            'app',
            'users',
            'alice',
            'sessions',
            'sess%2F1',
            'artifacts',
          ),
        );
      });
    });

    describe('assertSafeSegment - userId attacks', () => {
      it('blocks dot-dot-slash traversal in userId', () => {
        expect(() => userRoot('../../etc')).toThrow('Invalid userId');
      });
      it('blocks forward slash in userId', () => {
        expect(() => userRoot('a/b')).toThrow('Invalid userId');
      });
      it('blocks null byte in userId', () => {
        expect(() => userRoot('alice\x00')).toThrow('Invalid userId');
      });
      it('blocks empty string as userId', () => {
        expect(() => userRoot('')).toThrow('Invalid userId');
      });
    });

    describe('assertSafeSegment - sessionId attacks', () => {
      const base = `${ROOT}/users/alice`;
      it('blocks dot-dot-slash traversal in sessionId', () => {
        expect(() => getSessionArtifactsDir(base, '../../../secret')).toThrow(
          'Invalid sessionId',
        );
      });
      it('blocks forward slash in sessionId', () => {
        expect(() => getSessionArtifactsDir(base, 'sess/../../etc')).toThrow(
          'Invalid sessionId',
        );
      });
      it('blocks empty string as sessionId', () => {
        expect(() => getSessionArtifactsDir(base, '')).toThrow(
          'Invalid sessionId',
        );
      });
    });

    describe('assertSafeSegment - InputValidationError, non-strings, and length boundary', () => {
      it('throws InputValidationError on disallowed segments', () => {
        expect(() => assertSafeSegment('../evil', 'userId')).toThrow(
          InputValidationError,
        );
      });

      it.each([undefined, null, 123, {}])(
        'rejects non-string value %j',
        (value) => {
          expect(() =>
            assertSafeSegment(value as unknown as string, 'userId'),
          ).toThrow(InputValidationError);
        },
      );

      it('allows 256-character segments and rejects 257-character segments', () => {
        expect(() =>
          assertSafeSegment('a'.repeat(256), 'userId'),
        ).not.toThrow();
        expect(() => assertSafeSegment('a'.repeat(257), 'userId')).toThrow(
          InputValidationError,
        );
      });
    });

    describe('assertInsideRoot - defence-in-depth', () => {
      it('throws when resolved path escapes root', () => {
        expect(() =>
          assertInsideRoot('/tmp/root/../outside', '/tmp/root', 'test'),
        ).toThrow('escapes storage root');
      });
      it('allows a path equal to root', () => {
        expect(() =>
          assertInsideRoot('/tmp/root', '/tmp/root', 'test'),
        ).not.toThrow();
      });
      it('allows a path nested inside root', () => {
        expect(() =>
          assertInsideRoot('/tmp/root/users/alice', '/tmp/root', 'test'),
        ).not.toThrow();
      });
      it('throws InputValidationError on traversal and sibling-prefix paths', () => {
        for (const candidate of [
          '/tmp/root/../outside',
          '/tmp/root-evil/file',
        ]) {
          expect(() =>
            assertInsideRoot(candidate, '/tmp/root', 'test'),
          ).toThrow(InputValidationError);
        }
      });
    });

    it.each([
      '../../secret.txt',
      'sub/../secret.txt',
      'sub\\..\\secret.txt',
      '/etc/passwd',
      'C:secret.txt',
      'user:../secret.txt',
      'bad\x00name.txt',
      '\\\\server\\share\\file.txt',
      '//server/share/file.txt',
      '\\rooted\\file.txt',
      'C:/absolute/path.txt',
      'user:/absolute/path.txt',
    ])(
      'rejects traversal or absolute filename %j with InputValidationError across all operations',
      async (filename) => {
        const service = new FileArtifactService(rootDir);
        const req = {
          appName: 'app',
          userId: 'alice',
          sessionId: 'sess-1',
          filename,
        };
        await expect(
          service.saveArtifact({...req, artifact: {text: 'bad'}}),
        ).rejects.toThrow(InputValidationError);
        await expect(service.loadArtifact(req)).rejects.toThrow(
          InputValidationError,
        );
        await expect(service.deleteArtifact(req)).rejects.toThrow(
          InputValidationError,
        );
        await expect(service.listVersions(req)).rejects.toThrow(
          InputValidationError,
        );
        await expect(service.listArtifactVersions(req)).rejects.toThrow(
          InputValidationError,
        );
        await expect(service.getArtifactVersion(req)).rejects.toThrow(
          InputValidationError,
        );
      },
    );

    it('rejects an absolute filename pointing inside the storage scope', async () => {
      const service = new FileArtifactService(rootDir);
      const inScopeAbsolute = path.join(
        getAppUserRoot({rootDir, appName: 'app', userId: 'alice'}),
        'artifacts',
        'diagram.png',
      );
      await expect(
        service.saveArtifact({
          appName: 'app',
          userId: 'alice',
          filename: inScopeAbsolute,
          artifact: {text: 'bad'},
        }),
      ).rejects.toThrow(InputValidationError);
    });

    it('rejects non-string filenames with InputValidationError instead of swallowing', async () => {
      const service = new FileArtifactService(rootDir);
      // Intentional cast to verify runtime type validation on a typed parameter.
      const badFilename = 123 as unknown as string;
      const req = {
        appName: 'app',
        userId: 'alice',
        sessionId: 'sess-1',
        filename: badFilename,
      };
      await expect(
        service.saveArtifact({...req, artifact: {text: 'bad'}}),
      ).rejects.toThrow(InputValidationError);
      await expect(service.loadArtifact(req)).rejects.toThrow(
        InputValidationError,
      );
      await expect(service.deleteArtifact(req)).rejects.toThrow(
        InputValidationError,
      );
      await expect(service.listVersions(req)).rejects.toThrow(
        InputValidationError,
      );
      await expect(service.listArtifactVersions(req)).rejects.toThrow(
        InputValidationError,
      );
      await expect(service.getArtifactVersion(req)).rejects.toThrow(
        InputValidationError,
      );
    });

    describe('realpath symlink containment and canonicalUri validation', () => {
      const key = {appName: 'app', userId: 'alice', sessionId: 'sess-1'};

      async function createSandboxDirs() {
        const base = await fs.mkdtemp(
          path.join(os.tmpdir(), 'adk-artifacts-symlink-'),
        );
        const root = path.join(base, 'root');
        const outside = path.join(base, 'outside');
        await fs.mkdir(root, {recursive: true});
        await fs.mkdir(outside, {recursive: true});
        const artifactsDir = getSessionArtifactsDir(
          getAppUserRoot({rootDir: root, ...key}),
          key.sessionId,
        );
        await fs.mkdir(artifactsDir, {recursive: true});
        return {base, root, outside, artifactsDir};
      }

      it('rejects symlinks escaping rootDir across save, load, list, version, and delete operations', async () => {
        const {base, root, outside, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          const outsideSecret = path.join(outside, 'secret.txt');
          await fs.writeFile(outsideSecret, 'top-secret', 'utf-8');

          // 1. Existing target directory symlink outside root.
          const existingDirLink = path.join(artifactsDir, 'escape-dir');
          await fs.symlink(outside, existingDirLink);

          for (const op of [
            () =>
              service.saveArtifact({
                ...key,
                filename: 'escape-dir/pwned.txt',
                artifact: {text: 'bad'},
              }),
            () =>
              service.loadArtifact({...key, filename: 'escape-dir/pwned.txt'}),
            () =>
              service.deleteArtifact({
                ...key,
                filename: 'escape-dir',
              }),
            () =>
              service.listVersions({...key, filename: 'escape-dir/pwned.txt'}),
            () =>
              service.listArtifactVersions({
                ...key,
                filename: 'escape-dir/pwned.txt',
              }),
            () =>
              service.getArtifactVersion({
                ...key,
                filename: 'escape-dir/pwned.txt',
              }),
          ]) {
            await expect(op()).rejects.toThrow(InputValidationError);
          }

          // Outside directory and secret file must remain untouched.
          expect(await fs.readFile(outsideSecret, 'utf-8')).toBe('top-secret');
          expect(await fs.readdir(outside)).toEqual(['secret.txt']);

          // 2. Dangling symlink and uncreated descendant under symlinked dir.
          const danglingTarget = path.join(outside, 'nonexistent-dir');
          await fs.symlink(danglingTarget, path.join(artifactsDir, 'dangling'));
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'dangling/new-file.txt',
              artifact: {text: 'bad'},
            }),
          ).rejects.toThrow(InputValidationError);
          expect(await fs.readdir(outside)).toEqual(['secret.txt']);

          // 3. Symlinked metadata.json and content file pointing outside root.
          await service.saveArtifact({
            ...key,
            filename: 'normal.txt',
            artifact: {text: 'ok'},
          });
          const normalVersionDir = path.join(
            artifactsDir,
            'normal.txt',
            'versions',
            '0',
          );
          await fs.rm(path.join(normalVersionDir, 'normal.txt'));
          await fs.symlink(
            outsideSecret,
            path.join(normalVersionDir, 'normal.txt'),
          );
          await expect(
            service.loadArtifact({...key, filename: 'normal.txt'}),
          ).rejects.toThrow(InputValidationError);

          const outsideMetadata = path.join(outside, 'meta.json');
          await fs.writeFile(
            outsideMetadata,
            JSON.stringify({fileName: 'normal.txt', version: 0}),
            'utf-8',
          );
          await fs.rm(path.join(normalVersionDir, 'metadata.json'));
          await fs.symlink(
            outsideMetadata,
            path.join(normalVersionDir, 'metadata.json'),
          );
          await expect(
            service.getArtifactVersion({...key, filename: 'normal.txt'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.listArtifactVersions({...key, filename: 'normal.txt'}),
          ).rejects.toThrow(InputValidationError);

          // 4. Symlink pointing back to rootDir must be rejected (never rm root).
          await fs.symlink(root, path.join(artifactsDir, 'back-to-root'));
          await expect(
            service.deleteArtifact({...key, filename: 'back-to-root'}),
          ).rejects.toThrow(InputValidationError);
          expect(
            await fs.stat(path.join(artifactsDir, 'normal.txt')),
          ).toBeDefined();

          // 5. Symlink loop must reject with InputValidationError.
          const loopA = path.join(artifactsDir, 'loop-a');
          const loopB = path.join(artifactsDir, 'loop-b');
          await fs.symlink(loopB, loopA);
          await fs.symlink(loopA, loopB);
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'loop-a',
              artifact: {text: 'bad'},
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.loadArtifact({...key, filename: 'loop-a'}),
          ).rejects.toThrow(InputValidationError);

          // 6. Intermediate symlinked directory followed by '..' inside a dangling target.
          await service.saveArtifact({
            ...key,
            filename: 'n.txt',
            artifact: {text: 'v0'},
          });
          const outsideSub = path.join(outside, 'sub');
          await fs.mkdir(outsideSub, {recursive: true});
          await fs.symlink(outsideSub, path.join(artifactsDir, 'sd'));
          const plantedDir = path.join(artifactsDir, 'planted');
          await fs.mkdir(plantedDir, {recursive: true});
          await fs.symlink(
            plantedDir,
            path.join(artifactsDir, 'n.txt', 'versions', '1'),
          );
          // Node.js on Windows passes absolute symlink targets through
          // path.toNamespacedPath(), collapsing `sd/..` lexically before
          // creating the reparse point.
          if (process.platform !== 'win32') {
            await fs.symlink(
              `${artifactsDir}${path.sep}sd${path.sep}..${path.sep}pwned`,
              path.join(plantedDir, 'n.txt'),
            );
            await expect(
              service.saveArtifact({
                ...key,
                filename: 'n.txt',
                artifact: {text: 'ESCAPED'},
              }),
            ).rejects.toThrow(InputValidationError);
            await expect(
              fs.access(path.join(outside, 'pwned')),
            ).rejects.toThrow();
            await fs.rm(path.join(plantedDir, 'n.txt'));
          }

          // Relative target with `sd/..` escaping must reject on every platform
          // without creating files outside or inside `artifactsDir`.
          await fs.symlink(
            ['..', 'sd', '..', 'pwned-rel'].join(path.sep),
            path.join(plantedDir, 'n.txt'),
          );
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'n.txt',
              artifact: {text: 'ESCAPED'},
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            fs.access(path.join(outside, 'pwned-rel')),
          ).rejects.toThrow();
          await expect(
            fs.access(path.join(artifactsDir, 'pwned-rel')),
          ).rejects.toThrow();

          // Relative target escaping through an intermediate symlinked directory
          // without a trailing `..` must reject on every platform (including Windows).
          await service.saveArtifact({
            ...key,
            filename: 'escape.txt',
            artifact: {text: 'v0'},
          });
          const plantedEscapeDir = path.join(artifactsDir, 'planted-escape');
          await fs.mkdir(plantedEscapeDir, {recursive: true});
          await fs.symlink(
            plantedEscapeDir,
            path.join(artifactsDir, 'escape.txt', 'versions', '1'),
          );
          await fs.symlink(
            ['..', 'sd', 'pwned-escape'].join(path.sep),
            path.join(plantedEscapeDir, 'escape.txt'),
          );
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'escape.txt',
              artifact: {text: 'ESCAPED'},
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            fs.access(path.join(outsideSub, 'pwned-escape')),
          ).rejects.toThrow();
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('ignores out-of-root or cross-artifact metadata.canonicalUri and falls back to in-root content across tampering and relocation', async () => {
        const {base, root, outside, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          const outsideSecret = path.join(outside, 'secret.txt');
          await fs.writeFile(outsideSecret, 'external-secret', 'utf-8');

          await service.saveArtifact({
            ...key,
            filename: 'doc.txt',
            artifact: {text: 'safe-content'},
          });
          const versionDir = path.join(
            artifactsDir,
            'doc.txt',
            'versions',
            '0',
          );
          const metadataPath = path.join(versionDir, 'metadata.json');

          // Direct external file URI in metadata.canonicalUri must be ignored.
          const directMeta = JSON.parse(
            await fs.readFile(metadataPath, 'utf-8'),
          ) as Record<string, unknown>;
          directMeta['canonicalUri'] = pathToFileURL(outsideSecret).toString();
          await fs.writeFile(metadataPath, JSON.stringify(directMeta), 'utf-8');

          await expect(
            service.loadArtifact({...key, filename: 'doc.txt'}),
          ).resolves.toEqual({text: 'safe-content'});

          // Symlink inside rootDir pointing outside rootDir via canonicalUri must also be ignored.
          const insideLink = path.join(versionDir, 'linked-secret');
          await fs.symlink(outsideSecret, insideLink);
          directMeta['canonicalUri'] = pathToFileURL(insideLink).toString();
          await fs.writeFile(metadataPath, JSON.stringify(directMeta), 'utf-8');

          await expect(
            service.loadArtifact({...key, filename: 'doc.txt'}),
          ).resolves.toEqual({text: 'safe-content'});

          // In-root canonicalUri pointing to another user's artifact must also be ignored.
          await service.saveArtifact({
            appName: key.appName,
            userId: 'bob',
            sessionId: 'bob-session',
            filename: 'bob-secret.txt',
            artifact: {text: 'bob-private'},
          });
          const bobMeta = await service.getArtifactVersion({
            appName: key.appName,
            userId: 'bob',
            sessionId: 'bob-session',
            filename: 'bob-secret.txt',
          });
          expect(bobMeta?.canonicalUri).toBeDefined();
          directMeta['canonicalUri'] = bobMeta?.canonicalUri;
          await fs.writeFile(metadataPath, JSON.stringify(directMeta), 'utf-8');

          await expect(
            service.loadArtifact({...key, filename: 'doc.txt'}),
          ).resolves.toEqual({text: 'safe-content'});

          // canonicalUri pointing to versionDir itself must also be ignored.
          directMeta['canonicalUri'] = pathToFileURL(versionDir).toString();
          await fs.writeFile(metadataPath, JSON.stringify(directMeta), 'utf-8');

          await expect(
            service.loadArtifact({...key, filename: 'doc.txt'}),
          ).resolves.toEqual({text: 'safe-content'});

          // Relocated artifact root still loads via the in-root content fallback.
          const oldRoot = path.join(base, 'r2');
          const movedRoot = path.join(base, 'r3');
          await new FileArtifactService(oldRoot).saveArtifact({
            ...key,
            filename: 'm.txt',
            artifact: {text: 'hello'},
          });
          await fs.rename(oldRoot, movedRoot);

          const movedService = new FileArtifactService(movedRoot);
          await expect(
            movedService.loadArtifact({...key, filename: 'm.txt'}),
          ).resolves.toEqual({text: 'hello'});
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('works when rootDir is accessed through a parent symlink or does not yet exist on disk', async () => {
        const base = await fs.mkdtemp(
          path.join(os.tmpdir(), 'adk-artifacts-rootlink-'),
        );
        try {
          const realParent = path.join(base, 'private-var');
          const linkParent = path.join(base, 'var');
          await fs.mkdir(realParent, {recursive: true});
          await fs.symlink(realParent, linkParent);

          // Non-existent rootDir under a symlinked parent (simulates macOS /var -> /private/var).
          const uncreatedRoot = path.join(linkParent, 'new-artifacts-root');
          const service = new FileArtifactService(uncreatedRoot);

          const version = await service.saveArtifact({
            ...key,
            filename: 'hello.txt',
            artifact: {text: 'hello through symlinked root'},
          });
          expect(version).toBe(0);

          const loaded = await service.loadArtifact({
            ...key,
            filename: 'hello.txt',
          });
          expect(loaded).toEqual({text: 'hello through symlinked root'});

          expect(await service.listArtifactKeys(key)).toEqual(['hello.txt']);
          expect(
            await service.listVersions({...key, filename: 'hello.txt'}),
          ).toEqual([0]);
          expect(
            (await service.getArtifactVersion({...key, filename: 'hello.txt'}))
              ?.version,
          ).toBe(0);

          await service.deleteArtifact({...key, filename: 'hello.txt'});
          expect(await service.listArtifactKeys(key)).toEqual([]);
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('lists and manages legacy artifacts literally named versions and user:versions without treating scope root as an escape', async () => {
        const {base, root, outside, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          const userArtifactsDir = path.join(
            getAppUserRoot({rootDir: root, ...key}),
            'artifacts',
          );

          await service.saveArtifact({
            ...key,
            filename: 'report.txt',
            artifact: {text: 'report'},
          });

          const seedLegacyArtifact = async (
            scopeDir: string,
            fileName: string,
            text: string,
          ) => {
            const artifactDir = path.join(
              scopeDir,
              fileName.replace(/^user:/, ''),
            );
            const versionDir = path.join(artifactDir, 'versions', '0');
            await fs.mkdir(versionDir, {recursive: true});
            await fs.writeFile(
              path.join(versionDir, path.basename(artifactDir)),
              text,
            );
            await fs.writeFile(
              path.join(versionDir, 'metadata.json'),
              JSON.stringify({fileName, version: 0}),
            );
            return artifactDir;
          };

          await seedLegacyArtifact(
            artifactsDir,
            'versions',
            'session-versions-content',
          );
          await seedLegacyArtifact(
            userArtifactsDir,
            'user:versions',
            'user-versions-content',
          );
          await seedLegacyArtifact(
            artifactsDir,
            'versions/nested.txt',
            'nested-under-versions',
          );

          expect(await service.listArtifactKeys(key)).toEqual([
            'report.txt',
            'user:versions',
            'versions',
            'versions/nested.txt',
          ]);

          expect(
            await service.loadArtifact({...key, filename: 'versions'}),
          ).toEqual({text: 'session-versions-content'});
          expect(
            await service.loadArtifact({...key, filename: 'user:versions'}),
          ).toEqual({text: 'user-versions-content'});
          expect(
            await service.loadArtifact({
              ...key,
              filename: 'versions/nested.txt',
            }),
          ).toEqual({text: 'nested-under-versions'});

          expect(
            await service.listVersions({...key, filename: 'versions'}),
          ).toEqual([0]);
          expect(
            await service.listVersions({...key, filename: 'user:versions'}),
          ).toEqual([0]);
          const sessionVersionMeta = await service.getArtifactVersion({
            ...key,
            filename: 'versions',
          });
          expect(sessionVersionMeta?.version).toBe(0);
          expect(sessionVersionMeta?.canonicalUri).toContain(
            '/versions/versions/0/versions',
          );
          const userVersionMeta = await service.getArtifactVersion({
            ...key,
            filename: 'user:versions',
          });
          expect(userVersionMeta?.version).toBe(0);
          expect(userVersionMeta?.canonicalUri).toContain(
            '/artifacts/versions/versions/0/versions',
          );

          await service.deleteArtifact({...key, filename: 'versions'});
          expect(await service.listArtifactKeys(key)).toEqual([
            'report.txt',
            'user:versions',
            'versions/nested.txt',
          ]);
          expect(
            await service.loadArtifact({
              ...key,
              filename: 'versions/nested.txt',
            }),
          ).toEqual({text: 'nested-under-versions'});

          await service.deleteArtifact({
            ...key,
            filename: 'versions/nested.txt',
          });
          await service.deleteArtifact({...key, filename: 'user:versions'});
          expect(await service.listArtifactKeys(key)).toEqual(['report.txt']);

          // A legacy record under a nested versions segment stays readable
          // and deletable although saveArtifact now rejects that segment.
          const legacyKey = {...key, filename: 'project/versions/readme.txt'};
          const legacyDir = await seedLegacyArtifact(
            artifactsDir,
            legacyKey.filename,
            'legacy',
          );
          expect(await service.loadArtifact(legacyKey)).toEqual({
            text: 'legacy',
          });
          await service.deleteArtifact(legacyKey);
          await expect(fs.access(legacyDir)).rejects.toThrow();

          // Out-of-root symlink at scopeRoot/versions must still reject.
          await fs.symlink(outside, path.join(artifactsDir, 'versions'));
          await expect(
            service.loadArtifact({...key, filename: 'versions'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.deleteArtifact({...key, filename: 'versions'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'versions',
              artifact: {text: 'escape'},
            }),
          ).rejects.toThrow(InputValidationError);
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('rejects intra-root symlinks crossing app, user, or session scope boundaries', async () => {
        const {base, root} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          const aliceKey = {
            appName: 'app',
            userId: 'alice',
            sessionId: 'sess-1',
          };
          const otherAppKey = {
            appName: 'other-app',
            userId: 'alice',
            sessionId: 'sess-1',
          };
          const mallorySessionKey = {
            appName: 'app',
            userId: 'mallory',
            sessionId: 'sess-2',
          };
          const malloryOtherSessionKey = {
            appName: 'app',
            userId: 'mallory',
            sessionId: 'sess-1',
          };

          await service.saveArtifact({
            ...aliceKey,
            filename: 'secret.txt',
            artifact: {text: 'alice-secret'},
          });
          await service.saveArtifact({
            ...malloryOtherSessionKey,
            filename: 's1-secret.txt',
            artifact: {text: 'mallory-s1-secret'},
          });
          await service.saveArtifact({
            ...malloryOtherSessionKey,
            filename: 'user:profile.txt',
            artifact: {text: 'mallory-user-secret'},
          });

          const aliceArtifactDir = path.join(
            getSessionArtifactsDir(
              getAppUserRoot({rootDir: root, ...aliceKey}),
              aliceKey.sessionId,
            ),
            'secret.txt',
          );
          const malloryOtherSessionArtifactDir = path.join(
            getSessionArtifactsDir(
              getAppUserRoot({rootDir: root, ...malloryOtherSessionKey}),
              malloryOtherSessionKey.sessionId,
            ),
            's1-secret.txt',
          );
          const malloryUserArtifactDir = path.join(
            getAppUserRoot({rootDir: root, ...mallorySessionKey}),
            'artifacts',
            'profile.txt',
          );
          const malloryArtifactsDir = getSessionArtifactsDir(
            getAppUserRoot({rootDir: root, ...mallorySessionKey}),
            mallorySessionKey.sessionId,
          );
          await fs.mkdir(malloryArtifactsDir, {recursive: true});

          // Cross-app symlink: other-app/alice/sess-1/artifacts/stolen -> app/alice/sess-1/artifacts/secret.txt
          const otherAppArtifactsDir = getSessionArtifactsDir(
            getAppUserRoot({rootDir: root, ...otherAppKey}),
            otherAppKey.sessionId,
          );
          await fs.mkdir(otherAppArtifactsDir, {recursive: true});
          await fs.symlink(
            aliceArtifactDir,
            path.join(otherAppArtifactsDir, 'stolen'),
          );
          await expect(
            service.loadArtifact({...otherAppKey, filename: 'stolen'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.saveArtifact({
              ...otherAppKey,
              filename: 'stolen',
              artifact: {text: 'overwritten'},
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.deleteArtifact({...otherAppKey, filename: 'stolen'}),
          ).rejects.toThrow(InputValidationError);

          // 1. Cross-user symlink: mallory/sess-2/artifacts/stolen -> alice/sess-1/artifacts/secret.txt
          await fs.symlink(
            aliceArtifactDir,
            path.join(malloryArtifactsDir, 'stolen'),
          );
          for (const op of [
            () =>
              service.loadArtifact({
                ...mallorySessionKey,
                filename: 'stolen',
              }),
            () =>
              service.saveArtifact({
                ...mallorySessionKey,
                filename: 'stolen',
                artifact: {text: 'overwritten'},
              }),
            () =>
              service.deleteArtifact({
                ...mallorySessionKey,
                filename: 'stolen',
              }),
            () =>
              service.listVersions({
                ...mallorySessionKey,
                filename: 'stolen',
              }),
            () =>
              service.listArtifactVersions({
                ...mallorySessionKey,
                filename: 'stolen',
              }),
            () =>
              service.getArtifactVersion({
                ...mallorySessionKey,
                filename: 'stolen',
              }),
          ]) {
            await expect(op()).rejects.toThrow(InputValidationError);
          }
          expect(
            await service.loadArtifact({...aliceKey, filename: 'secret.txt'}),
          ).toEqual({text: 'alice-secret'});

          // 2. Cross-session symlink within the same user.
          await fs.symlink(
            malloryOtherSessionArtifactDir,
            path.join(malloryArtifactsDir, 'cross-session'),
          );
          await expect(
            service.loadArtifact({
              ...mallorySessionKey,
              filename: 'cross-session',
            }),
          ).rejects.toThrow(InputValidationError);

          // 3. Session-scoped artifact symlinked into user-scoped artifacts.
          await fs.symlink(
            malloryUserArtifactDir,
            path.join(malloryArtifactsDir, 'cross-scope'),
          );
          await expect(
            service.loadArtifact({
              ...mallorySessionKey,
              filename: 'cross-scope',
            }),
          ).rejects.toThrow(InputValidationError);

          // 4. Symlinked artifact/versions dirs never leak cross-user keys, and
          // a symlinked metadata.json inside a real versions dir rejects in listArtifactKeys.
          expect(await service.listArtifactKeys(mallorySessionKey)).toEqual([
            'user:profile.txt',
          ]);
          const sneakVersionDir = path.join(
            malloryArtifactsDir,
            'sneak',
            'versions',
            '0',
          );
          await fs.mkdir(sneakVersionDir, {recursive: true});
          await fs.symlink(
            path.join(aliceArtifactDir, 'versions', '0', 'metadata.json'),
            path.join(sneakVersionDir, 'metadata.json'),
          );
          await expect(
            service.listArtifactKeys(mallorySessionKey),
          ).rejects.toThrow(InputValidationError);
          await fs.rm(path.join(malloryArtifactsDir, 'sneak'), {
            recursive: true,
            force: true,
          });

          // 5. Symlinked scopeRoot directory itself (mallory/sess-3/artifacts -> alice/sess-1/artifacts).
          const symlinkScopeKey = {
            appName: 'app',
            userId: 'mallory',
            sessionId: 'sess-3',
          };
          const symlinkScopeSessionDir = path.join(
            getAppUserRoot({rootDir: root, ...symlinkScopeKey}),
            'sessions',
            symlinkScopeKey.sessionId,
          );
          await fs.mkdir(symlinkScopeSessionDir, {recursive: true});
          await fs.symlink(
            getSessionArtifactsDir(
              getAppUserRoot({rootDir: root, ...aliceKey}),
              aliceKey.sessionId,
            ),
            path.join(symlinkScopeSessionDir, 'artifacts'),
          );
          await expect(
            service.loadArtifact({
              ...symlinkScopeKey,
              filename: 'secret.txt',
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.listArtifactKeys(symlinkScopeKey),
          ).rejects.toThrow(InputValidationError);
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it.each([
        {
          name: 'metadata.json with payload present',
          target: 'selfMetadata' as const,
          removePayload: false,
        },
        {
          name: 'metadata.json with payload absent',
          target: 'selfMetadata' as const,
          removePayload: true,
        },
        {
          name: 'file:///etc/passwd with payload present',
          target: 'etcPasswd' as const,
          removePayload: false,
        },
        {
          name: 'file:///etc/passwd with payload absent',
          target: 'etcPasswd' as const,
          removePayload: true,
        },
      ])(
        'never reads or returns tampered canonicalUri ($name)',
        async ({target, removePayload}) => {
          const {base, root, artifactsDir} = await createSandboxDirs();
          try {
            const service = new FileArtifactService(root);
            await service.saveArtifact({
              ...key,
              filename: 'doc.txt',
              artifact: {text: 'safe-content'},
            });
            const versionDir = path.join(
              artifactsDir,
              'doc.txt',
              'versions',
              '0',
            );
            const contentPath = path.join(versionDir, 'doc.txt');
            const metadataPath = path.join(versionDir, 'metadata.json');
            const expectedUri = pathToFileURL(contentPath).toString();
            const tamperedUri =
              target === 'selfMetadata'
                ? pathToFileURL(metadataPath).toString()
                : 'file:///etc/passwd';

            const tampered: {canonicalUri?: string} = JSON.parse(
              await fs.readFile(metadataPath, 'utf-8'),
            );
            tampered.canonicalUri = tamperedUri;
            await fs.writeFile(metadataPath, JSON.stringify(tampered), 'utf-8');
            if (removePayload) {
              await fs.rm(contentPath);
            }

            const loaded = await service.loadArtifact({
              ...key,
              filename: 'doc.txt',
            });
            expect(loaded).toEqual(
              removePayload ? undefined : {text: 'safe-content'},
            );

            const versionMeta = await service.getArtifactVersion({
              ...key,
              filename: 'doc.txt',
            });
            expect(versionMeta?.canonicalUri).toBe(expectedUri);

            const listedMeta = await service.listArtifactVersions({
              ...key,
              filename: 'doc.txt',
            });
            expect(listedMeta).toHaveLength(1);
            expect(listedMeta[0].canonicalUri).toBe(expectedUri);
          } finally {
            await fs.rm(base, {recursive: true, force: true});
          }
        },
      );

      it('overwrites tampered canonicalUri on fileData artifacts and normalizes legacy fileUri-only metadata', async () => {
        const {base, root, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          await service.saveArtifact({
            ...key,
            filename: 'pointer.pdf',
            artifact: {
              fileData: {
                fileUri: 'gs://bucket/pointer.pdf',
                mimeType: 'application/pdf',
              },
            },
          });
          const versionDir = path.join(
            artifactsDir,
            'pointer.pdf',
            'versions',
            '0',
          );
          const metadataPath = path.join(versionDir, 'metadata.json');
          const expectedUri = pathToFileURL(
            path.join(versionDir, 'pointer.pdf'),
          ).toString();

          const tampered: {canonicalUri?: string} = JSON.parse(
            await fs.readFile(metadataPath, 'utf-8'),
          );
          tampered.canonicalUri = 'file:///etc/passwd';
          await fs.writeFile(metadataPath, JSON.stringify(tampered), 'utf-8');

          expect(
            await service.loadArtifact({...key, filename: 'pointer.pdf'}),
          ).toEqual({
            fileData: {
              fileUri: 'gs://bucket/pointer.pdf',
              mimeType: 'application/pdf',
            },
          });
          const versionMeta = await service.getArtifactVersion({
            ...key,
            filename: 'pointer.pdf',
          });
          expect(versionMeta?.canonicalUri).toBe(expectedUri);
          const versionsMeta = await service.listArtifactVersions({
            ...key,
            filename: 'pointer.pdf',
          });
          expect(versionsMeta[0]?.canonicalUri).toBe(expectedUri);

          // Hand-edited or legacy fileUri-only metadata without canonicalUri
          // still derives canonicalUri from layout and strips internal fields.
          const legacyDir = path.join(
            artifactsDir,
            'legacy.pdf',
            'versions',
            '0',
          );
          await fs.mkdir(legacyDir, {recursive: true});
          const legacyMeta = {
            fileName: 'legacy.pdf',
            version: 0,
            fileUri: 'gs://bucket/legacy.pdf',
            displayName: 'Legacy PDF',
          };
          await fs.writeFile(
            path.join(legacyDir, 'metadata.json'),
            JSON.stringify(legacyMeta),
            'utf-8',
          );
          const expectedLegacyVersion = {
            version: 0,
            canonicalUri: pathToFileURL(
              path.join(legacyDir, 'legacy.pdf'),
            ).toString(),
            customMetadata: {},
          };
          expect(
            await service.loadArtifact({...key, filename: 'legacy.pdf'}),
          ).toEqual({
            fileData: {
              fileUri: 'gs://bucket/legacy.pdf',
              displayName: 'Legacy PDF',
            },
          });
          expect(
            await service.getArtifactVersion({...key, filename: 'legacy.pdf'}),
          ).toEqual(expectedLegacyVersion);
          expect(
            await service.listArtifactVersions({
              ...key,
              filename: 'legacy.pdf',
            }),
          ).toEqual([expectedLegacyVersion]);
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('rejects intra-scope symlinks at contentPath and metadataPath including same-version metadata links', async () => {
        const {base, root, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          await service.saveArtifact({
            ...key,
            filename: 'target.txt',
            artifact: {text: 'sibling-content'},
          });
          await service.saveArtifact({
            ...key,
            filename: 'victim.txt',
            artifact: {text: 'victim-content'},
          });

          const targetVersionDir = path.join(
            artifactsDir,
            'target.txt',
            'versions',
            '0',
          );
          const victimVersionDir = path.join(
            artifactsDir,
            'victim.txt',
            'versions',
            '0',
          );
          const victimContent = path.join(victimVersionDir, 'victim.txt');
          const victimMeta = path.join(victimVersionDir, 'metadata.json');

          // Sibling artifact content symlink inside the same scopeRoot.
          await fs.rm(victimContent);
          await fs.symlink(
            path.join(targetVersionDir, 'target.txt'),
            victimContent,
          );
          await expect(
            service.loadArtifact({...key, filename: 'victim.txt'}),
          ).rejects.toThrow(InputValidationError);

          // Same-version content symlink pointing directly to metadata.json.
          await fs.rm(victimContent);
          await fs.symlink(victimMeta, victimContent);
          await expect(
            service.loadArtifact({...key, filename: 'victim.txt'}),
          ).rejects.toThrow(InputValidationError);

          // Restore normal content file and plant intra-scope metadata symlink.
          await fs.rm(victimContent);
          await fs.writeFile(victimContent, 'victim-content', 'utf-8');
          await fs.rm(victimMeta);
          await fs.symlink(
            path.join(targetVersionDir, 'metadata.json'),
            victimMeta,
          );

          await expect(
            service.loadArtifact({...key, filename: 'victim.txt'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.getArtifactVersion({...key, filename: 'victim.txt'}),
          ).rejects.toThrow(InputValidationError);
          await expect(
            service.listArtifactVersions({...key, filename: 'victim.txt'}),
          ).rejects.toThrow(InputValidationError);
          await expect(service.listArtifactKeys(key)).rejects.toThrow(
            InputValidationError,
          );
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it('rejects intra-scope directory symlinks at artifactDir, versionsDir, and versions/N', async () => {
        const {base, root, artifactsDir} = await createSandboxDirs();
        try {
          const service = new FileArtifactService(root);
          await service.saveArtifact({
            ...key,
            filename: 'target.txt',
            artifact: {text: 'target-content'},
            customMetadata: {owner: 'target'},
          });
          const targetArtifactDir = path.join(artifactsDir, 'target.txt');
          const targetVersionsDir = path.join(targetArtifactDir, 'versions');
          const targetVersionDir = path.join(targetVersionsDir, '0');

          // 1. Symlinked versions/N must not let saveArtifact overwrite target's version dir.
          const victimVerVersionsDir = path.join(
            artifactsDir,
            'victim-ver.txt',
            'versions',
          );
          await fs.mkdir(victimVerVersionsDir, {recursive: true});
          await fs.symlink(
            targetVersionDir,
            path.join(victimVerVersionsDir, '0'),
          );
          await expect(
            service.saveArtifact({
              ...key,
              filename: 'victim-ver.txt',
              artifact: {text: 'tampered'},
              customMetadata: {owner: 'victim'},
            }),
          ).rejects.toThrow(InputValidationError);
          await expect(
            fs.access(path.join(targetVersionDir, 'victim-ver.txt')),
          ).rejects.toThrow();

          // 2. Symlinked versionsDir must reject across read and write operations.
          await fs.mkdir(path.join(artifactsDir, 'victim-versions.txt'), {
            recursive: true,
          });
          await fs.symlink(
            targetVersionsDir,
            path.join(artifactsDir, 'victim-versions.txt', 'versions'),
          );
          for (const op of [
            () =>
              service.saveArtifact({
                ...key,
                filename: 'victim-versions.txt',
                artifact: {text: 'tampered'},
              }),
            () =>
              service.loadArtifact({...key, filename: 'victim-versions.txt'}),
            () =>
              service.listVersions({...key, filename: 'victim-versions.txt'}),
            () =>
              service.listArtifactVersions({
                ...key,
                filename: 'victim-versions.txt',
              }),
            () =>
              service.getArtifactVersion({
                ...key,
                filename: 'victim-versions.txt',
              }),
          ]) {
            await expect(op()).rejects.toThrow(InputValidationError);
          }

          // 3. Symlinked artifactDir and intermediate directory must reject.
          await fs.symlink(
            targetArtifactDir,
            path.join(artifactsDir, 'victim-artifact.txt'),
          );
          await fs.symlink(
            targetArtifactDir,
            path.join(artifactsDir, 'victim-sub'),
          );
          for (const victimName of [
            'victim-artifact.txt',
            'victim-sub/nested.txt',
          ]) {
            await expect(
              service.saveArtifact({
                ...key,
                filename: victimName,
                artifact: {text: 'tampered'},
              }),
            ).rejects.toThrow(InputValidationError);
            await expect(
              service.loadArtifact({...key, filename: victimName}),
            ).rejects.toThrow(InputValidationError);
            await expect(
              service.deleteArtifact({...key, filename: victimName}),
            ).rejects.toThrow(InputValidationError);
          }

          expect(
            await service.loadArtifact({...key, filename: 'target.txt'}),
          ).toEqual({text: 'target-content'});
          expect(
            (await service.getArtifactVersion({...key, filename: 'target.txt'}))
              ?.customMetadata,
          ).toEqual({owner: 'target'});
          expect(
            await service.listVersions({...key, filename: 'target.txt'}),
          ).toEqual([0]);
        } finally {
          await fs.rm(base, {recursive: true, force: true});
        }
      });

      it.each(['outside', 'inside'] as const)(
        'rejects dangling leaf symlinks (%s target) at artifactDir, contentPath, and metadataPath',
        async (targetScope) => {
          const {base, root, outside, artifactsDir} = await createSandboxDirs();
          try {
            const service = new FileArtifactService(root);
            const danglingLeafTarget =
              targetScope === 'outside'
                ? path.join(outside, 'missing-leaf')
                : path.join(artifactsDir, 'missing-leaf');
            await fs.symlink(
              danglingLeafTarget,
              path.join(artifactsDir, 'dangling-leaf'),
            );

            for (const op of [
              () =>
                service.saveArtifact({
                  ...key,
                  filename: 'dangling-leaf',
                  artifact: {text: 'bad'},
                }),
              () =>
                service.loadArtifact({
                  ...key,
                  filename: 'dangling-leaf',
                }),
              () =>
                service.deleteArtifact({
                  ...key,
                  filename: 'dangling-leaf',
                }),
              () =>
                service.listVersions({
                  ...key,
                  filename: 'dangling-leaf',
                }),
              () =>
                service.listArtifactVersions({
                  ...key,
                  filename: 'dangling-leaf',
                }),
              () =>
                service.getArtifactVersion({
                  ...key,
                  filename: 'dangling-leaf',
                }),
            ]) {
              await expect(op()).rejects.toThrow(InputValidationError);
            }

            await service.saveArtifact({
              ...key,
              filename: 'leaf.txt',
              artifact: {text: 'ok'},
            });
            const versionDir = path.join(
              artifactsDir,
              'leaf.txt',
              'versions',
              '0',
            );
            const contentPath = path.join(versionDir, 'leaf.txt');
            const metadataPath = path.join(versionDir, 'metadata.json');
            const missingContentTarget =
              targetScope === 'outside'
                ? path.join(outside, 'missing-content')
                : path.join(versionDir, 'nope');
            const missingMetaTarget =
              targetScope === 'outside'
                ? path.join(outside, 'missing-meta')
                : path.join(versionDir, 'nope-meta');

            await fs.rm(contentPath);
            await fs.symlink(missingContentTarget, contentPath);
            await expect(
              service.loadArtifact({...key, filename: 'leaf.txt'}),
            ).rejects.toThrow(InputValidationError);

            await fs.rm(contentPath);
            await fs.writeFile(contentPath, 'ok', 'utf-8');
            await fs.rm(metadataPath);
            await fs.symlink(missingMetaTarget, metadataPath);
            await expect(
              service.loadArtifact({...key, filename: 'leaf.txt'}),
            ).rejects.toThrow(InputValidationError);
            await expect(
              service.getArtifactVersion({...key, filename: 'leaf.txt'}),
            ).rejects.toThrow(InputValidationError);
            await expect(
              service.listArtifactVersions({...key, filename: 'leaf.txt'}),
            ).rejects.toThrow(InputValidationError);
            await expect(service.listArtifactKeys(key)).rejects.toThrow(
              InputValidationError,
            );
          } finally {
            await fs.rm(base, {recursive: true, force: true});
          }
        },
      );
    });
  });

  describe('optional sessionId handling', () => {
    it('stores bare filenames in user scope when sessionId is omitted and lists them without sessionId', async () => {
      const service = new FileArtifactService(rootDir);
      const appName = 'test-app';
      const userId = 'alice';

      await service.saveArtifact({
        appName,
        userId,
        sessionId: 'sess-1',
        filename: 'session-only.txt',
        artifact: {text: 'session-data'},
      });
      await service.saveArtifact({
        appName,
        userId,
        filename: 'user-bare.txt',
        artifact: {text: 'user-data'},
      });

      expect(
        (
          await service.loadArtifact({
            appName,
            userId,
            filename: 'user-bare.txt',
          })
        )?.text,
      ).toBe('user-data');
      expect(await service.listArtifactKeys({appName, userId})).toEqual([
        'user-bare.txt',
      ]);
      expect(
        await service.listArtifactKeys({appName, userId, sessionId: 'sess-1'}),
      ).toEqual(['session-only.txt', 'user-bare.txt']);

      const versionMeta = await service.getArtifactVersion({
        appName,
        userId,
        filename: 'user-bare.txt',
      });
      expect(versionMeta?.canonicalUri).toContain(
        '/users/alice/artifacts/user-bare.txt/versions/0/',
      );
      expect(
        await service.listVersions({
          appName,
          userId,
          filename: 'user-bare.txt',
        }),
      ).toEqual([0]);
      expect(
        await service.listArtifactVersions({
          appName,
          userId,
          filename: 'user-bare.txt',
        }),
      ).toHaveLength(1);

      await service.deleteArtifact({
        appName,
        userId,
        filename: 'user-bare.txt',
      });
      expect(await service.listArtifactKeys({appName, userId})).toEqual([]);
    });

    it('rejects explicit empty sessionId with InputValidationError across operations and listArtifactKeys', async () => {
      const service = new FileArtifactService(rootDir);
      const emptySessionRequest = {
        appName: 'test-app',
        userId: 'alice',
        sessionId: '',
        filename: 'note.txt',
      };

      await expect(
        service.saveArtifact({
          ...emptySessionRequest,
          artifact: {text: 'payload'},
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.loadArtifact(emptySessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.deleteArtifact(emptySessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.listVersions(emptySessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.listArtifactVersions(emptySessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.getArtifactVersion(emptySessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.listArtifactKeys({
          appName: 'test-app',
          userId: 'alice',
          sessionId: '',
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
    });

    it('shares user-scoped versions across omitted sessionId and user:-prefixed session calls and allows session named user', async () => {
      const service = new FileArtifactService(rootDir);
      const user = {appName: 'test-app', userId: 'alice'};
      const bare = {...user, filename: 'prefs.json'};
      const prefixed = {
        ...user,
        sessionId: 'sess-1',
        filename: 'user:prefs.json',
      };

      expect(
        await service.saveArtifact({...bare, artifact: {text: '{"step":0}'}}),
      ).toBe(0);
      expect(
        await service.saveArtifact({
          ...prefixed,
          artifact: {text: '{"step":1}'},
        }),
      ).toBe(1);
      expect(await service.listVersions(bare)).toEqual([0, 1]);
      expect(await service.loadArtifact(prefixed)).toEqual({
        text: '{"step":1}',
      });

      await service.deleteArtifact(prefixed);
      expect(await service.loadArtifact(bare)).toBeUndefined();

      const sessionNamedUser = {
        ...user,
        sessionId: 'user',
        filename: 'session-note.txt',
      };
      await service.saveArtifact({
        ...sessionNamedUser,
        artifact: {text: 'in-session-named-user'},
      });
      expect(await service.loadArtifact(sessionNamedUser)).toEqual({
        text: 'in-session-named-user',
      });
      expect(await service.listArtifactKeys(user)).toEqual([]);
    });
  });

  describe('app-scoped storage, metadata, staging, and deletion', () => {
    const scope = {appName: 'app', userId: 'user', sessionId: 'session'};

    function sessionVersionsDir(filename: string): string {
      return path.join(
        getSessionArtifactsDir(
          getAppUserRoot({rootDir, appName: 'app', userId: 'user'}),
          'session',
        ),
        filename,
        'versions',
      );
    }

    async function expectNoArtifact(
      service: FileArtifactService,
      request: LoadArtifactRequest,
    ): Promise<void> {
      expect(await service.loadArtifact(request)).toBeUndefined();
      expect(await service.listArtifactKeys(request)).toEqual([]);
      expect(await service.listVersions(request)).toEqual([]);
      expect(await service.listArtifactVersions(request)).toEqual([]);
      expect(await service.getArtifactVersion(request)).toBeUndefined();
    }

    it('writes compact single-line camelCase metadata and serves layout-derived canonicalUri and saved createTime to a reopened service', async () => {
      const fixedTimeMs = Date.UTC(2025, 0, 1, 12, 0, 0);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(fixedTimeMs);
        const request = {...scope, filename: 'docs/report.txt'};
        const payload = Buffer.from('binary-content', 'utf-8');
        const artifact: Part = {
          inlineData: {
            data: payload.toString('base64'),
            mimeType: 'application/octet-stream',
            displayName: 'Quarterly Report',
          },
        };
        await new FileArtifactService(rootDir).saveArtifact({
          ...request,
          artifact,
        });

        const versionDir = path.join(
          sessionVersionsDir('docs/report.txt'),
          '0',
        );
        const canonicalUri = pathToFileURL(
          path.join(versionDir, 'report.txt'),
        ).toString();
        const rawMetadata = await fs.readFile(
          path.join(versionDir, 'metadata.json'),
          'utf-8',
        );
        expect(rawMetadata).not.toContain('\n');
        expect(JSON.parse(rawMetadata)).toEqual({
          fileName: 'docs/report.txt',
          mimeType: 'application/octet-stream',
          canonicalUri,
          version: 0,
          createTime: fixedTimeMs,
          customMetadata: {},
          displayName: 'Quarterly Report',
        });
        expect(await fs.readFile(fileURLToPath(canonicalUri))).toEqual(payload);

        vi.setSystemTime(fixedTimeMs + 60_000);
        const reopened = new FileArtifactService(rootDir);
        const expectedVersion = {
          version: 0,
          canonicalUri,
          mimeType: 'application/octet-stream',
          createTime: fixedTimeMs,
          customMetadata: {},
        };
        expect(await reopened.listArtifactVersions(request)).toEqual([
          expectedVersion,
        ]);
        expect(
          await reopened.getArtifactVersion({...request, version: 0}),
        ).toEqual(expectedVersion);
        expect(await reopened.getArtifactVersion(request)).toEqual(
          expectedVersion,
        );
        expect(await reopened.loadArtifact(request)).toEqual(artifact);
      } finally {
        vi.useRealTimers();
      }
    });

    it('preserves displayName on external fileData artifacts', async () => {
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'annual.pdf'};
      const artifact: Part = {
        fileData: {
          fileUri: 'gs://bucket/report.pdf',
          mimeType: 'application/pdf',
          displayName: 'Annual Report',
        },
      };

      await service.saveArtifact({...request, artifact});

      expect(await service.loadArtifact(request)).toEqual(artifact);
    });

    it.each<[filename: string, sessionId: string | undefined]>([
      ['report.txt', 'session'],
      ['user:profile.txt', undefined],
    ])(
      'isolates %s across apps for all artifact operations',
      async (filename, sessionId) => {
        const service = new FileArtifactService(rootDir);
        const appA = {appName: 'app-a', userId: 'user', sessionId, filename};
        const appB = {...appA, appName: 'app-b'};

        await service.saveArtifact({...appA, artifact: {text: 'secret-a'}});
        await expectNoArtifact(service, appB);

        expect(
          await service.saveArtifact({...appB, artifact: {text: 'secret-b'}}),
        ).toBe(0);
        await service.deleteArtifact(appB);
        await expectNoArtifact(service, appB);
        expect(await service.loadArtifact(appA)).toEqual({text: 'secret-a'});
      },
    );

    it('never reads, reuses, or deletes legacy unscoped root/users trees', async () => {
      const legacyVersionsDir = path.join(
        rootDir,
        'users',
        'user',
        'sessions',
        'session',
        'artifacts',
        'report.txt',
        'versions',
      );
      for (const version of [0, 1]) {
        const versionDir = path.join(legacyVersionsDir, version.toString());
        await fs.mkdir(versionDir, {recursive: true});
        await fs.writeFile(path.join(versionDir, 'report.txt'), 'legacy');
        await fs.writeFile(
          path.join(versionDir, 'metadata.json'),
          JSON.stringify({fileName: 'report.txt', version}),
        );
      }
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'report.txt'};

      await expectNoArtifact(service, request);
      expect(
        await service.saveArtifact({...request, artifact: {text: 'current'}}),
      ).toBe(0);
      await service.deleteArtifact(request);
      await expectNoArtifact(service, request);
      expect((await fs.readdir(legacyVersionsDir)).sort()).toEqual(['0', '1']);
    });

    it.each(['../evil', 'a/b', 'a\\b', '', 'app\x00'])(
      'rejects invalid appName %j with InputValidationError across all operations',
      async (appName) => {
        const service = new FileArtifactService(rootDir);
        const request = {...scope, appName, filename: 'note.txt'};

        for (const operation of [
          () => service.saveArtifact({...request, artifact: {text: 'bad'}}),
          () => service.loadArtifact(request),
          () => service.listArtifactKeys(request),
          () => service.deleteArtifact(request),
          () => service.listVersions(request),
          () => service.listArtifactVersions(request),
          () => service.getArtifactVersion(request),
        ]) {
          const failure = operation();
          await expect(failure).rejects.toBeInstanceOf(InputValidationError);
          await expect(failure).rejects.toThrow('Invalid appName');
        }
        expect(await fs.readdir(rootDir)).toEqual([]);
      },
    );

    it('reserves distinct versions for concurrent saves without overwriting any payload', async () => {
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'report.txt'};
      const texts = ['first', 'second', 'third', 'fourth'];

      const versions = await Promise.all(
        texts.map((text) =>
          service.saveArtifact({...request, artifact: {text}}),
        ),
      );

      expect([...versions].sort()).toEqual([0, 1, 2, 3]);
      const loaded = await Promise.all(
        versions.map((version) => service.loadArtifact({...request, version})),
      );
      expect(loaded).toEqual(texts.map((text) => ({text})));
      expect(
        (await fs.readdir(sessionVersionsDir('report.txt'))).sort(),
      ).toEqual(['0', '1', '2', '3']);
    });

    it('discards staging directory when customMetadata serialization fails and keeps prior versions intact', async () => {
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'report.txt'};
      await service.saveArtifact({...request, artifact: {text: 'v0'}});

      const circular: Record<string, unknown> = {};
      circular['loop'] = circular;

      await expect(
        service.saveArtifact({
          ...request,
          artifact: {text: 'poison'},
          customMetadata: circular,
        }),
      ).rejects.toThrow(TypeError);

      expect(await service.listVersions(request)).toEqual([0]);
      expect(await service.loadArtifact(request)).toEqual({text: 'v0'});
      expect(await fs.readdir(sessionVersionsDir('report.txt'))).toEqual(['0']);
    });

    it('skips an abandoned .0.pending reservation and keeps it on disk', async () => {
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'report.txt'};
      const versionsDir = sessionVersionsDir('report.txt');
      await fs.mkdir(path.join(versionsDir, '.0.pending'), {recursive: true});

      expect(await service.listArtifactKeys(scope)).toEqual([]);
      expect(
        await service.saveArtifact({...request, artifact: {text: 'complete'}}),
      ).toBe(1);

      expect(await service.listVersions(request)).toEqual([1]);
      expect((await fs.readdir(versionsDir)).sort()).toEqual([
        '.0.pending',
        '1',
      ]);
    });

    it('ignores non-numeric and zero-padded directories inside versions/', async () => {
      const service = new FileArtifactService(rootDir);
      const request = {...scope, filename: 'doc.txt'};
      await service.saveArtifact({...request, artifact: {text: 'v0'}});

      for (const name of ['0foo', '-1', '.1.pending', '00', '01']) {
        await fs.mkdir(path.join(sessionVersionsDir('doc.txt'), name));
      }

      expect(await service.listVersions(request)).toEqual([0]);
    });

    it('rejects saving when the next version exceeds Number.MAX_SAFE_INTEGER', async () => {
      const service = new FileArtifactService(rootDir);
      const maxVersion = String(Number.MAX_SAFE_INTEGER);
      const versionsDir = sessionVersionsDir('max-version.txt');
      await fs.mkdir(path.join(versionsDir, maxVersion), {recursive: true});

      await expect(
        service.saveArtifact({
          ...scope,
          filename: 'max-version.txt',
          artifact: {text: 'overflow'},
        }),
      ).rejects.toThrow(RangeError);
      expect(await fs.readdir(versionsDir)).toEqual([maxVersion]);

      const pendingVersionsDir = sessionVersionsDir('max-pending.txt');
      const prevVersion = String(Number.MAX_SAFE_INTEGER - 1);
      const pendingMax = `.${maxVersion}.pending`;
      await fs.mkdir(path.join(pendingVersionsDir, prevVersion), {
        recursive: true,
      });
      await fs.mkdir(path.join(pendingVersionsDir, pendingMax), {
        recursive: true,
      });

      await expect(
        service.saveArtifact({
          ...scope,
          filename: 'max-pending.txt',
          artifact: {text: 'overflow'},
        }),
      ).rejects.toThrow(RangeError);
      expect((await fs.readdir(pendingVersionsDir)).sort()).toEqual([
        pendingMax,
        prevVersion,
      ]);
    });

    it('deletes only versions/ under concurrent deletes so nested artifacts remain intact and prunes empty parents without removing scopeRoot', async () => {
      const service = new FileArtifactService(rootDir);
      for (const filename of ['doc', 'doc/nested', 'lone/deep/item.txt']) {
        await service.saveArtifact({
          ...scope,
          filename,
          artifact: {text: filename},
        });
      }

      await Promise.all([
        service.deleteArtifact({...scope, filename: 'doc'}),
        new FileArtifactService(rootDir).deleteArtifact({
          ...scope,
          filename: 'doc',
        }),
      ]);
      expect(
        await service.loadArtifact({...scope, filename: 'doc'}),
      ).toBeUndefined();
      expect(
        await service.loadArtifact({...scope, filename: 'doc/nested'}),
      ).toEqual({text: 'doc/nested'});
      expect(await service.listArtifactKeys(scope)).toEqual([
        'doc/nested',
        'lone/deep/item.txt',
      ]);

      await service.deleteArtifact({...scope, filename: 'lone/deep/item.txt'});
      const scopeRoot = path.dirname(path.dirname(sessionVersionsDir('doc')));
      expect(await fs.readdir(scopeRoot)).toEqual(['doc']);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'propagates permission errors during deleteArtifact and keeps the artifact readable',
      async () => {
        const service = new FileArtifactService(rootDir);
        const request = {...scope, filename: 'doc'};
        await service.saveArtifact({...request, artifact: {text: 'saved'}});

        const versionDir = path.join(sessionVersionsDir('doc'), '0');
        await fs.chmod(versionDir, 0o500);
        try {
          await expect(service.deleteArtifact(request)).rejects.toThrow(
            expect.objectContaining({code: 'EACCES'}),
          );
        } finally {
          await fs.chmod(versionDir, 0o700);
        }

        expect(await service.loadArtifact(request)).toEqual({text: 'saved'});
      },
    );

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'skips unreadable versions in listArtifactVersions and still rethrows sibling InputValidationError',
      async () => {
        const service = new FileArtifactService(rootDir);
        const request = {...scope, filename: 'doc.txt'};
        await service.saveArtifact({...request, artifact: {text: 'v0'}});
        await service.saveArtifact({...request, artifact: {text: 'v1'}});

        const version0Dir = path.join(sessionVersionsDir('doc.txt'), '0');
        const version1Dir = path.join(sessionVersionsDir('doc.txt'), '1');
        await fs.chmod(version0Dir, 0o600);
        try {
          const versions = await service.listArtifactVersions(request);
          expect(versions).toHaveLength(1);
          expect(versions[0]?.version).toBe(1);

          const v1MetadataPath = path.join(version1Dir, 'metadata.json');
          await fs.unlink(v1MetadataPath);
          await fs.symlink(path.join(version1Dir, 'doc.txt'), v1MetadataPath);
          await expect(service.listArtifactVersions(request)).rejects.toThrow(
            InputValidationError,
          );
        } finally {
          await fs.chmod(version0Dir, 0o700);
        }
      },
    );

    it.each<[filename: string, sessionId: string | undefined]>([
      ['versions', 'session'],
      ['user:versions', 'session'],
      ['versions/report.txt', 'session'],
      ['nested/VeRsIoNs/report.txt', 'session'],
      ['nested/report.txt/versions', 'session'],
      ['nested\\versions\\report.txt', 'session'],
      ['user:shared/versions/report.txt', 'session'],
      ['shared/versions/report.txt', undefined],
      ['docs/versions./v2.md', 'session'],
      ['docs/versions /v2.md', 'session'],
      ['private-sentinel/versions/report.txt', 'session'],
    ])(
      'rejects reserved versions path %j before writing any files',
      async (filename, sessionId) => {
        const service = new FileArtifactService(rootDir);
        const failure = service.saveArtifact({
          ...scope,
          sessionId,
          filename,
          artifact: {text: 'payload'},
        });

        await expect(failure).rejects.toBeInstanceOf(InputValidationError);
        await expect(failure).rejects.toThrow("reserved 'versions'");
        await expect(failure).rejects.not.toThrow('private-sentinel');
        expect(await fs.readdir(rootDir)).toEqual([]);
      },
    );

    it.each([
      'nested/releases/report.txt',
      'nested/versions.txt',
      'reversions/file',
    ])(
      'allows non-reserved path %s even when rootDir, appName, userId, and sessionId are named versions',
      async (filename) => {
        const service = new FileArtifactService(path.join(rootDir, 'versions'));
        const request = {
          appName: 'versions',
          userId: 'versions',
          sessionId: 'versions',
          filename,
        };

        expect(
          await service.saveArtifact({...request, artifact: {text: 'payload'}}),
        ).toBe(0);
        expect(await service.loadArtifact(request)).toEqual({text: 'payload'});
      },
    );

    it.each<[filename: string, text: string]>([
      ['report.txt', '\u00e9\r\n\u4e16\u754c\rthird\n'],
      ['user:export.csv', '\uFEFFcol1,col2\n1,2\n'],
    ])(
      'preserves exact UTF-8 bytes, BOM, and line endings on disk for %s',
      async (filename, text) => {
        const service = new FileArtifactService(rootDir);
        const request = {...scope, filename};

        await service.saveArtifact({...request, artifact: {text}});

        const metadata = await service.getArtifactVersion(request);
        const payloadPath = fileURLToPath(metadata?.canonicalUri ?? '');
        expect(await fs.readFile(payloadPath)).toEqual(
          Buffer.from(text, 'utf-8'),
        );
        expect(await service.loadArtifact(request)).toEqual({text});
      },
    );

    it('lists keys and returns undefined on load when metadata.json is a directory or malformed', async () => {
      const service = new FileArtifactService(rootDir);
      await fs.mkdir(
        path.join(sessionVersionsDir('shadowed'), '0', 'metadata.json'),
        {recursive: true},
      );
      expect(await service.listArtifactKeys(scope)).toEqual(['shadowed']);

      const request = {...scope, filename: 'blob.bin'};
      await service.saveArtifact({
        ...request,
        artifact: {
          inlineData: {
            data: Buffer.from([0xff]).toString('base64'),
            mimeType: 'application/octet-stream',
          },
        },
      });
      const metadataPath = path.join(
        sessionVersionsDir('blob.bin'),
        '0',
        'metadata.json',
      );
      for (const badBytes of [Buffer.from([0xff]), Buffer.from('{', 'utf-8')]) {
        await fs.writeFile(metadataPath, badBytes);

        expect(await service.listArtifactKeys(scope)).toEqual([
          'blob.bin',
          'shadowed',
        ]);
        expect(await service.loadArtifact(request)).toBeUndefined();
      }
    });
  });
});
