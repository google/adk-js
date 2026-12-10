/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * A unique symbol branding `NodeTool` instances (see `isNodeTool`).
 *
 * Kept in a dependency-free leaf module so runtime helpers such as
 * `core/src/agents/functions.ts` can detect `NodeTool` instances without
 * introducing a circular import back through the workflow runtime.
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
