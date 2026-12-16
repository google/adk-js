/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getArtifactUri,
  InputValidationError,
  type BaseArtifactService,
  type CompositeSessionKey,
} from '@google/adk';
import type {Part} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {MAX_ARTIFACT_REFERENCE_DEPTH} from '../../src/artifacts/artifact_util.js';

/** Capability flags controlling backend-specific shared test assertions. */
export interface ArtifactServiceTestOptions {
  /** Whether backend storage coerces custom metadata values to strings. */
  stringifiesCustomMetadata?: boolean;
  /** How `loadArtifact` and `getArtifactVersion` handle negative or non-integer versions. */
  invalidVersionBehavior?: 'undefined' | 'reject';
}

interface ExpectRejectedSavePreservesCatalogParams {
  service: BaseArtifactService;
  scope: {appName: string; userId: string; sessionId: string};
  filename: string;
  existing: boolean;
  invalidArtifact: Part;
  match: string;
}

async function expectRejectedSavePreservesCatalog({
  service,
  scope,
  filename,
  existing,
  invalidArtifact,
  match,
}: ExpectRejectedSavePreservesCatalogParams): Promise<void> {
  const previous: Part = {text: 'previous'};
  if (existing) {
    expect(
      await service.saveArtifact({
        ...scope,
        filename,
        artifact: previous,
      }),
    ).toBe(0);
  }

  const failure = service.saveArtifact({
    ...scope,
    filename,
    artifact: invalidArtifact,
  });
  await expect(failure).rejects.toBeInstanceOf(InputValidationError);
  await expect(failure).rejects.toThrow(match);

  expect(await service.listArtifactKeys(scope)).toEqual(
    existing ? [filename] : [],
  );
  expect(await service.listVersions({...scope, filename})).toEqual(
    existing ? [0] : [],
  );
  expect(await service.loadArtifact({...scope, filename})).toEqual(
    existing ? previous : undefined,
  );

  const replacement: Part = {text: 'replacement'};
  expect(
    await service.saveArtifact({
      ...scope,
      filename,
      artifact: replacement,
    }),
  ).toBe(existing ? 1 : 0);
  expect(await service.loadArtifact({...scope, filename})).toEqual(replacement);
}

/**
 * Runs the shared artifact service tests.
 *
 * @param createService A function that returns a promise that resolves to the artifact service.
 * @param cleanup A function that returns a promise that cleans up the artifact service.
 * @param options Optional capability flags for backend-specific assertions.
 */
export function runArtifactServiceTests(
  createService: () => Promise<BaseArtifactService>,
  cleanup: () => Promise<void>,
  options: ArtifactServiceTestOptions = {},
) {
  const {
    stringifiesCustomMetadata = false,
    invalidVersionBehavior = 'undefined',
  } = options;
  let service: BaseArtifactService;
  const appName = 'test-app';
  const userId = 'test-user';
  const sessionId = 'test-session';
  const scope = {appName, userId, sessionId};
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
          artifact: {},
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

    it('ignores a stray artifact:// fileData sibling (in-scope and out-of-scope) when text or inlineData is present', async () => {
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'other.txt',
        artifact: {text: 'other target'},
      });
      const inScopeUri = getArtifactUri({
        appName,
        userId,
        sessionId,
        filename: 'other.txt',
        version: 0,
      });
      const outOfScopeUri = getArtifactUri({
        appName: 'other-app',
        userId: 'other-user',
        sessionId: 'other-session',
        filename: 'secret.txt',
        version: 0,
      });

      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'text-in-scope.txt',
        artifact: {
          text: 'hello',
          fileData: {fileUri: inScopeUri, mimeType: 'application/pdf'},
        },
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'text-out-of-scope.txt',
        artifact: {
          text: 'hello',
          fileData: {fileUri: outOfScopeUri, mimeType: 'application/pdf'},
        },
      });

      expect(
        await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'text-in-scope.txt',
        }),
      ).toEqual({text: 'hello'});
      expect(
        await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'text-out-of-scope.txt',
        }),
      ).toEqual({text: 'hello'});

      const data =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNiAAAABgDNjd8qAAAAAElFTkSuQmCC';
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'inline-in-scope.png',
        artifact: {
          inlineData: {data, mimeType: 'image/png'},
          fileData: {fileUri: inScopeUri},
        },
      });
      await service.saveArtifact({
        appName,
        userId,
        sessionId,
        filename: 'inline-out-of-scope.png',
        artifact: {
          inlineData: {data, mimeType: 'image/png'},
          fileData: {fileUri: outOfScopeUri},
        },
      });

      expect(
        await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'inline-in-scope.png',
        }),
      ).toEqual({inlineData: {data, mimeType: 'image/png'}});
      expect(
        await service.loadArtifact({
          appName,
          userId,
          sessionId,
          filename: 'inline-out-of-scope.png',
        }),
      ).toEqual({inlineData: {data, mimeType: 'image/png'}});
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

  describe('negative and non-integer versions', () => {
    it('handles negative and non-integer versions on loadArtifact and getArtifactVersion', async () => {
      await service.saveArtifact({
        ...scope,
        filename: 'report.txt',
        artifact: {text: 'v0'},
      });
      await service.saveArtifact({
        ...scope,
        filename: 'report.txt',
        artifact: {text: 'v1'},
      });

      for (const badVersion of [-1, 1.5]) {
        const loadPromise = service.loadArtifact({
          ...scope,
          filename: 'report.txt',
          version: badVersion,
        });
        const versionPromise = service.getArtifactVersion({
          ...scope,
          filename: 'report.txt',
          version: badVersion,
        });

        if (invalidVersionBehavior === 'reject') {
          await expect(loadPromise).rejects.toBeInstanceOf(
            InputValidationError,
          );
          await expect(versionPromise).rejects.toBeInstanceOf(
            InputValidationError,
          );
        } else {
          expect(await loadPromise).toBeUndefined();
          expect(await versionPromise).toBeUndefined();
        }
      }
    });
  });

  describe('empty inlineData payloads', () => {
    it.each(['empty.bin', 'user:empty.bin'])(
      'round-trips explicitly empty non-tombstone inlineData for %s',
      async (filename) => {
        const emptyPdf: Part = {
          inlineData: {data: '', mimeType: 'application/pdf'},
        };
        await service.saveArtifact({
          ...scope,
          filename,
          artifact: emptyPdf,
        });

        expect(await service.loadArtifact({...scope, filename})).toEqual(
          emptyPdf,
        );
      },
    );
  });
}

