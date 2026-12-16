/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';

import type {BaseAgent} from '../agents/base_agent.js';
import type {Context} from '../agents/context.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {
  defineStateProperty,
  tempInternalStateKey,
} from '../sessions/internal_state.js';
import {base64ByteLength} from '../utils/env_aware_utils.js';
import {getErrorMessage} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {hasControlChar} from '../utils/resource_name_validation.js';
import {BasePlugin} from './base_plugin.js';

const DEFAULT_PLUGIN_NAME = 'save_files_as_artifacts_plugin';
const USER_NAMESPACE_PREFIX = 'user:';
const RESERVED_METADATA_SEGMENT = 'metadata.json';
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
const MODEL_ACCESSIBLE_URI_SCHEMES = new Set(['gs:', 'http:', 'https:']);

/** Maximum decoded inline file size (20 MB, matching the Gemini API limit). */
const MAX_INLINE_DATA_SIZE_BYTES = 20 * 1024 * 1024;

/**
 * Upper bound on raw base64 string length before scanning decoded byte size.
 * Allows 5% overhead for MIME line wrapping (76-char CRLF adds ~2.6%) and
 * padding while bounding hostile whitespace-padded inputs.
 */
const MAX_BASE64_RAW_LENGTH = Math.ceil(
  ((MAX_INLINE_DATA_SIZE_BYTES * 4) / 3) * 1.05,
);

/**
 * Configuration options for {@link SaveFilesAsArtifactsPlugin}.
 */
export interface SaveFilesAsArtifactsPluginOptions {
  /**
   * Name of this plugin instance. Defaults to `'save_files_as_artifacts_plugin'`.
   */
  name?: string;

  /**
   * Whether to attach a `fileData` reference part after the placeholder text
   * when the saved artifact exposes a model-accessible `canonicalUri` (`gs:`,
   * `http:`, or `https:`). Defaults to `true`.
   */
  attachFileReference?: boolean;
}

interface StagedPendingDelta {
  invocationId: string;
  delta: Record<string, number>;
}

