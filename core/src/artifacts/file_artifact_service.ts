/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {
  InputValidationError,
  isInputValidationError,
} from '../errors/input_validation_error.js';
import {isJsonObject} from '../utils/json_utils.js';
import {logger} from '../utils/logger.js';
import {SAFE_ARTIFACT_SEGMENT_RE} from '../utils/resource_name_validation.js';

import {
  isRewindTombstone,
  MAX_ARTIFACT_REFERENCE_DEPTH,
  resolveArtifactReference,
  validateArtifactPayload,
} from './artifact_util.js';
import type {
  ArtifactVersion,
  BaseArtifactService,
  DeleteArtifactRequest,
  ListArtifactKeysRequest,
  ListVersionsRequest,
  LoadArtifactRequest,
  SaveArtifactRequest,
} from './base_artifact_service.js';

const USER_NAMESPACE_PREFIX = 'user:';
const METADATA_FILENAME = 'metadata.json';
const VERSIONS_DIRNAME = 'versions';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9]\d*)$/;
const WINDOWS_INVALID_NAME_CHARS: ReadonlySet<string> = new Set([
  ...'<>:"|?*',
  ...Array.from({length: 31}, (_, i) => String.fromCharCode(i + 1)),
]);
const WINDOWS_RESERVED_DEVICE_NAMES: ReadonlySet<string> = new Set([
  'con',
  'prn',
  'aux',
  'nul',
  ...Array.from({length: 9}, (_, i) => `com${i + 1}`),
  ...Array.from({length: 9}, (_, i) => `lpt${i + 1}`),
]);

function isReservedMetadataFilename(name: string): boolean {
  return name.replace(/[ .]+$/, '').toLowerCase() === METADATA_FILENAME;
}

function hasReservedVersionsSegment(relativePath: string): boolean {
  return relativePath
    .split(path.sep)
    .some(
      (segment) =>
        segment.replace(/[ .]+$/, '').toLowerCase() === VERSIONS_DIRNAME,
    );
}

function stripUserNamespace(filename: string): string {
  return filename.startsWith(USER_NAMESPACE_PREFIX)
    ? filename.substring(USER_NAMESPACE_PREFIX.length)
    : filename;
}

/**
 * Rejects a value that `FileArtifactService` cannot store faithfully on
 * Windows. Such a value either fails deep inside `mkdir` with a bare `ENOENT`,
 * or is silently stored under another name: Win32 drops trailing dots and
 * spaces from each path component, so `notes.` and `notes` share one
 * directory. No-op on other platforms.
 *
 * @throws {InputValidationError} If `value` contains a character Windows does
 *     not allow in file names, or a path component that ends in a dot or space
 *     or is a reserved device name.
 */
export function checkStorableOnWindows(
  value: string,
  fieldName: string,
  platform: typeof process.platform = process.platform,
): void {
  if (platform !== 'win32') {
    return;
  }
  const invalid = [...new Set(value)]
    .filter((char) => WINDOWS_INVALID_NAME_CHARS.has(char))
    .sort();
  const prefix = `[FileArtifactService] ${fieldName} ${JSON.stringify(value)} cannot be stored on Windows:`;
  if (invalid.length > 0) {
    throw new InputValidationError(
      `${prefix} it contains ${JSON.stringify(invalid.join(''))}, which Windows does not allow in file names.`,
    );
  }
  for (const component of value.split(/[\\/]/)) {
    if (component === '' || component === '.') {
      continue;
    }
    if (component.endsWith('.') || component.endsWith(' ')) {
      throw new InputValidationError(
        `${prefix} the part ${JSON.stringify(component)} ends in a dot or space, which Windows drops, so it would be stored under another name.`,
      );
    }
    const device = component.split('.')[0].replace(/ +$/, '').toLowerCase();
    if (WINDOWS_RESERVED_DEVICE_NAMES.has(device)) {
      throw new InputValidationError(
        `${prefix} ${JSON.stringify(component)} is a reserved device name.`,
      );
    }
  }
}

function isErrorWithCode(e: unknown, ...codes: readonly string[]): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    typeof e.code === 'string' &&
    codes.includes(e.code)
  );
}

/**
 * Resolves `targetPath` through symlinks by walking upward to the nearest
 * existing ancestor via `fs.lstat`, resolving it with `fs.realpath`, and
 * joining any non-existent trailing segments lexically.
 *
 * @throws {InputValidationError} If `targetPath` hits a symlink loop or
 *     references a dangling symbolic link.
 */
