/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Unique symbol branding `NodeTool` instances, kept in a dependency-free leaf
 * module so `agents/functions.ts` can detect `NodeTool` without introducing a
 * circular import with `workflow/`.
 */
export const NODE_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.workflow.nodeTool',
);

/**
 * Returns whether `value` carries the `NodeTool` brand symbol.
 */
export function hasNodeToolBrand(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    NODE_TOOL_SIGNATURE_SYMBOL in value &&
    value[NODE_TOOL_SIGNATURE_SYMBOL] === true
  );
}
