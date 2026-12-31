/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content, FunctionDeclaration, Part, Type} from '@google/genai';

import {Context} from '../agents/context.js';
import {
  appendInstructions,
  isTransientUserContent,
  LlmRequest,
  markTransientUserContents,
} from '../models/llm_request.js';
import {base64ByteLength, base64Decode} from '../utils/env_aware_utils.js';
import {logger} from '../utils/logger.js';
import {
  BaseTool,
  RunAsyncToolRequest,
  ToolProcessLlmRequest,
} from './base_tool.js';

const GEMINI_SUPPORTED_INLINE_MIME_PREFIXES = ['image/', 'audio/', 'video/'];
const GEMINI_SUPPORTED_INLINE_MIME_TYPES = new Set(['application/pdf']);
const TEXT_LIKE_MIME_TYPES = new Set([
  'application/csv',
  'application/json',
  'application/xml',
]);

function normalizeMimeType(mimeType?: string): string | undefined {
  if (!mimeType) {
    return undefined;
  }
  return mimeType.split(';')[0].trim().toLowerCase();
}

function isInlineMimeTypeSupported(mimeType?: string): boolean {
  const normalized = normalizeMimeType(mimeType);
  if (!normalized) {
    return false;
  }
  return (
    GEMINI_SUPPORTED_INLINE_MIME_PREFIXES.some((prefix) =>
      normalized.startsWith(prefix),
    ) || GEMINI_SUPPORTED_INLINE_MIME_TYPES.has(normalized)
  );
}

/**
 * Returns a part that the model can read for the given artifact.
 *
 * Parts without inline data, and inline data that Gemini accepts (images,
 * audio, video and PDF), are returned as they are. Other inline data becomes a
 * text part: the decoded content for text-like types, and a placeholder for
 * binary or missing data.
 *
 * @param artifact The artifact to convert.
 * @param artifactName The artifact name used in the placeholder text.
 * @param options Optional settings controlling how inline media and file
 *   references are formatted.
 * @return The artifact itself, or a text part that replaces it.
 */