async function resolveWithNearestExistingAncestor(
  targetPath: string,
  label: string,
): Promise<string> {
  let current = path.resolve(targetPath);
  const missingTail: string[] = [];

  while (true) {
    try {
      const stat = await fs.lstat(current);
      try {
        const resolved = await fs.realpath(current);
        return missingTail.length === 0
          ? resolved
          : path.join(resolved, ...missingTail);
      } catch (e: unknown) {
        if (stat.isSymbolicLink() && isErrorWithCode(e, 'ENOENT', 'ENOTDIR')) {
          throw new InputValidationError(
            `[FileArtifactService] ${label} must not reference a dangling symbolic link.`,
            {cause: e},
          );
        }
        throw e;
      }
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      if (isErrorWithCode(e, 'ELOOP')) {
        throw new InputValidationError(
          `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
          {cause: e},
        );
      }
      if (!isErrorWithCode(e, 'ENOENT', 'ENOTDIR')) {
        throw e;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        return missingTail.length === 0
          ? current
          : path.join(current, ...missingTail);
      }
      missingTail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isRelativeOutsideRoot(relative: string, allowEqual = false): boolean {
  if (!allowEqual && relative === '') {
    return true;
  }
  return (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

function isPathOutsideRoot(
  root: string,
  target: string,
  allowEqual = false,
): boolean {
  return isRelativeOutsideRoot(path.relative(root, target), allowEqual);
}

interface AssertRealPathInsideRootParams {
  targetPath: string;
  rootDir: string;
  label: string;
}

/**
 * Verifies that `targetPath` resolves strictly inside `rootDir` after
 * following symlinks (including dangling symlinks and uncreated descendants).
 *
 * This `realpath`-based containment check is not a kernel sandbox: it does not
 * prevent TOCTOU races, hardlinks, or bind mounts.
 *
 * @return The resolved `rootDir` path.
 * @throws {InputValidationError} If `targetPath` resolves to `rootDir` itself,
 *     escapes `rootDir`, references a dangling symlink, or triggers a symlink
 *     loop.
 */
async function assertRealPathInsideRoot({
  targetPath,
  rootDir,
  label,
}: AssertRealPathInsideRootParams): Promise<string> {
  const [realRoot, realTarget] = await Promise.all([
    resolveWithNearestExistingAncestor(rootDir, 'rootDir'),
    resolveWithNearestExistingAncestor(targetPath, label),
  ]);
  if (isPathOutsideRoot(realRoot, realTarget)) {
    throw new InputValidationError(
      `[FileArtifactService] ${label} escapes storage root.`,
    );
  }
  return realRoot;
}

async function assertNotSymlink({
  targetPath,
  label,
  message,
}: {
  targetPath: string;
  label: string;
  message?: string;
}): Promise<boolean> {
  try {
    const stat = await fs.lstat(targetPath);
    if (stat.isSymbolicLink()) {
      throw new InputValidationError(
        message ??
          `[FileArtifactService] ${label} must not be a symbolic link.`,
      );
    }
    return true;
  } catch (e: unknown) {
    if (isErrorWithCode(e, 'ENOENT', 'ENOTDIR')) {
      return false;
    }
    if (isErrorWithCode(e, 'ELOOP')) {
      throw new InputValidationError(
        `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
        {cause: e},
      );
    }
    throw e;
  }
}

/**
 * Verifies that `versionDir` and its parent `versions` directory are not
 * symbolic links and that `versionDir` resolves strictly inside `scopeRoot`.
 */
async function assertContainedVersionDir(
  versionDir: string,
  scopeRoot: string,
): Promise<void> {
  await assertRealPathInsideRoot({
    targetPath: versionDir,
    rootDir: scopeRoot,
    label: 'versionDir',
  });
  await assertNotSymlink({
    targetPath: path.dirname(versionDir),
    label: 'versionsDir',
  });
  await assertNotSymlink({
    targetPath: versionDir,
    label: 'versionDir',
  });
}

/**
 * Verifies that a version file (`contentPath` or `metadataPath`) is not a
 * symbolic link and resolves strictly inside `versionDir`.
 */
async function assertContainedVersionFile({
  targetPath,
  versionDir,
  label,
}: {
  targetPath: string;
  versionDir: string;
  label: string;
}): Promise<void> {
  await assertRealPathInsideRoot({
    targetPath,
    rootDir: versionDir,
    label,
  });
  await assertNotSymlink({targetPath, label});
}

async function assertNoSymlinksInChain({
  baseDir,
  segments,
  label,
}: {
  baseDir: string;
  segments: readonly string[];
  label: string;
}): Promise<void> {
  let current = baseDir;
  for (const segment of segments) {
    current = path.join(current, segment);
    const exists = await assertNotSymlink({
      targetPath: current,
      label,
      message: `[FileArtifactService] ${label} must not traverse a symbolic link.`,
    });
    if (!exists) {
      return;
    }
  }
}

interface AssertScopeRootInsideRootParams {
  scopeRoot: string;
  rootDir: string;
  structuralSegments: readonly string[];
  label: string;
}

/**
 * Verifies that a user or session artifact scope directory stays strictly
 * inside `rootDir` without traversing symlinks along the structural hierarchy.
 */
async function assertScopeRootInsideRoot({
  scopeRoot,
  rootDir,
  structuralSegments,
  label,
}: AssertScopeRootInsideRootParams): Promise<void> {
  const realRoot = await assertRealPathInsideRoot({
    targetPath: scopeRoot,
    rootDir,
    label,
  });
  await assertNoSymlinksInChain({
    baseDir: realRoot,
    segments: structuralSegments,
    label,
  });
}

async function resolveContainedArtifactLocation({
  rootDir,
  appName,
  userId,
  sessionId,
  filename,
}: {
  rootDir: string;
  appName: string;
  userId: string;
  sessionId: string | undefined;
  filename: string;
}): Promise<{artifactDir: string; relativePath: string; scopeRoot: string}> {
  const {artifactDir, relativePath, scopeRoot, structuralSegments} =
    resolveArtifactLocation({
      rootDir,
      appName,
      userId,
      sessionId,
      filename,
    });
  await assertScopeRootInsideRoot({
    scopeRoot,
    rootDir,
    structuralSegments,
    label: 'scopeRoot',
  });
  const realScopeRoot = await assertRealPathInsideRoot({
    targetPath: artifactDir,
    rootDir: scopeRoot,
    label: 'artifactDir',
  });
  const artifactSegments = relativePath
    .split(path.sep)
    .filter((segment) => segment.length > 0);
  await assertNoSymlinksInChain({
    baseDir: realScopeRoot,
    segments: artifactSegments,
    label: 'artifactDir',
  });
  return {artifactDir, relativePath, scopeRoot};
}

/**
 * Metadata for a file artifact version.
 */
interface FileArtifactVersion extends ArtifactVersion {
  fileName?: string;
  fileUri?: string;
  displayName?: string;
}

/**
 * Service for managing artifacts stored on the local filesystem.
 *
 * Stores filesystem-backed artifacts beneath a configurable root directory.
 *
 * Storage layout matches the cloud and in-memory services:
 * root/
 * └── apps/
 *     └── {appName}/
 *         └── users/
 *             └── {userId}/
 *                 ├── sessions/
 *                 │   └── {sessionId}/
 *                 │       └── artifacts/
 *                 │           └── {artifactPath}/  // derived from filename
 *                 │               └── versions/
 *                 │                   ├── .{version}.pending/  // in progress
 *                 │                   └── {version}/
 *                 │                       ├── {originalFilename}
 *                 │                       └── metadata.json
 *                 └── artifacts/
 *                     └── {artifactPath}/...
 *
 * Pre-existing unscoped `root/users/{userId}/...` trees cannot be attributed
 * to a single application when multiple apps share a root, so they are never
 * read from or deleted.
 *
 * Artifact paths are derived from the provided filenames: separators create
 * nested directories, and path traversal is rejected to keep the layout
 * portable across filesystems. `{artifactPath}` therefore mirrors the
 * sanitized, scope-relative path derived from each filename.
 *
 * Saves stage into `.{version}.pending` and publish with a single rename so
 * readers observe only complete versions.
 *
 * On Windows, saves reject names Windows cannot store faithfully (characters
 * such as `:` or `?`, components ending in a dot or space, and reserved device
 * names such as `NUL`).
 */
export class FileArtifactService implements BaseArtifactService {
  private readonly rootDir: string;

  constructor(rootDirOrUri: string) {
    try {
      const rootDir = rootDirOrUri.startsWith('file://')
        ? fileURLToPath(rootDirOrUri)
        : rootDirOrUri;
      this.rootDir = path.resolve(rootDir);
    } catch (e: unknown) {
      throw new Error(`Invalid root directory: ${rootDirOrUri}`, {cause: e});
    }
  }

  async saveArtifact({
    appName,
    userId,
    sessionId,
    filename,
    artifact,
    customMetadata,
  }: SaveArtifactRequest): Promise<number> {
    const {artifactDir, relativePath} = resolveArtifactLocation({
      rootDir: this.rootDir,
      appName,
      userId,
      sessionId,
      filename,
    });
    const validated = validateArtifactPayload({
      artifact,
      appName,
      userId,
      sessionId,
    });
    if (isReservedMetadataFilename(path.basename(artifactDir))) {
      throw new InputValidationError(
        'Artifact filename is reserved for version metadata.',
      );
    }
    if (hasReservedVersionsSegment(relativePath)) {
      throw new InputValidationError(
        "Artifact filename must not contain a reserved 'versions' path segment.",
      );
    }
    // Checked before the containment walk below: on Windows, lstat/realpath of
    // a device name such as `NUL` fails with a raw fs error (e.g. EISDIR).
    checkStorableOnWindows(appName, 'appName');
    checkStorableOnWindows(userId, 'userId');
    if (
      sessionId !== undefined &&
      !filename.startsWith(USER_NAMESPACE_PREFIX)
    ) {
      checkStorableOnWindows(sessionId, 'sessionId');
    }
    checkStorableOnWindows(stripUserNamespace(filename).trim(), 'filename');
    const {scopeRoot} = await resolveContainedArtifactLocation({
      rootDir: this.rootDir,
      appName,
      userId,
      sessionId,
      filename,
    });

    await fs.mkdir(artifactDir, {recursive: true});
    const {
      version: nextVersion,
      stagingDir,
      versionDir,
    } = await reserveVersionDir({artifactDir, scopeRoot});

    const storedFilename = path.basename(artifactDir);
    const contentPath = path.join(stagingDir, storedFilename);
    const metadataPath = path.join(stagingDir, METADATA_FILENAME);

    try {
      let mimeType: string | undefined;
      let fileUri: string | undefined;
      let displayName: string | undefined;

      switch (validated.kind) {
        case 'inlineData': {
          // GenAI SDK Part data is in Base64 format.
          await fs.writeFile(
            contentPath,
            Buffer.from(validated.data, 'base64'),
          );
          mimeType = validated.mimeType || 'application/octet-stream';
          displayName = validated.displayName || undefined;
          break;
        }
        case 'text': {
          await fs.writeFile(contentPath, Buffer.from(validated.text, 'utf-8'));
          break;
        }
        case 'fileData': {
          fileUri = validated.fileUri;
          mimeType = validated.isReference ? undefined : validated.mimeType;
          displayName = validated.displayName || undefined;
          break;
        }
        default: {
          const exhaustive: never = validated;
          throw new Error(
            `Unsupported artifact payload: ${JSON.stringify(exhaustive)}`,
          );
        }
      }

      const metadata: FileArtifactVersion = {
        fileName: filename,
        canonicalUri: buildCanonicalUri(artifactDir, nextVersion),
        version: nextVersion,
        createTime: Date.now(),
        customMetadata: customMetadata ? {...customMetadata} : {},
        ...(mimeType !== undefined ? {mimeType} : {}),
        ...(fileUri !== undefined ? {fileUri} : {}),
        ...(displayName !== undefined ? {displayName} : {}),
      };

      await writeMetadata(metadataPath, metadata);
      await fs.rename(stagingDir, versionDir);
    } catch (e: unknown) {
      await fs
        .rm(stagingDir, {recursive: true, force: true})
        .catch(() => undefined);
      throw e;
    }

    return nextVersion;
  }

  async loadArtifact(request: LoadArtifactRequest): Promise<Part | undefined> {
    return this.loadArtifactWithDepth(request, MAX_ARTIFACT_REFERENCE_DEPTH);
  }

  private async loadArtifactWithDepth(
    {appName, userId, sessionId, filename, version}: LoadArtifactRequest,
    remainingDepth: number,
  ): Promise<Part | undefined> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        appName,
        userId,
        sessionId,
        filename,
      });

      const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
      if (versions.length === 0) {
        return undefined;
      }

      let versionToLoad: number;
      if (version === undefined) {
        versionToLoad = versions[versions.length - 1];
      } else {
        if (!versions.includes(version)) {
          logger.warn(
            `[FileArtifactService] loadArtifact: Artifact ${filename} version ${version} not found`,
          );
          return undefined;
        }
        versionToLoad = version;
      }

      const versionDir = path.join(
        getVersionsDir(artifactDir),
        versionToLoad.toString(),
      );
      const metadata = await readVersionMetadata({
        artifactDir,
        scopeRoot,
        version: versionToLoad,
      });
      const displayName =
        typeof metadata?.displayName === 'string' &&
        metadata.displayName.length > 0
          ? metadata.displayName
          : undefined;

      if (metadata?.fileUri) {
        if (metadata.fileUri.startsWith('artifact://')) {
          const parsedUri = resolveArtifactReference({
            fileUri: metadata.fileUri,
            appName,
            userId,
            sessionId,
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

        return {
          fileData: {
            fileUri: metadata.fileUri,
            ...(metadata.mimeType !== undefined
              ? {mimeType: metadata.mimeType}
              : {}),
            ...(displayName !== undefined ? {displayName} : {}),
          },
        };
      }

      const contentPath = path.join(versionDir, path.basename(artifactDir));
      await assertContainedVersionFile({
        targetPath: contentPath,
        versionDir,
        label: 'contentPath',
      });

      if (metadata?.mimeType) {
        try {
          const data = await fs.readFile(contentPath);
          const part: Part = {
            inlineData: {
              mimeType: metadata.mimeType,
              data: data.toString('base64'),
              ...(displayName !== undefined ? {displayName} : {}),
            },
          };
          if (isRewindTombstone(part)) {
            return undefined;
          }
          return part;
        } catch {
          logger.warn(
            `[FileArtifactService] loadArtifact: Artifact ${filename} missing at ${contentPath}`,
          );
          return undefined;
        }
      }

      try {
        const bytes = await fs.readFile(contentPath);
        const text = new TextDecoder('utf-8', {
          fatal: true,
          ignoreBOM: true,
        }).decode(bytes);
        return {text};
      } catch {
        logger.warn(
          `[FileArtifactService] loadArtifact: Text artifact ${filename} missing or unreadable at ${contentPath}`,
        );
        return undefined;
      }
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.error(
        `[FileArtifactService] loadArtifact: Error loading artifact ${filename}`,
        e,
      );
      return undefined;
    }
  }

  async listArtifactKeys({
    appName,
    userId,
    sessionId,
  }: ListArtifactKeysRequest): Promise<string[]> {
    const filenames: Set<string> = new Set();
    const userRoot = getAppUserRoot({rootDir: this.rootDir, appName, userId});

    // Session artifacts
    if (sessionId !== undefined) {
      const sessionRoot = getSessionArtifactsDir(userRoot, sessionId);
      await assertScopeRootInsideRoot({
        scopeRoot: sessionRoot,
        rootDir: this.rootDir,
        structuralSegments: [
          'apps',
          appName,
          'users',
          userId,
          'sessions',
          sessionId,
          'artifacts',
        ],
        label: 'sessionRoot',
      });
      for (const key of await listScopeArtifactKeys(sessionRoot, '')) {
        filenames.add(key);
      }
    }

    // User artifacts
    const artifactsRoot = getUserArtifactsDir(userRoot);
    await assertScopeRootInsideRoot({
      scopeRoot: artifactsRoot,
      rootDir: this.rootDir,
      structuralSegments: ['apps', appName, 'users', userId, 'artifacts'],
      label: 'artifactsRoot',
    });
    for (const key of await listScopeArtifactKeys(
      artifactsRoot,
      USER_NAMESPACE_PREFIX,
    )) {
      filenames.add(key);
    }

    return Array.from(filenames).sort();
  }

  async deleteArtifact({
    appName,
    userId,
    sessionId,
    filename,
  }: DeleteArtifactRequest): Promise<void> {
    const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
      rootDir: this.rootDir,
      appName,
      userId,
      sessionId,
      filename,
    });
    const versionsDir = getVersionsDir(artifactDir);
    await assertRealPathInsideRoot({
      targetPath: versionsDir,
      rootDir: scopeRoot,
      label: 'versionsDir',
    });
    const exists = await assertNotSymlink({
      targetPath: versionsDir,
      label: 'versionsDir',
    });
    if (!exists) {
      return;
    }

    // Delete only this artifact's versions/ directory so nested artifacts
    // under the same parent directory (e.g. "doc/nested") stay intact.
    await fs.rm(versionsDir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
    await pruneEmptyDirs(artifactDir, scopeRoot);
  }

  async listVersions({
    appName,
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<number[]> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        appName,
        userId,
        sessionId,
        filename,
      });
      return await getArtifactVersionsFromDir(artifactDir, scopeRoot);
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.warn(
        `[FileArtifactService] listVersions: Failed to list versions for artifact ${filename}`,
        e,
      );
      return [];
    }
  }

  async listArtifactVersions({
    appName,
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<ArtifactVersion[]> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        appName,
        userId,
        sessionId,
        filename,
      });
      const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
      const artifactVersions = await Promise.all(
        versions.map(async (version) => {
          try {
            const metadata = await readVersionMetadata({
              artifactDir,
              scopeRoot,
              version,
            });
            return buildArtifactVersion({artifactDir, version, metadata});
          } catch (e: unknown) {
            if (isInputValidationError(e)) {
              throw e;
            }
            logger.warn(
              `[FileArtifactService] listArtifactVersions: Failed to read artifact version ${version} at ${artifactDir}`,
              e,
            );
            return undefined;
          }
        }),
      );
      return artifactVersions.filter(
        (artifactVersion): artifactVersion is ArtifactVersion =>
          artifactVersion !== undefined,
      );
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.warn(
        `[FileArtifactService] listArtifactVersions: Failed to list artifact versions for userId: ${userId} sessionId: ${sessionId} filename: ${filename}`,
        e,
      );
      return [];
    }
  }

  async getArtifactVersion({
    appName,
    userId,
    sessionId,
    filename,
    version,
  }: LoadArtifactRequest): Promise<ArtifactVersion | undefined> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        appName,
        userId,
        sessionId,
        filename,
      });

      const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
      if (versions.length === 0) {
        return undefined;
      }

      let versionToRead: number;
      if (version === undefined) {
        versionToRead = versions[versions.length - 1];
      } else {
        if (!versions.includes(version)) {
          return undefined;
        }
        versionToRead = version;
      }

      const metadata = await readVersionMetadata({
        artifactDir,
        scopeRoot,
        version: versionToRead,
      });
      return buildArtifactVersion({
        artifactDir,
        version: versionToRead,
        metadata,
      });
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.warn(
        `[FileArtifactService] getArtifactVersion: Failed to get artifact version for userId: ${userId} sessionId: ${sessionId} filename: ${filename} version: ${version}`,
        e,
      );
      return undefined;
    }
  }
}

