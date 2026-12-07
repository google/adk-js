/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Part} from '@google/genai';
import * as fs from 'fs/promises';
import * as path from 'path';
import {fileURLToPath, pathToFileURL} from 'url';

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
const MAX_SYMLINK_DEPTH = 40;

function isMissingOrNotDirError(e: unknown): boolean {
  return (
    typeof e === 'object' &&
    e !== null &&
    'code' in e &&
    (e.code === 'ENOENT' || e.code === 'ENOTDIR')
  );
}

function isSymlinkLoopError(e: unknown): boolean {
  return (
    typeof e === 'object' && e !== null && 'code' in e && e.code === 'ELOOP'
  );
}

function isInputValidationError(e: unknown): e is InputValidationError {
  return (
    e instanceof InputValidationError ||
    (e instanceof Error && e.name === 'InputValidationError')
  );
}

/**
 * Strips Windows NT/Win32 extended-length or object-manager namespace prefixes
 * (`\\?\`, `\??\`, `\\?\UNC\`, `\??\UNC\`) so `path.parse` and `path.relative`
 * compare canonical drive and UNC paths uniformly.
 */
export function stripWin32NamespacePrefix(
  targetPath: string,
  sep = path.sep,
): string {
  if (sep !== '\\') {
    return targetPath;
  }
  if (
    targetPath.startsWith('\\\\?\\UNC\\') ||
    targetPath.startsWith('\\??\\UNC\\')
  ) {
    return `\\\\${targetPath.slice('\\\\?\\UNC\\'.length)}`;
  }
  if (
    (targetPath.startsWith('\\\\?\\') || targetPath.startsWith('\\??\\')) &&
    /^[A-Za-z]:[\\/]/.test(targetPath.slice(4))
  ) {
    return targetPath.slice(4);
  }
  return targetPath;
}

/**
 * Normalizes a relative symlink target on Windows (`sep === '\\'`) to match
 * Windows NT `IopGraftName`, which collapses `.` and `..` segments lexically
 * inside relative symlink targets before resolving intermediate reparse points.
 */
export function normalizeRelativeSymlinkTarget(
  linkTarget: string,
  pathImpl: Pick<typeof path, 'sep' | 'normalize'> = path,
): string {
  return pathImpl.sep === '\\' ? pathImpl.normalize(linkTarget) : linkTarget;
}

function splitPathSegments(relativePart: string, sep = path.sep): string[] {
  const parts =
    sep === '/' ? relativePart.split('/') : relativePart.split(/[\\/]/);
  return parts.filter((segment) => segment.length > 0 && segment !== '.');
}

