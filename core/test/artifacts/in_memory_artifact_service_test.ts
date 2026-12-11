/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getArtifactUri,
  InMemoryArtifactService,
  InputValidationError,
} from '@google/adk';
import type {Part} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  runArtifactReferenceAndValidationTests,
  runArtifactServiceTests,
} from './artifact_service_test_utils.js';

describe('InMemoryArtifactService', () => {
  runArtifactServiceTests(
    async () => new InMemoryArtifactService(),
    async () => {},
  );

  runArtifactReferenceAndValidationTests(
    async () => new InMemoryArtifactService(),
    async () => {},
  );

  it('keeps artifacts with ambiguous path components isolated', async () => {
    const service = new InMemoryArtifactService();

    await service.saveArtifact({
      appName: 'app',
      userId: 'user',
      sessionId: 'session',
      filename: 'nested/report.txt',
      artifact: {text: 'artifact-a'},
    });
    await service.saveArtifact({
      appName: 'app',
      userId: 'user',
      sessionId: 'session/nested',
      filename: 'report.txt',
      artifact: {text: 'artifact-b'},
    });

    const artifactA = await service.loadArtifact({
      appName: 'app',
      userId: 'user',
      sessionId: 'session',
      filename: 'nested/report.txt',
    });
    const artifactB = await service.loadArtifact({
      appName: 'app',
      userId: 'user',
      sessionId: 'session/nested',
      filename: 'report.txt',
    });

    expect(artifactA?.text).toBe('artifact-a');
    expect(artifactB?.text).toBe('artifact-b');
  });

  it('keeps artifacts with ambiguous app and user components isolated', async () => {
    const service = new InMemoryArtifactService();

    await service.saveArtifact({
      appName: 'app',
      userId: 'nested/user',
      sessionId: 'session',
      filename: 'report.txt',
      artifact: {text: 'artifact-a'},
    });
    await service.saveArtifact({
      appName: 'app/nested',
      userId: 'user',
      sessionId: 'session',
      filename: 'report.txt',
      artifact: {text: 'artifact-b'},
    });

    const artifactA = await service.loadArtifact({
      appName: 'app',
      userId: 'nested/user',
      sessionId: 'session',
      filename: 'report.txt',
    });
    const artifactB = await service.loadArtifact({
      appName: 'app/nested',
      userId: 'user',
      sessionId: 'session',
      filename: 'report.txt',
    });

    expect(artifactA?.text).toBe('artifact-a');
    expect(artifactB?.text).toBe('artifact-b');
  });

  describe('canonicalUri', () => {
    const key = {appName: 'app0', userId: 'user0', sessionId: '123'};

    async function saveVersions(
      service: InMemoryArtifactService,
      filename: string,
      count: number,
    ): Promise<void> {
      for (let i = 0; i < count; i++) {
        await service.saveArtifact({
          ...key,
          filename,
          artifact: {text: `v${i}`},
        });
      }
    }

    it('builds a session-scoped memory:// URI for each version', async () => {
      const service = new InMemoryArtifactService();
      await saveVersions(service, 'filename', 4);

      const versions = await service.listArtifactVersions({
        ...key,
        filename: 'filename',
      });

      expect(versions.map((v) => v.canonicalUri)).toEqual([
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/0',
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/1',
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/2',
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/3',
      ]);
    });

    it('omits the session segment for user-scoped artifacts', async () => {
      const service = new InMemoryArtifactService();
      await saveVersions(service, 'user:document.pdf', 4);

      const versions = await service.listArtifactVersions({
        ...key,
        filename: 'user:document.pdf',
      });

      expect(versions.map((v) => v.canonicalUri)).toEqual([
        'memory://apps/app0/users/user0/artifacts/user:document.pdf/versions/0',
        'memory://apps/app0/users/user0/artifacts/user:document.pdf/versions/1',
        'memory://apps/app0/users/user0/artifacts/user:document.pdf/versions/2',
        'memory://apps/app0/users/user0/artifacts/user:document.pdf/versions/3',
      ]);
    });

    it('returns the canonical URI from getArtifactVersion', async () => {
      const service = new InMemoryArtifactService();
      await saveVersions(service, 'filename', 3);

      const second = await service.getArtifactVersion({
        ...key,
        filename: 'filename',
        version: 1,
      });
      const latest = await service.getArtifactVersion({
        ...key,
        filename: 'filename',
      });

      expect(second?.canonicalUri).toBe(
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/1',
      );
      expect(latest?.canonicalUri).toBe(
        'memory://apps/app0/users/user0/sessions/123/artifacts/filename/versions/2',
      );
    });

    it('interpolates path segments verbatim', async () => {
      const service = new InMemoryArtifactService();
      await saveVersions(service, 'nested/report.txt', 1);

      const version = await service.getArtifactVersion({
        ...key,
        filename: 'nested/report.txt',
      });

      expect(version?.canonicalUri).toBe(
        'memory://apps/app0/users/user0/sessions/123/artifacts/nested/report.txt/versions/0',
      );
    });

    it('sets a canonical URI for fileData artifacts', async () => {
      const service = new InMemoryArtifactService();
      await service.saveArtifact({
        ...key,
        filename: 'report.pdf',
        artifact: {
          fileData: {
            fileUri: 'gs://bucket/report.pdf',
            mimeType: 'application/pdf',
          },
        },
      });

      const version = await service.getArtifactVersion({
        ...key,
        filename: 'report.pdf',
      });

      expect(version?.canonicalUri).toBe(
        'memory://apps/app0/users/user0/sessions/123/artifacts/report.pdf/versions/0',
      );
      expect(version?.mimeType).toBe('application/pdf');
    });
  });

  it('does not leak a session named user into other sessions', async () => {
    const service = new InMemoryArtifactService();

    await service.saveArtifact({
      appName: 'app',
      userId: 'user',
      sessionId: 'user',
      filename: 'foo.txt',
      artifact: {text: 'session-scoped'},
    });

    const keys = await service.listArtifactKeys({
      appName: 'app',
      userId: 'user',
      sessionId: 'other',
    });

    expect(keys).toEqual([]);
  });

  it('rejects with InputValidationError when sessionId is omitted or empty for session-scoped artifacts', async () => {
    const service = new InMemoryArtifactService();

    for (const badSessionId of [undefined, ''] as const) {
      const baseRequest = {
        appName: 'app',
        userId: 'user',
        sessionId: badSessionId,
        filename: 'report.txt',
      };

      await expect(
        service.saveArtifact({...baseRequest, artifact: {text: 'payload'}}),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(service.loadArtifact(baseRequest)).rejects.toBeInstanceOf(
        InputValidationError,
      );
      await expect(service.deleteArtifact(baseRequest)).rejects.toBeInstanceOf(
        InputValidationError,
      );
      await expect(service.listVersions(baseRequest)).rejects.toBeInstanceOf(
        InputValidationError,
      );
      await expect(
        service.listArtifactVersions(baseRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.getArtifactVersion(baseRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
    }
  });

  it('rejects with InputValidationError when sessionId is empty in listArtifactKeys', async () => {
    const service = new InMemoryArtifactService();

    await expect(
      service.listArtifactKeys({
        appName: 'app',
        userId: 'user',
        sessionId: '',
      }),
    ).rejects.toBeInstanceOf(InputValidationError);
  });

  describe('version metadata (createTime and mimeType)', () => {
    const key = {appName: 'app0', userId: 'user0', sessionId: '123'};

    it('records createTime and mimeType across inlineData, text, external fileData, and artifact:// references', async () => {
      const fixedTimeMs = Date.UTC(2025, 0, 1, 12, 0, 0);
      vi.useFakeTimers();
      try {
        vi.setSystemTime(fixedTimeMs);
        const service = new InMemoryArtifactService();
        const payloads: Part[] = [
          {
            inlineData: {
              data: Buffer.from('v0').toString('base64'),
              mimeType: 'application/pdf',
            },
          },
          {text: 'hello'},
          {
            fileData: {
              fileUri: 'gs://bucket/doc.pdf',
              mimeType: 'application/pdf',
            },
          },
          {
            fileData: {
              fileUri: getArtifactUri({
                ...key,
                filename: 'filename',
                version: 0,
              }),
              mimeType: 'text/plain',
            },
          },
        ];

        for (const artifact of payloads) {
          await service.saveArtifact({
            ...key,
            filename: 'filename',
            artifact,
          });
        }

        const versions = await service.listArtifactVersions({
          ...key,
          filename: 'filename',
        });
        expect(
          versions.map(({createTime, mimeType}) => ({createTime, mimeType})),
        ).toEqual([
          {createTime: fixedTimeMs, mimeType: 'application/pdf'},
          {createTime: fixedTimeMs, mimeType: 'text/plain'},
          {createTime: fixedTimeMs, mimeType: 'application/pdf'},
          {createTime: fixedTimeMs, mimeType: undefined},
        ]);

        const latest = await service.getArtifactVersion({
          ...key,
          filename: 'filename',
        });
        expect(latest?.createTime).toBe(fixedTimeMs);
        expect(latest?.mimeType).toBeUndefined();

        const external = await service.getArtifactVersion({
          ...key,
          filename: 'filename',
          version: 2,
        });
        expect(external?.createTime).toBe(fixedTimeMs);
        expect(external?.mimeType).toBe('application/pdf');
      } finally {
        vi.useRealTimers();
      }
    });

    it('isolates stored parts and customMetadata from caller mutations', async () => {
      const service = new InMemoryArtifactService();
      const part: Part = {
        inlineData: {
          data: Buffer.from('original').toString('base64'),
          mimeType: 'image/png',
        },
      };
      const nestedMetadata = {count: 1};
      const metadata: Record<string, unknown> = {
        source: 'upload',
        nested: nestedMetadata,
      };

      await service.saveArtifact({
        ...key,
        filename: 'img.png',
        artifact: part,
        customMetadata: metadata,
      });

      part.inlineData = undefined;
      metadata['source'] = 'tampered';
      nestedMetadata.count = 999;

      const loaded = await service.loadArtifact({
        ...key,
        filename: 'img.png',
      });
      expect(loaded?.inlineData?.data).toBe(
        Buffer.from('original').toString('base64'),
      );

      if (loaded) {
        loaded.inlineData = undefined;
      }
      const reloaded = await service.loadArtifact({
        ...key,
        filename: 'img.png',
      });
      expect(reloaded?.inlineData?.data).toBe(
        Buffer.from('original').toString('base64'),
      );

      const versionInfo = await service.getArtifactVersion({
        ...key,
        filename: 'img.png',
      });
      expect(versionInfo?.customMetadata).toEqual({
        source: 'upload',
        nested: {count: 1},
      });
      if (versionInfo?.customMetadata) {
        versionInfo.customMetadata['source'] = 'mutated-after-read';
      }
      const listed = await service.listArtifactVersions({
        ...key,
        filename: 'img.png',
      });
      expect(listed[0].customMetadata).toEqual({
        source: 'upload',
        nested: {count: 1},
      });
      if (listed[0].customMetadata) {
        listed[0].customMetadata['source'] = 'mutated-after-list';
      }
      const reread = await service.getArtifactVersion({
        ...key,
        filename: 'img.png',
      });
      expect(reread?.customMetadata).toEqual({
        source: 'upload',
        nested: {count: 1},
      });
    });
  });

  describe('structuredClone validation', () => {
    const scope = {appName: 'app0', userId: 'user0', sessionId: '123'};

    it('rejects non-structured-cloneable customMetadata and artifact values with InputValidationError', async () => {
      const service = new InMemoryArtifactService();
      const badMetadataFailure = service.saveArtifact({
        ...scope,
        filename: 'bad-meta.txt',
        artifact: {text: 'x'},
        customMetadata: {cb: () => 1},
      });
      await expect(badMetadataFailure).rejects.toBeInstanceOf(
        InputValidationError,
      );
      await expect(badMetadataFailure).rejects.toThrow(
        'customMetadata must be structured-cloneable.',
      );

      const badArtifactFailure = service.saveArtifact({
        ...scope,
        filename: 'bad-part.txt',
        artifact: {text: 'x', partMetadata: {cb: () => 1}},
      });
      await expect(badArtifactFailure).rejects.toBeInstanceOf(
        InputValidationError,
      );
      await expect(badArtifactFailure).rejects.toThrow(
        'artifact must be structured-cloneable.',
      );

      expect(await service.listArtifactKeys(scope)).toEqual([]);
    });
  });
});
