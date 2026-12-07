/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {redactUriPassword} from '../utils/redact_uri.js';
import {BaseArtifactService} from './base_artifact_service.js';
import {FileArtifactService} from './file_artifact_service.js';
import {GcsArtifactService} from './gcs_artifact_service.js';
import {
  InMemoryArtifactService,
  isInMemoryConnectionString,
} from './in_memory_artifact_service.js';

const GCS_URI_PREFIX = 'gs://';
const GCS_BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const MAX_GCS_BUCKET_LABEL_LENGTH = 63;

function assertSafeGcsBucketName(value: unknown, label: string): string {
  if (
    typeof value !== 'string' ||
    !GCS_BUCKET_NAME_RE.test(value) ||
    value.includes('..') ||
    value.split('.').some((part) => part.length > MAX_GCS_BUCKET_LABEL_LENGTH)
  ) {
    throw new InputValidationError(
      `Invalid ${label}: must be a valid Google Cloud Storage bucket name.`,
    );
  }
  return value;
}

/**
 * Instantiates a {@link BaseArtifactService} from a storage URI (`memory://`,
 * `gs://<bucket>`, or `file://<path>`).
 *
 * For `gs://` URIs, only a bucket name (with at most one trailing `/`) is
 * accepted; paths, query strings, and fragments are rejected with
 * {@link InputValidationError}.
 *
 * @throws {InputValidationError} If a `gs://` URI carries an invalid bucket name.
 * @throws {Error} If the URI scheme is unsupported.
 */
export function getArtifactServiceFromUri(uri: string): BaseArtifactService {
  if (isInMemoryConnectionString(uri)) {
    return new InMemoryArtifactService();
  }

  if (uri.startsWith(GCS_URI_PREFIX)) {
    const rawBucket = uri.slice(GCS_URI_PREFIX.length);
    const bucket = assertSafeGcsBucketName(
      rawBucket.endsWith('/') ? rawBucket.slice(0, -1) : rawBucket,
      'GCS bucket name',
    );

    return new GcsArtifactService(bucket);
  }

  if (uri.startsWith('file://')) {
    const rootDir = uri.split('://')[1];

    return new FileArtifactService(rootDir);
  }

  throw new Error(
    `Unsupported artifact service URI: ${redactUriPassword(uri)}`,
  );
}
