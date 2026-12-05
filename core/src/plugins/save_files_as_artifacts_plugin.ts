/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type Content, createPartFromText, type Part} from '@google/genai';

import type {BaseAgent} from '../agents/base_agent.js';
import type {Context} from '../agents/context.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {
  defineStateProperty,
  tempInternalStateKey,
} from '../sessions/internal_state.js';
import {base64ByteLength} from '../utils/env_aware_utils.js';
import {describeValueType, getErrorMessage} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {BasePlugin} from './base_plugin.js';

/**
 * URI schemes accessible directly to model connectors. Vertex exposes `gs://`
 * while hosted endpoints use HTTP/HTTPS.
 */
const MODEL_ACCESSIBLE_URI_SCHEMES = new Set(['gs:', 'https:', 'http:']);

/**
 * Maximum byte length accepted for inline data parts (20 MB, matching the
 * Gemini API inline file limit).
 */
const MAX_INLINE_DATA_SIZE_BYTES = 20 * 1024 * 1024;

/**
 * Configuration options for {@link SaveFilesAsArtifactsPlugin}.
 */
export interface SaveFilesAsArtifactsPluginOptions {
  /**
   * The name of the plugin instance. Defaults to
   * `'save_files_as_artifacts_plugin'`.
   */
  name?: string;

  /**
   * Whether to attach a `fileData` reference part to the user message when
   * the saved artifact version provides a model-accessible `canonicalUri`.
   * Defaults to `true`.
   */
  attachFileReference?: boolean;
}

function isModelAccessibleUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    return MODEL_ACCESSIBLE_URI_SCHEMES.has(parsed.protocol.toLowerCase());
  } catch {
    return false;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  if (!isPlainRecord(value)) {
    return false;
  }
  return Object.values(value).every(
    (v) => typeof v === 'number' && Number.isFinite(v),
  );
}

/**
 * A plugin that saves files embedded as `inlineData` in user messages as
 * artifacts, replacing them with a text placeholder and an optional file
 * reference.
 *
 * Uses `inlineData.displayName` as the filename when present (falling back to
 * `artifact_<invocationId>_<index>`). By default artifacts are session-scoped;
 * prefix the display name with `"user:"` for cross-session persistence.
 */
export class SaveFilesAsArtifactsPlugin extends BasePlugin {
  private readonly attachFileReference: boolean;
  private readonly pendingDeltaKey: string;

  constructor(options: SaveFilesAsArtifactsPluginOptions = {}) {
    const {
      name = 'save_files_as_artifacts_plugin',
      attachFileReference = true,
    } = options;
    super(name);
    this.attachFileReference = attachFileReference;
    this.pendingDeltaKey = tempInternalStateKey(`${this.name}_pending_delta`);
  }

  /**
   * Saves inline file parts in incoming user messages as session artifacts and
   * replaces them with placeholders and optional model-accessible file
   * references.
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
    let modified = false;

    for (let i = 0; i < userMessage.parts.length; i++) {
      const part = userMessage.parts[i];
      const inlineData = part.inlineData;
      if (!inlineData) {
        newParts.push(part);
        continue;
      }

      try {
        const fileSize = inlineData.data
          ? base64ByteLength(inlineData.data)
          : 0;

        let fileName = inlineData.displayName;
        if (!fileName) {
          fileName = `artifact_${invocationContext.invocationId}_${i}`;
          logger.info(
            `No displayName found, using generated filename: ${fileName}`,
          );
        }
        const displayName = fileName;

        if (fileSize > MAX_INLINE_DATA_SIZE_BYTES) {
          const fileSizeMb = (fileSize / (1024 * 1024)).toFixed(2);
          const limitMb = Math.round(
            MAX_INLINE_DATA_SIZE_BYTES / (1024 * 1024),
          );
          const errorMessage =
            `File ${displayName} (${fileSizeMb} MB) exceeds the ` +
            `maximum supported size of ${limitMb}MB. Please upload a smaller file.`;
          logger.warn(errorMessage);
          newParts.push(createPartFromText(`[Upload Error: ${errorMessage}]`));
          modified = true;
          continue;
        }

        // Shallow-copy the part and blob so downstream edits to userMessage
        // cannot mutate the stored artifact.
        const artifactCopy: Part = {
          ...part,
          inlineData: {...inlineData},
        };
        const version = await invocationContext.artifactService.saveArtifact({
          filename: fileName,
          artifact: artifactCopy,
        });

        newParts.push(
          createPartFromText(`[Uploaded Artifact: "${displayName}"]`),
        );

        if (this.attachFileReference) {
          const filePart = await this.buildFileReferencePart({
            invocationContext,
            filename: fileName,
            version,
            mimeType: inlineData.mimeType,
            displayName,
          });
          if (filePart) {
            newParts.push(filePart);
          }
        }

        defineStateProperty(pendingDelta, fileName, version);
        modified = true;
        logger.info(`Successfully saved artifact: ${fileName}`);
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

    if (Object.keys(pendingDelta).length > 0) {
      const state = invocationContext.session.state;
      const existing = state[this.pendingDeltaKey];
      const merged: Record<string, number> = isNumberRecord(existing)
        ? {...existing}
        : {};
      for (const [key, version] of Object.entries(pendingDelta)) {
        defineStateProperty(merged, key, version);
      }
      defineStateProperty(state, this.pendingDeltaKey, merged);
    }

    return {
      ...userMessage,
      parts: newParts,
    };
  }

  /**
   * Flushes pending artifact version deltas into the agent's event actions.
   */
  override async beforeAgentCallback({
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    const pendingDelta = callbackContext.state.get<unknown>(
      this.pendingDeltaKey,
    );
    if (
      pendingDelta === undefined ||
      (isPlainRecord(pendingDelta) && Object.keys(pendingDelta).length === 0)
    ) {
      return undefined;
    }

    try {
      if (!isNumberRecord(pendingDelta)) {
        logger.warn(
          `Incompatible pending delta type for ${this.pendingDeltaKey}: ${describeValueType(pendingDelta)}`,
        );
        return undefined;
      }
      for (const [filename, version] of Object.entries(pendingDelta)) {
        defineStateProperty(
          callbackContext.actions.artifactDelta,
          filename,
          version,
        );
      }
    } finally {
      callbackContext.state.set(this.pendingDeltaKey, {});
    }

    return undefined;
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

    let artifactVersion;
    try {
      artifactVersion = await artifactService.getArtifactVersion({
        filename,
        version,
      });
    } catch (error: unknown) {
      logger.warn(
        `Failed to resolve artifact version for ${filename}: ${getErrorMessage(error)}`,
      );
      return undefined;
    }

    if (
      !artifactVersion?.canonicalUri ||
      !isModelAccessibleUri(artifactVersion.canonicalUri)
    ) {
      return undefined;
    }

    const resolvedMimeType = mimeType || artifactVersion.mimeType;
    return {
      fileData: {
        fileUri: artifactVersion.canonicalUri,
        ...(resolvedMimeType ? {mimeType: resolvedMimeType} : {}),
        displayName,
      },
    };
  }
}
