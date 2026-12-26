/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Bucket, File, StorageOptions} from '@google-cloud/storage';
import {
  createPartFromBase64,
  createPartFromText,
  type FileData,
  type Part,
} from '@google/genai';
import {isInputValidationError} from '../errors/input_validation_error.js';
import {logger} from '../utils/logger.js';
import {loadOptionalPeer} from '../utils/optional_peer.js';
import {
  assertSafeArtifactSegment,
  buildGcsArtifactKey,
} from '../utils/resource_name_validation.js';
import {
  isRewindTombstone,
  MAX_ARTIFACT_REFERENCE_DEPTH,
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

const MAX_SAVE_ATTEMPTS = 5;
const GCS_FILE_URI_METADATA_KEY = 'adkFileUri';
const GCS_FILE_MIME_TYPE_METADATA_KEY = 'adkFileMimeType';
const GCS_DISPLAY_NAME_METADATA_KEY = 'adkDisplayName';
const GCS_IS_TEXT_METADATA_KEY = 'adkIsText';
const LEGACY_GCS_FILE_URI_METADATA_KEY = 'file_uri';

/**
 * Blob metadata keys reserved for internal bookkeeping. Filtered out of caller
 * `customMetadata` on save and read.
 */
const INTERNAL_METADATA_KEYS: ReadonlySet<string> = new Set([
  GCS_DISPLAY_NAME_METADATA_KEY,
  GCS_IS_TEXT_METADATA_KEY,
  GCS_FILE_URI_METADATA_KEY,
  GCS_FILE_MIME_TYPE_METADATA_KEY,
  LEGACY_GCS_FILE_URI_METADATA_KEY,
]);

export class GcsArtifactService implements BaseArtifactService {
  private readonly bucketName: string;
  private readonly storageOptions?: StorageOptions;
  private bucketPromise?: Promise<Bucket>;

  constructor(bucket: string, options?: StorageOptions) {
    this.bucketName = bucket;
    this.storageOptions = options;
  }

  /**
   * Resolves the GCS bucket handle, loading the `@google-cloud/storage`
   * optional peer on first use.
   */
  private getBucket(): Promise<Bucket> {
    this.bucketPromise ??= loadOptionalPeer(
      {packageName: '@google-cloud/storage', feature: 'GcsArtifactService'},
      () => import('@google-cloud/storage'),
    ).then(({Storage}) =>
      new Storage(this.storageOptions).bucket(this.bucketName),
    );
    return this.bucketPromise;
  }

  async saveArtifact(request: SaveArtifactRequest): Promise<number> {
    const key = {
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
      filename: request.filename,
    };
    buildGcsArtifactKey(key);

    const validated = validateArtifactPayload({
      artifact: request.artifact,
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
    });

    const customMetadata = stringifyMetadataValues(request.customMetadata);
    let data: string | Buffer;
    let contentType: string | undefined;
    switch (validated.kind) {
      case 'inlineData': {
        if (validated.displayName) {
          customMetadata[GCS_DISPLAY_NAME_METADATA_KEY] = validated.displayName;
        }
        data = Buffer.from(validated.data, 'base64');
        contentType = validated.mimeType;
        break;
      }
      case 'text': {
        customMetadata[GCS_IS_TEXT_METADATA_KEY] = 'true';
        data = validated.text;
        contentType = 'text/plain';
        break;
      }
      case 'fileData': {
        // Store the URI, mimeType, and displayName as blob metadata; no content to upload.
        customMetadata[GCS_FILE_URI_METADATA_KEY] = validated.fileUri;
        if (validated.mimeType) {
          customMetadata[GCS_FILE_MIME_TYPE_METADATA_KEY] = validated.mimeType;
        }
        if (validated.displayName) {
          customMetadata[GCS_DISPLAY_NAME_METADATA_KEY] = validated.displayName;
        }
        data = '';
        contentType = validated.mimeType || undefined;
        break;
      }
      default: {
        const exhaustive: never = validated;
        throw new Error(
          `Unsupported artifact payload: ${JSON.stringify(exhaustive)}`,
        );
      }
    }

    const bucket = await this.getBucket();
    for (let attempt = 1; ; attempt++) {
      const versions = await this.listVersions(key);
      const version = versions.length > 0 ? Math.max(...versions) + 1 : 0;
      const file = bucket.file(buildGcsArtifactKey({...key, version}));
      try {
        // Another writer can claim this version between listing and uploading.
        await file.save(data, {
          contentType,
          metadata: {metadata: customMetadata},
          preconditionOpts: {ifGenerationMatch: 0},
        });
        return version;
      } catch (error) {
        if (attempt >= MAX_SAVE_ATTEMPTS || !isPreconditionFailed(error)) {
          throw error;
        }
      }
    }
  }

  async loadArtifact(request: LoadArtifactRequest): Promise<Part | undefined> {
    return this.loadArtifactWithDepth(request, MAX_ARTIFACT_REFERENCE_DEPTH);
  }

  private async loadArtifactWithDepth(
    request: LoadArtifactRequest,
    remainingDepth: number,
  ): Promise<Part | undefined> {
    const validatedKey = buildGcsArtifactKey({
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
      filename: request.filename,
      version: request.version,
    });

    try {
      let objectKey = validatedKey;
      if (request.version === undefined) {
        const versions = await this.listVersions(request);

        if (versions.length === 0) {
          return undefined;
        }

        objectKey = buildGcsArtifactKey({
          appName: request.appName,
          userId: request.userId,
          sessionId: request.sessionId,
          filename: request.filename,
          version: Math.max(...versions),
        });
      }

      const file = (await this.getBucket()).file(objectKey);
      const [metadata] = await file.getMetadata();
      const customMeta = metadata.metadata;
      const fileUri =
        getOptionalNonEmptyString(customMeta?.[GCS_FILE_URI_METADATA_KEY]) ??
        getOptionalNonEmptyString(
          customMeta?.[LEGACY_GCS_FILE_URI_METADATA_KEY],
        );
      const displayName = getOptionalNonEmptyString(
        customMeta?.[GCS_DISPLAY_NAME_METADATA_KEY],
      );

      if (fileUri) {
        if (fileUri.startsWith('artifact://')) {
          const parsedUri = resolveArtifactReference({
            fileUri,
            appName: request.appName,
            userId: request.userId,
            sessionId: request.sessionId,
            remainingDepth,
          });
          return await this.loadArtifactWithDepth(
            {
              appName: parsedUri.appName,
              userId: parsedUri.userId,
              sessionId: parsedUri.sessionId,
              filename: parsedUri.filename,
              version: parsedUri.version,
            },
            remainingDepth - 1,
          );
        }

        const mimeType =
          getOptionalNonEmptyString(
            customMeta?.[GCS_FILE_MIME_TYPE_METADATA_KEY],
          ) ?? getOptionalNonEmptyString(metadata.contentType);
        const fileData: FileData = {fileUri};
        if (mimeType !== undefined) {
          fileData.mimeType = mimeType;
        }
        if (displayName !== undefined) {
          fileData.displayName = displayName;
        }
        return {fileData};
      }

      const [rawDataBuffer] = await file.download();

      if (customMeta?.[GCS_IS_TEXT_METADATA_KEY] === 'true') {
        return createPartFromText(rawDataBuffer.toString('utf-8'));
      }

      const base64Data = rawDataBuffer.toString('base64');
      if (displayName) {
        return {
          inlineData: {
            data: base64Data,
            ...(metadata.contentType ? {mimeType: metadata.contentType} : {}),
            displayName,
          },
        };
      }

      if (metadata.contentType === 'text/plain') {
        return createPartFromText(rawDataBuffer.toString('utf-8'));
      }

      const artifact: Part = metadata.contentType
        ? createPartFromBase64(base64Data, metadata.contentType)
        : {inlineData: {data: base64Data}};
      if (isRewindTombstone(artifact)) {
        return undefined;
      }
      return artifact;
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.warn(
        `[GcsArtifactService] loadArtifact: Failed to load artifact ${request.filename}`,
        e,
      );
      return undefined;
    }
  }

  async listArtifactKeys(request: ListArtifactKeysRequest): Promise<string[]> {
    const appName = assertSafeArtifactSegment(request.appName, 'appName');
    const userId = assertSafeArtifactSegment(request.userId, 'userId');
    const usernamePrefix = `${appName}/${userId}/user/`;
    const sessionId =
      request.sessionId !== undefined
        ? assertSafeArtifactSegment(request.sessionId, 'sessionId')
        : undefined;

    if (sessionId === undefined || sessionId === 'user') {
      const bucket = await this.getBucket();
      const [userSessionFiles] = await bucket.getFiles({
        prefix: usernamePrefix,
      });
      return extractArtifactKeys(
        userSessionFiles,
        usernamePrefix,
        'user:',
      ).sort((a, b) => a.localeCompare(b));
    }

    const sessionPrefix = `${appName}/${userId}/${sessionId}/`;
    const bucket = await this.getBucket();
    const [[sessionFiles], [userSessionFiles]] = await Promise.all([
      bucket.getFiles({prefix: sessionPrefix}),
      bucket.getFiles({prefix: usernamePrefix}),
    ]);

    return [
      ...extractArtifactKeys(sessionFiles, sessionPrefix),
      ...extractArtifactKeys(userSessionFiles, usernamePrefix, 'user:'),
    ].sort((a, b) => a.localeCompare(b));
  }

  async deleteArtifact(request: DeleteArtifactRequest): Promise<void> {
    const versions = await this.listVersions(request);
    const bucket = await this.getBucket();

    await Promise.all(
      versions.map((version) => {
        const file = bucket.file(
          buildGcsArtifactKey({
            appName: request.appName,
            userId: request.userId,
            sessionId: request.sessionId,
            filename: request.filename,
            version,
          }),
        );

        return file.delete();
      }),
    );

    return;
  }

  async listVersions(request: ListVersionsRequest): Promise<number[]> {
    const prefix = buildGcsArtifactKey({
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
      filename: request.filename,
    });
    // We need to add a trailing slash to prefix to ensure we only get children
    const searchPrefix = prefix + '/';
    const bucket = await this.getBucket();
    const [files] = await bucket.getFiles({prefix: searchPrefix});
    const versions = [];
    for (const file of files) {
      // GCS is a flat namespace: 'doc/' also matches 'doc/nested/3', a version
      // of the distinct artifact 'doc/nested'. Only '{prefix}{digits}' is ours.
      const suffix = file.name.slice(searchPrefix.length);
      if (/^\d+$/.test(suffix)) {
        versions.push(Number(suffix));
      }
    }

    return versions.sort((a, b) => a - b);
  }

  async listArtifactVersions(
    request: ListVersionsRequest,
  ): Promise<ArtifactVersion[]> {
    const versions = await this.listVersions(request);
    const artifactVersions = await Promise.all(
      versions.map((version) =>
        this.getArtifactVersion({
          ...request,
          version,
        }),
      ),
    );

    return artifactVersions.filter(
      (artifactVersion): artifactVersion is ArtifactVersion =>
        artifactVersion !== undefined,
    );
  }

  async getArtifactVersion(
    request: LoadArtifactRequest,
  ): Promise<ArtifactVersion | undefined> {
    const validatedKey = buildGcsArtifactKey({
      appName: request.appName,
      userId: request.userId,
      sessionId: request.sessionId,
      filename: request.filename,
      version: request.version,
    });

    try {
      let version = request.version;
      let objectKey = validatedKey;
      if (version === undefined) {
        const versions = await this.listVersions(request);
        if (versions.length === 0) {
          return undefined;
        }
        version = Math.max(...versions);
        objectKey = buildGcsArtifactKey({
          appName: request.appName,
          userId: request.userId,
          sessionId: request.sessionId,
          filename: request.filename,
          version,
        });
      }

      const file = (await this.getBucket()).file(objectKey);

      const [metadata] = await file.getMetadata();

      const parsedCreateTime =
        typeof metadata.timeCreated === 'string'
          ? Date.parse(metadata.timeCreated)
          : Number.NaN;
      const createTime = Number.isFinite(parsedCreateTime)
        ? parsedCreateTime
        : undefined;
      const mimeType =
        getOptionalNonEmptyString(
          metadata.metadata?.[GCS_FILE_MIME_TYPE_METADATA_KEY],
        ) ?? getOptionalNonEmptyString(metadata.contentType);

      return {
        version,
        ...(mimeType !== undefined ? {mimeType} : {}),
        ...(createTime !== undefined ? {createTime} : {}),
        customMetadata: getUserMetadata(metadata.metadata),
        canonicalUri: file.publicUrl(),
      };
    } catch (e: unknown) {
      logger.warn(
        `[GcsArtifactService] getArtifactVersion: Failed to get artifact version for userId: ${request.userId} sessionId: ${request.sessionId} filename: ${request.filename} version: ${request.version}`,
        e,
      );
      return undefined;
    }
  }
}

function isPreconditionFailed(error: unknown): boolean {
  // The Storage client reports 412 as status when opening a resumable
  // upload and as code when committing the object.
  return (
    typeof error === 'object' &&
    error !== null &&
    (('status' in error && error.status === 412) ||
      ('code' in error && error.code === 412))
  );
}

function getOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function getUserMetadata(
  blobMetadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!blobMetadata) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(blobMetadata).filter(
      ([key]) => !INTERNAL_METADATA_KEYS.has(key),
    ),
  );
}

/**
 * Coerces every caller-supplied custom metadata value to a string while stripping
 * internal bookkeeping keys. GCS object custom metadata is a `map<string, string>`,
 * so a number or boolean is not a storable value.
 */
function stringifyMetadataValues(
  customMetadata: Record<string, unknown> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(customMetadata ?? {})
      .filter(([key]) => !INTERNAL_METADATA_KEYS.has(key))
      .map(([key, value]) => [key, String(value)]),
  );
}

function extractArtifactKeys(
  files: File[],
  fileNamePrefix: string,
  keyPrefix: string = '',
): string[] {
  const keys = new Set<string>();
  for (const file of files) {
    if (!file.name.startsWith(fileNamePrefix)) {
      continue;
    }

    const relative = file.name.substring(fileNamePrefix.length);
    const name = getFileNameFromPath(relative);

    keys.add(`${keyPrefix}${name}`);
  }

  return [...keys];
}

function getFileNameFromPath(filePath: string): string {
  const parts = filePath.split('/');
  if (parts.length < 2) {
    return filePath;
  }

  return parts.slice(0, -1).join('/');
}
