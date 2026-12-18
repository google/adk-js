/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {Context} from '../../agents/context.js';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {BaseCodeExecutor} from '../../code_executors/base_code_executor.js';
import {appendInstructions, LlmRequest} from '../../models/llm_request.js';
import {internalStateKey} from '../../sessions/internal_state.js';
import {formatSkillsAsXml} from '../../skills/prompt.js';
import {Skill} from '../../skills/skill.js';
import {SkillRegistry} from '../../skills/skill_registry.js';
import {experimental} from '../../utils/experimental.js';
import {logger} from '../../utils/logger.js';
import {BaseTool, isBaseTool} from '../base_tool.js';
import {BaseToolset, isBaseToolset} from '../base_toolset.js';
import {ListSkillsTool} from './list_skills_tool.js';
import {LoadSkillResourceTool} from './load_skill_resource_tool.js';
import {LoadSkillTool} from './load_skill_tool.js';
import {safeFormatError, sanitizeForLog} from './log_utils.js';
import {RunSkillInlineScriptTool} from './run_skill_inline_script_tool.js';
import {RunSkillScriptTool} from './run_skill_script_tool.js';
import {SearchSkillsTool} from './search_skills_tool.js';

export const DEFAULT_SKILL_SYSTEM_INSTRUCTION = `You can use specialized 'skills' to help you with complex tasks. You MUST use the skill tools to interact with these skills.

Skills are folders of instructions and resources that extend your capabilities for specialized tasks. Each skill folder contains:
- **SKILL.md** (required): The main instruction file with skill metadata and detailed markdown instructions.
- **references/** (Optional): Additional documentation or examples for skill usage.
- **assets/** (Optional): Templates, scripts or other resources used by the skill.
- **scripts/** (Optional): Executable scripts that can be run via bash.

This is very important:

1. If a skill seems relevant to the current user query, you MUST use the \`load_skill\` tool with \`name="<SKILL_NAME>"\` to read its full instructions before proceeding.
2. Once you have read the instructions, follow them exactly as documented before replying to the user. For example, If the instruction lists multiple steps, please make sure you complete all of them in order.
3. The \`load_skill_resource\` tool is for viewing files within a skill's directory (e.g., \`references/*\`, \`assets/*\`, \`scripts/*\`). Do NOT use other tools to access these files.
4. Use \`run_skill_script\` to run scripts from a skill's \`scripts/\` directory. Use \`load_skill_resource\` to view script content first if needed.
`;

export interface SkillSystemInstructionContext {
  skills: Skill[];
  skillsXml: string;
  hasRegistry: boolean;
  toolContext: Context;
}

export type SkillSystemInstructionProvider = (
  context: SkillSystemInstructionContext,
) => string | null | undefined | Promise<string | null | undefined>;

export interface SkillToolsetOptions {
  codeExecutor?: BaseCodeExecutor;
  additionalTools?: Array<BaseTool | BaseToolset>;
  registry?: SkillRegistry;
  /**
   * Whether to expose the `run_skill_inline_script` tool, which executes
   * model-provided script content in the configured code executor. This is
   * disabled by default because arbitrary inline-script execution is a
   * sensitive capability; opt in explicitly by setting this to `true`.
   * Execution additionally remains gated behind a human-in-the-loop
   * confirmation.
   */
  allowInlineScripts?: boolean;
  /**
   * Directory that files produced by `run_skill_script` /
   * `run_skill_inline_script` are written into. Output file names come from
   * the executed script, so this must be a directory dedicated to
   * throwaway script output — never the application's working directory or
   * a source tree.
   *
   * Defaults to a private, randomly named directory created under the OS
   * temp dir on first use. Nothing removes that directory: `close()` runs
   * once per invocation on a toolset instance that concurrent invocations
   * share (see `Runner`), so it cannot tell whose output is still in use.
   * Set this to own the location and the lifetime of the output.
   */
  scriptOutputDir?: string;
  /**
   * Customizes or disables the system instruction appended by
   * `processLlmRequest`.
   *
   * - `undefined` (default): appends `DEFAULT_SKILL_SYSTEM_INSTRUCTION`, the
   *   `<available_skills>` XML block, and (when `registry` is configured) the
   *   `search_skills` hint.
   * - `string`: replaces `DEFAULT_SKILL_SYSTEM_INSTRUCTION` with the provided
   *   string while still appending the `<available_skills>` XML block and
   *   optional registry hint. Pass `''` to omit the default prose while keeping
   *   the `<available_skills>` XML block.
   * - `false` or `null`: disables appending any skill instructions or XML in
   *   `processLlmRequest`.
   * - function (`SkillSystemInstructionProvider`): called on each
   *   `processLlmRequest` with `{skills, skillsXml, hasRegistry, toolContext}`
   *   and returns the complete instruction string to append, or `null` /
   *   `undefined` / `''` to skip appending.
   */
  systemInstruction?: string | false | null | SkillSystemInstructionProvider;
  /**
   * Whether to expose the `list_skills` tool. Defaults to `true`.
   * Set to `false` when the `<available_skills>` system instruction already
   * enumerates the available skills and `list_skills` is unnecessary.
   */
  includeListSkills?: boolean;
}

