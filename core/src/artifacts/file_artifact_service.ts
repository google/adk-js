/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Part} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

import {InputValidationError} from '../errors/input_validation_error.js';
import {logger} from '../utils/logger.js';
import {SAFE_ARTIFACT_SEGMENT_RE} from '../utils/resource_name_validation.js';

import {
  ArtifactVersion,
  BaseArtifactService,
  DeleteArtifactRequest,
  ListArtifactKeysRequest,
  ListVersionsRequest,
  LoadArtifactRequest,
  SaveArtifactRequest,
} from './base_artifact_service.js';

const USER_NAMESPACE_PREFIX = 'user:';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

function isErrorWithCode(e: unknown, ...codes: readonly string[]): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    typeof e.code === 'string' &&
    codes.includes(e.code)
  );
}

function isInputValidationError(e: unknown): e is InputValidationError {
  return (
    e instanceof InputValidationError ||
    (e instanceof Error && e.name === 'InputValidationError')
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
  userId,
  sessionId,
  filename,
}: {
  rootDir: string;
  userId: string;
  sessionId: string | undefined;
  filename: string;
}): Promise<{artifactDir: string; scopeRoot: string}> {
  const {artifactDir, scopeRoot, structuralSegments} = resolveArtifactLocation({
    rootDir,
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
  const artifactSegments = path
    .relative(scopeRoot, artifactDir)
    .split(path.sep)
    .filter((segment) => segment.length > 0);
  await assertNoSymlinksInChain({
    baseDir: realScopeRoot,
    segments: artifactSegments,
    label: 'artifactDir',
  });
  return {artifactDir, scopeRoot};
}

/**
 * Metadata for a file artifact version.
 */
interface FileArtifactVersion extends ArtifactVersion {
  fileName?: string;
  fileUri?: string;
}

/**
 * Service for managing artifacts stored on the local filesystem.
 *
 * Stores filesystem-backed artifacts beneath a configurable root directory.
 *
 * Storage layout matches the cloud and in-memory services:
 * root/
 * └── users/
 *     └── {userId}/
 *         ├── sessions/
 *         │   └── {sessionId}/
 *         │       └── artifacts/
 *         │           └── {artifactPath}/  // derived from filename
 *         │               └── versions/
 *         │                   └── {version}/
 *         │                       ├── {originalFilename}
 *         │                       └── metadata.json
 *         └── artifacts/
 *             └── {artifactPath}/...
 *
 * Artifact paths are derived from the provided filenames: separators create
 * nested directories, and path traversal is rejected to keep the layout
 * portable across filesystems. `{artifactPath}` therefore mirrors the
 * sanitized, scope-relative path derived from each filename.
 */
export class FileArtifactService implements BaseArtifactService {
  private readonly rootDir: string;

  constructor(rootDirOrUri: string) {
    try {
      const rootDir = rootDirOrUri.startsWith('file://')
        ? fileURLToPath(rootDirOrUri)
        : rootDirOrUri;
      this.rootDir = path.resolve(rootDir);
    } catch (e) {
      throw new Error(`Invalid root directory: ${rootDirOrUri}`, {cause: e});
    }
  }

  async saveArtifact({
    userId,
    sessionId,
    filename,
    artifact,
    customMetadata,
  }: SaveArtifactRequest): Promise<number> {
    if (!artifact.inlineData && !artifact.text && !artifact.fileData) {
      throw new Error('Artifact must have either inlineData or text content.');
    }

    const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
      rootDir: this.rootDir,
      userId,
      sessionId,
      filename,
    });
    if (
      path
        .basename(artifactDir)
        .replace(/[ .]+$/, '')
        .toLowerCase() === 'metadata.json'
    ) {
      throw new InputValidationError(
        'Artifact filename is reserved for version metadata.',
      );
    }
    await fs.mkdir(artifactDir, {recursive: true});

    const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
    const nextVersion =
      versions.length > 0 ? versions[versions.length - 1] + 1 : 0;

    const versionsDir = getVersionsDir(artifactDir);
    const versionDir = path.join(versionsDir, nextVersion.toString());
    await assertContainedVersionDir(versionDir, scopeRoot);
    await fs.mkdir(versionDir, {recursive: true});

    const storedFilename = path.basename(artifactDir); // using the directory name which is the sanitized filename
    const contentPath = path.join(versionDir, storedFilename);
    await assertContainedVersionFile({
      targetPath: contentPath,
      versionDir,
      label: 'contentPath',
    });
    const metadataPath = path.join(versionDir, 'metadata.json');
    await assertContainedVersionFile({
      targetPath: metadataPath,
      versionDir,
      label: 'metadataPath',
    });

    let mimeType: string | undefined;
    let fileUri: string | undefined;
    if (artifact.inlineData) {
      const data = artifact.inlineData.data || '';
      // GenAI SDK Part data is in Base64 format. See https://googleapis.github.io/js-genai/release_docs/interfaces/types.Part.html
      await fs.writeFile(contentPath, Buffer.from(data, 'base64'));
      mimeType = artifact.inlineData.mimeType || 'application/octet-stream';
    } else if (artifact.text !== undefined) {
      await fs.writeFile(contentPath, artifact.text, 'utf-8');
    } else {
      fileUri = artifact.fileData!.fileUri;
      if (!fileUri) {
        throw new Error('Artifact fileData must have a fileUri.');
      }
      mimeType = artifact.fileData!.mimeType;
    }

    const canonicalUri = buildCanonicalUri(artifactDir, nextVersion);
    const metadata: FileArtifactVersion = {
      fileName: filename,
      mimeType,
      fileUri,
      version: nextVersion,
      canonicalUri,
      customMetadata,
    };

    await writeMetadata(metadataPath, metadata);

    return nextVersion;
  }

  async loadArtifact({
    userId,
    sessionId,
    filename,
    version,
  }: LoadArtifactRequest): Promise<Part | undefined> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        userId,
        sessionId,
        filename,
      });

      try {
        await fs.access(artifactDir);
      } catch (e: unknown) {
        logger.warn(
          `[FileArtifactService] loadArtifact: Artifact ${filename} not found`,
          e,
        );
        return undefined;
      }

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
      await assertContainedVersionDir(versionDir, scopeRoot);
      const metadataPath = path.join(versionDir, 'metadata.json');
      await assertContainedVersionFile({
        targetPath: metadataPath,
        versionDir,
        label: 'metadataPath',
      });
      const metadata = await readMetadata(metadataPath);

      if (metadata.fileUri) {
        return {
          fileData: {fileUri: metadata.fileUri, mimeType: metadata.mimeType},
        };
      }

      const contentPath = path.join(versionDir, path.basename(artifactDir));
      await assertContainedVersionFile({
        targetPath: contentPath,
        versionDir,
        label: 'contentPath',
      });

      if (metadata.mimeType) {
        try {
          const data = await fs.readFile(contentPath);
          return {
            inlineData: {
              mimeType: metadata.mimeType,
              data: data.toString('base64'),
            },
          };
        } catch {
          logger.warn(
            `[FileArtifactService] loadArtifact: Artifact ${filename} missing at ${contentPath}`,
          );
          return undefined;
        }
      }

      try {
        const text = await fs.readFile(contentPath, 'utf-8');
        return {text};
      } catch {
        logger.warn(
          `[FileArtifactService] loadArtifact: Text artifact ${filename} missing at ${contentPath}`,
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
    userId,
    sessionId,
  }: ListArtifactKeysRequest): Promise<string[]> {
    const filenames: Set<string> = new Set();
    const userRoot = getUserRoot(this.rootDir, userId);

    // Session artifacts
    if (sessionId !== undefined) {
      const sessionRoot = getSessionArtifactsDir(userRoot, sessionId);
      await assertScopeRootInsideRoot({
        scopeRoot: sessionRoot,
        rootDir: this.rootDir,
        structuralSegments: [
          'users',
          userId,
          'sessions',
          sessionId,
          'artifacts',
        ],
        label: 'sessionRoot',
      });
      for await (const artifactDir of iterateArtifactDirs(sessionRoot)) {
        await assertRealPathInsideRoot({
          targetPath: artifactDir,
          rootDir: sessionRoot,
          label: 'artifactDir',
        });
        const metadata = await getLatestMetadata(artifactDir, sessionRoot);
        if (metadata?.fileName) {
          filenames.add(metadata.fileName);
        } else {
          const rel = path.relative(sessionRoot, artifactDir);
          filenames.add(asPosixPath(rel));
        }
      }
    }

    // User artifacts
    const artifactsRoot = getUserArtifactsDir(userRoot);
    await assertScopeRootInsideRoot({
      scopeRoot: artifactsRoot,
      rootDir: this.rootDir,
      structuralSegments: ['users', userId, 'artifacts'],
      label: 'artifactsRoot',
    });
    for await (const artifactDir of iterateArtifactDirs(artifactsRoot)) {
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: artifactsRoot,
        label: 'artifactDir',
      });
      const metadata = await getLatestMetadata(artifactDir, artifactsRoot);
      if (metadata?.fileName) {
        filenames.add(metadata.fileName);
      } else {
        const rel = path.relative(artifactsRoot, artifactDir);
        filenames.add(`${USER_NAMESPACE_PREFIX}${asPosixPath(rel)}`);
      }
    }

    return Array.from(filenames).sort();
  }

  async deleteArtifact({
    userId,
    sessionId,
    filename,
  }: DeleteArtifactRequest): Promise<void> {
    try {
      const {artifactDir} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        userId,
        sessionId,
        filename,
      });
      // Only this artifact's own versions go. Its directory is also the parent
      // of any artifact nested under its name ('doc' and 'doc/nested'), so it
      // is removed only once it is empty.
      await fs.rm(getVersionsDir(artifactDir), {recursive: true, force: true});
      try {
        await fs.rmdir(artifactDir);
      } catch (e: unknown) {
        // Ignore when the directory still holds nested artifacts or was never created.
        const code =
          typeof e === 'object' && e !== null && 'code' in e
            ? e.code
            : undefined;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') {
          throw e;
        }
      }
    } catch (e: unknown) {
      if (isInputValidationError(e)) {
        throw e;
      }
      logger.warn(
        `[FileArtifactService] deleteArtifact: Failed to delete artifact ${filename}`,
        e,
      );
    }
  }

  async listVersions({
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<number[]> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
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
    userId,
    sessionId,
    filename,
  }: ListVersionsRequest): Promise<ArtifactVersion[]> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
        userId,
        sessionId,
        filename,
      });
      const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
      const artifactVersions: ArtifactVersion[] = [];

      for (const version of versions) {
        const versionDir = path.join(
          getVersionsDir(artifactDir),
          version.toString(),
        );
        const metadataPath = path.join(versionDir, 'metadata.json');
        try {
          await assertContainedVersionDir(versionDir, scopeRoot);
          await assertContainedVersionFile({
            targetPath: metadataPath,
            versionDir,
            label: 'metadataPath',
          });
          const metadata = await readMetadata(metadataPath);
          artifactVersions.push(
            buildArtifactVersion({artifactDir, version, metadata}),
          );
        } catch (e: unknown) {
          if (isInputValidationError(e)) {
            throw e;
          }
          logger.warn(
            `[FileArtifactService] listArtifactVersions: Failed to read artifact version ${version} at ${artifactDir}`,
            e,
          );
        }
      }
      return artifactVersions;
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
    userId,
    sessionId,
    filename,
    version,
  }: LoadArtifactRequest): Promise<ArtifactVersion | undefined> {
    try {
      const {artifactDir, scopeRoot} = await resolveContainedArtifactLocation({
        rootDir: this.rootDir,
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

      const versionDir = path.join(
        getVersionsDir(artifactDir),
        versionToRead.toString(),
      );
      await assertContainedVersionDir(versionDir, scopeRoot);
      const metadataPath = path.join(versionDir, 'metadata.json');
      await assertContainedVersionFile({
        targetPath: metadataPath,
        versionDir,
        label: 'metadataPath',
      });
      const metadata = await readMetadata(metadataPath);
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
 * Validates that a segment (`userId` or `sessionId`) matches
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
 * Returns the storage directory for a user's artifacts under `rootDir`.
 */
export function getUserRoot(rootDir: string, userId: string): string {
  assertSafeSegment(userId, 'userId');
  const result = path.join(rootDir, 'users', userId);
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
  return path.join(artifactDir, 'versions');
}

function resolveArtifactLocation({
  rootDir,
  userId,
  sessionId,
  filename,
}: {
  rootDir: string;
  userId: string;
  sessionId: string | undefined;
  filename: string;
}): {
  artifactDir: string;
  scopeRoot: string;
  structuralSegments: readonly string[];
} {
  if (typeof filename !== 'string' || filename.includes('\0')) {
    throw new InputValidationError(
      '[FileArtifactService] Artifact filename must be a string without null bytes.',
    );
  }

  const userRoot = getUserRoot(rootDir, userId);
  let scopeRoot: string;
  let structuralSegments: readonly string[];

  if (sessionId === undefined || filename.startsWith(USER_NAMESPACE_PREFIX)) {
    scopeRoot = getUserArtifactsDir(userRoot);
    structuralSegments = ['users', userId, 'artifacts'];
  } else {
    scopeRoot = getSessionArtifactsDir(userRoot, sessionId);
    structuralSegments = ['users', userId, 'sessions', sessionId, 'artifacts'];
  }

  let cleanFilename = filename;
  if (cleanFilename.startsWith(USER_NAMESPACE_PREFIX)) {
    cleanFilename = cleanFilename.substring(USER_NAMESPACE_PREFIX.length);
  }
  cleanFilename = cleanFilename.trim();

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

  const resolvedDir = path.resolve(scopeRoot, cleanFilename);
  const relative = path.relative(scopeRoot, resolvedDir);
  if (isRelativeOutsideRoot(relative, true)) {
    throw new InputValidationError(
      `[FileArtifactService] Artifact filename ${filename} escapes storage directory.`,
    );
  }
  const artifactDir =
    relative === '' || relative === '.'
      ? path.join(scopeRoot, 'artifact')
      : resolvedDir;

  return {artifactDir, scopeRoot, structuralSegments};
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
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => parseInt(dirent.name, 10))
      .filter((v) => !isNaN(v));
    return versions.sort((a, b) => a - b);
  } catch (e: unknown) {
    logger.warn(
      `[FileArtifactService] getArtifactVersionsFromDir: Failed to list artifact versions from ${artifactDir}`,
      e,
    );
    return [];
  }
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
 * Builds an {@link ArtifactVersion} payload from on-disk metadata, recomputing
 * `canonicalUri` from layout unless the record is a legacy `fileUri`-only
 * entry with no `canonicalUri`.
 */
function buildArtifactVersion({
  artifactDir,
  version,
  metadata,
}: {
  artifactDir: string;
  version: number;
  metadata: FileArtifactVersion;
}): ArtifactVersion {
  if (metadata.fileUri && metadata.canonicalUri === undefined) {
    return {...metadata, version};
  }
  return {
    ...metadata,
    version,
    canonicalUri: buildCanonicalUri(artifactDir, version),
  };
}

/**
 * Writes the metadata to the metadata file.
 *
 * @param metadataPath The path to the metadata file.
 * @param metadata The metadata to write.
 */
async function writeMetadata(
  metadataPath: string,
  metadata: FileArtifactVersion,
): Promise<void> {
  await fs.writeFile(metadataPath, JSON.stringify(metadata, null, 2), 'utf-8');
}

/**
 * Reads the metadata from the metadata file.
 *
 * @param metadataPath The path to the metadata file.
 * @returns A promise that resolves to the metadata.
 */
async function readMetadata(
  metadataPath: string,
): Promise<FileArtifactVersion> {
  const content = await fs.readFile(metadataPath, 'utf-8');
  return JSON.parse(content) as FileArtifactVersion;
}

/**
 * Gets the latest metadata for an artifact.
 *
 * @param artifactDir The artifact directory.
 * @param scopeRoot The user or session artifact scope directory.
 * @returns A promise that resolves to the latest metadata.
 */
async function getLatestMetadata(
  artifactDir: string,
  scopeRoot: string,
): Promise<FileArtifactVersion | undefined> {
  const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
  if (versions.length === 0) {
    return undefined;
  }
  const latestVersion = versions[versions.length - 1];
  const versionDir = path.join(
    getVersionsDir(artifactDir),
    latestVersion.toString(),
  );
  await assertContainedVersionDir(versionDir, scopeRoot);
  const metadataPath = path.join(versionDir, 'metadata.json');
  await assertContainedVersionFile({
    targetPath: metadataPath,
    versionDir,
    label: 'metadataPath',
  });
  try {
    return await readMetadata(metadataPath);
  } catch (e: unknown) {
    logger.warn(
      `[FileArtifactService] getLatestMetadata: Failed to read metadata from ${metadataPath}`,
      e,
    );
    return undefined;
  }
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
      (e) => e.isDirectory() && e.name === 'versions',
    );

    if (includeSelf && hasVersions) {
      yield dir;
    }

    for (const entry of entries) {
      // An artifact directory doubles as the parent of anything nested under
      // it ('doc' and 'doc/nested'), so keep walking, skipping only the stored
      // versions of this artifact (the scope root has no versions of its own,
      // so a direct child named 'versions' is an artifact directory).
      if (entry.isDirectory() && (!includeSelf || entry.name !== 'versions')) {
        const subdir = path.join(dir, entry.name);
        for await (const foundDir of iterateArtifactDirs(subdir, true)) {
          yield foundDir;
        }
      }
    }
  } catch (_e: unknown) {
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
