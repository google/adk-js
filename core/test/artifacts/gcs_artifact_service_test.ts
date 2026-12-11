/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {GcsArtifactService, InputValidationError} from '@google/adk';
import type {Part} from '@google/genai';
import {beforeEach, describe, expect, it, vi} from 'vitest';
import {runArtifactServiceTests} from './artifact_service_test_utils.js';

const {StorageMock, storageMock} = vi.hoisted(() => {
  class FakeGcsFile {
    constructor(
      public name: string,
      private bucket: FakeGcsBucket,
    ) {}

    async save(
      data: string | Buffer,
      options?: {
        contentType?: string;
        metadata?: {contentType?: string; metadata?: Record<string, unknown>};
      },
    ): Promise<void> {
      const metadata = options?.metadata?.metadata ?? {};
      for (const [key, value] of Object.entries(metadata)) {
        if (typeof value !== 'string') {
          throw new TypeError(
            `GCS custom metadata values must be strings; got ${typeof value} for key "${key}"`,
          );
        }
      }
      this.bucket.files.set(this.name, {
        data: Buffer.isBuffer(data) ? data : Buffer.from(data),
        metadata,
        contentType: options?.metadata?.contentType ?? options?.contentType,
      });
    }

    async download(): Promise<[Buffer]> {
      const file = this.bucket.files.get(this.name);
      if (!file) {
        throw new Error(`File not found: ${this.name}`);
      }
      return [file.data];
    }

    async getMetadata(): Promise<
      [{contentType?: string; metadata?: Record<string, unknown>}]
    > {
      const file = this.bucket.files.get(this.name);
      if (!file) {
        throw new Error(`File not found: ${this.name}`);
      }
      return [{contentType: file.contentType, metadata: file.metadata}];
    }

    async delete(): Promise<void> {
      // Real GCS answers a delete of a missing object with a 404, which the
      // storage client surfaces as a rejection.
      if (!this.bucket.files.delete(this.name)) {
        throw new Error(`File not found: ${this.name}`);
      }
    }

    publicUrl(): string {
      return `https://storage.googleapis.com/${this.bucket.name}/${this.name}`;
    }
  }

  class FakeGcsBucket {
    files = new Map<
      string,
      {
        data: Buffer;
        metadata: Record<string, unknown>;
        contentType?: string;
      }
    >();

    constructor(public name: string) {}

    file(name: string): FakeGcsFile {
      return new FakeGcsFile(name, this);
    }

    async getFiles(options?: {prefix?: string}): Promise<[FakeGcsFile[]]> {
      let files = Array.from(this.files.keys()).map((name) => this.file(name));
      if (options?.prefix) {
        files = files.filter((f) => f.name.startsWith(options.prefix!));
      }
      return [files];
    }
  }

  class FakeStorage {
    buckets = new Map<string, FakeGcsBucket>();

    bucket(name: string): FakeGcsBucket {
      if (!this.buckets.has(name)) {
        this.buckets.set(name, new FakeGcsBucket(name));
      }
      return this.buckets.get(name)!;
    }
  }

  const storageMock = new FakeStorage();
  const StorageMock = vi.fn(function () {
    return storageMock;
  });
  return {StorageMock, storageMock};
});

vi.mock('@google-cloud/storage', () => {
  return {
    Storage: StorageMock,
  };
});