/**
 * Validates that a segment (`appName`, `userId`, or `sessionId`) matches
 * `SAFE_ARTIFACT_SEGMENT_RE`.
 *
 * @throws {InputValidationError} If `value` is not a non-empty string matching
 *     `SAFE_ARTIFACT_SEGMENT_RE`.
 */
export function assertSafeSegment(value: string, label: string): void {
  if (
    typeof value !== 'string' ||
    !value ||
    !SAFE_ARTIFACT_SEGMENT_RE.test(value)
  ) {
    throw new InputValidationError(
      `[FileArtifactService] Invalid ${label}: value contains disallowed characters.`,
    );
  }
}

/**
 * Verifies that `resolvedPath` stays lexically inside `rootDir`.
 *
 * @throws {InputValidationError} If `resolvedPath` escapes `rootDir`.
 */
export function assertInsideRoot(
  resolvedPath: string,
  rootDir: string,
  label: string,
): void {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(resolvedPath);
  if (isPathOutsideRoot(root, resolved, true)) {
    throw new InputValidationError(
      `[FileArtifactService] ${label} escapes storage root. Resolved: ${resolved}, Root: ${root}`,
    );
  }
}

/**
 * Returns the app-scoped storage directory for a user's artifacts under
 * `rootDir`.
 */
