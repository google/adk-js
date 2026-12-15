/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Bucket, Storage} from '@google-cloud/storage';
import {
  FileArtifactService,
  GcsArtifactService,
  InMemoryArtifactService,
  InputValidationError,
  getArtifactServiceFromUri,
} from '@google/adk';
import {logger} from '@google/adk/utils/logger.js';
import {describe, expect, it, vi} from 'vitest';

describe('getArtifactServiceFromUri', () => {
  it('returns InMemoryArtifactService for memory uri', () => {
    const service = getArtifactServiceFromUri('memory://');
    expect(service).toBeInstanceOf(InMemoryArtifactService);
  });

  it('returns GcsArtifactService for gs uri', () => {
    const service = getArtifactServiceFromUri('gs://my-bucket');
    expect(service).toBeInstanceOf(GcsArtifactService);
    // The GCS client is an optional peer loaded on first use, so the bucket
    // handle does not exist until then; the parsed name is what the registry
    // is responsible for and it is all that can be asserted synchronously.
    expect((service as unknown as {bucketName: string}).bucketName).toBe(
      'my-bucket',
    );
  });

  it('returns GcsArtifactService for dotted and underscored gs bucket names', () => {
    const service = getArtifactServiceFromUri('gs://my.bucket_1-test');
    expect(service).toBeInstanceOf(GcsArtifactService);
  });

  it.each([
    {uri: 'gs://my-bucket/', warns: false},
    {uri: 'gs://my-bucket/path', warns: true},
    {uri: 'gs://my-bucket/path/', warns: true},
    {uri: 'gs://my-bucket/nested/prefix', warns: true},
  ])(
    'extracts the bucket name from $uri and warns when a path suffix is ignored',
    async ({uri, warns}) => {
      const fakeBucket = new Bucket(new Storage(), 'my-bucket');
      Object.defineProperty(fakeBucket, 'getFiles', {
        value: async () => [[]],
      });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const bucketSpy = vi
        .spyOn(Storage.prototype, 'bucket')
        .mockReturnValue(fakeBucket);
      try {
        const service = getArtifactServiceFromUri(uri);
        expect(service).toBeInstanceOf(GcsArtifactService);
        expect(warnSpy).toHaveBeenCalledTimes(warns ? 1 : 0);
        await service.listVersions({
          appName: 'app',
          userId: 'user',
          sessionId: 'session',
          filename: 'file.txt',
        });
        expect(bucketSpy).toHaveBeenCalledWith('my-bucket');
      } finally {
        bucketSpy.mockRestore();
        warnSpy.mockRestore();
      }
    },
  );

  it.each([
    'gs://',
    'gs:///',
    'gs://ab',
    'gs://ab/',
    'gs://My-Bucket',
    'gs://my-bucket://evil',
    'gs://my..bucket',
    'gs://-bad',
    'gs://bad-',
    `gs://${'a'.repeat(64)}`,
    `gs://ok.${'b'.repeat(64)}.com`,
  ])('rejects invalid gs bucket uri %s with InputValidationError', (uri) => {
    expect(() => getArtifactServiceFromUri(uri)).toThrow(InputValidationError);
    expect(() => getArtifactServiceFromUri(uri)).toThrow(
      'Invalid GCS bucket name: must be a valid Google Cloud Storage bucket name.',
    );
  });

  it.each([
    'gs://my-bucket?q=1',
    'gs://my-bucket#frag',
    'gs://my-bucket/path?q=1',
    'gs://my-bucket/path#frag',
    'gs://my-bucket/..',
    'gs://my-bucket/a/../b',
    'gs://my-bucket/path\\evil',
    'gs://my-bucket/path\n',
  ])(
    'rejects gs uri %s with query, fragment, traversal, backslash, or control chars',
    (uri) => {
      expect(() => getArtifactServiceFromUri(uri)).toThrow(
        InputValidationError,
      );
    },
  );

  it('returns FileArtifactService for file uri', () => {
    const service = getArtifactServiceFromUri('file:///tmp/artifacts');
    expect(service).toBeInstanceOf(FileArtifactService);
  });

  it('throws error for unsupported uri', () => {
    expect(() => getArtifactServiceFromUri('unsupported://uri')).toThrow(
      'Unsupported artifact service URI: unsupported://uri',
    );
  });
});