describe('GcsArtifactService', () => {
  const bucketName = 'test-bucket';

  runArtifactServiceTests(
    async () => {
      storageMock.buckets.clear();
      return new GcsArtifactService(bucketName);
    },
    async () => {
      storageMock.buckets.clear();
    },
    true,
  );

  describe('customMetadata GCS shape', () => {
    it('stores customMetadata nested under metadata.metadata, not flat', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'meta.txt',
        artifact: {text: 'hello'},
        customMetadata: {foo: 'bar'},
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/meta.txt/0');

      expect(entry).toBeDefined();
      expect(entry?.metadata).toMatchObject({foo: 'bar'});
    });

    it('does not mutate the caller customMetadata object or leak ADK keys across saves', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      const sharedMetadata = {env: 'prod'};

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'pointer.pdf',
        artifact: {fileData: {fileUri: 'gs://my-bucket/pointer.pdf'}},
        customMetadata: sharedMetadata,
      });

      expect(sharedMetadata).toEqual({env: 'prod'});

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'note.txt',
        artifact: {text: 'actual note content'},
        customMetadata: sharedMetadata,
      });

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'note.txt',
      });
      expect(loaded?.fileData).toBeUndefined();
      expect(loaded?.text).toBe('actual note content');
    });

    it('stringifies non-string customMetadata values, matching adk-python', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      const version = await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'counted.txt',
        artifact: {text: 'hello'},
        customMetadata: {count: 123, enabled: true, label: 'x'},
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/counted.txt/0');
      expect(entry?.metadata).toEqual({
        count: '123',
        enabled: 'true',
        label: 'x',
        adkIsText: 'true',
      });

      const versionMetadata = await service.getArtifactVersion({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'counted.txt',
        version,
      });
      expect(versionMetadata?.customMetadata).toMatchObject({
        count: '123',
        enabled: 'true',
        label: 'x',
      });
    });

    it('stringifies customMetadata on the fileData path', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'report.pdf',
        artifact: {
          fileData: {
            fileUri: 'gs://my-bucket/report.pdf',
            mimeType: 'application/pdf',
          },
        },
        customMetadata: {retries: 0},
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/report.pdf/0');
      expect(entry?.metadata['retries']).toBe('0');
      expect(entry?.metadata['adkFileUri']).toBe('gs://my-bucket/report.pdf');
      expect(entry?.metadata['adkFileMimeType']).toBe('application/pdf');
    });

    it('the fake bucket rejects non-string metadata values, as real GCS does', async () => {
      storageMock.buckets.clear();

      await expect(
        storageMock
          .bucket(bucketName)
          .file('x')
          .save('data', {metadata: {metadata: {n: 123}}}),
      ).rejects.toThrow(TypeError);
    });
  });

  describe('fileData GCS metadata', () => {
    it('stores fileData as a zero-byte blob with adkFileUri/adkFileMimeType metadata', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'report.pdf',
        artifact: {
          fileData: {
            fileUri: 'gs://my-bucket/report.pdf',
            mimeType: 'application/pdf',
          },
        },
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/report.pdf/0');

      expect(entry).toBeDefined();
      expect(entry?.data.length).toBe(0);
      expect(entry?.metadata['adkFileUri']).toBe('gs://my-bucket/report.pdf');
      expect(entry?.metadata['adkFileMimeType']).toBe('application/pdf');
    });

    it('falls back to blob contentType for mimeType when adkFileMimeType is absent', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      storageMock
        .bucket(bucketName)
        .files.set('test-app/test-user/test-session/no_mime.pdf/0', {
          data: Buffer.alloc(0),
          metadata: {adkFileUri: 'gs://my-bucket/no_mime.pdf'},
          contentType: 'application/pdf',
        });

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'no_mime.pdf',
        version: 0,
      });

      expect(loaded?.fileData?.fileUri).toBe('gs://my-bucket/no_mime.pdf');
      expect(loaded?.fileData?.mimeType).toBe('application/pdf');
    });
  });

  describe('adkIsText / adkDisplayName GCS metadata', () => {
    it('flags text artifacts with adkIsText so they round-trip as text', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'note.txt',
        artifact: {text: 'hello world'},
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/note.txt/0');
      expect(entry?.metadata['adkIsText']).toBe('true');

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'note.txt',
      });
      expect(loaded?.text).toBe('hello world');
    });

    it('saves and loads an empty-string text artifact', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      const version = await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'empty.txt',
        artifact: {text: ''},
      });
      expect(version).toBe(0);

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/empty.txt/0');
      expect(entry?.metadata['adkIsText']).toBe('true');

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'empty.txt',
      });
      expect(loaded?.text).toBe('');
    });

    it('rejects a text artifact with null text from decoded JSON', async () => {
      storageMock.buckets.clear();
      StorageMock.mockClear();
      const service = new GcsArtifactService(bucketName);
      const nullTextArtifact: Part = JSON.parse('{"text":null}');

      await expect(
        service.saveArtifact({
          appName: 'test-app',
          userId: 'test-user',
          sessionId: 'test-session',
          filename: 'null.txt',
          artifact: nullTextArtifact,
        }),
      ).rejects.toThrow(
        'Artifact must have either inlineData or text content.',
      );

      expect(StorageMock).not.toHaveBeenCalled();
    });

    it('loads a pre-existing text artifact saved before adkIsText existed', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      storageMock
        .bucket(bucketName)
        .files.set('test-app/test-user/test-session/old-note.txt/0', {
          data: Buffer.from('legacy text content'),
          metadata: {},
          contentType: 'text/plain',
        });

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'old-note.txt',
        version: 0,
      });

      expect(loaded?.text).toBe('legacy text content');
    });

    it('disambiguates an inlineData artifact with mimeType text/plain from a text artifact via displayName', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      const data = Buffer.from('not a Part.text artifact').toString('base64');

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'plain.txt',
        artifact: {
          inlineData: {data, mimeType: 'text/plain', displayName: 'plain.txt'},
        },
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/plain.txt/0');
      expect(entry?.metadata['adkIsText']).toBeUndefined();

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'plain.txt',
      });
      expect(loaded?.text).toBeUndefined();
      expect(loaded?.inlineData?.data).toBe(data);
      expect(loaded?.inlineData?.mimeType).toBe('text/plain');
      expect(loaded?.inlineData?.displayName).toBe('plain.txt');
    });

    it('preserves an inlineData artifact with mimeType text/plain and no displayName as text', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      const data = Buffer.from('ambiguous content').toString('base64');

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'ambiguous.txt',
        artifact: {inlineData: {data, mimeType: 'text/plain'}},
      });

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'ambiguous.txt',
      });

      expect(loaded?.text).toBe('ambiguous content');
    });

    it('preserves inlineData.displayName across a save/load round trip', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      const data = Buffer.from('some bytes').toString('base64');

      await service.saveArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'photo.png',
        artifact: {
          inlineData: {data, mimeType: 'image/png', displayName: 'photo.png'},
        },
      });

      const entry = storageMock
        .bucket(bucketName)
        .files.get('test-app/test-user/test-session/photo.png/0');
      expect(entry?.metadata['adkDisplayName']).toBe('photo.png');

      const loaded = await service.loadArtifact({
        appName: 'test-app',
        userId: 'test-user',
        sessionId: 'test-session',
        filename: 'photo.png',
      });
      expect(loaded?.inlineData?.data).toBe(data);
      expect(loaded?.inlineData?.mimeType).toBe('image/png');
      expect(loaded?.inlineData?.displayName).toBe('photo.png');
    });
  });

  describe('deleteArtifact against a missing object', () => {
    const sessionKey = {
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'test-session',
    };

    it('does not issue a delete for an artifact that was never saved', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      await service.saveArtifact({
        ...sessionKey,
        filename: 'keep.txt',
        artifact: {text: 'keep me'},
      });

      await expect(
        service.deleteArtifact({...sessionKey, filename: 'ghost.txt'}),
      ).resolves.toBeUndefined();

      expect([...storageMock.bucket(bucketName).files.keys()]).toEqual([
        'test-app/test-user/test-session/keep.txt/0',
      ]);
    });

    it('surfaces the GCS failure when a listed version is already gone', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);
      const bucket = storageMock.bucket(bucketName);
      vi.spyOn(bucket, 'getFiles').mockResolvedValue([
        [bucket.file('test-app/test-user/test-session/vanished.txt/0')],
      ]);

      await expect(
        service.deleteArtifact({...sessionKey, filename: 'vanished.txt'}),
      ).rejects.toThrow(
        'File not found: test-app/test-user/test-session/vanished.txt/0',
      );
    });
  });

  describe('nested artifacts', () => {
    const sessionKey = {
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'test-session',
    };

    it('does not count a nested artifact versions as the parent versions', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        ...sessionKey,
        filename: 'doc',
        artifact: {text: 'parent v0'},
      });
      for (let i = 0; i < 3; i++) {
        await service.saveArtifact({
          ...sessionKey,
          filename: 'doc/nested',
          artifact: {text: `nested v${i}`},
        });
      }

      expect(
        await service.listVersions({...sessionKey, filename: 'doc'}),
      ).toEqual([0]);

      const loaded = await service.loadArtifact({
        ...sessionKey,
        filename: 'doc',
      });
      expect(loaded?.text).toBe('parent v0');

      const nextVersion = await service.saveArtifact({
        ...sessionKey,
        filename: 'doc',
        artifact: {text: 'parent v1'},
      });
      expect(nextVersion).toBe(1);

      expect(
        await service.listVersions({...sessionKey, filename: 'doc/nested'}),
      ).toEqual([0, 1, 2]);
    });

    it('excludes a nested artifact from listArtifactVersions', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        ...sessionKey,
        filename: 'doc',
        artifact: {text: 'parent v0'},
      });
      await service.saveArtifact({
        ...sessionKey,
        filename: 'doc/nested',
        artifact: {text: 'nested v0'},
      });

      const versions = await service.listArtifactVersions({
        ...sessionKey,
        filename: 'doc',
      });

      expect(versions.map((v) => v.version)).toEqual([0]);
      expect(versions[0].canonicalUri).toMatch(/\/test-session\/doc\/0$/);
    });

    it('keeps a nested artifact when the parent is deleted', async () => {
      storageMock.buckets.clear();
      const service = new GcsArtifactService(bucketName);

      await service.saveArtifact({
        ...sessionKey,
        filename: 'doc',
        artifact: {text: 'parent v0'},
      });
      await service.saveArtifact({
        ...sessionKey,
        filename: 'doc/nested',
        artifact: {text: 'nested v0'},
      });

      await service.deleteArtifact({...sessionKey, filename: 'doc'});

      expect(
        await service.listVersions({...sessionKey, filename: 'doc'}),
      ).toEqual([]);

      const nested = await service.loadArtifact({
        ...sessionKey,
        filename: 'doc/nested',
      });
      expect(nested?.text).toBe('nested v0');
    });
  });

  describe('input validation', () => {
    const validRequest = {
      appName: 'test-app',
      userId: 'test-user',
      sessionId: 'test-session',
      filename: 'report.txt',
    };
    const invalidInputs = [
      '../',
      'user/..',
      '/etc/passwd',
      'a\x00b',
      '..',
      'user:../secret',
    ];
    let service: GcsArtifactService;

    beforeEach(() => {
      storageMock.buckets.clear();
      StorageMock.mockClear();
      service = new GcsArtifactService(bucketName);
    });

    const keyFieldCases: Array<
      [field: 'appName' | 'userId' | 'sessionId' | 'filename', value: string]
    > = (['appName', 'userId', 'sessionId', 'filename'] as const).flatMap(
      (field) =>
        invalidInputs.map((value): [typeof field, string] => [field, value]),
    );

    it.each(keyFieldCases)(
      'rejects invalid %s (%j) across artifact operations before contacting GCS',
      async (field, invalidValue) => {
        const request = {...validRequest, [field]: invalidValue};

        await expect(
          service.saveArtifact({...request, artifact: {text: 'payload'}}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(service.loadArtifact(request)).rejects.toBeInstanceOf(
          InputValidationError,
        );
        await expect(service.deleteArtifact(request)).rejects.toBeInstanceOf(
          InputValidationError,
        );
        await expect(service.listVersions(request)).rejects.toBeInstanceOf(
          InputValidationError,
        );
        await expect(
          service.listArtifactVersions(request),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          service.getArtifactVersion(request),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(StorageMock).not.toHaveBeenCalled();
      },
    );

    const listKeysFieldCases: Array<
      [field: 'appName' | 'userId' | 'sessionId', value: string]
    > = (['appName', 'userId', 'sessionId'] as const).flatMap((field) =>
      invalidInputs.map((value): [typeof field, string] => [field, value]),
    );

    it.each(listKeysFieldCases)(
      'rejects invalid %s (%j) in listArtifactKeys before contacting GCS',
      async (field, invalidValue) => {
        await expect(
          service.listArtifactKeys({
            appName: validRequest.appName,
            userId: validRequest.userId,
            sessionId: validRequest.sessionId,
            [field]: invalidValue,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(StorageMock).not.toHaveBeenCalled();
      },
    );

    it('rejects reserved sessionId user for non-user-prefixed files across session-scoped operations before contacting GCS', async () => {
      const reservedRequest = {...validRequest, sessionId: 'user'};
      const expectedError = new InputValidationError(
        "Invalid sessionId: 'user' is reserved for user-scoped artifacts.",
      );

      await expect(
        service.saveArtifact({...reservedRequest, artifact: {text: 'payload'}}),
      ).rejects.toThrow(expectedError);
      await expect(service.loadArtifact(reservedRequest)).rejects.toThrow(
        expectedError,
      );
      await expect(service.deleteArtifact(reservedRequest)).rejects.toThrow(
        expectedError,
      );
      await expect(service.listVersions(reservedRequest)).rejects.toThrow(
        expectedError,
      );
      await expect(
        service.listArtifactVersions(reservedRequest),
      ).rejects.toThrow(expectedError);
      await expect(service.getArtifactVersion(reservedRequest)).rejects.toThrow(
        expectedError,
      );

      expect(StorageMock).not.toHaveBeenCalled();
    });

    it('allows user-scoped artifacts and single-listing listArtifactKeys when sessionId is user', async () => {
      const userScopedRequest = {
        ...validRequest,
        sessionId: 'user',
        filename: 'user:pref.txt',
      };

      await expect(
        service.saveArtifact({
          ...userScopedRequest,
          artifact: {text: 'user-pref'},
        }),
      ).resolves.toBe(0);

      const bucket = storageMock.bucket(bucketName);
      const getFilesSpy = vi.spyOn(bucket, 'getFiles');

      try {
        expect((await service.loadArtifact(userScopedRequest))?.text).toBe(
          'user-pref',
        );
        expect(await service.listVersions(userScopedRequest)).toEqual([0]);
        expect(
          await service.listArtifactVersions(userScopedRequest),
        ).toHaveLength(1);
        expect(
          (await service.getArtifactVersion(userScopedRequest))?.version,
        ).toBe(0);
        getFilesSpy.mockClear();
        expect(
          await service.listArtifactKeys({
            appName: validRequest.appName,
            userId: validRequest.userId,
            sessionId: 'user',
          }),
        ).toEqual(['user:pref.txt']);
        expect(getFilesSpy).toHaveBeenCalledTimes(1);
        expect(getFilesSpy).toHaveBeenLastCalledWith({
          prefix: `${validRequest.appName}/${validRequest.userId}/user/`,
        });

        await service.deleteArtifact(userScopedRequest);
        expect(await service.loadArtifact(userScopedRequest)).toBeUndefined();
      } finally {
        getFilesSpy.mockRestore();
      }
    });

    it('accepts +, :, Unicode, spaces, and non-traversal leading dots in appName, userId, and sessionId', async () => {
      const request = {
        appName: 'app:v1+prod',
        userId: 'alice+work@example.com',
        sessionId: '.hidden session José',
        filename: 'notes.txt',
      };

      const version = await service.saveArtifact({
        ...request,
        artifact: {text: 'hello unicode'},
      });

      expect(version).toBe(0);
      expect((await service.loadArtifact(request))?.text).toBe('hello unicode');
      expect(
        await service.listArtifactKeys({
          appName: request.appName,
          userId: request.userId,
          sessionId: request.sessionId,
        }),
      ).toEqual(['notes.txt']);
      await service.deleteArtifact(request);
      expect(await service.loadArtifact(request)).toBeUndefined();
    });

    it.each([-1, 1.5])(
      'rejects invalid version %s on loadArtifact and getArtifactVersion before contacting GCS',
      async (invalidVersion) => {
        await expect(
          service.loadArtifact({...validRequest, version: invalidVersion}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          service.getArtifactVersion({
            ...validRequest,
            version: invalidVersion,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(StorageMock).not.toHaveBeenCalled();
      },
    );

    it('allows valid user-scoped and nested artifact paths', async () => {
      const userFilename = 'user:prefs/theme.json';
      const nestedFilename = 'reports/2026/summary.txt';

      const userVersion = await service.saveArtifact({
        ...validRequest,
        filename: userFilename,
        artifact: {text: '{"theme":"dark"}'},
      });
      const nestedVersion = await service.saveArtifact({
        ...validRequest,
        filename: nestedFilename,
        artifact: {text: 'quarterly summary'},
      });

      expect(userVersion).toBe(0);
      expect(nestedVersion).toBe(0);
      expect(
        (
          await service.loadArtifact({
            ...validRequest,
            filename: userFilename,
          })
        )?.text,
      ).toBe('{"theme":"dark"}');
      expect(
        (
          await service.loadArtifact({
            ...validRequest,
            filename: nestedFilename,
          })
        )?.text,
      ).toBe('quarterly summary');
      expect(
        await service.listArtifactKeys({
          appName: validRequest.appName,
          userId: validRequest.userId,
          sessionId: validRequest.sessionId,
        }),
      ).toEqual([nestedFilename, userFilename]);
    });

    it('rejects omitted sessionId for session-scoped operations before contacting GCS', async () => {
      const omittedSessionRequest = {
        appName: validRequest.appName,
        userId: validRequest.userId,
        filename: validRequest.filename,
      };

      await expect(
        service.saveArtifact({
          ...omittedSessionRequest,
          artifact: {text: 'payload'},
        }),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.loadArtifact(omittedSessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.deleteArtifact(omittedSessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.listVersions(omittedSessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.listArtifactVersions(omittedSessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);
      await expect(
        service.getArtifactVersion(omittedSessionRequest),
      ).rejects.toBeInstanceOf(InputValidationError);

      expect(StorageMock).not.toHaveBeenCalled();
    });

    it('rejects empty sessionId in listArtifactKeys before contacting GCS', async () => {
      await expect(
        service.listArtifactKeys({
          appName: validRequest.appName,
          userId: validRequest.userId,
          sessionId: '',
        }),
      ).rejects.toBeInstanceOf(InputValidationError);

      expect(StorageMock).not.toHaveBeenCalled();
    });

    it('queries only the user prefix in listArtifactKeys when sessionId is omitted', async () => {
      await service.saveArtifact({
        ...validRequest,
        filename: 'session-only.txt',
        artifact: {text: 'session'},
      });
      await service.saveArtifact({
        appName: validRequest.appName,
        userId: validRequest.userId,
        filename: 'user:prefs.json',
        artifact: {text: '{}'},
      });

      const bucket = storageMock.bucket(bucketName);
      const getFilesSpy = vi.spyOn(bucket, 'getFiles');

      try {
        const keys = await service.listArtifactKeys({
          appName: validRequest.appName,
          userId: validRequest.userId,
        });

        expect(keys).toEqual(['user:prefs.json']);
        expect(getFilesSpy).toHaveBeenCalledTimes(1);
        expect(getFilesSpy).toHaveBeenCalledWith({
          prefix: `${validRequest.appName}/${validRequest.userId}/user/`,
        });
      } finally {
        getFilesSpy.mockRestore();
      }
    });
  });
});
