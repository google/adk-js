/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Marks a tool the model runs itself rather than the framework — see
 * `BuiltInTool`. Such a tool claims its name in `toolsDict` only so a
 * function call naming it can be routed, so a genuinely callable tool of the
 * same name takes precedence over it.
 */
export const IN_MODEL_TOOL_SYMBOL = Symbol.for('google.adk.inModelTool');

/**
 * Whether `tool` is one the model runs itself.
 */
export function isInModelTool(tool: unknown): boolean {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    IN_MODEL_TOOL_SYMBOL in tool &&
    tool[IN_MODEL_TOOL_SYMBOL] === true
  );
}