export function asSafePartForLlm(
  artifact: Part,
  artifactName: string,
  options?: {inlineMediaAsPlaceholder?: boolean},
): Part {
  if (
    options?.inlineMediaAsPlaceholder &&
    !artifact.inlineData &&
    artifact.fileData
  ) {
    const fileUri = artifact.fileData.fileUri || 'unknown';
    const mimeType =
      normalizeMimeType(artifact.fileData.mimeType) ||
      'application/octet-stream';
    return {
      text: `[Artifact: ${artifactName}, uri: ${fileUri}, type: ${mimeType}.]`,
    };
  }

  const inlineData = artifact.inlineData;
  if (!inlineData) {
    return artifact;
  }

  if (
    !options?.inlineMediaAsPlaceholder &&
    isInlineMimeTypeSupported(inlineData.mimeType)
  ) {
    return artifact;
  }

  const mimeType =
    normalizeMimeType(inlineData.mimeType) || 'application/octet-stream';
  const isTextLike =
    mimeType.startsWith('text/') || TEXT_LIKE_MIME_TYPES.has(mimeType);
  const data = inlineData.data;
  if (data === undefined || data === null || (!isTextLike && data === '')) {
    return {
      text: `[Artifact: ${artifactName}, type: ${mimeType}. No inline data was provided.]`,
    };
  }

  if (isTextLike) {
    if (data === '') {
      return {text: ''};
    }
    try {
      // Browsers decode with atob, which rejects the URL-safe alphabet that
      // Node's Buffer accepts. Map it to the standard one first.
      return {text: base64Decode(data.replace(/-/g, '+').replace(/_/g, '/'))};
    } catch {
      // window.atob rejects malformed base64. Use the placeholder below.
    }
  }

  const sizeKb = base64ByteLength(data) / 1024;
  return {
    text: `[Binary artifact: ${artifactName}, type: ${mimeType}, size: ${sizeKb.toFixed(1)} KB. Content cannot be displayed inline.]`,
  };
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

/**
 * A tool that loads the artifacts and adds them to the session.
 */
export class LoadArtifactsTool extends BaseTool {
  constructor() {
    super({
      name: 'load_artifacts',
      description: `Loads artifacts into the session for this request.\n\nNOTE: Call when you need access to artifacts (for example, uploads saved by the web UI).`,
    });
  }

  override _getDeclaration(): FunctionDeclaration | undefined {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: Type.OBJECT,
        properties: {
          artifact_names: {
            type: Type.ARRAY,
            items: {
              type: Type.STRING,
            },
            description: 'The names of the artifacts to load.',
          },
        },
      },
    };
  }

  override async runAsync({args}: RunAsyncToolRequest): Promise<unknown> {
    const rawArtifactNames =
      args?.['artifact_names'] === undefined ? [] : args['artifact_names'];
    if (!isStringArray(rawArtifactNames)) {
      return {
        error: "'artifact_names' must be an array of strings.",
        error_code: 'INVALID_ARGUMENTS',
      };
    }
    return {
      artifact_names: [...rawArtifactNames],
      status:
        'artifact contents temporarily inserted and removed. to access these artifacts, call load_artifacts tool again.',
    };
  }

  override async processLlmRequest(
    request: ToolProcessLlmRequest,
  ): Promise<void> {
    await super.processLlmRequest(request);
    await this.appendArtifactsToLlmRequest(
      request.toolContext,
      request.llmRequest,
    );
  }

  private async appendArtifactsToLlmRequest(
    toolContext: Context,
    llmRequest: LlmRequest,
  ): Promise<void> {
    if (!toolContext.invocationContext.artifactService) {
      return;
    }

    const artifactNames = await toolContext.listArtifacts();
    if (!artifactNames || artifactNames.length === 0) {
      return;
    }

    appendInstructions(llmRequest, [
      `You have a list of artifacts:\n  ${JSON.stringify(
        artifactNames,
      )}\n\n  When the user asks questions about any of the artifacts, you should call the\n  \`load_artifacts\` function to load the artifact. Always call load_artifacts\n  before answering questions related to the artifacts, regardless of whether the\n  artifacts have been loaded before. Do not depend on prior answers about the\n  artifacts.`,
    ]);

    const contents = llmRequest.contents;
    if (!contents || contents.length === 0) {
      return;
    }

    // Find the start index of the current turn.
    // A turn begins after the last completed model response (model message with text)
    // or at the latest user message that is not a tool response (user prompt).
    let startIndex = 0;
    for (let i = contents.length - 1; i >= 0; i--) {
      const content = contents[i];
      // Dynamic instructions and loader payloads are appended after the tool
      // result. Skip them so the current turn's function response is still found.
      if (isTransientUserContent(llmRequest, content)) {
        continue;
      }
      const hasFunctionResponse = content.parts?.some(
        (part) => part.functionResponse !== undefined,
      );
      const hasFunctionCall = content.parts?.some(
        (part) => part.functionCall !== undefined,
      );

      if (
        (content.role === 'model' && !hasFunctionCall) ||
        (content.role === 'user' && !hasFunctionResponse)
      ) {
        startIndex = i;
        break;
      }
    }

    const namesToLoad: string[] = [];
    for (let i = startIndex; i < contents.length; i++) {
      const content = contents[i];
      if (content.role === 'user' && content.parts) {
        for (const part of content.parts) {
          const functionResponse = part.functionResponse;
          if (functionResponse && functionResponse.name === this.name) {
            const response = functionResponse.response;
            const rawArtifactNames =
              response &&
              Object.hasOwn(response, 'artifact_names') &&
              response['artifact_names'] !== undefined
                ? response['artifact_names']
                : [];
            if (!isStringArray(rawArtifactNames)) {
              logger.warn(
                'Ignoring invalid artifact_names in load_artifacts response.',
              );
              continue;
            }
            for (const name of rawArtifactNames) {
              if (name && !namesToLoad.includes(name)) {
                namesToLoad.push(name);
              }
            }
          }
        }
      }
    }

    for (const artifactName of namesToLoad) {
      let artifact = await toolContext.loadArtifact(artifactName);

      if (!artifact && !artifactName.startsWith('user:')) {
        const prefixedName = `user:${artifactName}`;
        artifact = await toolContext.loadArtifact(prefixedName);
      }

      if (!artifact) {
        logger.warn(`Artifact "${artifactName}" not found, skipping`);
        continue;
      }

      const artifactPart = asSafePartForLlm(artifact, artifactName);

      const artifactContent: Content = {
        role: 'user',
        parts: [{text: `Artifact ${artifactName} is:`}, artifactPart],
      };
      llmRequest.contents.push(artifactContent);
      markTransientUserContents(llmRequest, [artifactContent]);
    }
  }
}

/**
 * A global instance of {@link LoadArtifactsTool}.
 */
export const LOAD_ARTIFACTS = new LoadArtifactsTool();
