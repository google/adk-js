/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Type} from '@google/genai';
import path from 'node:path';
import {
  lastNonTransientContent,
  markTransientUserContents,
} from '../../models/llm_request.js';
import {recordSkillActivity} from '../../telemetry/api/instrumentation.js';
import {experimental} from '../../utils/experimental.js';
import {guessMimeType} from '../../utils/file_utils.js';
import {
  BaseTool,
  RunAsyncToolRequest,
  ToolProcessLlmRequest,
} from '../base_tool.js';
import {safeFormatError} from './log_utils.js';
import type {SkillToolset} from './skill_toolset.js';

const BINARY_FILE_DETECTED_MSG =
  'Binary file detected. The content has been injected into the conversation history for you to analyze.';

function getOwnResource<T>(
  record: Record<string, T> | null | undefined,
  key: string,
): T | undefined {
  return typeof record === 'object' &&
    record !== null &&
    Object.hasOwn(record, key)
    ? record[key]
    : undefined;
}

@experimental
export class LoadSkillResourceTool extends BaseTool {
  constructor(private toolset: SkillToolset) {
    super({
      name: 'load_skill_resource',
      description:
        'Loads a resource file (from references/, assets/, or scripts/) from within a skill.',
    });
  }

  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: Type.OBJECT,
        properties: {
          skill_name: {
            type: Type.STRING,
            description: 'The name of the skill.',
          },
          path: {
            type: Type.STRING,
            description:
              "The relative path to the resource (e.g., 'references/my_doc.md', 'assets/template.txt', or 'scripts/setup.sh').",
          },
        },
        required: ['skill_name', 'path'],
      },
    };
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    const skillName = args['skill_name'];
    const rawResourcePath = args['path'];

    if (typeof skillName !== 'string' || !skillName) {
      return {
        error: 'Skill name is required.',
        error_code: 'MISSING_SKILL_NAME',
      };
    }
    if (typeof rawResourcePath !== 'string' || !rawResourcePath) {
      return {
        error: 'Resource path is required.',
        error_code: 'MISSING_RESOURCE_PATH',
      };
    }

    const resourcePath = path.posix.normalize(rawResourcePath);

    const skillActivity = recordSkillActivity({
      kind: 'resource',
      skillName,
      resourcePath,
    });
    let skill;
    try {
      skill = await this.toolset.getOrFetchSkill(
        skillName,
        toolContext.invocationId,
      );
    } catch (e: unknown) {
      return {
        error: `Failed to fetch skill '${skillName}' from registry: ${safeFormatError(e)}`,
        error_code: 'REGISTRY_ERROR',
      };
    }

    if (!skill) {
      return {
        error: `Skill '${skillName}' not found.`,
        error_code: 'SKILL_NOT_FOUND',
      };
    }
    skillActivity.recordSkill(skill);

    let content: string | Buffer | undefined;
    const skillResources = skill.resources || {};

    if (resourcePath.startsWith('references/')) {
      const refName = resourcePath.substring('references/'.length);
      content = getOwnResource(skillResources.references, refName);
    } else if (resourcePath.startsWith('assets/')) {
      const assetName = resourcePath.substring('assets/'.length);
      content = getOwnResource(skillResources.assets, assetName);
    } else if (resourcePath.startsWith('scripts/')) {
      const scriptName = resourcePath.substring('scripts/'.length);
      const script = getOwnResource(skillResources.scripts, scriptName);
      if (script) {
        content = script.src;
      }
    } else {
      return {
        error: "Path must start with 'references/', 'assets/', or 'scripts/'.",
        error_code: 'INVALID_RESOURCE_PATH',
      };
    }

    if (content === undefined) {
      return {
        error: `Resource '${resourcePath}' not found in skill '${skillName}'.`,
        error_code: 'RESOURCE_NOT_FOUND',
      };
    }

    if (Buffer.isBuffer(content)) {
      return {
        skill_name: skillName,
        path: resourcePath,
        status: BINARY_FILE_DETECTED_MSG,
      };
    }

    return {
      skill_name: skillName,
      path: resourcePath,
      content,
    };
  }

  override async processLlmRequest(
    request: ToolProcessLlmRequest,
  ): Promise<void> {
    await super.processLlmRequest(request);

    const llmRequest = request.llmRequest;
    if (!llmRequest.contents || llmRequest.contents.length === 0) {
      return;
    }

    const lastContent = lastNonTransientContent(llmRequest);
    if (!lastContent || lastContent.role !== 'user' || !lastContent.parts) {
      return;
    }

    for (const part of lastContent.parts) {
      if (part.functionResponse && part.functionResponse.name === this.name) {
        const response =
          (part.functionResponse.response as Record<string, unknown>) || {};
        if (response['status'] === BINARY_FILE_DETECTED_MSG) {
          const skillName = response['skill_name'];
          const resourcePath = response['path'];
          if (
            typeof skillName !== 'string' ||
            !skillName ||
            typeof resourcePath !== 'string' ||
            !resourcePath
          ) {
            continue;
          }

          let skill;
          try {
            skill = await this.toolset.getOrFetchSkill(
              skillName,
              request.toolContext.invocationId,
            );
          } catch (_e: unknown) {
            continue;
          }
          if (!skill) continue;
          const skillResources = skill.resources || {};

          let content: string | Buffer | undefined;
          if (resourcePath.startsWith('references/')) {
            content = getOwnResource(
              skillResources.references,
              resourcePath.substring('references/'.length),
            );
          } else if (resourcePath.startsWith('assets/')) {
            content = getOwnResource(
              skillResources.assets,
              resourcePath.substring('assets/'.length),
            );
          }

          if (Buffer.isBuffer(content)) {
            const mimeType = guessMimeType(resourcePath);
            const binaryContent = {
              role: 'user' as const,
              parts: [
                {text: `The content of binary file '${resourcePath}' is:`},
                {
                  inlineData: {
                    data: content.toString('base64'),
                    mimeType: mimeType,
                  },
                },
              ],
            };
            llmRequest.contents.push(binaryContent);
            markTransientUserContents(llmRequest, [binaryContent]);
          }
        }
      }
    }
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return BaseTool.detectTruthyErrorField(response, 'TOOL_ERROR');
  }
}
