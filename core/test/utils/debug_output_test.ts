/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createEvent, type Event} from '@google/adk';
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
import {logger, type Logger} from '../../src/utils/logger.js';

function makeEvent(parts: Part[], author = 'agent') {
  return createEvent({
    author,
    content: {role: 'model', parts},
  });
}

function loggedLines(spy: MockInstance<Logger['info']>): unknown[] {
  return spy.mock.calls.map(([message]) => message);
}

describe('printEvent', () => {
  let infoSpy: MockInstance<Logger['info']>;

  beforeEach(() => {
    infoSpy = vi.spyOn(logger, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs nothing when event content is omitted', () => {
    printEvent(createEvent({author: 'agent'}), {verbose: true});

    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('logs nothing when event content has no parts', () => {
    printEvent(makeEvent([]), {verbose: true});

    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('logs text with the author prefix under default and non-verbose options', () => {
    const nonVerbose: PrintEventOptions = {verbose: false};

    printEvent(makeEvent([{text: 'hello'}]));
    printEvent(makeEvent([{text: 'world'}], 'planner'), nonVerbose);

    expect(loggedLines(infoSpy)).toEqual(['agent > hello', 'planner > world']);
  });

  it('defaults the author prefix to agent when author is omitted or empty', () => {
    printEvent(
      createEvent({
        content: {role: 'model', parts: [{text: 'missing author'}]},
      }),
    );
    printEvent(makeEvent([{text: 'empty author'}], ''));

    expect(loggedLines(infoSpy)).toEqual([
      'agent > missing author',
      'agent > empty author',
    ]);
  });

  it('hides thought parts when verbose is false', () => {
    printEvent(
      makeEvent([{text: 'thinking', thought: true}, {text: 'answer'}]),
    );

    expect(loggedLines(infoSpy)).toEqual(['agent > answer']);
  });

  it('logs nothing when an event contains only thought parts and verbose is false', () => {
    printEvent(makeEvent([{text: 'thinking', thought: true}]));

    expect(infoSpy).not.toHaveBeenCalled();
  });

  it('logs thought text when verbose is true', () => {
    printEvent(makeEvent([{text: 'thinking', thought: true}]), {
      verbose: true,
    });

    expect(loggedLines(infoSpy)).toEqual(['agent > thinking']);
  });

  it('coalesces consecutive text parts into one line including across skipped thoughts', () => {
    printEvent(
      makeEvent([
        {text: 'hello '},
        {text: 'internal', thought: true},
        {text: 'there '},
        {text: 'world'},
      ]),
    );

    expect(loggedLines(infoSpy)).toEqual(['agent > hello there world']);
  });

  it('hides non-text parts when verbose is false', () => {
    printEvent(
      makeEvent([
        {text: 'before '},
        {functionCall: {name: 'lookup', args: {a: 1}}},
        {functionResponse: {name: 'lookup', response: {ok: true}}},
        {executableCode: {code: 'x = 1', language: Language.PYTHON}},
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: '42'}},
        {inlineData: {mimeType: 'image/png', data: 'AQID'}},
        {fileData: {fileUri: 'files/report', mimeType: 'text/plain'}},
        {text: 'after'},
      ]),
    );

    expect(loggedLines(infoSpy)).toEqual(['agent > before ', 'agent > after']);
  });

  it('flushes buffered text before a tool call and logs trailing text on a new line when verbose is true', () => {
    printEvent(
      makeEvent([
        {text: 'let me check'},
        {functionCall: {name: 'lookup', args: {a: 1}}},
        {text: 'done'},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      'agent > let me check',
      'agent > [Calling tool: lookup({"a":1})]',
      'agent > done',
    ]);
  });

  it('formats function call args with a 50-character limit and fallbacks', () => {
    const exact50 = 'a'.repeat(39);
    const over50 = 'a'.repeat(100);
    const circular: Record<string, unknown> = {};
    circular.ref = circular;

    printEvent(
      makeEvent([
        {functionCall: {name: 'exact', args: {text: exact50}}},
        {functionCall: {name: 'long', args: {text: over50}}},
        {functionCall: {}},
        {functionCall: {name: 'cycle', args: circular}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      `agent > [Calling tool: exact({"text":"${exact50}"})]`,
      `agent > [Calling tool: long({"text":"${'a'.repeat(41)}...)]`,
      'agent > [Calling tool: unknown({})]',
      'agent > [Calling tool: cycle([unserializable])]',
    ]);
  });

  it('formats function responses with a 100-character limit and fallback', () => {
    const exact100 = 'b'.repeat(92);
    const over100 = 'b'.repeat(200);

    printEvent(
      makeEvent([
        {functionResponse: {name: 'exact', response: {r: exact100}}},
        {functionResponse: {name: 'long', response: {r: over100}}},
        {functionResponse: {name: 'empty'}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      `agent > [Tool result: {"r":"${exact100}"}]`,
      `agent > [Tool result: {"r":"${'b'.repeat(94)}...]`,
      'agent > [Tool result: {}]',
    ]);
  });

  it('logs executable code parts with language or default label', () => {
    printEvent(
      makeEvent([
        {executableCode: {code: 'x = 1', language: Language.PYTHON}},
        {executableCode: {code: 'x = 1'}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      'agent > [Executing PYTHON code...]',
      'agent > [Executing code code...]',
    ]);
  });

  it('logs code execution results with a 100-character limit and fallback', () => {
    const exact100 = 'c'.repeat(100);
    const over100 = 'c'.repeat(150);

    printEvent(
      makeEvent([
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: '42'}},
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: exact100}},
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: over100}},
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      'agent > [Code output: 42]',
      `agent > [Code output: ${exact100}]`,
      `agent > [Code output: ${'c'.repeat(100)}...]`,
      'agent > [Code output: result]',
    ]);
  });

  it('logs inline data mime type without raw bytes and defaults when omitted', () => {
    printEvent(
      makeEvent([
        {inlineData: {mimeType: 'image/png', data: 'c2VjcmV0LWJ5dGVz'}},
        {inlineData: {data: 'c2VjcmV0'}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      'agent > [Inline data: image/png]',
      'agent > [Inline data: data]',
    ]);
  });

  it('logs file data uri and defaults when omitted', () => {
    printEvent(
      makeEvent([
        {fileData: {fileUri: 'files/report', mimeType: 'text/plain'}},
        {fileData: {mimeType: 'text/plain'}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      'agent > [File: files/report]',
      'agent > [File: file]',
    ]);
  });

  it('handles deserialized JSON null fields without throwing', () => {
    const deserialized: Event = JSON.parse(
      JSON.stringify({
        id: 'evt-null',
        invocationId: 'inv-null',
        timestamp: 1,
        actions: {stateDelta: {}, artifactDelta: {}},
        author: null,
        content: {
          role: 'model',
          parts: [
            {text: 'hello'},
            {functionCall: {name: null, args: null}},
            {functionResponse: {name: null, response: null}},
            {executableCode: {code: 'x = 1', language: null}},
            {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: null}},
            {inlineData: {mimeType: null, data: 'AQID'}},
            {fileData: {fileUri: null, mimeType: 'text/plain'}},
          ],
        },
      }),
    );

    printEvent(deserialized, {verbose: true});

    expect(loggedLines(infoSpy)).toEqual([
      'agent > hello',
      'agent > [Calling tool: unknown({})]',
      'agent > [Tool result: {}]',
      'agent > [Executing code code...]',
      'agent > [Code output: result]',
      'agent > [Inline data: data]',
      'agent > [File: file]',
    ]);
  });

  it('truncates by Unicode code points without splitting surrogate pairs', () => {
    const exact100Points = `${'a'.repeat(99)}🚀`;
    const over100Points = `${'a'.repeat(99)}🚀x`;
    const over50PointsArgs = {text: `${'a'.repeat(40)}🚀z`};

    printEvent(
      makeEvent([
        {
          codeExecutionResult: {
            outcome: Outcome.OUTCOME_OK,
            output: exact100Points,
          },
        },
        {
          codeExecutionResult: {
            outcome: Outcome.OUTCOME_OK,
            output: over100Points,
          },
        },
        {functionCall: {name: 'emoji', args: over50PointsArgs}},
      ]),
      {verbose: true},
    );

    expect(loggedLines(infoSpy)).toEqual([
      `agent > [Code output: ${'a'.repeat(99)}🚀]`,
      `agent > [Code output: ${'a'.repeat(99)}🚀...]`,
      `agent > [Calling tool: emoji({"text":"${'a'.repeat(40)}🚀...)]`,
    ]);
  });
});
