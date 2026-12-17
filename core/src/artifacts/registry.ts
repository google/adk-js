/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {logger} from '../utils/logger.js';
import {redactUriPassword} from '../utils/redact_uri.js';
import {
  assertSafeGcsBucketName,
  hasControlChar,
} from '../utils/resource_name_validation.js';
import {BaseArtifactService} from './base_artifact_service.js';
import {FileArtifactService} from './file_artifact_service.js';
import {GcsArtifactService} from './gcs_artifact_service.js';
import {
  InMemoryArtifactService,
  isInMemoryConnectionString,
} from './in_memory_artifact_service.js';

const GCS_URI_PREFIX = 'gs://';

/**
 * Instantiates a {@link BaseArtifactService} from a storage URI (`memory://`,
 * `gs://<bucket>[/<path>]`, or `file://<path>`).
 *
 * For `gs://` URIs, only the bucket name is used (any `<path>` suffix is
 * ignored with a warning because {@link GcsArtifactService} stores artifacts at
 * the bucket root), and query strings, fragments, backslashes, control
 * characters, and `..` path segments are rejected with
 * {@link InputValidationError}.
 *
 * @throws {InputValidationError} If a `gs://` URI carries an invalid bucket name
 *     or disallowed URI components.
 * @throws {Error} If the URI scheme is unsupported.
 */
export function getArtifactServiceFromUri(uri: string): BaseArtifactService {
  if (isInMemoryConnectionString(uri)) {
    return new InMemoryArtifactService();
  }

  if (uri.startsWith(GCS_URI_PREFIX)) {
    const rest = uri.slice(GCS_URI_PREFIX.length);
    if (
      hasControlChar(rest) ||
      rest.includes('?') ||
      rest.includes('#') ||
      rest.includes('\\')
    ) {
      throw new InputValidationError(
        'Invalid GCS URI: must not contain control characters, query strings, fragments, or backslashes.',
      );
    }
    const slashIndex = rest.indexOf('/');
    const rawBucket = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    const objectPath = slashIndex === -1 ? '' : rest.slice(slashIndex + 1);
    if (objectPath.split('/').includes('..')) {
      throw new InputValidationError(
        "Invalid GCS URI: path must not contain '..' segments.",
      );
    }
    const bucket = assertSafeGcsBucketName(rawBucket, 'GCS bucket name');
    if (objectPath.length > 0) {
      logger.warn(
        `Ignoring path '${objectPath}' in GCS artifact service URI; GcsArtifactService stores artifacts at the bucket root.`,
      );
    }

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
