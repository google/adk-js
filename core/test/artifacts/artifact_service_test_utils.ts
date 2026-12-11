/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {BaseArtifactService, CompositeSessionKey} from '@google/adk';
import {Part} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';

/**
 * Runs the shared artifact service tests.
 *
 * @param createService A function that returns a promise that resolves to the artifact service.
 * @param cleanup A function that returns a promise that cleans up the artifact service.
 * @param stringifiesCustomMetadata Set for backends whose storage accepts only string metadata values (e.g. GCS).
 */
export function runArtifactServiceTests(
  createService: () => Promise<BaseArtifactService>,
  cleanup: () => Promise<void>,
  stringifiesCustomMetadata = false,
) {
  let service: BaseArtifactService;
  const appName = 'test-app';
  const userId = 'test-user';
  const sessionId = 'test-session';
  const expectMeta = (m: Record<string, unknown>) =>
    stringifiesCustomMetadata
      ? Object.fromEntries(Object.entries(m).map(([k, v]) => [k, String(v)]))
      : m;

  beforeEach(async () => {
    service = await createService();
  });

  afterEach(async () => {
    await cleanup();
  });

  describe('saveArtifact', () => {
    it('saves a text artifact', async () => {
      const filename = 'test.txt';
      const text = 'hello world';
      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text},
      });

      expect(version).toBe(0);
      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version: 0,
      });
      expect(loaded?.text).toBe(text);
    });

    it('saves a binary artifact', async () => {
      const filename = 'test.png';
      const data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNiAAAABgDNjd8qAAAAAElFTkSuQmCC';
      const mimeType = 'image/png';
      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {inlineData: {data, mimeType}},
      });

      expect(version).toBe(0);
      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version: 0,
      });
      expect(loaded?.inlineData?.data).toBe(data);
      expect(loaded?.inlineData?.mimeType).toBe(mimeType);
    });

    it('saves user-scoped artifact', async () => {
      const filename = 'user:test.txt';
      const text = 'user scoped';
      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text},
      });

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version,
      });
      expect(loaded?.text).toBe(text);
    });

    it('throws error if artifact has no content', async () => {
      await expect(
        service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename: 'test.txt',
          artifact: {} as unknown as Part,
        }),
      ).rejects.toThrow('Artifact must have either inlineData or text');
    });

    it('increments version number', async () => {
      const filename = 'test.txt';
      const version1 = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'v1'},
      });
      expect(version1).toBe(0);

      const version2 = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'v2'},
      });
      expect(version2).toBe(1);
    });
  });

  describe('loadArtifact', () => {
    it('returns undefined for non-existent artifact', async () => {
      const result = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename: 'nonexistent.txt',
      });
      expect(result).toBeUndefined();
    });

    it('returns undefined for non-existent version', async () => {
      const filename = 'missing-version.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'v0'},
      });

      const result = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version: 999,
      });
      expect(result).toBeUndefined();
    });

    it('loads specific version', async () => {
      const filename = 'history.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'v0'},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'v1'},
      });

      const v0 = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version: 0,
      });
      expect(v0?.text).toBe('v0');

      const v1 = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
        version: 1,
      });
      expect(v1?.text).toBe('v1');

      const v = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(v?.text).toBe('v1');
    });
  });

  describe('listArtifactKeys', () => {
    it('lists artifacts for session and user', async () => {
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'session.txt',
        artifact: {text: '.'},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'nested/dir/session.txt',
        artifact: {text: '.'},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'user:user.txt',
        artifact: {text: '.'},
      });

      const keys = await service.listArtifactKeys({
        appName,
        userId,
        sessionId,
      });
      expect(keys).toContain('session.txt');
      expect(keys).toContain('nested/dir/session.txt');
      expect(keys).toContain('user:user.txt');
    });

    it('includes an artifact nested under another artifact', async () => {
      for (const filename of ['doc', 'doc/nested', 'doc/nested/deep']) {
        await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename,
          artifact: {text: filename},
        });
      }

      const keys = await service.listArtifactKeys({
        appName,
        userId,
        sessionId,
      });
      expect(keys).toEqual(['doc', 'doc/nested', 'doc/nested/deep']);
    });

    it('lists only user-scoped artifacts with user: prefix when sessionId is omitted and includes them with sessionId', async () => {
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'session-only.txt',
        artifact: {text: 'session-data'},
      });
      await service.saveArtifact({
        appName,
        userId,
        filename: 'user:document.pdf',
        artifact: {text: 'user-doc'},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'user:image.png',
        artifact: {text: 'user-img'},
      });

      const userOnlyKeys = await service.listArtifactKeys({
        appName,
        userId,
      });
      expect(userOnlyKeys).toEqual(['user:document.pdf', 'user:image.png']);

      const sessionAndUserKeys = await service.listArtifactKeys({
        appName,
        userId,
        sessionId,
      });
      expect(sessionAndUserKeys).toEqual([
        'session-only.txt',
        'user:document.pdf',
        'user:image.png',
      ]);
    });
  });

  describe('deleteArtifact', () => {
    it('deletes an artifact', async () => {
      const filename = 'del.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '.'},
      });
      await service.deleteArtifact({appName, userId, sessionId, filename});

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loaded).toBeUndefined();
    });

    it('does not fail when deleting non-existent artifact', async () => {
      await service.deleteArtifact({
        appName,
        userId,
        sessionId,
        filename: 'non-existent',
      });
    });

    it('keeps an artifact nested under the deleted one', async () => {
      for (const filename of ['doc', 'doc/nested', 'doc/nested/deep']) {
        await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename,
          artifact: {text: filename},
        });
      }

      await service.deleteArtifact({
        appName,
        userId,
        sessionId,
        filename: 'doc',
      });

      expect(
        await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'doc',
        }),
      ).toBeUndefined();
      expect(
        await service.listArtifactKeys({appName, userId, sessionId}),
      ).toEqual(['doc/nested', 'doc/nested/deep']);
      const nested = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename: 'doc/nested',
      });
      expect(nested?.text).toBe('doc/nested');
      const deep = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename: 'doc/nested/deep',
      });
      expect(deep?.text).toBe('doc/nested/deep');
    });

    it('lets a deleted artifact be saved again from version 0', async () => {
      const filename = 'again.txt';
      for (const text of ['1', '2']) {
        await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename,
          artifact: {text},
        });
      }
      await service.deleteArtifact({appName, userId, sessionId, filename});

      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '3'},
      });

      expect(version).toBe(0);
      expect(
        await service.listVersions({appName, userId, sessionId, filename}),
      ).toEqual([0]);
    });
  });

  describe('listVersions', () => {
    it('lists versions', async () => {
      const filename = 'vers.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '1'},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '2'},
      });

      const versions = await service.listVersions({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(versions).toEqual([0, 1]);
    });

    it('returns empty list for non-existent artifact', async () => {
      const versions = await service.listVersions({
        appName,
        userId,
        sessionId,
        filename: 'non-existent',
      });
      expect(versions).toEqual([]);
    });
  });

  describe('customMetadata', () => {
    it('saves and retrieves custom metadata', async () => {
      const filename = 'meta.txt';
      const customMetadata = {foo: 'bar', baz: 123};
      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: 'meta'},
        customMetadata,
      });

      const versionMetadata = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
        version,
      });

      expect(versionMetadata).toBeDefined();
      expect(versionMetadata?.customMetadata).toMatchObject(
        expectMeta(customMetadata),
      );
    });
  });

  describe('listArtifactVersions', () => {
    it('lists artifact versions with metadata', async () => {
      const filename = 'vers-meta.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '1'},
        customMetadata: {v: 1},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '2'},
        customMetadata: {v: 2},
      });

      const versions = await service.listArtifactVersions({
        appName,
        userId,
        sessionId,
        filename,
      });

      expect(versions).toHaveLength(2);
      expect(versions[0].version).toBe(0);
      expect(versions[0].customMetadata).toMatchObject(expectMeta({v: 1}));
      expect(versions[1].version).toBe(1);
      expect(versions[1].customMetadata).toMatchObject(expectMeta({v: 2}));
    });

    it('returns empty list for non-existent artifact', async () => {
      const versions = await service.listArtifactVersions({
        appName,
        userId,
        sessionId,
        filename: 'non-existent',
      });
      expect(versions).toHaveLength(0);
    });
  });

  describe('getArtifactVersion', () => {
    it('gets specific artifact version metadata', async () => {
      const filename = 'get-vers.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '1'},
        customMetadata: {v: 1},
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '2'},
        customMetadata: {v: 2},
      });

      const v0 = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
        version: 0,
      });
      expect(v0?.customMetadata).toMatchObject(expectMeta({v: 1}));

      const v1 = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
        version: 1,
      });
      expect(v1?.customMetadata).toMatchObject(expectMeta({v: 2}));

      const latest = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(latest?.customMetadata).toMatchObject(expectMeta({v: 2}));
    });

    it('returns undefined for non-existent version', async () => {
      const filename = 'missing-vers.txt';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {text: '1'},
      });

      const missing = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
        version: 99,
      });
      expect(missing).toBeUndefined();
    });

    it('returns undefined for non-existent artifact', async () => {
      const missing = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename: 'non-existent',
      });
      expect(missing).toBeUndefined();
    });
  });

  describe('canonicalUri', () => {
    it('records a canonical URI on every saved version', async () => {
      // The scheme differs per implementation, so only presence is asserted.
      for (const filename of ['canonical.txt', 'user:canonical.txt']) {
        const version = await service.saveArtifact({
          appName,
          userId,
          sessionId,
          filename,
          artifact: {text: '.'},
        });

        const fetched = await service.getArtifactVersion({
          appName,
          userId,
          sessionId,
          filename,
          version,
        });
        expect(fetched?.canonicalUri).toEqual(expect.any(String));
        expect(fetched?.canonicalUri).not.toBe('');

        const versions = await service.listArtifactVersions({
          appName,
          userId,
          sessionId,
          filename,
        });
        expect(versions).toHaveLength(1);
        expect(versions[0].canonicalUri).toBe(fetched?.canonicalUri);
      }
    });
  });

  describe('fileData artifacts', () => {
    it('saves and loads an external gs:// URI reference', async () => {
      const filename = 'report.pdf';
      const fileUri = 'gs://my-bucket/report.pdf';
      const mimeType = 'application/pdf';

      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {fileData: {fileUri, mimeType}},
      });
      expect(version).toBe(0);

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loaded?.fileData?.fileUri).toBe(fileUri);
      expect(loaded?.fileData?.mimeType).toBe(mimeType);
    });

    it('saves fileData without a mimeType', async () => {
      const filename = 'data.bin';
      const fileUri = 'gs://my-bucket/data.bin';

      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {fileData: {fileUri}},
      });
      expect(version).toBe(0);

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loaded?.fileData?.fileUri).toBe(fileUri);
    });

    it('ignores a stray/empty fileData sibling when inlineData is present', async () => {
      const filename = 'both.png';
      const data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNiAAAABgDNjd8qAAAAAElFTkSuQmCC';
      const mimeType = 'image/png';

      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {inlineData: {data, mimeType}, fileData: {}},
      });
      expect(version).toBe(0);

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loaded?.inlineData?.data).toBe(data);
      expect(loaded?.inlineData?.mimeType).toBe(mimeType);
    });

    it('ignores a stray fileData sibling when text is present and does not corrupt mimeType metadata', async () => {
      const filename = 'both.txt';

      const version = await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename,
        artifact: {
          text: 'hello world',
          fileData: {
            fileUri: 'https://example.com/a.png',
            mimeType: 'image/png',
          },
        },
      });

      const loaded = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loaded?.text).toBe('hello world');

      const versionMetadata = await service.getArtifactVersion({
        appName,
        userId,
        sessionId,
        filename,
        version,
      });
      expect(versionMetadata?.mimeType).not.toBe('image/png');
    });
  });

  describe('CompositeSessionKey compatibility', () => {
    it('supports pre-constructed CompositeSessionKey for artifact operations', async () => {
      const sessionKey: CompositeSessionKey = {
        appName,
        userId,
        sessionId,
      };
      const filename = 'composite-key-test.txt';
      const text = 'testing composite key';

      const version = await service.saveArtifact({
        ...sessionKey,
        filename,
        artifact: {text},
      });
      expect(version).toBe(0);

      const loaded = await service.loadArtifact({
        ...sessionKey,
        filename,
        version: 0,
      });
      expect(loaded?.text).toBe(text);

      const keys = await service.listArtifactKeys(sessionKey);
      expect(keys).toContain(filename);

      const versions = await service.listVersions({
        ...sessionKey,
        filename,
      });
      expect(versions).toEqual([0]);

      await service.deleteArtifact({
        ...sessionKey,
        filename,
      });
      const keysAfterDelete = await service.listArtifactKeys(sessionKey);
      expect(keysAfterDelete).not.toContain(filename);
    });
  });

  describe('optional sessionId for user-scoped artifacts', () => {
    it('supports save, load, listVersions, listArtifactVersions, getArtifactVersion, and delete without sessionId', async () => {
      const filename = 'user:shared-prefs.json';

      const v0 = await service.saveArtifact({
        appName,
        userId,
        filename,
        artifact: {text: '{"theme":"light"}'},
        customMetadata: {step: 'first'},
      });
      const v1 = await service.saveArtifact({
        appName,
        userId,
        filename,
        artifact: {text: '{"theme":"dark"}'},
        customMetadata: {step: 'second'},
      });
      expect(v0).toBe(0);
      expect(v1).toBe(1);

      const loadedLatest = await service.loadArtifact({
        appName,
        userId,
        filename,
      });
      expect(loadedLatest?.text).toBe('{"theme":"dark"}');

      const loadedV0 = await service.loadArtifact({
        appName,
        userId,
        filename,
        version: 0,
      });
      expect(loadedV0?.text).toBe('{"theme":"light"}');

      expect(await service.listVersions({appName, userId, filename})).toEqual([
        0, 1,
      ]);

      const artifactVersions = await service.listArtifactVersions({
        appName,
        userId,
        filename,
      });
      expect(artifactVersions).toHaveLength(2);
      expect(artifactVersions[0].version).toBe(0);
      expect(artifactVersions[0].customMetadata).toMatchObject(
        expectMeta({step: 'first'}),
      );
      expect(artifactVersions[1].version).toBe(1);
      expect(artifactVersions[1].customMetadata).toMatchObject(
        expectMeta({step: 'second'}),
      );

      const v0Meta = await service.getArtifactVersion({
        appName,
        userId,
        filename,
        version: 0,
      });
      expect(v0Meta?.version).toBe(0);
      expect(v0Meta?.customMetadata).toMatchObject(expectMeta({step: 'first'}));

      const latestMeta = await service.getArtifactVersion({
        appName,
        userId,
        filename,
      });
      expect(latestMeta?.version).toBe(1);

      const loadedFromSession = await service.loadArtifact({
        appName,
        userId,
        sessionId,
        filename,
      });
      expect(loadedFromSession?.text).toBe('{"theme":"dark"}');

      await service.deleteArtifact({appName, userId, filename});
      expect(
        await service.loadArtifact({appName, userId, filename}),
      ).toBeUndefined();
      expect(await service.listVersions({appName, userId, filename})).toEqual(
        [],
      );
    });
  });
}