function defineOwnProperty<T>(
  record: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isModelAccessibleUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return MODEL_ACCESSIBLE_URI_SCHEMES.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Validates a caller-supplied artifact `displayName` lexically against path
 * traversal, control characters, backslashes, leading or trailing whitespace,
 * Windows drive prefixes, empty segments, and reserved metadata filenames.
 *
 * @returns An error message describing why the name is invalid, or `undefined`
 *     when valid.
 */
function validateDisplayName(displayName: string): string | undefined {
  if (hasControlChar(displayName)) {
    return 'filename must not contain control characters.';
  }
  if (displayName.includes('\\')) {
    return 'filename must not contain backslashes.';
  }
  if (displayName !== displayName.trim()) {
    return 'filename must not have leading or trailing whitespace.';
  }

  const relativePath = displayName.startsWith(USER_NAMESPACE_PREFIX)
    ? displayName.slice(USER_NAMESPACE_PREFIX.length)
    : displayName;

  if (relativePath.trim().length === 0) {
    return 'filename must not be empty.';
  }
  if (relativePath !== relativePath.trim()) {
    return 'filename must not have leading or trailing whitespace.';
  }
  if (WINDOWS_DRIVE_RE.test(relativePath)) {
    return 'filename must not contain a drive prefix.';
  }
  if (relativePath.startsWith('/') || relativePath.endsWith('/')) {
    return 'filename must be a relative path without leading or trailing slashes.';
  }

  for (const segment of relativePath.split('/')) {
    const trimmedSegment = segment.trim();
    if (trimmedSegment.length === 0) {
      return 'filename must not contain empty path segments.';
    }
    if (trimmedSegment === '.' || trimmedSegment === '..') {
      return 'filename must not contain traversal segments.';
    }
    const normalizedSegment = trimmedSegment
      .replace(/[ .]+$/, '')
      .toLowerCase();
    if (normalizedSegment === RESERVED_METADATA_SEGMENT) {
      return 'filename uses a reserved metadata name.';
    }
  }

  return undefined;
}

function isStagedPendingDelta(value: unknown): value is StagedPendingDelta {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (!('invocationId' in value) || typeof value.invocationId !== 'string') {
    return false;
  }
  if (
    !('delta' in value) ||
    typeof value.delta !== 'object' ||
    value.delta === null ||
    Array.isArray(value.delta)
  ) {
    return false;
  }
  for (const entry of Object.values(value.delta)) {
    if (typeof entry !== 'number' || !Number.isFinite(entry)) {
      return false;
    }
  }
  return true;
}

/**
 * A plugin that saves `inlineData` files embedded in user messages as
 * artifacts, replacing them with placeholder text and optional model-accessible
 * `fileData` references.
 *
 * Uses `Blob.displayName` as the artifact filename when present (supporting the
 * `user:` prefix for cross-session artifacts), falling back to a generated
 * filename when absent or whitespace-only. Pending artifact version deltas are
 * staged under a temporary internal session state key tagged with
 * `invocationId`, flushed to `actions.artifactDelta` in `beforeAgentCallback`,
 * and cleaned up by `afterRunCallback` and `onRunErrorCallback` for runs that
 * enter the runner lifecycle. Entries left behind by an abort or error before
 * the run lifecycle starts are ignored and cleared by `beforeAgentCallback` or
 * overwritten by a subsequent invocation's `onUserMessageCallback`.
 */
export class SaveFilesAsArtifactsPlugin extends BasePlugin {
  private readonly attachFileReference: boolean;
  private readonly pendingDeltaKey: string;

  /**
   * Initializes the save-files-as-artifacts plugin.
   *
   * @param options Configuration for plugin naming and file-reference attachment.
   */
  constructor(options: SaveFilesAsArtifactsPluginOptions = {}) {
    const name = options.name ?? DEFAULT_PLUGIN_NAME;
    super(name);
    this.attachFileReference = options.attachFileReference ?? true;
    this.pendingDeltaKey = tempInternalStateKey(`${name}_pending_delta`);
  }

  /**
   * Intercepts incoming user messages and persists `inlineData` parts to the
   * invocation's artifact service.
   */
  override async onUserMessageCallback({
    invocationContext,
    userMessage,
  }: {
    invocationContext: InvocationContext;
    userMessage: Content;
  }): Promise<Content | undefined> {
    if (!invocationContext.artifactService) {
      logger.warn(
        'Artifact service is not set. SaveFilesAsArtifactsPlugin will not be enabled.',
      );
      return undefined;
    }

    if (!userMessage.parts?.length) {
      return undefined;
    }

    const newParts: Part[] = [];
    const pendingDelta: Record<string, number> = {};
    let hasPendingDelta = false;
    let modified = false;
    const limitMb = MAX_INLINE_DATA_SIZE_BYTES / (1024 * 1024);

    for (let i = 0; i < userMessage.parts.length; i++) {
      const part = userMessage.parts[i];
      if (!part.inlineData) {
        newParts.push(part);
        continue;
      }

      const inlineData = part.inlineData;
      const rawDisplayName = inlineData.displayName;
      let fileName: string;

      if (!rawDisplayName?.trim()) {
        fileName = `artifact_${invocationContext.invocationId}_${i}`;
        logger.debug(
          `No displayName found; using generated filename: ${fileName}`,
        );
      } else {
        const validationError = validateDisplayName(rawDisplayName);
        if (validationError) {
          logger.warn(
            `Rejected artifact upload for part ${i}: ${validationError}`,
          );
          newParts.push({
            text: `[Upload Error: Invalid filename: ${validationError}]`,
          });
          modified = true;
          continue;
        }
        fileName = rawDisplayName;
      }

      const rawData = inlineData.data ?? '';
      if (rawData.length > MAX_BASE64_RAW_LENGTH) {
        const errorMessage = `File ${fileName} exceeds the maximum supported encoded payload length for the ${limitMb.toFixed(0)}MB limit. Please upload a smaller file.`;
        logger.warn(errorMessage);
        newParts.push({text: `[Upload Error: ${errorMessage}]`});
        modified = true;
        continue;
      }

      const fileSize = base64ByteLength(rawData);
      if (fileSize > MAX_INLINE_DATA_SIZE_BYTES) {
        const fileSizeMb = (fileSize / (1024 * 1024)).toFixed(2);
        const errorMessage = `File ${fileName} (${fileSizeMb} MB) exceeds the maximum supported size of ${limitMb.toFixed(0)}MB. Please upload a smaller file.`;
        logger.warn(errorMessage);
        newParts.push({text: `[Upload Error: ${errorMessage}]`});
        modified = true;
        continue;
      }

      try {
        const artifactCopy: Part = {
          ...part,
          inlineData: {...inlineData},
        };
        const version = await invocationContext.artifactService.saveArtifact({
          filename: fileName,
          artifact: artifactCopy,
        });

        newParts.push({text: `[Uploaded Artifact: "${fileName}"]`});

        if (this.attachFileReference) {
          const filePart = await this.buildFileReferencePart({
            invocationContext,
            filename: fileName,
            version,
            mimeType: inlineData.mimeType,
            displayName: fileName,
          });
          if (filePart) {
            newParts.push(filePart);
          }
        }

        defineOwnProperty(pendingDelta, fileName, version);
        hasPendingDelta = true;
        modified = true;
        logger.debug(`Successfully saved artifact: ${fileName}`);
      } catch (error: unknown) {
        logger.error(
          `Failed to save artifact for part ${i}: ${getErrorMessage(error)}`,
        );
        newParts.push(part);
      }
    }

    if (!modified) {
      return undefined;
    }

    if (hasPendingDelta) {
      const state = invocationContext.session.state;
      const existing = Object.hasOwn(state, this.pendingDeltaKey)
        ? state[this.pendingDeltaKey]
        : undefined;
      const merged: Record<string, number> = {};
      if (
        isStagedPendingDelta(existing) &&
        existing.invocationId === invocationContext.invocationId
      ) {
        for (const [key, version] of Object.entries(existing.delta)) {
          defineOwnProperty(merged, key, version);
        }
      }
      for (const [key, version] of Object.entries(pendingDelta)) {
        defineOwnProperty(merged, key, version);
      }
      const staged: StagedPendingDelta = {
        invocationId: invocationContext.invocationId,
        delta: merged,
      };
      defineStateProperty(state, this.pendingDeltaKey, staged);
    }

    return {role: userMessage.role, parts: newParts};
  }

  /**
   * Flushes staged artifact deltas for the current invocation into
   * `callbackContext.actions.artifactDelta` and removes the staged entry.
   */
  override async beforeAgentCallback({
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    const state = callbackContext.invocationContext.session.state;
    if (!Object.hasOwn(state, this.pendingDeltaKey)) {
      return undefined;
    }

    const rawStaged = state[this.pendingDeltaKey];
    this.clearPendingDelta(callbackContext.invocationContext);

    if (!isStagedPendingDelta(rawStaged)) {
      logger.warn(
        `Ignoring malformed pending artifact delta for plugin "${this.name}".`,
      );
      return undefined;
    }

    if (rawStaged.invocationId !== callbackContext.invocationId) {
      return undefined;
    }

    for (const [filename, version] of Object.entries(rawStaged.delta)) {
      defineOwnProperty(
        callbackContext.actions.artifactDelta,
        filename,
        version,
      );
    }

    return undefined;
  }

  /**
   * Removes any un-flushed staged artifact delta when the run finishes.
   */
  override async afterRunCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<void> {
    this.clearPendingDelta(invocationContext);
  }

  /**
   * Removes any un-flushed staged artifact delta when the run fails.
   */
  override async onRunErrorCallback({
    invocationContext,
  }: {
    invocationContext: InvocationContext;
    error: Error;
  }): Promise<void> {
    this.clearPendingDelta(invocationContext);
  }

  private clearPendingDelta(invocationContext: InvocationContext): void {
    const state = invocationContext.session?.state;
    if (state && Object.hasOwn(state, this.pendingDeltaKey)) {
      delete state[this.pendingDeltaKey];
    }
  }

  private async buildFileReferencePart({
    invocationContext,
    filename,
    version,
    mimeType,
    displayName,
  }: {
    invocationContext: InvocationContext;
    filename: string;
    version: number;
    mimeType?: string;
    displayName: string;
  }): Promise<Part | undefined> {
    const artifactService = invocationContext.artifactService;
    if (!artifactService) {
      return undefined;
    }

    try {
      const artifactVersion = await artifactService.getArtifactVersion({
        filename,
        version,
      });
      if (
        !artifactVersion?.canonicalUri ||
        !isModelAccessibleUri(artifactVersion.canonicalUri)
      ) {
        return undefined;
      }

      return {
        fileData: {
          fileUri: artifactVersion.canonicalUri,
          mimeType: mimeType || artifactVersion.mimeType,
          displayName,
        },
      };
    } catch (error: unknown) {
      logger.warn(
        `Failed to resolve artifact version for ${filename}: ${getErrorMessage(error)}`,
      );
      return undefined;
    }
  }
}
