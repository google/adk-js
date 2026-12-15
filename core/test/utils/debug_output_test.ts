/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createEvent} from '@google/adk';
import {Language, Outcome, type Part} from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import {
  printEvent,
  type PrintEventOptions,
} from '../../src/utils/debug_output.js';

function makeEvent(parts: Part[], author = 'agent') {
  return createEvent({author, content: {role: 'model', parts}});
}

function loggedLines(spy: MockInstance<typeof console.log>): unknown[] {
  return spy.mock.calls.map(([message]) => message);
}

const OK = Outcome.OUTCOME_OK;
const PY = Language.PYTHON;

const VERBOSE_CASES: Array<[string, Part]> = [
  ['[Calling tool: f({"a":1})]', {functionCall: {name: 'f', args: {a: 1}}}],
  ['[Calling tool: unknown({})]', {functionCall: {}}],
  [
    '[Tool result: {"ok":true}]',
    {functionResponse: {name: 'f', response: {ok: true}}},
  ],
  ['[Tool result: {}]', {functionResponse: {name: 'f'}}],
  ['[Executing PYTHON code...]', {executableCode: {code: 'x', language: PY}}],
  ['[Executing code code...]', {executableCode: {code: 'x'}}],
  ['[Code output: 42]', {codeExecutionResult: {outcome: OK, output: '42'}}],
  ['[Code output: result]', {codeExecutionResult: {outcome: OK}}],
  [
    '[Inline data: image/png]',
    {inlineData: {mimeType: 'image/png', data: 'c2VjcmV0'}},
  ],
  ['[Inline data: data]', {inlineData: {data: 'c2VjcmV0'}}],
  ['[File: files/r]', {fileData: {fileUri: 'files/r'}}],
  ['[File: file]', {fileData: {}}],
];

describe('printEvent', () => {
  let logSpy: MockInstance<typeof console.log>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, ReturnType<typeof createEvent>, PrintEventOptions?]>([
    ['omitted content', createEvent({author: 'agent'}), {verbose: true}],
    ['empty parts', makeEvent([]), {verbose: true}],
    ['thought-only', makeEvent([{text: 'thinking', thought: true}])],
  ])('prints nothing for %s', (_label, event, options) => {
    printEvent(event, options);
    expect(logSpy).not.toHaveBeenCalled();
  });

  it('prints text with author prefix and defaults missing or empty author to agent', () => {
    const nonVerbose: PrintEventOptions = {verbose: false};
    printEvent(makeEvent([{text: 'a'}]));
    printEvent(makeEvent([{text: 'b'}], 'planner'), nonVerbose);
    printEvent(createEvent({content: {role: 'model', parts: [{text: 'c'}]}}));
    printEvent(makeEvent([{text: 'd'}], ''));
    expect(loggedLines(logSpy)).toEqual([
      'agent > a',
      'planner > b',
      'agent > c',
      'agent > d',
    ]);
  });

  it('hides thoughts and coalesces text when non-verbose, and prints thoughts when verbose', () => {
    const parts: Part[] = [
      {text: 'hello '},
      {text: 'internal', thought: true},
      {text: 'world'},
    ];
    printEvent(makeEvent(parts));
    printEvent(makeEvent([{text: 'thought', thought: true}]), {verbose: true});
    expect(loggedLines(logSpy)).toEqual([
      'agent > hello world',
      'agent > thought',
    ]);
  });

  it('hides non-text parts when non-verbose and flushes text around them when verbose', () => {
    const nonText = VERBOSE_CASES.map(([, part]) => part);
    printEvent(makeEvent([{text: 'a'}, ...nonText, {text: 'b'}]));
    printEvent(
      makeEvent([{text: 'c'}, {functionCall: {name: 'f'}}, {text: 'd'}]),
      {verbose: true},
    );
    expect(loggedLines(logSpy)).toEqual([
      'agent > a',
      'agent > b',
      'agent > c',
      'agent > [Calling tool: f({})]',
      'agent > d',
    ]);
  });

  it.each(VERBOSE_CASES)('formats verbose output as %s', (expected, part) => {
    printEvent(makeEvent([part]), {verbose: true});
    expect(loggedLines(logSpy)).toEqual([`agent > ${expected}`]);
  });

  it('truncates args at 50 chars, response and code output at 100 chars, and handles circular args', () => {
    const circular: Record<string, unknown> = {};
    circular.ref = circular;
    const a42 = 'a'.repeat(42);
    const b92 = 'b'.repeat(92);
    const c100 = 'c'.repeat(100);

    printEvent(
      makeEvent([
        {functionCall: {name: 'exact', args: {t: a42}}},
        {functionCall: {name: 'long', args: {t: c100}}},
        {functionCall: {name: 'cycle', args: circular}},
        {functionResponse: {name: 'exact', response: {r: b92}}},
        {functionResponse: {name: 'long', response: {r: 'b'.repeat(120)}}},
        {codeExecutionResult: {outcome: OK, output: c100}},
        {codeExecutionResult: {outcome: OK, output: 'c'.repeat(150)}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(logSpy)).toEqual([
      `agent > [Calling tool: exact({"t":"${a42}"})]`,
      `agent > [Calling tool: long({"t":"${'c'.repeat(44)}...)]`,
      'agent > [Calling tool: cycle([unserializable])]',
      `agent > [Tool result: {"r":"${b92}"}]`,
      `agent > [Tool result: {"r":"${'b'.repeat(94)}...]`,
      `agent > [Code output: ${c100}]`,
      `agent > [Code output: ${c100}...]`,
    ]);
  });
});
