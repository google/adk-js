/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Event} from '../events/event.js';

const ARGS_MAX_LEN = 50;
const RESPONSE_MAX_LEN = 100;
const CODE_OUTPUT_MAX_LEN = 100;

function truncate(text: string, maxLen: number): string {
  return text.length > maxLen ? `${text.slice(0, maxLen)}...` : text;
}

function formatPreviewValue(
  value: Record<string, unknown> | undefined,
): string {
  if (!value) {
    return '{}';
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
  console.log(`${author} > ${textBuffer.join('')}`);
  textBuffer.length = 0;
}

/** Options controlling how {@link printEvent} formats an event. */
export interface PrintEventOptions {
  /** When `true`, includes thought text and non-text parts in the output. */
  readonly verbose?: boolean;
}

/**
 * Prints an event's content parts to the console in a readable format.
 *
 * Consecutive text parts are coalesced into a single line prefixed with the
 * event author. Thought parts and non-text parts are omitted unless `verbose`
 * is `true`.
 *
 * @param event The event to format and print.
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
  const author = event.author || 'agent';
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
      const name = part.functionCall.name || 'unknown';
      const args = truncate(
        formatPreviewValue(part.functionCall.args),
        ARGS_MAX_LEN,
      );
      console.log(`${author} > [Calling tool: ${name}(${args})]`);
    } else if (part.functionResponse) {
      const response = truncate(
        formatPreviewValue(part.functionResponse.response),
        RESPONSE_MAX_LEN,
      );
      console.log(`${author} > [Tool result: ${response}]`);
    } else if (part.executableCode) {
      const language = part.executableCode.language || 'code';
      console.log(`${author} > [Executing ${language} code...]`);
    } else if (part.codeExecutionResult) {
      const output = truncate(
        part.codeExecutionResult.output || 'result',
        CODE_OUTPUT_MAX_LEN,
      );
      console.log(`${author} > [Code output: ${output}]`);
    } else if (part.inlineData) {
      const mimeType = part.inlineData.mimeType || 'data';
      console.log(`${author} > [Inline data: ${mimeType}]`);
    } else if (part.fileData) {
      const fileUri = part.fileData.fileUri || 'file';
      console.log(`${author} > [File: ${fileUri}]`);
    }
  }

  flushTextBuffer(author, textBuffer);
}
