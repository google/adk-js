/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type ConversationScenario,
  type EvalCase,
  getEvalSetsManager,
  InputValidationError,
  loadDotenvForAgent,
  NotFoundError,
} from '@google/adk';
import {
  parseConversationScenariosJson,
  parseSessionInputJson,
} from '@google/adk/internal';
import {createHash} from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {getErrnoCode} from '../utils/error_utils.js';

/** Options for {@link createEvalSet}. */
export interface CreateEvalSetOptions {
  /** Path to the agent directory. */
  readonly agentModuleFilePath: string;
  /** Identifier of the eval set to create. */
  readonly evalSetId: string;
  /** Optional eval storage URI (`gs://` or `file://`). */
  readonly evalStorageUri?: string;
}

/** Options for {@link addEvalCase}. */
export interface AddEvalCaseOptions {
  /** Path to the agent directory. */
  readonly agentModuleFilePath: string;
  /** Identifier of the target eval set. */
  readonly evalSetId: string;
  /** Path to a JSON file containing `ConversationScenarios`. */
  readonly scenariosFile: string;
  /** Path to a JSON file containing `EvalSessionInput`. */
  readonly sessionInputFile?: string;
  /** Optional eval storage URI (`gs://` or `file://`). */
  readonly evalStorageUri?: string;
}

function assertExistingPath({
  targetPath,
  label,
  kind,
}: {
  targetPath: string;
  label: string;
  kind: 'directory' | 'file';
}): string {
  if (targetPath.trim() === '') {
    throw new InputValidationError(`${label} must be a non-empty path.`);
  }
  const resolved = path.resolve(targetPath);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new InputValidationError(`${label} does not exist: ${targetPath}`, {
        cause: error,
      });
    }
    throw error;
  }
  const matchesKind = kind === 'directory' ? stat.isDirectory() : stat.isFile();
  if (!matchesKind) {
    throw new InputValidationError(`${label} must be a ${kind}: ${targetPath}`);
  }
  return resolved;
}

/**
 * Creates an empty eval set for the agent directory at `agentModuleFilePath`.
 */
export async function createEvalSet(
  options: CreateEvalSetOptions,
): Promise<void> {
  const absPath = assertExistingPath({
    targetPath: options.agentModuleFilePath,
    label: 'agent_module_file_path',
    kind: 'directory',
  });
  const appName = path.basename(absPath);
  const agentsDir = path.dirname(absPath);
  loadDotenvForAgent(appName, agentsDir);
  const evalSetsManager = await getEvalSetsManager({
    evalStorageUri: options.evalStorageUri,
    agentsDir,
  });

  await evalSetsManager.createEvalSet(appName, options.evalSetId);
  process.stdout.write(
    `Eval set '${options.evalSetId}' created for app '${appName}'.\n`,
  );
}

function encodeAsciiJsonString(value: string): string {
  return JSON.stringify(value).replace(
    /[\u007f-\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

function computeScenarioEvalId(scenario: ConversationScenario): string {
  const canonical = `{"conversation_plan": ${encodeAsciiJsonString(scenario.conversationPlan)}, "starting_prompt": ${encodeAsciiJsonString(scenario.startingPrompt)}}`;
  return createHash('sha256')
    .update(canonical, 'utf-8')
    .digest('hex')
    .slice(0, 8);
}

/**
 * Adds scenario-based eval cases from `scenariosFile` into an existing eval
 * set, skipping cases whose deterministic scenario hash already exists.
 *
 * Each `evalId` is the first 8 hex characters of the SHA-256 digest of the
 * canonical ASCII-escaped JSON (`{"conversation_plan": ..., "starting_prompt": ...}`),
 * matching the cross-CLI scenario hash format so shared eval stores deduplicate
 * identical scenarios.
 */
export async function addEvalCase(options: AddEvalCaseOptions): Promise<void> {
  if (!options.sessionInputFile || options.sessionInputFile.trim() === '') {
    throw new InputValidationError('--session_input_file is required.');
  }

  const absPath = assertExistingPath({
    targetPath: options.agentModuleFilePath,
    label: 'agent_module_file_path',
    kind: 'directory',
  });
  const absScenariosFile = assertExistingPath({
    targetPath: options.scenariosFile,
    label: 'scenarios_file',
    kind: 'file',
  });
  const absSessionInputFile = assertExistingPath({
    targetPath: options.sessionInputFile,
    label: 'session_input_file',
    kind: 'file',
  });

  const sessionInput = parseSessionInputJson(
    fs.readFileSync(absSessionInputFile, 'utf-8'),
  );
  const conversationScenarios = parseConversationScenariosJson(
    fs.readFileSync(absScenariosFile, 'utf-8'),
  );

  const appName = path.basename(absPath);
  const agentsDir = path.dirname(absPath);
  loadDotenvForAgent(appName, agentsDir);
  const evalSetsManager = await getEvalSetsManager({
    evalStorageUri: options.evalStorageUri,
    agentsDir,
  });

  const existingEvalSet = await evalSetsManager.getEvalSet(
    appName,
    options.evalSetId,
  );
  if (existingEvalSet === undefined) {
    throw new NotFoundError(`Eval set \`${options.evalSetId}\` not found.`);
  }

  for (const scenario of conversationScenarios.scenarios) {
    const evalId = computeScenarioEvalId(scenario);
    const evalCase: EvalCase = {
      evalId,
      conversationScenario: scenario,
      sessionInput,
      creationTimestamp: Date.now() / 1000,
    };

    const existing = await evalSetsManager.getEvalCase(
      appName,
      options.evalSetId,
      evalId,
    );
    if (existing === undefined) {
      await evalSetsManager.addEvalCase(appName, options.evalSetId, evalCase);
      process.stdout.write(
        `Eval case '${evalId}' added to eval set '${options.evalSetId}'.\n`,
      );
    } else {
      process.stdout.write(
        `Eval case '${evalId}' already exists in eval set '${options.evalSetId}', skipped adding.\n`,
      );
    }
  }
}
