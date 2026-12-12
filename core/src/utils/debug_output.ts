/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event} from '../events/event.js';
import {logger} from './logger.js';

const ARGS_MAX_LEN = 50;
const RESPONSE_MAX_LEN = 100;
const CODE_OUTPUT_MAX_LEN = 100;

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  const chars = Array.from(text.slice(0, maxLen * 2 + 2));
  return chars.length > maxLen ? `${chars.slice(0, maxLen).join('')}...` : text;
}

function nonEmptyOr(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function formatPreviewValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '{}';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value) ?? '{}';
  } catch {
    return '[unserializable]';
  }
}

function flushTextBuffer(author: string, textBuffer: string[]): void {
  if (textBuffer.length === 0) {
    return;
  }
  logger.info(`${author} > ${textBuffer.join('')}`);
  textBuffer.length = 0;
}

/** Options controlling how {@link printEvent} formats an event. */
export interface PrintEventOptions {
  /** When `true`, includes thought text and non-text parts in the output. */
  readonly verbose?: boolean;
}

/**
 * Logs an event's content parts in a readable format at `LogLevel.INFO` via
 * the shared logger.
 *
 * Output includes the active logger's formatting and is suppressed when the
 * log level is above `LogLevel.INFO` or when logging is disabled with
 * `setLogger(null)`. Consecutive text parts are coalesced into a single line
 * prefixed with the event author. Thought parts and non-text parts are omitted
 * unless `verbose` is `true`.
 *
 * @param event The event to format and log.
 * @param options Formatting options.
 */
export function printEvent(
  event: Event,
  options: PrintEventOptions = {},
): void {
  const parts = event.content?.parts;
  if (!parts?.length) {
    return;
  }

  const verbose = options.verbose ?? false;
  const author = nonEmptyOr(event.author, 'agent');
  const textBuffer: string[] = [];

  for (const part of parts) {
    if (part.thought && !verbose) {
      continue;
    }

    if (part.text) {
      textBuffer.push(part.text);
      continue;
    }

    flushTextBuffer(author, textBuffer);

    if (!verbose) {
      continue;
    }

    if (part.functionCall) {
      const name = nonEmptyOr(part.functionCall.name, 'unknown');
      const args = truncate(
        formatPreviewValue(part.functionCall.args),
        ARGS_MAX_LEN,
      );
      logger.info(`${author} > [Calling tool: ${name}(${args})]`);
    } else if (part.functionResponse) {
      const response = truncate(
        formatPreviewValue(part.functionResponse.response),
        RESPONSE_MAX_LEN,
      );
      logger.info(`${author} > [Tool result: ${response}]`);
    } else if (part.executableCode) {
      const language = nonEmptyOr(part.executableCode.language, 'code');
      logger.info(`${author} > [Executing ${language} code...]`);
    } else if (part.codeExecutionResult) {
      const output = truncate(
        nonEmptyOr(part.codeExecutionResult.output, 'result'),
        CODE_OUTPUT_MAX_LEN,
      );
      logger.info(`${author} > [Code output: ${output}]`);
    } else if (part.inlineData) {
      const mimeType = nonEmptyOr(part.inlineData.mimeType, 'data');
      logger.info(`${author} > [Inline data: ${mimeType}]`);
    } else if (part.fileData) {
      const fileUri = nonEmptyOr(part.fileData.fileUri, 'file');
      logger.info(`${author} > [File: ${fileUri}]`);
    }
  }

  flushTextBuffer(author, textBuffer);
}
