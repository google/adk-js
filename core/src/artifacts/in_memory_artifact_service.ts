/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Part} from '@google/genai';

import {InputValidationError} from '../errors/input_validation_error.js';
import {logger} from '../utils/logger.js';
import {
  MAX_ARTIFACT_REFERENCE_DEPTH,
  isArtifactRef,
  isRewindTombstone,
  resolveArtifactReference,
  validateArtifactPayload,
} from './artifact_util.js';
import {
  ArtifactVersion,
  BaseArtifactService,
  DeleteArtifactRequest,
  ListArtifactKeysRequest,
  ListVersionsRequest,
  LoadArtifactRequest,
  SaveArtifactRequest,
} from './base_artifact_service.js';

export function isInMemoryConnectionString(uri: string): boolean {
  return uri === 'memory://';
}

function cloneOrThrowValidationError<T>(value: T, fieldName: string): T {
  try {
    return structuredClone(value);
  } catch (e: unknown) {
    throw new InputValidationError(
      `${fieldName} must be structured-cloneable.`,
      {cause: e},
    );
  }
}

/**
 * An in-memory implementation of the ArtifactService.
 */
export class InMemoryArtifactService implements BaseArtifactService {
  private readonly artifacts = new Map<
    string,
    Array<{part: Part; metadata: ArtifactVersion}>
  >();

  async saveArtifact({
    appName,
    userId,
    sessionId,
    filename,
    artifact,
    customMetadata,
  }: SaveArtifactRequest): Promise<number> {
    const path = artifactPath(appName, userId, sessionId, filename);
    const validated = validateArtifactPayload({
      artifact,
      appName,
      userId,
      sessionId,
    });

    let mimeType: string | undefined;
    switch (validated.kind) {
      case 'inlineData':
        mimeType = validated.mimeType;
        break;
      case 'text':
        mimeType = 'text/plain';
        break;
      case 'fileData':
        if (!validated.isReference) {
          mimeType = validated.mimeType;
        }
        break;
      default: {
        const exhaustive: never = validated;
        throw new Error(
          `Unsupported artifact payload: ${JSON.stringify(exhaustive)}`,
        );
      }
    }

    let payloadToClone = artifact;
    if (validated.kind !== 'fileData' && artifact.fileData !== undefined) {
      const copy = {...artifact};
      delete copy.fileData;
      payloadToClone = copy;
    }
    const clonedArtifact = cloneOrThrowValidationError(
      payloadToClone,
      'artifact',
    );
    const clonedCustomMetadata =
      customMetadata !== undefined
        ? cloneOrThrowValidationError(customMetadata, 'customMetadata')
        : undefined;

    let entries = this.artifacts.get(path);
    if (!entries) {
      entries = [];
      this.artifacts.set(path, entries);
    }

    const version = entries.length;
    const metadata: ArtifactVersion = {
      version,
      canonicalUri: getCanonicalUri(
        appName,
        userId,
        sessionId,
        filename,
        version,
      ),
      createTime: Date.now(),
    };
    if (clonedCustomMetadata !== undefined) {
      metadata.customMetadata = clonedCustomMetadata;
    }
    if (mimeType !== undefined) {
      metadata.mimeType = mimeType;
    }

    entries.push({part: clonedArtifact, metadata});

    return version;
  }

  async loadArtifact({
    appName,
    userId,
    sessionId,
    filename,
    version,
  }: LoadArtifactRequest): Promise<Part | undefined> {
    return this.loadArtifactWithDepth({
      appName,
      userId,
      sessionId,
      filename,
      version,
      remainingDepth: MAX_ARTIFACT_REFERENCE_DEPTH,
    });
  }

  private async loadArtifactWithDepth({
    appName,
    userId,
    sessionId,
    filename,
    version,
    remainingDepth,
  }: LoadArtifactRequest & {remainingDepth: number}): Promise<
    Part | undefined
  > {
    const path = artifactPath(appName, userId, sessionId, filename);
    const versions = this.artifacts.get(path);

    if (!versions || versions.length === 0) {
      return undefined;
    }

    let targetVersion: number;
    if (version === undefined) {
      targetVersion = versions.length - 1;
    } else if (
      !Number.isInteger(version) ||
      version < 0 ||
      version >= versions.length
    ) {
      logger.warn(
        `[InMemoryArtifactService] loadArtifact: Artifact ${filename} version ${version} not found`,
      );
      return undefined;
    } else {
      targetVersion = version;
    }

    const artifactData = versions[targetVersion].part;
    if (isArtifactRef(artifactData)) {
      const parsedUri = resolveArtifactReference({
        fileUri: artifactData.fileData.fileUri,
        appName,
        userId,
        sessionId,
        remainingDepth,
      });
      return this.loadArtifactWithDepth({
        appName: parsedUri.appName,
        userId: parsedUri.userId,
        sessionId: parsedUri.sessionId,
        filename: parsedUri.filename,
        version: parsedUri.version,
        remainingDepth: remainingDepth - 1,
      });
    }

    if (isRewindTombstone(artifactData)) {
      return undefined;
    }

    return structuredClone(artifactData);
  }