async function resolveRealExistingPath({
  existingPath,
  label,
  pathImpl = path,
  fsImpl = fs,
}: {
  existingPath: string;
  label: string;
  pathImpl?: Pick<typeof path, 'sep'>;
  fsImpl?: Pick<typeof fs, 'realpath'>;
}): Promise<string> {
  try {
    return stripWin32NamespacePrefix(
      await fsImpl.realpath(existingPath),
      pathImpl.sep,
    );
  } catch (e: unknown) {
    if (isSymlinkLoopError(e)) {
      throw new InputValidationError(
        `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
        {cause: e},
      );
    }
    throw e;
  }
}

/** Options for {@link resolveWithNearestExistingAncestor}. */
export interface ResolvePathOptions {
  targetPath: string;
  label: string;
  pathImpl?: Pick<
    typeof path,
    'sep' | 'isAbsolute' | 'parse' | 'dirname' | 'join' | 'normalize'
  >;
  fsImpl?: Pick<typeof fs, 'realpath' | 'lstat' | 'readlink'>;
  cwd?: string;
}

/**
 * Resolves `targetPath` through symlinks, including dangling symlinks and
 * uncreated trailing segments, walking segment by segment on POSIX so `..`
 * never collapses lexically across an unresolved symlink, while modeling
 * Windows NT lexical `..` folding inside relative symlink targets.
 */
export async function resolveWithNearestExistingAncestor({
  targetPath,
  label,
  pathImpl = path,
  fsImpl = fs,
  cwd,
}: ResolvePathOptions): Promise<string> {
  try {
    return stripWin32NamespacePrefix(
      await fsImpl.realpath(targetPath),
      pathImpl.sep,
    );
  } catch (e: unknown) {
    if (isSymlinkLoopError(e)) {
      throw new InputValidationError(
        `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
        {cause: e},
      );
    }
    if (!isMissingOrNotDirError(e)) {
      throw e;
    }
  }

  const normalizedTarget = stripWin32NamespacePrefix(targetPath, pathImpl.sep);
  const getCwd = () =>
    stripWin32NamespacePrefix(cwd ?? process.cwd(), pathImpl.sep);
  let existingPrefix: string;
  let pending: string[];
  if (pathImpl.isAbsolute(normalizedTarget)) {
    const parsedRoot = pathImpl.parse(normalizedTarget).root;
    existingPrefix =
      parsedRoot === pathImpl.sep && pathImpl.sep === '\\'
        ? pathImpl.parse(getCwd()).root
        : parsedRoot;
    pending = splitPathSegments(
      normalizedTarget.slice(parsedRoot.length),
      pathImpl.sep,
    );
  } else {
    const resolvedCwd = getCwd();
    const cwdRoot = pathImpl.parse(resolvedCwd).root;
    existingPrefix = cwdRoot;
    pending = [
      ...splitPathSegments(resolvedCwd.slice(cwdRoot.length), pathImpl.sep),
      ...splitPathSegments(normalizedTarget, pathImpl.sep),
    ];
  }

  const missingSegments: string[] = [];
  let symlinkDepth = 0;

  while (pending.length > 0) {
    const segment = pending.shift();
    if (segment === undefined) {
      break;
    }

    if (segment === '..') {
      if (missingSegments.length > 0) {
        missingSegments.pop();
      } else {
        existingPrefix = pathImpl.dirname(existingPrefix);
      }
      continue;
    }

    if (missingSegments.length > 0) {
      missingSegments.push(segment);
      continue;
    }

    const candidate = pathImpl.join(existingPrefix, segment);
    let isSymlink = false;
    try {
      const stat = await fsImpl.lstat(candidate);
      isSymlink = stat.isSymbolicLink();
    } catch (e: unknown) {
      if (isSymlinkLoopError(e)) {
        throw new InputValidationError(
          `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
          {cause: e},
        );
      }
      if (isMissingOrNotDirError(e)) {
        missingSegments.push(segment);
        continue;
      }
      throw e;
    }

    if (isSymlink) {
      symlinkDepth++;
      if (symlinkDepth > MAX_SYMLINK_DEPTH) {
        throw new InputValidationError(
          `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
        );
      }
      let rawLinkTarget: string;
      try {
        rawLinkTarget = await fsImpl.readlink(candidate);
      } catch (e: unknown) {
        if (isSymlinkLoopError(e)) {
          throw new InputValidationError(
            `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
            {cause: e},
          );
        }
        throw e;
      }
      const linkTarget = stripWin32NamespacePrefix(rawLinkTarget, pathImpl.sep);
      if (pathImpl.isAbsolute(linkTarget)) {
        const parsedTargetRoot = pathImpl.parse(linkTarget).root;
        existingPrefix =
          parsedTargetRoot === pathImpl.sep && pathImpl.sep === '\\'
            ? pathImpl.parse(existingPrefix).root
            : parsedTargetRoot;
        pending.unshift(
          ...splitPathSegments(
            linkTarget.slice(parsedTargetRoot.length),
            pathImpl.sep,
          ),
        );
      } else {
        pending.unshift(
          ...splitPathSegments(
            normalizeRelativeSymlinkTarget(linkTarget, pathImpl),
            pathImpl.sep,
          ),
        );
      }
      continue;
    }

    existingPrefix = candidate;
  }

  let canonicalPrefix = existingPrefix;
  try {
    canonicalPrefix = await resolveRealExistingPath({
      existingPath: existingPrefix,
      label,
      pathImpl,
      fsImpl,
    });
  } catch (e: unknown) {
    if (!isMissingOrNotDirError(e)) {
      throw e;
    }
  }
  return missingSegments.length === 0
    ? canonicalPrefix
    : pathImpl.join(canonicalPrefix, ...missingSegments);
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
 * @throws {InputValidationError} If `targetPath` resolves to `rootDir` itself,
 *     escapes `rootDir`, or triggers a symlink loop.
 */
async function assertRealPathInsideRoot({
  targetPath,
  rootDir,
  label,
}: AssertRealPathInsideRootParams): Promise<void> {
  const [realRoot, realTarget] = await Promise.all([
    resolveWithNearestExistingAncestor({targetPath: rootDir, label: 'rootDir'}),
    resolveWithNearestExistingAncestor({targetPath, label}),
  ]);
  const relative = path.relative(realRoot, realTarget);
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new InputValidationError(
      `[FileArtifactService] ${label} escapes storage root.`,
    );
  }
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
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new InputValidationError(
          `[FileArtifactService] ${label} must not traverse a symbolic link.`,
        );
      }
    } catch (e: unknown) {
      if (isMissingOrNotDirError(e)) {
        return;
      }
      if (isSymlinkLoopError(e)) {
        throw new InputValidationError(
          `[FileArtifactService] Too many levels of symbolic links while resolving ${label}.`,
          {cause: e},
        );
      }
      throw e;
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
  await assertRealPathInsideRoot({
    targetPath: scopeRoot,
    rootDir,
    label,
  });
  const realRoot = await resolveWithNearestExistingAncestor({
    targetPath: rootDir,
    label: 'rootDir',
  });
  await assertNoSymlinksInChain({
    baseDir: realRoot,
    segments: structuralSegments,
    label,
  });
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

    const {artifactDir, scopeRoot, structuralSegments} =
      resolveArtifactLocation({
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
    await assertScopeRootInsideRoot({
      scopeRoot,
      rootDir: this.rootDir,
      structuralSegments,
      label: 'scopeRoot',
    });
    await assertRealPathInsideRoot({
      targetPath: artifactDir,
      rootDir: scopeRoot,
      label: 'artifactDir',
    });
    await fs.mkdir(artifactDir, {recursive: true});

    const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
    const nextVersion =
      versions.length > 0 ? versions[versions.length - 1] + 1 : 0;

    const versionsDir = getVersionsDir(artifactDir);
    const versionDir = path.join(versionsDir, nextVersion.toString());
    await assertRealPathInsideRoot({
      targetPath: versionDir,
      rootDir: scopeRoot,
      label: 'versionDir',
    });
    await fs.mkdir(versionDir, {recursive: true});

    const storedFilename = path.basename(artifactDir); // using the directory name which is the sanitized filename
    const contentPath = path.join(versionDir, storedFilename);
    await assertRealPathInsideRoot({
      targetPath: contentPath,
      rootDir: scopeRoot,
      label: 'contentPath',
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

    const canonicalUri = await getCanonicalUri(
      this.rootDir,
      userId,
      sessionId,
      filename,
      nextVersion,
    );
    const metadata: FileArtifactVersion = {
      fileName: filename,
      mimeType,
      fileUri,
      version: nextVersion,
      canonicalUri,
      customMetadata,
    };

    const metadataPath = path.join(versionDir, 'metadata.json');
    await assertRealPathInsideRoot({
      targetPath: metadataPath,
      rootDir: scopeRoot,
      label: 'metadataPath',
    });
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
      const {artifactDir, scopeRoot, structuralSegments} =
        resolveArtifactLocation({
          rootDir: this.rootDir,
          userId,
          sessionId,
          filename,
        });
      await assertScopeRootInsideRoot({
        scopeRoot,
        rootDir: this.rootDir,
        structuralSegments,
        label: 'scopeRoot',
      });
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: scopeRoot,
        label: 'artifactDir',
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
      await assertRealPathInsideRoot({
        targetPath: versionDir,
        rootDir: scopeRoot,
        label: 'versionDir',
      });
      const metadataPath = path.join(versionDir, 'metadata.json');
      await assertRealPathInsideRoot({
        targetPath: metadataPath,
        rootDir: scopeRoot,
        label: 'metadataPath',
      });
      const metadata = await readMetadata(metadataPath);

      if (metadata.fileUri) {
        return {
          fileData: {fileUri: metadata.fileUri, mimeType: metadata.mimeType},
        };
      }

      const storedFilename = path.basename(artifactDir);
      let contentPath = path.join(versionDir, storedFilename);

      if (metadata.canonicalUri) {
        const uriPath = fileUriToPath(metadata.canonicalUri);
        if (uriPath) {
          let canonicalUriInsideVersionDir = false;
          try {
            await assertRealPathInsideRoot({
              targetPath: uriPath,
              rootDir: versionDir,
              label: 'canonicalUri',
            });
            canonicalUriInsideVersionDir = true;
          } catch (e: unknown) {
            if (!isInputValidationError(e)) {
              throw e;
            }
            logger.warn(
              `[FileArtifactService] loadArtifact: Ignoring canonicalUri outside artifact version directory for artifact ${filename}, falling back to content path ${contentPath}`,
            );
          }
          if (canonicalUriInsideVersionDir) {
            try {
              await fs.access(uriPath);
              contentPath = uriPath;
            } catch {
              logger.warn(
                `[FileArtifactService] loadArtifact: Artifact ${filename} missing at ${uriPath}, falling back to content path ${contentPath}`,
              );
            }
          }
        }
      }

      await assertRealPathInsideRoot({
        targetPath: contentPath,
        rootDir: scopeRoot,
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
    await assertScopeRootInsideRoot({
      scopeRoot: userRoot,
      rootDir: this.rootDir,
      structuralSegments: ['users', userId],
      label: 'userRoot',
    });

    // Session artifacts
    const sessionRoot = getSessionArtifactsDir(userRoot, sessionId);
    await assertScopeRootInsideRoot({
      scopeRoot: sessionRoot,
      rootDir: this.rootDir,
      structuralSegments: ['users', userId, 'sessions', sessionId, 'artifacts'],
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
      const {artifactDir, scopeRoot, structuralSegments} =
        resolveArtifactLocation({
          rootDir: this.rootDir,
          userId,
          sessionId,
          filename,
        });
      await assertScopeRootInsideRoot({
        scopeRoot,
        rootDir: this.rootDir,
        structuralSegments,
        label: 'scopeRoot',
      });
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: scopeRoot,
        label: 'artifactDir',
      });
      await fs.rm(artifactDir, {recursive: true, force: true});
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
      const {artifactDir, scopeRoot, structuralSegments} =
        resolveArtifactLocation({
          rootDir: this.rootDir,
          userId,
          sessionId,
          filename,
        });
      await assertScopeRootInsideRoot({
        scopeRoot,
        rootDir: this.rootDir,
        structuralSegments,
        label: 'scopeRoot',
      });
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: scopeRoot,
        label: 'artifactDir',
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
      const {artifactDir, scopeRoot, structuralSegments} =
        resolveArtifactLocation({
          rootDir: this.rootDir,
          userId,
          sessionId,
          filename,
        });
      await assertScopeRootInsideRoot({
        scopeRoot,
        rootDir: this.rootDir,
        structuralSegments,
        label: 'scopeRoot',
      });
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: scopeRoot,
        label: 'artifactDir',
      });
      const versions = await getArtifactVersionsFromDir(artifactDir, scopeRoot);
      const artifactVersions: ArtifactVersion[] = [];

      for (const version of versions) {
        const metadataPath = path.join(
          getVersionsDir(artifactDir),
          version.toString(),
          'metadata.json',
        );
        try {
          await assertRealPathInsideRoot({
            targetPath: metadataPath,
            rootDir: scopeRoot,
            label: 'metadataPath',
          });
          const metadata = await readMetadata(metadataPath);
          artifactVersions.push(metadata);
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
      const {artifactDir, scopeRoot, structuralSegments} =
        resolveArtifactLocation({
          rootDir: this.rootDir,
          userId,
          sessionId,
          filename,
        });
      await assertScopeRootInsideRoot({
        scopeRoot,
        rootDir: this.rootDir,
        structuralSegments,
        label: 'scopeRoot',
      });
      await assertRealPathInsideRoot({
        targetPath: artifactDir,
        rootDir: scopeRoot,
        label: 'artifactDir',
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

      const metadataPath = path.join(
        getVersionsDir(artifactDir),
        versionToRead.toString(),
        'metadata.json',
      );
      await assertRealPathInsideRoot({
        targetPath: metadataPath,
        rootDir: scopeRoot,
        label: 'metadataPath',
      });
      return await readMetadata(metadataPath);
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
 * {@link SAFE_ARTIFACT_SEGMENT_RE}.
 *
 * @throws {InputValidationError} If `value` is not a non-empty string matching
 *     {@link SAFE_ARTIFACT_SEGMENT_RE}.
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

export function assertInsideRoot(
  resolvedPath: string,
  rootDir: string,
  label: string,
): void {
  const root = path.resolve(rootDir);
  const resolved = path.resolve(resolvedPath);
  if (!resolved.startsWith(root + path.sep) && resolved !== root) {
    throw new Error(
      `[FileArtifactService] ${label} escapes storage root. Resolved: ${resolved}, Root: ${root}`,
    );
  }
}

export function getUserRoot(rootDir: string, userId: string): string {
  assertSafeSegment(userId, 'userId');
  const result = path.join(rootDir, 'users', userId);
  assertInsideRoot(result, rootDir, 'userRoot');
  return result;
}

function isUserScoped(
  sessionId: string | undefined,
  filename: string,
): boolean {
  return !sessionId || filename.startsWith(USER_NAMESPACE_PREFIX);
}

function getUserArtifactsDir(userRoot: string): string {
  return path.join(userRoot, 'artifacts');
}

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
  sessionId: string;
  filename: string;
}): {
  artifactDir: string;
  scopeRoot: string;
  structuralSegments: readonly string[];
} {
  const userRoot = getUserRoot(rootDir, userId);
  let scopeRoot: string;
  let structuralSegments: readonly string[];

  if (isUserScoped(sessionId, filename)) {
    scopeRoot = getUserArtifactsDir(userRoot);
    structuralSegments = ['users', userId, 'artifacts'];
  } else {
    if (!sessionId) {
      throw new Error(
        'Session ID must be provided for session-scoped artifacts.',
      );
    }
    scopeRoot = getSessionArtifactsDir(userRoot, sessionId);
    structuralSegments = ['users', userId, 'sessions', sessionId, 'artifacts'];
  }

  let cleanFilename = filename;
  if (cleanFilename.startsWith(USER_NAMESPACE_PREFIX)) {
    cleanFilename = cleanFilename.substring(USER_NAMESPACE_PREFIX.length);
  }
  cleanFilename = cleanFilename.trim();

  if (path.isAbsolute(cleanFilename)) {
    throw new Error(`Absolute artifact filename ${filename} is not permitted.`);
  }

  const resolvedDir = path.resolve(scopeRoot, cleanFilename);
  const relative = path.relative(scopeRoot, resolvedDir);
  if (
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(`Artifact filename ${filename} escapes storage directory.`);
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
 * Gets the canonical URI for an artifact version.
 *
 * @param rootDir The root directory.
 * @param userId The user ID.
 * @param sessionId The session ID.
 * @param filename The filename.
 * @param version The version.
 * @returns A promise that resolves to the canonical URI.
 */
async function getCanonicalUri(
  rootDir: string,
  userId: string,
  sessionId: string,
  filename: string,
  version: number,
): Promise<string> {
  const {artifactDir} = resolveArtifactLocation({
    rootDir,
    userId,
    sessionId,
    filename,
  });
  const storedFilename = path.basename(artifactDir);
  const versionsDir = getVersionsDir(artifactDir);
  const payloadPath = path.join(
    versionsDir,
    version.toString(),
    storedFilename,
  );
  return pathToFileURL(payloadPath).toString();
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
  const metadataPath = path.join(
    getVersionsDir(artifactDir),
    latestVersion.toString(),
    'metadata.json',
  );
  await assertRealPathInsideRoot({
    targetPath: metadataPath,
    rootDir: scopeRoot,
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
 * Converts a file URI to a path.
 *
 * @param uri The file URI.
 * @returns The path.
 */
function fileUriToPath(uri: string): string | undefined {
  try {
    return fileURLToPath(uri);
  } catch (e) {
    logger.warn(
      `[FileArtifactService] fileUriToPath: Failed to convert file URI to path: ${uri}`,
      e,
    );

    return undefined;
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