export function getAppUserRoot({
  rootDir,
  appName,
  userId,
}: {
  rootDir: string;
  appName: string;
  userId: string;
}): string {
  assertSafeSegment(appName, 'appName');
  assertSafeSegment(userId, 'userId');
  const result = path.join(rootDir, 'apps', appName, 'users', userId);
  assertInsideRoot(result, rootDir, 'userRoot');
  return result;
}

function getUserArtifactsDir(userRoot: string): string {
  return path.join(userRoot, 'artifacts');
}

/**
 * Returns the storage directory for a session's artifacts under `baseRoot`.
 */
export function getSessionArtifactsDir(
  baseRoot: string,
  sessionId: string,
): string {
  assertSafeSegment(sessionId, 'sessionId');
  const result = path.join(baseRoot, 'sessions', sessionId, 'artifacts');
  assertInsideRoot(result, baseRoot, 'sessionArtifactsDir');
  return result;
}

function getVersionsDir(artifactDir: string): string {
  return path.join(artifactDir, VERSIONS_DIRNAME);
}

function resolveArtifactLocation({
  rootDir,
  appName,
  userId,
  sessionId,
  filename,
}: {
  rootDir: string;
  appName: string;
  userId: string;
  sessionId: string | undefined;
  filename: string;
}): {
  artifactDir: string;
  relativePath: string;
  scopeRoot: string;
  structuralSegments: readonly string[];
} {
  if (typeof filename !== 'string' || filename.includes('\0')) {
    throw new InputValidationError(
      '[FileArtifactService] Artifact filename must be a string without null bytes.',
    );
  }

  const userRoot = getAppUserRoot({rootDir, appName, userId});
  let scopeRoot: string;
  let structuralSegments: readonly string[];

  if (sessionId === undefined || filename.startsWith(USER_NAMESPACE_PREFIX)) {
    scopeRoot = getUserArtifactsDir(userRoot);
    structuralSegments = ['apps', appName, 'users', userId, 'artifacts'];
  } else {
    scopeRoot = getSessionArtifactsDir(userRoot, sessionId);
    structuralSegments = [
      'apps',
      appName,
      'users',
      userId,
      'sessions',
      sessionId,
      'artifacts',
    ];
  }

  const cleanFilename = stripUserNamespace(filename).trim();

  if (
    path.isAbsolute(cleanFilename) ||
    path.win32.isAbsolute(cleanFilename) ||
    WINDOWS_DRIVE_RE.test(cleanFilename)
  ) {
    throw new InputValidationError(
      `[FileArtifactService] Absolute artifact filename ${filename} is not permitted.`,
    );
  }

  if (cleanFilename.split(/[\\/]/).includes('..')) {
    throw new InputValidationError(
      `[FileArtifactService] Artifact filename ${filename} escapes storage directory.`,
    );
  }

  const normalizedFilename = cleanFilename.replace(/\\/g, '/');
  const resolvedDir = path.resolve(scopeRoot, normalizedFilename);
  const relative = path.relative(scopeRoot, resolvedDir);
  if (isRelativeOutsideRoot(relative, true)) {
    throw new InputValidationError(
      `[FileArtifactService] Artifact filename ${filename} escapes storage directory.`,
    );
  }
  const relativePath =
    relative === '' || relative === '.' ? 'artifact' : relative;
  const artifactDir =
    relative === '' || relative === '.'
      ? path.join(scopeRoot, 'artifact')
      : resolvedDir;

  return {artifactDir, relativePath, scopeRoot, structuralSegments};
}