  async listArtifactKeys({
    appName,
    userId,
    sessionId,
  }: ListArtifactKeysRequest): Promise<string[]> {
    if (sessionId === '') {
      throw new InputValidationError(
        'Invalid sessionId: sessionId must not be empty.',
      );
    }

    const sessionPrefix =
      sessionId !== undefined
        ? artifactPrefix('session', appName, userId, sessionId)
        : undefined;
    const userPrefix = artifactPrefix('user', appName, userId);
    const filenames: string[] = [];

    for (const path of this.artifacts.keys()) {
      if (sessionPrefix !== undefined && path.startsWith(sessionPrefix)) {
        filenames.push(decodeURIComponent(path.slice(sessionPrefix.length)));
      } else if (path.startsWith(userPrefix)) {
        filenames.push(decodeURIComponent(path.slice(userPrefix.length)));
      }
    }

    return filenames.sort();
  }

  async deleteArtifact({
    appName,
    userId,
    sessionId,
    filename,
  }: DeleteArtifactRequest): Promise<void> {
    const path = artifactPath(appName, userId, sessionId, filename);
    this.artifacts.delete(path);
  }

  async listVersions({
    appName,
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<number[]> {
    const path = artifactPath(appName, userId, sessionId, filename);
    const artifacts = this.artifacts.get(path);

    if (!artifacts) {
      return [];
    }

    return artifacts.map((_, index) => index);
  }

  async listArtifactVersions({
    appName,
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<ArtifactVersion[]> {
    const path = artifactPath(appName, userId, sessionId, filename);
    const artifacts = this.artifacts.get(path);

    if (!artifacts) {
      return [];
    }

    return artifacts.map((entry) => structuredClone(entry.metadata));
  }

  async getArtifactVersion({
    appName,
    userId,
    sessionId,
    filename,
    version,
  }: LoadArtifactRequest): Promise<ArtifactVersion | undefined> {
    const path = artifactPath(appName, userId, sessionId, filename);
    const versions = this.artifacts.get(path);

    if (!versions || versions.length === 0) {
      return undefined;
    }

    let targetVersion: number;
    if (version === undefined) {
      targetVersion = versions.length - 1;
    } else if (
      !Number.isInteger(version) ||
      version < 0 ||
      version >= versions.length
    ) {
      return undefined;
    } else {
      targetVersion = version;
    }

    return structuredClone(versions[targetVersion].metadata);
  }
}

/**
 * Constructs the storage key for the artifact.
 *
 * @param appName The app name.
 * @param userId The user ID.
 * @param sessionId The optional session ID.
 * @param filename The filename.
 * @return The encoded storage key for the artifact.
 */
function artifactPath(
  appName: string,
  userId: string,
  sessionId: string | undefined,
  filename: string,
): string {
  if (fileHasUserNamespace(filename)) {
    return `${artifactPrefix('user', appName, userId)}${encodeURIComponent(filename)}`;
  }

  if (!sessionId) {
    throw new InputValidationError(
      'Session ID must be provided for session-scoped artifacts.',
    );
  }

  return `${artifactPrefix('session', appName, userId, sessionId)}${encodeURIComponent(filename)}`;
}

function artifactPrefix(scope: string, ...parts: string[]): string {
  return `${[scope, ...parts].map(encodeURIComponent).join('/')}/`;
}

/**
 * Builds the canonical URI for an artifact version.
 *
 * Segments are interpolated raw, which matches the `memory://` URIs the other
 * ADK language implementations produce. The URI is metadata only; the storage
 * key from `artifactPath()` stays URL-encoded and remains the lookup key.
 *
 * @param appName The app name.
 * @param userId The user ID.
 * @param sessionId The optional session ID.
 * @param filename The filename.
 * @param version The zero-based version number.
 * @return The canonical URI for the artifact version.
 */
function getCanonicalUri(
  appName: string,
  userId: string,
  sessionId: string | undefined,
  filename: string,
  version: number,
): string {
  if (fileHasUserNamespace(filename)) {
    return `memory://apps/${appName}/users/${userId}/artifacts/${filename}/versions/${version}`;
  }

  if (!sessionId) {
    throw new InputValidationError(
      'Session ID must be provided for session-scoped artifacts.',
    );
  }

  return `memory://apps/${appName}/users/${userId}/sessions/${sessionId}/artifacts/${filename}/versions/${version}`;
}

/**
 * Checks if the filename has a user namespace prefix.
 *
 * @param filename The filename to check.
 * @return true if the filename has a user namespace (starts with "user:") false
 *     otherwise.
 */
function fileHasUserNamespace(filename: string): boolean {
  return filename.startsWith('user:');
}
