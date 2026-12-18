/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  LoadSkillResourceTool,
  LoadSkillTool,
  RunSkillInlineScriptTool,
  RunSkillScriptTool,
  SearchSkillsTool,
  SkillToolset,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {resolveToolResponseErrorType} from '../../../src/telemetry/api/internal/common/error.js';
import {detectSkillScriptErrorInResponse} from '../../../src/tools/skill/error_detection.js';

describe('detectSkillScriptErrorInResponse', () => {
  it.each([
    {
      label: 'non-plain object',
      response: 'plain output',
      expected: undefined,
    },
    {
      label: 'stderr with non-empty stdout warning',
      response: {
        stdout: 'completed\n',
        stderr: 'DeprecationWarning\n',
        outputFiles: [],
      },
      expected: undefined,
    },
    {
      label: 'whitespace-only stderr with empty stdout',
      response: {stdout: '', stderr: '   ', outputFiles: []},
      expected: undefined,
    },
  ])('classifies $label as $expected', ({response, expected}) => {
    expect(detectSkillScriptErrorInResponse(response)).toBe(expected);
  });
});

describe('skill tool response error detection', () => {
  const skillToolset = new SkillToolset([], {
    registry: {
      getSkill: async () => {
        throw new Error('not used');
      },
      searchSkills: async () => [],
    },
  });
  const loadSkillTool = new LoadSkillTool(skillToolset);
  const loadSkillResourceTool = new LoadSkillResourceTool(skillToolset);
  const searchSkillsTool = new SearchSkillsTool(skillToolset);
  const runSkillScriptTool = new RunSkillScriptTool(skillToolset);
  const runSkillInlineScriptTool = new RunSkillInlineScriptTool(skillToolset);
  const stderrOnlyResult = {
    stdout: '',
    stderr: 'ZeroDivisionError: division by zero\n',
    outputFiles: [],
  };

  it.each([
    {
      label: 'LoadSkillTool with error payload',
      tool: loadSkillTool,
      rawResult: {error: 'missing'},
      expected: 'TOOL_ERROR',
    },
    {
      label: 'LoadSkillTool preserving explicit error_code',
      tool: loadSkillTool,
      rawResult: {error: 'missing', error_code: 'SKILL_NOT_FOUND'},
      expected: 'SKILL_NOT_FOUND',
    },
    {
      label: 'LoadSkillTool ignoring stderr-only payload',
      tool: loadSkillTool,
      rawResult: stderrOnlyResult,
      expected: undefined,
    },
    {
      label: 'LoadSkillResourceTool with error payload',
      tool: loadSkillResourceTool,
      rawResult: {error: 'missing'},
      expected: 'TOOL_ERROR',
    },
    {
      label: 'LoadSkillResourceTool ignoring stderr-only payload',
      tool: loadSkillResourceTool,
      rawResult: stderrOnlyResult,
      expected: undefined,
    },
    {
      label: 'SearchSkillsTool with error payload',
      tool: searchSkillsTool,
      rawResult: {error: 'registry down'},
      expected: 'TOOL_ERROR',
    },
    {
      label: 'SearchSkillsTool ignoring stderr-only payload',
      tool: searchSkillsTool,
      rawResult: stderrOnlyResult,
      expected: undefined,
    },
    {
      label: 'RunSkillScriptTool with error payload',
      tool: runSkillScriptTool,
      rawResult: {error: 'missing'},
      expected: 'TOOL_ERROR',
    },
    {
      label: 'RunSkillScriptTool with falsy error field',
      tool: runSkillScriptTool,
      rawResult: {error: ''},
      expected: undefined,
    },
    {
      label: 'RunSkillScriptTool with stderr and empty stdout',
      tool: runSkillScriptTool,
      rawResult: stderrOnlyResult,
      expected: 'SKILL_SCRIPT_EXECUTION_ERROR',
    },
    {
      label: 'RunSkillInlineScriptTool with error payload',
      tool: runSkillInlineScriptTool,
      rawResult: {error: 'missing'},
      expected: 'TOOL_ERROR',
    },
    {
      label: 'RunSkillInlineScriptTool with stderr and whitespace stdout',
      tool: runSkillInlineScriptTool,
      rawResult: {
        stdout: '   ',
        stderr: 'SyntaxError: unexpected token\n',
        outputFiles: [],
      },
      expected: 'SKILL_SCRIPT_EXECUTION_ERROR',
    },
  ])('classifies $label as $expected', ({tool, rawResult, expected}) => {
    expect(resolveToolResponseErrorType({tool, rawResult})).toBe(expected);
  });
});
