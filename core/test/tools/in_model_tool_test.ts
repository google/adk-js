/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  FunctionTool,
  GOOGLE_SEARCH,
  IN_MODEL_TOOL_SYMBOL as PACKAGE_IN_MODEL_TOOL_SYMBOL,
  isInModelTool as isInModelToolFromPackage,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {
  IN_MODEL_TOOL_SYMBOL as BASE_TOOL_IN_MODEL_TOOL_SYMBOL,
  isInModelTool as isInModelToolFromBaseTool,
} from '../../src/tools/base_tool.js';
import {
  IN_MODEL_TOOL_SYMBOL,
  isInModelTool,
} from '../../src/tools/in_model_tool.js';

describe('inModelTool', () => {
  it('re-exports the same symbol and guard from base_tool and @google/adk', () => {
    expect(PACKAGE_IN_MODEL_TOOL_SYMBOL).toBe(IN_MODEL_TOOL_SYMBOL);
    expect(BASE_TOOL_IN_MODEL_TOOL_SYMBOL).toBe(IN_MODEL_TOOL_SYMBOL);
    expect(isInModelToolFromPackage).toBe(isInModelTool);
    expect(isInModelToolFromBaseTool).toBe(isInModelTool);
  });

  it('returns true for built-in tools and objects marked with true', () => {
    expect(isInModelTool(GOOGLE_SEARCH)).toBe(true);
    expect(isInModelTool({[IN_MODEL_TOOL_SYMBOL]: true})).toBe(true);
  });

  it('returns false for function tools, false markers, plain objects, nullish values, and primitives', () => {
    const functionTool = new FunctionTool({
      name: 'lookupWeather',
      description: 'Looks up the weather.',
      execute: async () => ({forecast: 'clear'}),
    });

    expect(isInModelTool(functionTool)).toBe(false);
    expect(isInModelTool({[IN_MODEL_TOOL_SYMBOL]: false})).toBe(false);
    expect(isInModelTool({[IN_MODEL_TOOL_SYMBOL]: 'true'})).toBe(false);
    expect(isInModelTool({})).toBe(false);
    expect(isInModelTool(null)).toBe(false);
    expect(isInModelTool(undefined)).toBe(false);
    expect(isInModelTool('search')).toBe(false);
    expect(isInModelTool(42)).toBe(false);
  });
});
