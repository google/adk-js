/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  EvalCaseResult,
  EvalMetricResult,
  InvocationEvalMetricResult,
} from '../cli_eval.js';
import {EvalStatus, type ToolUseItem} from './evals.js';

const SECTION_SEPARATOR =
  '---------------------------------------------------------------------';
// Column where values start in invocation details, just past the longest
// built-in label (`  tool_trajectory_avg_score: `).
const FIELD_VALUE_COLUMN = 30;
const FIELD_VALUE_WIDTH = 80;

function formatEvalStatus(status: EvalStatus): string {
  return EvalStatus[status] ?? `${status}`;
}

function formatScore(score?: number): string {
  return score != null ? `${score}` : 'N/A';
}

function formatMetricCell(metricResult: EvalMetricResult): string {
  return `${formatEvalStatus(metricResult.eval_status)} (${formatScore(metricResult.score)})`;
}

function formatToolArgValue(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return '[unserializable]';
  }
}

function formatToolCall(toolUse: ToolUseItem): string {
  const entries = Object.entries(toolUse.tool_input ?? {});
  if (entries.length === 0) {
    return `${toolUse.tool_name}()`;
  }
  const formattedArgs = entries.map(
    ([key, value]) => `${key}=${formatToolArgValue(value)}`,
  );
  return `${toolUse.tool_name}(\n  ${formattedArgs.join(',\n  ')})`;
}

function formatToolCalls(toolUses?: readonly ToolUseItem[]): string {
  if (!toolUses || toolUses.length === 0) {
    return '';
  }
  return toolUses.map(formatToolCall).join('\n');
}

function splitLines(value: string): string[] {
  if (value.length === 0) {
    return ['(none)'];
  }
  const lines = value.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function wrapLine(line: string, width: number): string[] {
  if (line.trim().length === 0) {
    return [''];
  }
  if (line.length <= width) {
    return [line];
  }

  const leading = /^\s*/.exec(line)?.[0] ?? '';
  const effectiveIndent = leading.length < width ? leading : '';
  const rest = line.slice(effectiveIndent.length);
  const contentWidth = width - effectiveIndent.length;

  const wrapped: string[] = [];
  let current = '';

  for (const match of rest.matchAll(/(\s*)(\S+)/g)) {
    const [, spaceBefore = '', word = ''] = match;
    if (word.length > contentWidth) {
      if (current.length > 0) {
        wrapped.push(`${effectiveIndent}${current}`);
        current = '';
      }
      for (let i = 0; i < word.length; i += contentWidth) {
        const slice = word.slice(i, i + contentWidth);
        if (slice.length === contentWidth) {
          wrapped.push(`${effectiveIndent}${slice}`);
        } else {
          current = slice;
        }
      }
      continue;
    }

    if (current.length === 0) {
      current = word;
    } else if (
      current.length + spaceBefore.length + word.length <=
      contentWidth
    ) {
      current = `${current}${spaceBefore}${word}`;
    } else {
      wrapped.push(`${effectiveIndent}${current}`);
      current = word;
    }
  }

  if (current.length > 0) {
    wrapped.push(`${effectiveIndent}${current}`);
  }
  return wrapped.length > 0 ? wrapped : [''];
}

function printWrappedField(label: string, value: string): void {
  const lines = splitLines(value).flatMap((line) =>
    wrapLine(line, FIELD_VALUE_WIDTH),
  );
  const prefix = `  ${label}: `.padEnd(FIELD_VALUE_COLUMN);
  const continuationIndent = ' '.repeat(prefix.length);

  process.stdout.write(`${prefix}${lines[0]}\n`);
  for (const line of lines.slice(1)) {
    process.stdout.write(`${continuationIndent}${line}\n`);
  }
}

function getInvocationFields(
  perInvocationResult: InvocationEvalMetricResult,
): Array<[string, string]> {
  const actual = perInvocationResult.actual_invocation;
  const expected = perInvocationResult.expected_invocation;
  const fields: Array<[string, string]> = [
    ['prompt', actual?.query ?? expected?.query ?? ''],
  ];
  if (expected != null) {
    fields.push(['expected_response', expected.reference ?? '']);
  }
  fields.push(['actual_response', actual?.reference ?? '']);
  if (expected != null) {
    fields.push([
      'expected_tool_calls',
      formatToolCalls(expected.expected_tool_use),
    ]);
  }
  fields.push([
    'actual_tool_calls',
    formatToolCalls(actual?.expected_tool_use),
  ]);
  for (const metricResult of perInvocationResult.eval_metric_results ?? []) {
    fields.push([metricResult.metric_name, formatMetricCell(metricResult)]);
  }
  return fields;
}

/**
 * Prints an evaluation case result as human-readable vertical text sections to
 * standard output.
 *
 * @param evalResult Evaluation case result produced by {@link runEvals}.
 */
export function prettyPrintEvalResult(evalResult: EvalCaseResult): void {
  process.stdout.write(`Eval Set Id: ${evalResult.eval_set_id}\n`);
  process.stdout.write(`Eval Id: ${evalResult.eval_id}\n`);
  process.stdout.write(
    `Overall Eval Status: ${formatEvalStatus(evalResult.final_eval_status)}\n`,
  );

  for (const metricResult of evalResult.overall_eval_metric_results ?? []) {
    process.stdout.write(`${SECTION_SEPARATOR}\n`);
    process.stdout.write(
      `Metric: ${metricResult.metric_name}, ` +
        `Status: ${formatEvalStatus(metricResult.eval_status)}, ` +
        `Score: ${formatScore(metricResult.score)}, ` +
        `Threshold: ${metricResult.threshold}\n`,
    );
  }

  const invocationResults = evalResult.eval_metric_result_per_invocation ?? [];
  if (invocationResults.length === 0) {
    return;
  }

  process.stdout.write(`${SECTION_SEPARATOR}\n`);
  process.stdout.write('Invocation Details:\n');
  for (let i = 0; i < invocationResults.length; i++) {
    process.stdout.write(
      `\nInvocation ${i + 1} of ${invocationResults.length}\n`,
    );
    for (const [label, value] of getInvocationFields(invocationResults[i])) {
      printWrappedField(label, value);
    }
  }
  process.stdout.write('\n\n');
}