/**
 * Gets the artifact versions from the artifact directory.
 *
 * @param artifactDir The artifact directory.
 * @param scopeRoot The user or session artifact scope directory.
 * @returns A promise that resolves to an array of artifact versions.
 */
async function getArtifactVersionsFromDir(
  artifactDir: string,
  scopeRoot: string,
): Promise<number[]> {
  const versionsDir = getVersionsDir(artifactDir);
  await assertRealPathInsideRoot({
    targetPath: versionsDir,
    rootDir: scopeRoot,
    label: 'versionsDir',
  });
  await assertNotSymlink({targetPath: versionsDir, label: 'versionsDir'});
  try {
    const files = await fs.readdir(versionsDir, {withFileTypes: true});
    const versions = files
      .filter(
        (dirent) =>
          dirent.isDirectory() && NON_NEGATIVE_INT_RE.test(dirent.name),
      )
      .map((dirent) => Number(dirent.name))
      .filter((v) => Number.isSafeInteger(v));
    return versions.sort((a, b) => a - b);
  } catch (e: unknown) {
    if (isErrorWithCode(e, 'ENOENT')) {
      return [];
    }
    logger.warn(
      `[FileArtifactService] getArtifactVersionsFromDir: Failed to list artifact versions from ${artifactDir}`,
      e,
    );
    return [];
  }
}

