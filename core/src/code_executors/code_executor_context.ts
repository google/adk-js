/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {cloneDeep} from 'lodash-es';

import {
  internalStateKey,
  tempInternalStateKey,
} from '../sessions/internal_state.js';
import {State} from '../sessions/state.js';

import type {File} from './code_execution_utils.js';

export const CONTEXT_KEY = internalStateKey('code_execution_context');
const SESSION_ID_KEY = 'execution_session_id';
const PROCESSED_FILE_NAMES_KEY = 'processed_input_files';
const INPUT_FILE_KEY = tempInternalStateKey('code_executor_input_files');
const ERROR_COUNT_KEY = tempInternalStateKey('code_executor_error_counts');
const CODE_EXECUTION_RESULTS_KEY = tempInternalStateKey(
  'code_execution_results',
);

interface CodeExecutionResult {
  code: string;
  resultStdout: string;
  resultStderr: string;
  timestamp: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * The parameters for updating the code execution result.
 * */
export interface UpdateCodeExecutionResultParams {
  invocationId: string;
  code: string;
  resultStdout: string;
  resultStderr: string;
}

/**
 * The persistent context used to configure the code executor.
 */
export class CodeExecutorContext {
  private readonly context: Record<string, unknown>;

  constructor(private readonly sessionState: State) {
    // Store the context object in state before reading it back, as adk-python
    // does, so that the setters below mutate the object that state holds and
    // a later CodeExecutorContext over the same state sees the writes.
    const existingContext = sessionState.get(CONTEXT_KEY);
    if (isPlainRecord(existingContext)) {
      this.context = existingContext;
    } else {
      const freshContext: Record<string, unknown> = {};
      sessionState.set(CONTEXT_KEY, freshContext);
      this.context = freshContext;
    }
  }

  /**
   * Gets the state delta to update in the persistent session state.
   * @return The state delta to update in the persistent session state.
   */
  getStateDelta(): Record<string, unknown> {
    return {
      [CONTEXT_KEY]: cloneDeep(this.context),
    };
  }

  /**
   * Gets the execution ID for the code executor.
   * @return The execution ID for the code executor.
   */
  getExecutionId(): string | undefined {
    if (!Object.hasOwn(this.context, SESSION_ID_KEY)) {
      return undefined;
    }

    const executionId = this.context[SESSION_ID_KEY];
    return typeof executionId === 'string' ? executionId : undefined;
  }

  /**
   * Sets the execution ID for the code executor.
   * @param executionId The execution ID to set.
   */
  setExecutionId(executionId: string) {
    this.context[SESSION_ID_KEY] = executionId;
  }

  /**
   * Gets the processed file names from the session state.
   * @return A list of processed file names in the code executor context.
   */
  getProcessedFileNames(): string[] {
    if (!Object.hasOwn(this.context, PROCESSED_FILE_NAMES_KEY)) {
      return [];
    }

    const processedFiles = this.context[PROCESSED_FILE_NAMES_KEY];
    return Array.isArray(processedFiles) ? (processedFiles as string[]) : [];
  }

  /**
   * Adds the processed file names to the session state.
   * @param fileNames The file names to add to the session state.
   */
  addProcessedFileNames(fileNames: string[]) {
    const existing = Object.hasOwn(this.context, PROCESSED_FILE_NAMES_KEY)
      ? this.context[PROCESSED_FILE_NAMES_KEY]
      : undefined;
    if (Array.isArray(existing)) {
      existing.push(...fileNames);
      return;
    }

    this.context[PROCESSED_FILE_NAMES_KEY] = [...fileNames];
  }

  /**
   * Gets the input files from the session state.
   * @return A list of input files in the code executor context.
   */
  getInputFiles(): File[] {
    const inputFiles = this.sessionState.get(INPUT_FILE_KEY);
    return Array.isArray(inputFiles) ? (inputFiles as File[]) : [];
  }

