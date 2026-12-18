/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Type} from '@google/genai';
import {requireAgent} from '../../agents/invocation_context.js';
import {internalStateKey} from '../../sessions/internal_state.js';
import type {Skill} from '../../skills/skill.js';
import {recordSkillActivity} from '../../telemetry/api/instrumentation.js';
import {experimental} from '../../utils/experimental.js';
import {BaseTool, RunAsyncToolRequest} from '../base_tool.js';
import {safeFormatError} from './log_utils.js';
import type {SkillToolset} from './skill_toolset.js';

function listSkillResources(skill: Skill): string[] {
  const {references, assets, scripts} = skill.resources ?? {};
  return [
    ...Object.keys(references ?? {}).map((name) => `references/${name}`),
    ...Object.keys(assets ?? {}).map((name) => `assets/${name}`),
    ...Object.keys(scripts ?? {}).map((name) => `scripts/${name}`),
  ];
}

@experimental
export class LoadSkillTool extends BaseTool {
  constructor(private toolset: SkillToolset) {
    super({
      name: 'load_skill',
      description: 'Loads the SKILL.md instructions for a given skill.',
    });
  }

  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: Type.OBJECT,
        properties: {
          name: {
            type: Type.STRING,
            description: 'The name of the skill to load.',
          },
        },
        required: ['name'],
      },
    };
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    const skillName = args['name'];
    if (typeof skillName !== 'string' || !skillName) {
      return {
        error: 'Skill name is required.',
        error_code: 'MISSING_SKILL_NAME',
      };
    }

    const skillActivity = recordSkillActivity({kind: 'load', skillName});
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

    // Record skill activation in agent state
    const agentName = requireAgent(toolContext.invocationContext).name;
    const stateKey = internalStateKey(`activated_skill_${agentName}`);

    const rawActivated = toolContext.state.get<unknown>(stateKey);
    const currentActivated = Array.isArray(rawActivated)
      ? rawActivated.filter((s): s is string => typeof s === 'string')
      : [];
    if (!currentActivated.includes(skillName)) {
      toolContext.state.set(stateKey, [...currentActivated, skillName]);
    }

    const resources = listSkillResources(skill);
    return {
      skill_name: skillName,
      instructions: skill.instructions,
      frontmatter: skill.frontmatter,
      ...(resources.length > 0 ? {resources} : {}),
    };
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return BaseTool.detectTruthyErrorField(response, 'TOOL_ERROR');
  }
}