/**
 * Atomically reserves a version number via an exclusive `.{version}.pending`
 * staging directory before returning the staging and final version paths.
 */
async function reserveVersionDir({
  artifactDir,
  scopeRoot,
}: {
  artifactDir: string;
  scopeRoot: string;
}): Promise<{version: number; stagingDir: string; versionDir: string}> {
  // Listing validates versionsDir containment before anything is created.
  const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
  const versionsDir = getVersionsDir(artifactDir);
  await fs.mkdir(versionsDir, {recursive: true});
  let version = versions.length > 0 ? versions[versions.length - 1] + 1 : 0;

  while (true) {
    if (!Number.isSafeInteger(version)) {
      throw new RangeError(
        '[FileArtifactService] Artifact version number exceeds Number.MAX_SAFE_INTEGER.',
      );
    }
    const versionDir = path.join(versionsDir, version.toString());
    const stagingDir = path.join(versionsDir, `.${version}.pending`);

    try {
      await fs.mkdir(stagingDir);
    } catch (e: unknown) {
      if (isErrorWithCode(e, 'EEXIST')) {
        version += 1;
        continue;
      }
      throw e;
    }

    try {
      await assertContainedVersionDir(versionDir, scopeRoot);
      await fs.lstat(versionDir);
    } catch (e: unknown) {
      if (isErrorWithCode(e, 'ENOENT')) {
        return {version, stagingDir, versionDir};
      }
      await fs
        .rm(stagingDir, {recursive: true, force: true})
        .catch(() => undefined);
      throw e;
    }

    await fs.rmdir(stagingDir);
    version += 1;
  }
}

