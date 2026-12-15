/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {isInternalStateKey} from '../sessions/internal_state.js';
import {State} from '../sessions/state.js';
import {asSafePartForLlm} from '../tools/load_artifacts_tool.js';
import type {WorkflowInstructionScope} from './invocation_context.js';
import {ReadonlyContext} from './readonly_context.js';

const ARTIFACT_PREFIX = 'artifact.';

/** Matches a `{Class.field}` workflow placeholder key (dotted identifier pair). */
const WORKFLOW_FIELD_KEY = /^[A-Za-z_]\w*\.[A-Za-z_]\w*$/;

/** Matches a `<Class.field from source_node>` workflow placeholder. */
const SOURCE_NODE_PLACEHOLDER =
  /<\s*[A-Za-z_]\w*\.([A-Za-z_]\w*)\s+from\s+([A-Za-z_]\w*)\s*>/g;

/**
 * Resolves one `<Class.field from source_node>` placeholder against a workflow
 * scope (predecessor outputs by node name). Synchronous; an unresolved
 * placeholder is returned untouched. Mirrors Python's source-node-qualified
 * data selection.
 */
function resolveSourceNode(
  raw: string,
  field: string,
  nodeName: string,
  scope: WorkflowInstructionScope,
): string {
  const outputsByNode = scope.outputsByNode;
  if (!outputsByNode || !Object.hasOwn(outputsByNode, nodeName)) {
    return raw;
  }
  const out = outputsByNode[nodeName];
  if (out && typeof out === 'object' && Object.hasOwn(out, field)) {
    return formatValue((out as Record<string, unknown>)[field], false);
  }
  return raw;
}

/**
 * Resolves a single key from the context (state or artifact).
 */
async function resolveKey(
  key: string,
  isOptional: boolean,
  rawMatch: string,
  readonlyContext: ReadonlyContext,
): Promise<string> {
  const invocationContext = readonlyContext.invocationContext;

  // Step 2: handle artifact injection
  if (key.startsWith(ARTIFACT_PREFIX)) {
    const fileName = key.substring(ARTIFACT_PREFIX.length);
    if (invocationContext.artifactService === undefined) {
      throw new Error('Artifact service is not initialized.');
    }
    const artifact = await invocationContext.artifactService.loadArtifact({
      filename: fileName,
    });
    if (!artifact) {
      if (isOptional) {
        return '';
      }
      throw new Error(`Artifact ${fileName} not found.`);
    }
    // Same conversion as the load_artifacts tool, so text-like inline data is
    // injected as text instead of base64 JSON.
    return formatValue(
      asSafePartForLlm(artifact, fileName, {inlineMediaAsPlaceholder: true}),
      true,
    );
  }

  // Step 3: Handle state variable injection.
  if (isValidStateName(key)) {
    if (Object.hasOwn(invocationContext.session.state, key)) {
      const value = invocationContext.session.state[key];
      if (value == null) {
        return '';
      }
      return formatValue(value, false);
    }
    if (isOptional) {
      return '';
    }
    throw new Error(`Context variable not found: \`${key}\`.`);
  }

  // Step 4: Workflow — resolve `{Class.field}` from the current node input.
  const scope = invocationContext.workflowInstructionScope;
  if (scope && WORKFLOW_FIELD_KEY.test(key)) {
    const field = key.slice(key.indexOf('.') + 1);
    const input = scope.input;
    if (input && typeof input === 'object' && Object.hasOwn(input, field)) {
      return formatValue((input as Record<string, unknown>)[field], false);
    }
    if (isOptional) {
      return '';
    }
  }

  return rawMatch;
}

/**
 * Formats a value for injection into an instruction template.
 * If the value is an object or array, it converts it to a JSON string.
 */