/**
 * Runs shared artifact reference resolution, rewind tombstone, empty text, and
 * strict payload validation tests for backends that enforce them.
 *
 * @param createService A function that resolves to the artifact service.
 * @param cleanup A function that cleans up the artifact service after each test.
 */
export function runArtifactReferenceAndValidationTests(
  createService: () => Promise<BaseArtifactService>,
  cleanup: () => Promise<void>,
) {
  describe('artifact reference and validation contract', () => {
    let service: BaseArtifactService;
    const appName = 'test-app';
    const userId = 'test-user';
    const sessionId = 'test-session';
    const scope = {appName, userId, sessionId};

    beforeEach(async () => {
      service = await createService();
    });

    afterEach(async () => {
      await cleanup();
    });

    describe('empty text and rewind tombstones', () => {
      it.each(['empty.txt', 'user:empty.txt'])(
        'round-trips empty text artifact for %s',
        async (filename) => {
          await service.saveArtifact({
            ...scope,
            filename,
            artifact: {text: ''},
          });

          expect(await service.loadArtifact({...scope, filename})).toEqual({
            text: '',
          });
          expect(
            await service.loadArtifact({...scope, filename, version: 0}),
          ).toEqual({text: ''});
        },
      );

      it('returns undefined for rewind tombstones while preserving earlier versions', async () => {
        const initial: Part = {
          inlineData: {
            data: Buffer.from('v0').toString('base64'),
            mimeType: 'application/pdf',
          },
        };
        await service.saveArtifact({
          ...scope,
          filename: 'doc.pdf',
          artifact: initial,
        });
        await service.saveArtifact({
          ...scope,
          filename: 'doc.pdf',
          artifact: {
            inlineData: {mimeType: 'application/octet-stream', data: ''},
          },
        });

        expect(
          await service.loadArtifact({...scope, filename: 'doc.pdf'}),
        ).toBeUndefined();
        expect(
          await service.loadArtifact({
            ...scope,
            filename: 'doc.pdf',
            version: 1,
          }),
        ).toBeUndefined();
        expect(
          await service.loadArtifact({
            ...scope,
            filename: 'doc.pdf',
            version: 0,
          }),
        ).toEqual(initial);
      });
    });

    describe('rejected saves preserve catalog', () => {
      it.each<
        [
          filename: string,
          existing: boolean,
          invalidArtifact: Part,
          match: string,
        ]
      >([
        [
          'report.txt',
          false,
          {},
          'Artifact must have either inlineData or text',
        ],
        [
          'report.txt',
          true,
          {},
          'Artifact must have either inlineData or text',
        ],
        [
          'report.txt',
          false,
          {inlineData: {mimeType: 'image/png'}},
          'Artifact inlineData must contain data',
        ],
        [
          'report.txt',
          false,
          {fileData: {}},
          'Artifact fileData must have a fileUri',
        ],
      ])(
        'preserves catalog when %s (existing=%s) rejects invalid payload (%j)',
        async (filename, existing, invalidArtifact, match) => {
          await expectRejectedSavePreservesCatalog({
            service,
            scope,
            filename,
            existing,
            invalidArtifact,
            match,
          });
        },
      );
    });

    describe('artifact:// reference resolution', () => {
      it.each<
        [
          filename: string,
          existing: boolean,
          invalidArtifact: Part,
          match: string,
        ]
      >([
        [
          'report.txt',
          false,
          {fileData: {fileUri: 'artifact://invalid', mimeType: 'text/plain'}},
          'Invalid artifact reference URI',
        ],
        [
          'user:report.txt',
          false,
          {
            fileData: {
              fileUri: `artifact://apps/other-app/users/${userId}/artifacts/target/versions/0`,
              mimeType: 'text/plain',
            },
          },
          'same app and user scope',
        ],
        [
          'report.txt',
          true,
          {
            fileData: {
              fileUri: `artifact://apps/${appName}/users/other-user/artifacts/target/versions/0`,
              mimeType: 'text/plain',
            },
          },
          'same app and user scope',
        ],
        [
          'report.txt',
          true,
          {
            fileData: {
              fileUri: `artifact://apps/${appName}/users/${userId}/sessions/other-session/artifacts/target/versions/0`,
              mimeType: 'text/plain',
            },
          },
          'same session scope',
        ],
      ])(
        'preserves catalog when %s (existing=%s) rejects invalid artifact:// reference (%j)',
        async (filename, existing, invalidArtifact, match) => {
          await expectRejectedSavePreservesCatalog({
            service,
            scope,
            filename,
            existing,
            invalidArtifact,
            match,
          });
        },
      );

      it('resolves same-session, nested-filename, and user-scoped references', async () => {
        await service.saveArtifact({
          ...scope,
          filename: 'folder/file456',
          artifact: {text: 'nested-target'},
        });
        await service.saveArtifact({
          appName,
          userId,
          filename: 'user:profile.txt',
          artifact: {text: 'user-target'},
        });

        await service.saveArtifact({
          ...scope,
          filename: 'nested-ref',
          artifact: {
            fileData: {
              fileUri: getArtifactUri({
                ...scope,
                filename: 'folder/file456',
                version: 0,
              }),
              mimeType: 'text/plain',
            },
          },
        });
        await service.saveArtifact({
          appName,
          userId,
          sessionId: 'other-session',
          filename: 'user-ref',
          artifact: {
            fileData: {
              fileUri: getArtifactUri({
                appName,
                userId,
                filename: 'user:profile.txt',
                version: 0,
              }),
              mimeType: 'text/plain',
            },
          },
        });

        expect(
          await service.loadArtifact({...scope, filename: 'nested-ref'}),
        ).toEqual({text: 'nested-target'});
        expect(
          await service.loadArtifact({
            appName,
            userId,
            sessionId: 'other-session',
            filename: 'user-ref',
          }),
        ).toEqual({text: 'user-target'});
      });

      it('rejects a user-namespaced reference pointing to another session on load', async () => {
        await service.saveArtifact({
          appName,
          userId,
          sessionId: 'sess0',
          filename: 'secret.txt',
          artifact: {text: 'private'},
        });
        await service.saveArtifact({
          appName,
          userId,
          sessionId: 'sess0',
          filename: 'user:sharedRef',
          artifact: {
            fileData: {
              fileUri: getArtifactUri({
                appName,
                userId,
                sessionId: 'sess0',
                filename: 'secret.txt',
                version: 0,
              }),
            },
          },
        });

        const loadFailure = service.loadArtifact({
          appName,
          userId,
          sessionId: 'sess1',
          filename: 'user:sharedRef',
        });
        await expect(loadFailure).rejects.toBeInstanceOf(InputValidationError);
        await expect(loadFailure).rejects.toThrow('same session scope');
      });

      it('rejects self-referential references and chains exceeding MAX_ARTIFACT_REFERENCE_DEPTH', async () => {
        await service.saveArtifact({
          ...scope,
          filename: 'loop',
          artifact: {
            fileData: {
              fileUri: getArtifactUri({
                ...scope,
                filename: 'loop',
                version: 0,
              }),
            },
          },
        });
        const loopFailure = service.loadArtifact({...scope, filename: 'loop'});
        await expect(loopFailure).rejects.toBeInstanceOf(InputValidationError);
        await expect(loopFailure).rejects.toThrow('maximum recursion depth');

        await service.saveArtifact({
          ...scope,
          filename: 'link0',
          artifact: {text: 'target'},
        });
        const chainLength = MAX_ARTIFACT_REFERENCE_DEPTH + 1;
        for (let i = 1; i <= chainLength; i++) {
          await service.saveArtifact({
            ...scope,
            filename: `link${i}`,
            artifact: {
              fileData: {
                fileUri: getArtifactUri({
                  ...scope,
                  filename: `link${i - 1}`,
                  version: 0,
                }),
              },
            },
          });
        }

        expect(
          await service.loadArtifact({
            ...scope,
            filename: `link${MAX_ARTIFACT_REFERENCE_DEPTH}`,
          }),
        ).toEqual({text: 'target'});

        const deepFailure = service.loadArtifact({
          ...scope,
          filename: `link${chainLength}`,
        });
        await expect(deepFailure).rejects.toBeInstanceOf(InputValidationError);
        await expect(deepFailure).rejects.toThrow('maximum recursion depth');
      });
    });
  });
}