  /**
   * Adds the input files to the session state.
   * @param inputFiles The input files to add to the session state.
   */
  addInputFiles(inputFiles: File[]) {
    const existing = this.sessionState.get(INPUT_FILE_KEY);
    if (Array.isArray(existing)) {
      existing.push(...inputFiles);
      return;
    }

    this.sessionState.set(INPUT_FILE_KEY, [...inputFiles]);
  }

  clearInputFiles() {
    if (this.sessionState.has(INPUT_FILE_KEY)) {
      this.sessionState.set(INPUT_FILE_KEY, []);
    }

    if (Object.hasOwn(this.context, PROCESSED_FILE_NAMES_KEY)) {
      this.context[PROCESSED_FILE_NAMES_KEY] = [];
    }
  }

  /**
   * Gets the error count from the session state.
   * @param invocationId The invocation ID to get the error count for.
   * @return The error count for the given invocation ID.
   */
  getErrorCount(invocationId: string): number {
    const errorCounts = this.sessionState.get(ERROR_COUNT_KEY);
    if (
      !isPlainRecord(errorCounts) ||
      !Object.hasOwn(errorCounts, invocationId)
    ) {
      return 0;
    }

    const count = errorCounts[invocationId];
    return typeof count === 'number' && Number.isFinite(count) ? count : 0;
  }

  /**
   * Increments the error count from the session state.
   * @param invocationId The invocation ID to increment the error count for.
   */
  incrementErrorCount(invocationId: string) {
    const rawErrorCounts = this.sessionState.get(ERROR_COUNT_KEY);
    let errorCounts: Record<string, unknown>;
    if (isPlainRecord(rawErrorCounts)) {
      errorCounts = rawErrorCounts;
    } else {
      errorCounts = Object.create(null) as Record<string, unknown>;
      this.sessionState.set(ERROR_COUNT_KEY, errorCounts);
    }

    defineOwnProperty(
      errorCounts,
      invocationId,
      this.getErrorCount(invocationId) + 1,
    );
  }

  /**
   * Resets the error count from the session state.
   * @param invocationId The invocation ID to reset the error count for.
   */
  resetErrorCount(invocationId: string) {
    const errorCounts = this.sessionState.get(ERROR_COUNT_KEY);
    if (
      !isPlainRecord(errorCounts) ||
      !Object.hasOwn(errorCounts, invocationId)
    ) {
      return;
    }

    delete errorCounts[invocationId];
  }

  /**
   * Updates the code execution result.
   * @param invocationId The invocation ID to update the code execution result
   *     for.
   * @param code The code to execute.
   * @param resultStdout The standard output of the code execution.
   * @param resultStderr The standard error of the code execution.
   */
  updateCodeExecutionResult({
    invocationId,
    code,
    resultStdout,
    resultStderr,
  }: UpdateCodeExecutionResultParams) {
    const rawResults = this.sessionState.get(CODE_EXECUTION_RESULTS_KEY);
    let codeExecutionResults: Record<string, unknown>;
    if (isPlainRecord(rawResults)) {
      codeExecutionResults = rawResults;
    } else {
      codeExecutionResults = Object.create(null) as Record<string, unknown>;
      this.sessionState.set(CODE_EXECUTION_RESULTS_KEY, codeExecutionResults);
    }

    const existingResults = Object.hasOwn(codeExecutionResults, invocationId)
      ? codeExecutionResults[invocationId]
      : undefined;
    let invocationResults: CodeExecutionResult[];
    if (Array.isArray(existingResults)) {
      invocationResults = existingResults as CodeExecutionResult[];
    } else {
      invocationResults = [];
      defineOwnProperty(codeExecutionResults, invocationId, invocationResults);
    }

    invocationResults.push({
      code,
      resultStdout,
      resultStderr,
      timestamp: Date.now(),
    });
  }

  /**
   * Gets the code execution context from the session state.
   * @return The code execution context for the given invocation ID.
   */
  getCodeExecutionContext(): Record<string, unknown> {
    const context = this.sessionState.get(CONTEXT_KEY);
    return isPlainRecord(context) ? context : {};
  }
}