/**
 * Removes `leafDir` and any empty ancestor directories up to, but never
 * including, `stopAtDir`.
 */
async function pruneEmptyDirs(
  leafDir: string,
  stopAtDir: string,
): Promise<void> {
  const resolvedStop = path.resolve(stopAtDir);
  let current = path.resolve(leafDir);
  while (
    current !== resolvedStop &&
    !isPathOutsideRoot(resolvedStop, current)
  ) {
    try {
      await fs.rmdir(current);
    } catch {
      return;
    }
    current = path.dirname(current);
  }
}

/**
 * Lists the artifact keys stored under `scopeRoot`, skipping directories that
 * hold no published version. A record without a stored `fileName` falls back
 * to `fallbackPrefix` plus its scope-relative path.
 */
async function listScopeArtifactKeys(
  scopeRoot: string,
  fallbackPrefix: string,
): Promise<string[]> {
  const keys: string[] = [];
  for await (const artifactDir of iterateArtifactDirs(scopeRoot)) {
    await assertRealPathInsideRoot({
      targetPath: artifactDir,
      rootDir: scopeRoot,
      label: 'artifactDir',
    });
    const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
    if (versions.length === 0) {
      continue;
    }
    const metadata = await readVersionMetadata({
      artifactDir,
      scopeRoot,
      version: versions[versions.length - 1],
    });
    keys.push(
      metadata?.fileName ||
        `${fallbackPrefix}${asPosixPath(path.relative(scopeRoot, artifactDir))}`,
    );
  }
  return keys;
}

/**
 * Computes the canonical `file://` URI for an artifact payload from layout.
 */
function buildCanonicalUri(artifactDir: string, version: number): string {
  const payloadPath = path.join(
    getVersionsDir(artifactDir),
    version.toString(),
    path.basename(artifactDir),
  );
  return pathToFileURL(payloadPath).toString();
}

/**
 * Builds an {@link ArtifactVersion} payload from on-disk metadata, deriving
 * `canonicalUri` from the storage layout so tampered metadata cannot dictate
 * the URI or expose internal fields.
 */
