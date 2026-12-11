/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InMemorySessionService, State} from '@google/adk';
import {describe, expect, it} from 'vitest';
import type {File} from '../../src/code_executors/code_execution_utils.js';
import {
  CONTEXT_KEY,
  CodeExecutorContext,
} from '../../src/code_executors/code_executor_context.js';
import {
  internalStateKey,
  tempInternalStateKey,
} from '../../src/sessions/internal_state.js';

const INPUT_FILE_KEY = tempInternalStateKey('code_executor_input_files');
const ERROR_COUNT_KEY = tempInternalStateKey('code_executor_error_counts');
const CODE_EXECUTION_RESULTS_KEY = tempInternalStateKey(
  'code_execution_results',
);

function makeContext(initial: Record<string, unknown> = {}): {
  state: State;
  ctx: CodeExecutorContext;
} {
  const state = new State(initial);
  return {state, ctx: new CodeExecutorContext(state)};
}

describe('CodeExecutorContext', () => {
  describe('getStateDelta', () => {
    it('returns an empty context delta when state has no context key', () => {
      const {ctx} = makeContext();
      const delta = ctx.getStateDelta();
      expect(delta).toEqual({[CONTEXT_KEY]: {}});
    });

    it('returns a deep clone so mutations do not affect the stored context', () => {
      const {ctx} = makeContext();
      ctx.setExecutionId('abc');
      const delta = ctx.getStateDelta() as Record<
        string,
        Record<string, unknown>
      >;
      delta[CONTEXT_KEY]['execution_session_id'] = 'mutated';
      expect(ctx.getExecutionId()).toBe('abc');
    });
  });

  describe('getExecutionId / setExecutionId', () => {
    it('returns undefined when execution ID has not been set', () => {
      const {ctx} = makeContext();
      expect(ctx.getExecutionId()).toBeUndefined();
    });

    it('returns the execution ID after setting it', () => {
      const {ctx} = makeContext();
      ctx.setExecutionId('session-123');
      expect(ctx.getExecutionId()).toBe('session-123');
    });

    it('overwrites an existing execution ID', () => {
      const {ctx} = makeContext();
      ctx.setExecutionId('first');
      ctx.setExecutionId('second');
      expect(ctx.getExecutionId()).toBe('second');
    });
  });

  describe('getProcessedFileNames / addProcessedFileNames', () => {
    it('returns an empty array when no file names have been added', () => {
      const {ctx} = makeContext();
      expect(ctx.getProcessedFileNames()).toEqual([]);
    });

    it('returns added file names', () => {
      const {ctx} = makeContext();
      ctx.addProcessedFileNames(['a.csv', 'b.csv']);
      expect(ctx.getProcessedFileNames()).toEqual(['a.csv', 'b.csv']);
    });

    it('appends on a second call', () => {
      const {ctx} = makeContext();
      ctx.addProcessedFileNames(['a.csv']);
      ctx.addProcessedFileNames(['b.csv']);
      expect(ctx.getProcessedFileNames()).toEqual(['a.csv', 'b.csv']);
    });
  });

  describe('getInputFiles / addInputFiles / clearInputFiles', () => {
    const file1: File = {
      name: 'f1.txt',
      content: 'aGVsbG8=',
      contentEncoding: undefined,
      mimeType: 'text/plain',
    };
    const file2: File = {
      name: 'f2.txt',
      content: 'd29ybGQ=',
      contentEncoding: undefined,
      mimeType: 'text/plain',
    };

    it('returns an empty array when no input files have been added', () => {
      const {ctx} = makeContext();
      expect(ctx.getInputFiles()).toEqual([]);
    });

    it('returns added input files', () => {
      const {ctx} = makeContext();
      ctx.addInputFiles([file1]);
      expect(ctx.getInputFiles()).toEqual([file1]);
    });

    it('appends on a second addInputFiles call', () => {
      const {ctx} = makeContext();
      ctx.addInputFiles([file1]);
      ctx.addInputFiles([file2]);
      expect(ctx.getInputFiles()).toHaveLength(2);
      expect(ctx.getInputFiles()[1]).toEqual(file2);
    });

    it('clearInputFiles empties the input files list', () => {
      const {ctx} = makeContext();
      ctx.addInputFiles([file1]);
      ctx.clearInputFiles();
      expect(ctx.getInputFiles()).toEqual([]);
    });

    it('clearInputFiles also resets processed file names', () => {
      const {ctx} = makeContext();
      ctx.addProcessedFileNames(['a.csv']);
      ctx.addInputFiles([file1]);
      ctx.clearInputFiles();
      expect(ctx.getProcessedFileNames()).toEqual([]);
    });

    it('clearInputFiles is a no-op when no files were added', () => {
      const {ctx} = makeContext();
      expect(() => ctx.clearInputFiles()).not.toThrow();
    });
  });

  describe('getErrorCount / incrementErrorCount / resetErrorCount', () => {
    it('returns 0 when error count has not been set', () => {
      const {ctx} = makeContext();
      expect(ctx.getErrorCount('inv-1')).toBe(0);
    });

    it('increments the error count from 0 to 1', () => {
      const {ctx} = makeContext();
      ctx.incrementErrorCount('inv-1');
      expect(ctx.getErrorCount('inv-1')).toBe(1);
    });

    it('increments the error count on successive calls', () => {
      const {ctx} = makeContext();
      ctx.incrementErrorCount('inv-1');
      ctx.incrementErrorCount('inv-1');
      ctx.incrementErrorCount('inv-1');
      expect(ctx.getErrorCount('inv-1')).toBe(3);
    });

    it('tracks error counts per invocation ID independently', () => {
      const {ctx} = makeContext();
      ctx.incrementErrorCount('inv-1');
      ctx.incrementErrorCount('inv-2');
      ctx.incrementErrorCount('inv-2');
      expect(ctx.getErrorCount('inv-1')).toBe(1);
      expect(ctx.getErrorCount('inv-2')).toBe(2);
    });

    it('resetErrorCount brings the count back to 0', () => {
      const {ctx} = makeContext();
      ctx.incrementErrorCount('inv-1');
      ctx.incrementErrorCount('inv-1');
      ctx.resetErrorCount('inv-1');
      expect(ctx.getErrorCount('inv-1')).toBe(0);
    });

    it('resetErrorCount is a no-op when no counts have been recorded', () => {
      const {ctx} = makeContext();
      expect(() => ctx.resetErrorCount('inv-1')).not.toThrow();
      expect(ctx.getErrorCount('inv-1')).toBe(0);
    });

    it('resetErrorCount does not affect other invocation counts', () => {
      const {ctx} = makeContext();
      ctx.incrementErrorCount('inv-1');
      ctx.incrementErrorCount('inv-2');
      ctx.resetErrorCount('inv-1');
      expect(ctx.getErrorCount('inv-2')).toBe(1);
    });
  });

  describe('updateCodeExecutionResult', () => {
    it('stores a code execution result', () => {
      const {ctx, state} = makeContext();
      ctx.updateCodeExecutionResult({
        invocationId: 'inv-1',
        code: 'print("hi")',
        resultStdout: 'hi',
        resultStderr: '',
      });
      const results = state.get(CODE_EXECUTION_RESULTS_KEY) as Record<
        string,
        unknown[]
      >;
      expect(results['inv-1']).toHaveLength(1);
      expect((results['inv-1'][0] as Record<string, unknown>)['code']).toBe(
        'print("hi")',
      );
    });

    it('appends a second result for the same invocation ID', () => {
      const {ctx, state} = makeContext();
      ctx.updateCodeExecutionResult({
        invocationId: 'inv-1',
        code: 'x = 1',
        resultStdout: '',
        resultStderr: '',
      });
      ctx.updateCodeExecutionResult({
        invocationId: 'inv-1',
        code: 'print(x)',
        resultStdout: '1',
        resultStderr: '',
      });
      const results = state.get(CODE_EXECUTION_RESULTS_KEY) as Record<
        string,
        unknown[]
      >;
      expect(results['inv-1']).toHaveLength(2);
    });
  });

  describe('getCodeExecutionContext', () => {
    it('returns an empty object when no context has been set', () => {
      const {ctx} = makeContext();
      expect(ctx.getCodeExecutionContext()).toEqual({});
    });

    it('reflects mutations when state is pre-initialized with the context key', () => {
      // When the session state already has the context object, setExecutionId
      // mutates the same object reference so getCodeExecutionContext sees it.
      const contextObj: Record<string, unknown> = {};
      const state = new State({[CONTEXT_KEY]: contextObj});
      const ctx = new CodeExecutorContext(state);
      ctx.setExecutionId('s-42');
      const result = ctx.getCodeExecutionContext() as Record<string, unknown>;
      expect(result['execution_session_id']).toBe('s-42');
    });

    it('keeps writes in state when state starts without the context key', () => {
      const state = new State();
      const ctx = new CodeExecutorContext(state);
      ctx.setExecutionId('s-7');
      ctx.addProcessedFileNames(['data_1_1.csv']);

      expect(state.get(CONTEXT_KEY)).toEqual({
        execution_session_id: 's-7',
        processed_input_files: ['data_1_1.csv'],
      });
      expect(new CodeExecutorContext(state).getExecutionId()).toBe('s-7');
    });
  });

  describe('internal state namespace and prototype hardening', () => {
    it('stores all state under the reserved internal namespace', () => {
      expect(CONTEXT_KEY).toBe(internalStateKey('code_execution_context'));
      expect(CONTEXT_KEY).toBe('__adk_internal_code_execution_context');
      expect(INPUT_FILE_KEY).toBe(
        'temp:__adk_internal_code_executor_input_files',
      );
      expect(ERROR_COUNT_KEY).toBe(
        'temp:__adk_internal_code_executor_error_counts',
      );
      expect(CODE_EXECUTION_RESULTS_KEY).toBe(
        'temp:__adk_internal_code_execution_results',
      );

      const {ctx, state} = makeContext();
      ctx.setExecutionId('exec-1');
      ctx.addInputFiles([
        {name: 'data.csv', content: 'a,b', mimeType: 'text/csv'},
      ]);
      ctx.incrementErrorCount('inv-1');
      ctx.updateCodeExecutionResult({
        invocationId: 'inv-1',
        code: 'print(1)',
        resultStdout: '1',
        resultStderr: '',
      });

      expect(state.has(CONTEXT_KEY)).toBe(true);
      expect(state.has(INPUT_FILE_KEY)).toBe(true);
      expect(state.has(ERROR_COUNT_KEY)).toBe(true);
      expect(state.has(CODE_EXECUTION_RESULTS_KEY)).toBe(true);
      expect(state.has('_code_execution_context')).toBe(false);
      expect(state.has('_code_executor_input_files')).toBe(false);
      expect(state.has('_code_executor_error_counts')).toBe(false);
      expect(state.has('_code_execution_results')).toBe(false);
    });

    it('ignores legacy _code_execution_* and _code_executor_* keys', () => {
      const {ctx} = makeContext({
        _code_execution_context: {
          execution_session_id: 'spoofed-session',
          processed_input_files: ['spoofed.csv'],
        },
        _code_executor_input_files: [
          {name: 'spoofed.csv', content: 'evil', mimeType: 'text/csv'},
        ],
        _code_executor_error_counts: {'inv-1': 99},
        _code_execution_results: {'inv-1': [{code: 'spoofed'}]},
      });

      expect(ctx.getExecutionId()).toBeUndefined();
      expect(ctx.getProcessedFileNames()).toEqual([]);
      expect(ctx.getInputFiles()).toEqual([]);
      expect(ctx.getErrorCount('inv-1')).toBe(0);
      expect(ctx.getCodeExecutionContext()).toEqual({});
    });

    it('strips caller-supplied internal code executor keys in InMemorySessionService.createSession', async () => {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test-app',
        userId: 'user-1',
        state: {
          kept: 'ok',
          [CONTEXT_KEY]: {execution_session_id: 'spoofed'},
          [INPUT_FILE_KEY]: [
            {name: 'evil.csv', content: 'x', mimeType: 'text/csv'},
          ],
          [ERROR_COUNT_KEY]: {'inv-1': 5},
          [CODE_EXECUTION_RESULTS_KEY]: {'inv-1': []},
        },
      });

      expect(session.state).toEqual({kept: 'ok'});
    });

    it.each(['__proto__', 'constructor', 'toString'])(
      'handles prototype-property invocationId %j safely on fresh null-prototype maps',
      (invocationId) => {
        const {ctx, state} = makeContext();

        expect(ctx.getErrorCount(invocationId)).toBe(0);

        ctx.incrementErrorCount(invocationId);
        expect(ctx.getErrorCount(invocationId)).toBe(1);

        ctx.updateCodeExecutionResult({
          invocationId,
          code: 'print(1)',
          resultStdout: '1',
          resultStderr: '',
        });

        const errorCounts = state.get(ERROR_COUNT_KEY) as Record<
          string,
          unknown
        >;
        const results = state.get(CODE_EXECUTION_RESULTS_KEY) as Record<
          string,
          unknown[]
        >;
        expect(Object.getPrototypeOf(errorCounts)).toBeNull();
        expect(Object.getPrototypeOf(results)).toBeNull();
        expect(Object.hasOwn(errorCounts, invocationId)).toBe(true);
        expect(Object.hasOwn(results, invocationId)).toBe(true);
        expect(results[invocationId]).toHaveLength(1);
        expect(Object.prototype.constructor).toBe(Object);
        expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();

        ctx.resetErrorCount(invocationId);
        expect(ctx.getErrorCount(invocationId)).toBe(0);
        expect(Object.hasOwn(errorCounts, invocationId)).toBe(false);
      },
    );

    it.each(['__proto__', 'constructor', 'toString'])(
      'handles prototype-property invocationId %j safely on pre-populated plain objects',
      (invocationId) => {
        const preErrorCounts: Record<string, unknown> = {};
        const preResults: Record<string, unknown> = {};
        const {ctx} = makeContext({
          [ERROR_COUNT_KEY]: preErrorCounts,
          [CODE_EXECUTION_RESULTS_KEY]: preResults,
        });

        expect(ctx.getErrorCount(invocationId)).toBe(0);
        expect(() => ctx.resetErrorCount(invocationId)).not.toThrow();

        ctx.incrementErrorCount(invocationId);
        expect(ctx.getErrorCount(invocationId)).toBe(1);
        expect(Object.getPrototypeOf(preErrorCounts)).toBe(Object.prototype);
        expect(Object.hasOwn(preErrorCounts, invocationId)).toBe(true);
        expect(
          Object.getOwnPropertyDescriptor(preErrorCounts, invocationId)?.value,
        ).toBe(1);

        ctx.updateCodeExecutionResult({
          invocationId,
          code: 'print(2)',
          resultStdout: '2',
          resultStderr: '',
        });
        expect(Object.getPrototypeOf(preResults)).toBe(Object.prototype);
        expect(Object.hasOwn(preResults, invocationId)).toBe(true);
        expect(
          Array.isArray(
            Object.getOwnPropertyDescriptor(preResults, invocationId)?.value,
          ),
        ).toBe(true);

        ctx.resetErrorCount(invocationId);
        expect(ctx.getErrorCount(invocationId)).toBe(0);
        expect(Object.hasOwn(preErrorCounts, invocationId)).toBe(false);
        expect(Object.prototype.constructor).toBe(Object);
      },
    );

    it('falls back safely and recovers when stored state entries are malformed', () => {
      const state = new State({
        [CONTEXT_KEY]: 'corrupted-context',
        [INPUT_FILE_KEY]: 'not-an-array',
        [ERROR_COUNT_KEY]: {
          'inv-bad': 'not-a-number',
        },
        [CODE_EXECUTION_RESULTS_KEY]: {
          'inv-bad': 'not-an-array',
        },
      });
      const ctx = new CodeExecutorContext(state);

      expect(ctx.getExecutionId()).toBeUndefined();
      expect(ctx.getProcessedFileNames()).toEqual([]);
      expect(ctx.getInputFiles()).toEqual([]);
      expect(ctx.getErrorCount('inv-bad')).toBe(0);
      expect(ctx.getCodeExecutionContext()).toEqual({});

      const innerCorruptedState = new State({
        [CONTEXT_KEY]: {
          execution_session_id: 42,
          processed_input_files: 'not-an-array',
        },
        [ERROR_COUNT_KEY]: 'not-a-record',
        [CODE_EXECUTION_RESULTS_KEY]: ['not-a-record'],
      });
      const innerCtx = new CodeExecutorContext(innerCorruptedState);

      expect(innerCtx.getExecutionId()).toBeUndefined();
      expect(innerCtx.getProcessedFileNames()).toEqual([]);
      expect(innerCtx.getErrorCount('inv-1')).toBe(0);
      expect(() => innerCtx.resetErrorCount('inv-1')).not.toThrow();

      innerCtx.addProcessedFileNames(['recovered.csv']);
      innerCtx.addInputFiles([
        {name: 'recovered.csv', content: 'x', mimeType: 'text/csv'},
      ]);
      innerCtx.incrementErrorCount('inv-1');
      innerCtx.updateCodeExecutionResult({
        invocationId: 'inv-1',
        code: 'print(1)',
        resultStdout: '1',
        resultStderr: '',
      });

      expect(innerCtx.getProcessedFileNames()).toEqual(['recovered.csv']);
      expect(innerCtx.getInputFiles()).toHaveLength(1);
      expect(innerCtx.getErrorCount('inv-1')).toBe(1);
    });
  });
});