const MAX_LOG_ERROR_LENGTH = 256;
const MAX_TOOL_CACHE_ENTRIES = 256;

function buildToolCacheKey({
  context,
  agentName,
  activatedSkills,
}: {
  context: ReadonlyContext;
  agentName: string;
  activatedSkills: readonly string[];
}): string {
  return JSON.stringify([
    context.invocationContext?.appName ?? null,
    context.userId ?? null,
    context.sessionId ?? null,
    agentName,
    activatedSkills,
  ]);
}

@experimental
export class SkillToolset extends BaseToolset {
  public skills: Record<string, Skill>;
  private tools: BaseTool[];
  public additionalTools: Array<BaseTool | BaseToolset>;
  public codeExecutor?: BaseCodeExecutor;
  public registry?: SkillRegistry;
  private readonly scriptOutputDir?: string;
  private readonly systemInstruction?:
    string | false | null | SkillSystemInstructionProvider;
  private toolCache = new Map<string, BaseTool[]>();
  private fetchedSkillCache = new Map<string, Map<string, Skill>>();
  private tempOutputDir?: Promise<string>;

  constructor(
    skills: Record<string, Skill> | Skill[],
    options: SkillToolsetOptions = {},
  ) {
    super([], 'adk_skill_toolset');
    this.skills = Object.create(null);
    if (Array.isArray(skills)) {
      for (const skill of skills) {
        this.skills[skill.frontmatter.name] = skill;
      }
    } else {
      for (const [name, skill] of Object.entries(skills)) {
        this.skills[name] = skill;
      }
    }
    this.codeExecutor = options.codeExecutor;
    this.additionalTools = options.additionalTools || [];
    this.registry = options.registry;
    this.scriptOutputDir = options.scriptOutputDir;
    this.systemInstruction = options.systemInstruction;

    this.tools = [];
    if (options.includeListSkills !== false) {
      this.tools.push(new ListSkillsTool(this));
    }
    this.tools.push(
      new LoadSkillTool(this),
      new LoadSkillResourceTool(this),
      new RunSkillScriptTool(this),
    );

    // Inline-script execution is opt-in: only expose the tool when explicitly
    // enabled, so agents are secure-by-default.
    if (options.allowInlineScripts) {
      this.tools.push(new RunSkillInlineScriptTool(this));
    }

    if (this.registry) {
      this.tools.push(new SearchSkillsTool(this));
    }
  }

  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    const dynamicTools = await this.resolveAdditionalTools(context);
    return [...this.tools, ...dynamicTools];
  }

  override async close(): Promise<void> {
    this.toolCache.clear();
    this.fetchedSkillCache.clear();
    await this.registry?.close?.();
  }

  getSkill(name: string): Skill | undefined {
    if (
      typeof name !== 'string' ||
      !name ||
      typeof this.skills !== 'object' ||
      this.skills === null
    ) {
      return undefined;
    }
    return Object.hasOwn(this.skills, name) ? this.skills[name] : undefined;
  }

  /**
   * Resolves the directory that script output files are materialized into.
   *
   * Script output file names are attacker-influenced (a prompt-injected skill
   * controls what its script writes), so they must never be resolved against
   * the host application's working directory. When no `scriptOutputDir` was
   * configured this hands back a private temp directory instead, created once
   * and reused for the lifetime of the toolset.
   */
  getScriptOutputDir(): Promise<string> {
    if (this.scriptOutputDir) {
      // mkdir is idempotent, so it can just run per call; only the temp
      // directory needs to be remembered, since its name is generated.
      const dir = path.resolve(this.scriptOutputDir);
      return fs.mkdir(dir, {recursive: true}).then(() => dir);
    }

    // mkdtemp names the directory itself and creates it exclusively at 0o700,
    // so another local user can neither predict the path nor pre-create it as
    // a symlink to somewhere else.
    return (this.tempOutputDir ??= fs.mkdtemp(
      path.join(os.tmpdir(), 'adk_skill_script_output_'),
    ));
  }

  async getOrFetchSkill(
    name: string,
    invocationId?: string,
  ): Promise<Skill | undefined> {
    if (typeof name !== 'string' || !name) {
      return undefined;
    }
    const localSkill = this.getSkill(name);
    if (localSkill) {
      return localSkill;
    }
    if (!this.registry) {
      return undefined;
    }

    const contextKey = invocationId || 'default';
    if (!this.fetchedSkillCache.has(contextKey)) {
      this.fetchedSkillCache.set(contextKey, new Map());
    }

    const cache = this.fetchedSkillCache.get(contextKey)!;
    if (cache.has(name)) {
      return cache.get(name)!;
    }

    try {
      const skill = await this.registry.getSkill(name);
      cache.set(name, skill);
      return skill;
    } catch (e: unknown) {
      logger.warn(
        `Failed to fetch skill ${sanitizeForLog(name)} from registry: ${sanitizeForLog(safeFormatError(e), MAX_LOG_ERROR_LENGTH)}`,
      );
      throw e;
    }
  }

  override async processLlmRequest(
    toolContext: Context,
    llmRequest: LlmRequest,
  ): Promise<void> {
    await super.processLlmRequest(toolContext, llmRequest);

    if (this.systemInstruction === false || this.systemInstruction === null) {
      return;
    }

    const skills = Object.values(this.skills);
    const skillsXml = formatSkillsAsXml(skills);

    if (typeof this.systemInstruction === 'function') {
      const custom = await this.systemInstruction({
        skills,
        skillsXml,
        hasRegistry: Boolean(this.registry),
        toolContext,
      });
      if (custom) {
        appendInstructions(llmRequest, [custom]);
      }
      return;
    }

    const baseInstruction =
      this.systemInstruction !== undefined
        ? this.systemInstruction
        : DEFAULT_SKILL_SYSTEM_INSTRUCTION;

    const instructions: string[] = [];
    if (baseInstruction) {
      instructions.push(baseInstruction);
    }
    instructions.push(skillsXml);

    if (this.registry) {
      instructions.push(
        '\nIf the locally available skills are not sufficient to complete your task, you can use the `search_skills` tool to discover additional skills from the registry.',
      );
    }

    appendInstructions(llmRequest, instructions);
  }

  private getCachedTools(cacheKey: string): BaseTool[] | undefined {
    const cached = this.toolCache.get(cacheKey);
    if (cached === undefined) {
      return undefined;
    }
    this.toolCache.delete(cacheKey);
    this.toolCache.set(cacheKey, cached);
    return cached;
  }

  private setCachedTools(cacheKey: string, tools: BaseTool[]): void {
    if (this.toolCache.has(cacheKey)) {
      this.toolCache.delete(cacheKey);
    } else if (this.toolCache.size >= MAX_TOOL_CACHE_ENTRIES) {
      const oldestKey = this.toolCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.toolCache.delete(oldestKey);
      }
    }
    this.toolCache.set(cacheKey, tools);
  }

  private async resolveAdditionalTools(
    context?: ReadonlyContext,
  ): Promise<BaseTool[]> {
    if (!context) return [];

    const agentName = context.agentName;
    const stateKey = internalStateKey(`activated_skill_${agentName}`);
    const rawActivated = context.state.get<unknown>(stateKey);
    const activatedSkills = Array.isArray(rawActivated)
      ? rawActivated.filter((s): s is string => typeof s === 'string')
      : [];

    if (activatedSkills.length === 0) return [];

    const cacheKey = buildToolCacheKey({context, agentName, activatedSkills});
    const cachedTools = this.getCachedTools(cacheKey);
    if (cachedTools !== undefined) {
      return cachedTools;
    }

    const additionalToolNames = new Set<string>();
    for (const skillName of activatedSkills) {
      const skill = await this.getOrFetchSkill(skillName, context.invocationId);
      const metadata = skill?.frontmatter.metadata;
      if (
        typeof metadata === 'object' &&
        metadata !== null &&
        Object.hasOwn(metadata, 'adk_additional_tools')
      ) {
        const tools = metadata['adk_additional_tools'];
        if (Array.isArray(tools)) {
          for (const toolName of tools) {
            if (typeof toolName === 'string') {
              additionalToolNames.add(toolName);
            }
          }
        }
      }
    }

    if (additionalToolNames.size === 0) {
      this.setCachedTools(cacheKey, []);
      return [];
    }

    const candidateTools = new Map<string, BaseTool>();
    for (const toolUnion of this.additionalTools) {
      if (isBaseTool(toolUnion)) {
        if (candidateTools.has(toolUnion.name)) {
          throw new Error(`Duplicate tool name: ${toolUnion.name}`);
        }

        candidateTools.set(toolUnion.name, toolUnion);
      } else if (isBaseToolset(toolUnion)) {
        const tsTools =
          typeof toolUnion.getToolsWithPrefix === 'function'
            ? await toolUnion.getToolsWithPrefix(context)
            : await toolUnion.getTools(context);

        for (const t of tsTools) {
          if (candidateTools.has(t.name)) {
            throw new Error(`Duplicate tool name: ${t.name}`);
          }

          candidateTools.set(t.name, t);
        }
      }
    }

    const resolvedTools: BaseTool[] = [];
    const existingNames = new Set(this.tools.map((t) => t.name));

    for (const name of additionalToolNames) {
      const tool = candidateTools.get(name);
      if (tool && !existingNames.has(tool.name)) {
        resolvedTools.push(tool);
        existingNames.add(tool.name);
      }
    }

    this.setCachedTools(cacheKey, resolvedTools);
    return resolvedTools;
  }
}