function buildArtifactVersion({
  artifactDir,
  version,
  metadata,
}: {
  artifactDir: string;
  version: number;
  metadata?: FileArtifactVersion;
}): ArtifactVersion {
  return {
    version,
    canonicalUri: buildCanonicalUri(artifactDir, version),
    customMetadata: metadata?.customMetadata
      ? {...metadata.customMetadata}
      : {},
    ...(metadata?.createTime !== undefined
      ? {createTime: metadata.createTime}
      : {}),
    ...(metadata?.mimeType !== undefined ? {mimeType: metadata.mimeType} : {}),
  };
}

/**
 * Writes the metadata to the metadata file as compact single-line JSON.
 */
async function writeMetadata(
  metadataPath: string,
  metadata: FileArtifactVersion,
): Promise<void> {
  const serialized = JSON.stringify(metadata);
  await fs.writeFile(metadataPath, serialized, 'utf-8');
}

function parseFileArtifactVersion(
  value: unknown,
): FileArtifactVersion | undefined {
  if (!isJsonObject(value) || typeof value['version'] !== 'number') {
    return undefined;
  }
  const parsed: FileArtifactVersion = {
    version: value['version'],
  };
  if (typeof value['fileName'] === 'string') {
    parsed.fileName = value['fileName'];
  }
  if (typeof value['mimeType'] === 'string') {
    parsed.mimeType = value['mimeType'];
  }
  if (typeof value['fileUri'] === 'string') {
    parsed.fileUri = value['fileUri'];
  }
  if (typeof value['displayName'] === 'string') {
    parsed.displayName = value['displayName'];
  }
  if (
    typeof value['createTime'] === 'number' &&
    Number.isFinite(value['createTime'])
  ) {
    parsed.createTime = value['createTime'];
  }
  if (isJsonObject(value['customMetadata'])) {
    parsed.customMetadata = value['customMetadata'];
  }
  return parsed;
}

/**
 * Reads the metadata from the metadata file, returning `undefined` when the
 * file is absent, unreadable, or malformed.
 */
async function readMetadata(
  metadataPath: string,
): Promise<FileArtifactVersion | undefined> {
  try {
    const rawBytes = await fs.readFile(metadataPath);
    const content = new TextDecoder('utf-8', {fatal: true}).decode(rawBytes);
    const parsed: unknown = JSON.parse(content);
    const metadata = parseFileArtifactVersion(parsed);
    if (!metadata) {
      logger.warn(
        `[FileArtifactService] readMetadata: Invalid metadata schema at ${metadataPath}`,
      );
    }
    return metadata;
  } catch (e: unknown) {
    if (isErrorWithCode(e, 'ENOENT')) {
      return undefined;
    }
    logger.warn(
      `[FileArtifactService] readMetadata: Failed to read metadata from ${metadataPath}`,
      e,
    );
    return undefined;
  }
}

async function readVersionMetadata({
  artifactDir,
  scopeRoot,
  version,
}: {
  artifactDir: string;
  scopeRoot: string;
  version: number;
}): Promise<FileArtifactVersion | undefined> {
  const versionDir = path.join(getVersionsDir(artifactDir), version.toString());
  await assertContainedVersionDir(versionDir, scopeRoot);
  const metadataPath = path.join(versionDir, METADATA_FILENAME);
  await assertContainedVersionFile({
    targetPath: metadataPath,
    versionDir,
    label: 'metadataPath',
  });
  return readMetadata(metadataPath);
}

/**
 * Iterates over artifact directories.
 *
 * @param dir The directory to iterate over.
 * @returns An async generator that yields artifact directories.
 */
async function* iterateArtifactDirs(
  dir: string,
  includeSelf = false,
): AsyncGenerator<string> {
  try {
    const entries = await fs.readdir(dir, {withFileTypes: true});
    const hasVersions = entries.some(
      (e) => e.isDirectory() && e.name === VERSIONS_DIRNAME,
    );

    if (includeSelf && hasVersions) {
      yield dir;
    }

    for (const entry of entries) {
      // An artifact directory doubles as the parent of anything nested under
      // it ('doc' and 'doc/nested'), so keep walking, skipping only the stored
      // versions of this artifact (the scope root has no versions of its own,
      // so a direct child named 'versions' is an artifact directory).
      if (
        entry.isDirectory() &&
        (!includeSelf || entry.name !== VERSIONS_DIRNAME)
      ) {
        const subdir = path.join(dir, entry.name);
        for await (const foundDir of iterateArtifactDirs(subdir, true)) {
          yield foundDir;
        }
      }
    }
  } catch {
    // ignore access errors
  }
}

/**
 * Converts a path to a POSIX path.
 *
 * Used for ensuring paths use forward slashes (/), regardless of the operating system.
 *
 * @param p The path.
 * @returns The POSIX path.
 */
function asPosixPath(p: string): string {
  return p.split(path.sep).join('/');
}
