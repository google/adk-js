/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {FinishReason} from '@google/genai';
import {LlmResponse} from './llm_response.js';

export type InteractionOutcome = Pick<
  LlmResponse,
  'finishReason' | 'errorCode' | 'errorMessage'
>;

export function interactionOutcome(
  status: string | undefined,
  error?: {code?: string; message?: string},
): InteractionOutcome | undefined {
  switch (status) {
    case 'in_progress':
    case 'queued':
    case undefined:
      return undefined;
    case 'completed':
    case 'requires_action':
      return {finishReason: FinishReason.STOP};
    case 'incomplete':
    case 'budget_exceeded':
      return {finishReason: FinishReason.MAX_TOKENS};
    case 'cancelled':
      return {
        errorCode: 'CANCELLED',
        errorMessage: 'The interaction was cancelled.',
      };
    case 'failed':
      return {
        errorCode: error?.code || 'UNKNOWN_ERROR',
        errorMessage: error?.message || 'Unknown error',
      };
    default:
      return {finishReason: FinishReason.OTHER};
  }
}

export function emptyOutcome(outcome: InteractionOutcome): InteractionOutcome {
  if (outcome.errorCode || outcome.finishReason === FinishReason.STOP) {
    return outcome;
  }
  return {
    ...outcome,
    errorCode: outcome.finishReason,
    errorMessage: 'The interaction ended before producing any content.',
  };
}

export function canContinueInteraction(outcome: InteractionOutcome): boolean {
  return (
    !outcome.errorCode &&
    (outcome.finishReason ?? FinishReason.STOP) === FinishReason.STOP
  );
}
