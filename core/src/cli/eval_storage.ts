/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {StorageOptions} from '@google-cloud/storage';
import * as fs from 'node:fs';

import {InputValidationError} from '../errors/input_validation_error.js';
import {
  type EvalSetResultsManager,
  type EvalSetsManager,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
} from './cli_eval.js';
import {createGcsEvalManagersFromUri} from './gcs_eval_managers.js';
import {parseLocalFileUri} from './utils/path_validation.js';

/** Environment variable that configures the default eval storage URI. */
export const ADK_EVAL_STORAGE_URI_ENV = 'ADK_EVAL_STORAGE_URI';

const SUPPORTED_EVAL_STORAGE_URIS = 'gs://<bucket name>, file://<path>';

/** The pair of eval managers returned by {@link createEvalManagers}. */
export interface EvalManagers {
  /** Manager for reading and writing eval sets. */
  readonly evalSetsManager: EvalSetsManager;
  /** Manager for reading and writing eval set results. */
  readonly evalSetResultsManager: EvalSetResultsManager;
}

/** Options for {@link getEvalSetsManager}. */
export interface GetEvalSetsManagerOptions {
  /** Optional explicit eval storage URI (`gs://` or `file://`). */
  readonly evalStorageUri?: string;
  /** Local agents directory used when no storage URI is configured. */
  readonly agentsDir: string;
  /** Optional `StorageOptions` forwarded to the GCS client for `gs://` URIs. */
  readonly storageOptions?: StorageOptions;
}

/** Options for {@link createEvalManagers}. */
export type CreateEvalManagersOptions = GetEvalSetsManagerOptions;

/**
 * Resolves the effective eval storage URI from an explicit argument or the
 * `ADK_EVAL_STORAGE_URI` environment variable.
 */
export function resolveEvalStorageUri(
  evalStorageUri?: string,
): string | undefined {
  return (
    evalStorageUri?.trim() ||
    process.env[ADK_EVAL_STORAGE_URI_ENV]?.trim() ||
    undefined
  );
}

function localEvalDirFromFileUrl(uri: string): string {
  const localDir = parseLocalFileUri(uri, 'eval storage URI');
  try {
    fs.mkdirSync(localDir, {recursive: true});
  } catch (err: unknown) {
    throw new InputValidationError('Failed to create eval storage directory.', {
      cause: err,
    });
  }
  return localDir;
}

/**
 * Returns {@link EvalManagers} for `evalStorageUri`, the
 * `ADK_EVAL_STORAGE_URI` environment variable, or the local `agentsDir`.
 *
 * @throws {InputValidationError} If the URI is malformed or uses an unsupported
 *     or non-local scheme.
 */
export async function createEvalManagers({
  evalStorageUri,
  agentsDir,
  storageOptions,
}: CreateEvalManagersOptions): Promise<EvalManagers> {
  const uri = resolveEvalStorageUri(evalStorageUri);
  if (uri === undefined) {
    return {
      evalSetsManager: new LocalEvalSetsManager(agentsDir),
      evalSetResultsManager: new LocalEvalSetResultsManager(agentsDir),
    };
  }

  let url: URL;
  try {
    url = new URL(uri);
  } catch (err: unknown) {
    throw new InputValidationError(
      `The eval storage URI is not a valid URI. Supported URIs: ${SUPPORTED_EVAL_STORAGE_URIS}.`,
      {cause: err},
    );
  }

  if (url.protocol === 'gs:') {
    return createGcsEvalManagersFromUri(uri, storageOptions);
  }

  if (url.protocol === 'file:') {
    const localDir = localEvalDirFromFileUrl(uri);
    return {
      evalSetsManager: new LocalEvalSetsManager(localDir),
      evalSetResultsManager: new LocalEvalSetResultsManager(localDir),
    };
  }

  throw new InputValidationError(
    `Unsupported eval storage URI scheme '${url.protocol}'. Supported URIs: ${SUPPORTED_EVAL_STORAGE_URIS}.`,
  );
}

/**
 * Returns an {@link EvalSetsManager} for `evalStorageUri`, the
 * `ADK_EVAL_STORAGE_URI` environment variable, or the local `agentsDir`.
 *
 * @throws {InputValidationError} If the URI is malformed or uses an unsupported
 *     or non-local scheme.
 */
export async function getEvalSetsManager(
  options: GetEvalSetsManagerOptions,
): Promise<EvalSetsManager> {
  const {evalSetsManager} = await createEvalManagers(options);
  return evalSetsManager;
}