function formatValue(value: unknown, isArtifact = false): string {
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'object' && value !== null) {
    if (
      isArtifact &&
      'text' in value &&
      typeof (value as {text?: unknown}).text === 'string'
    ) {
      return (value as {text: string}).text;
    }
    try {
      const json = JSON.stringify(value);
      if (json !== undefined) {
        return json;
      }
    } catch (e) {
      throw new Error(
        `Failed to serialize value for instruction template: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
  return String(value);
}

/**
 * Populates values in the instruction template, e.g. state, artifact, etc.
 *
 * ```
 * async function buildInstruction(
 *     readonlyContext: ReadonlyContext,
 * ): Promise<string> {
 *   return await injectSessionState(
 *       'You can inject a state variable like {var_name} or an artifact ' +
 *       '{artifact.file_name} into the instruction template.',
 *       readonlyContext,
 *   );
 * }
 *
 * const agent = new LlmAgent({
 *     model: 'gemini-1.5-flash',
 *     name: 'agent',
 *     instruction: buildInstruction,
 * });
 * ```
 *
 * @param template The instruction template.
 * @param readonlyContext The read-only context
 * @returns The instruction template with values populated.
 */
export async function injectSessionState(
  template: string,
  readonlyContext: ReadonlyContext,
): Promise<string> {
  // Workflow: `<Class.field from source_node>` placeholders, plus
  // `{Class.field}` resolution below. Both are no-ops (placeholders left
  // untouched) for ordinary agents, which have no workflow scope.
  const scope = readonlyContext.invocationContext.workflowInstructionScope;
  const sourceMatches = scope
    ? Array.from(template.matchAll(SOURCE_NODE_PLACEHOLDER)).map((match) => ({
        raw: match[0],
        index: match.index!,
        resolved: resolveSourceNode(match[0], match[1], match[2], scope),
      }))
    : [];

  const pattern = /\{+[^{}]*}+/g;
  // Braces right after `$` or `\` are literal text such as `${expr}`,
  // `${{expr}}` or `\{expr}`, not a placeholder (as in adk-python). Checked
  // here rather than with a lookbehind, which the web build targets lack.
  const matches = Array.from(template.matchAll(pattern)).filter((match) => {
    const previous = template[match.index! - 1];
    return previous !== '$' && previous !== '\\';
  });

  if (matches.length === 0 && sourceMatches.length === 0) {
    return template;
  }

  // Pre-parse matches to avoid redundant string manipulation in loops
  const parsedMatches = matches.map((match) => {
    const raw = match[0];
    let key = raw.replace(/^\{+/, '').replace(/\}+$/, '').trim();
    const isOptional = key.endsWith('?');
    if (isOptional) {
      key = key.slice(0, -1);
    }
    const isValid =
      key.startsWith(ARTIFACT_PREFIX) ||
      isValidStateName(key) ||
      (!!scope && WORKFLOW_FIELD_KEY.test(key));
    return {
      raw,
      key,
      isOptional,
      isValid,
      index: match.index!,
    };
  });

  // Deduplicate only valid keys by base key, merging optionality
  const uniqueKeys = new Map<
    string,
    {key: string; isOptional: boolean; raw: string}
  >();

  for (const pm of parsedMatches) {
    if (!pm.isValid) {
      continue;
    }
    const existing = uniqueKeys.get(pm.key);
    if (existing) {
      if (existing.isOptional && !pm.isOptional) {
        existing.isOptional = false;
      }
    } else {
      uniqueKeys.set(pm.key, {
        key: pm.key,
        isOptional: pm.isOptional,
        raw: pm.raw,
      });
    }
  }

  // Map of unique key -> resolution promise
  const resolutions = new Map<string, Promise<string>>();
  for (const info of uniqueKeys.values()) {
    resolutions.set(
      info.key,
      resolveKey(info.key, info.isOptional, info.raw, readonlyContext),
    );
  }

  // Trigger concurrent resolution
  await Promise.all(resolutions.values());

  // Reconstruct template using pre-parsed matches
  const allMatches = [...parsedMatches, ...sourceMatches].sort(
    (a, b) => a.index - b.index,
  );
  const result: string[] = [];
  let lastEnd = 0;
  for (const pm of allMatches) {
    result.push(template.slice(lastEnd, pm.index));
    if ('resolved' in pm) {
      result.push(pm.resolved);
    } else if (pm.isValid) {
      const replacement = await resolutions.get(pm.key)!;
      result.push(replacement);
    } else {
      result.push(pm.raw);
    }
    lastEnd = pm.index + pm.raw.length;
  }
  result.push(template.slice(lastEnd));
  return result.join('');
}

/**
 * Matches a valid ASCII identifier (`[a-zA-Z_][a-zA-Z0-9_]*`).
 */
const IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Checks if a string is a valid identifier.
 */
function isIdentifier(s: string): boolean {
  if (s === '' || s === undefined) {
    return false;
  }

  return IDENTIFIER_PATTERN.test(s);
}

const VALID_PREFIXES = [State.APP_PREFIX, State.USER_PREFIX, State.TEMP_PREFIX];
/**
 * Checks if a variable name is a valid state name.
 * A valid state name is either:
 *   - <identifier>
 *   - <prefix>:<identifier>
 *
 * ADK-internal state keys (`__adk_internal_*`, bare or scoped) are rejected.
 *
 * @param variableName The variable name to check.
 * @returns True if the variable name is valid, false otherwise.
 */
function isValidStateName(variableName: string): boolean {
  if (isInternalStateKey(variableName)) {
    return false;
  }
  const parts = variableName.split(':');
  if (parts.length === 0 || parts.length > 2) {
    return false;
  }
  if (parts.length === 1) {
    return isIdentifier(variableName);
  }
  if (VALID_PREFIXES.includes(parts[0] + ':')) {
    return isIdentifier(parts[1]);
  }
  return false;
}
