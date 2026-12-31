/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {BaseContextCompactor} from '../../context/base_context_compactor.js';
import {Event} from '../../events/event.js';
import {LlmRequest} from '../../models/llm_request.js';
import {ContextCompactionTrigger} from '../../plugins/base_plugin.js';
import {recordCompaction} from '../../telemetry/api/instrumentation.js';
import {isInvocationCancellation} from '../../utils/error_utils.js';
import {logger} from '../../utils/logger.js';
import {InvocationContext} from '../invocation_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';
import {filterRewoundEvents} from './content_processor_utils.js';

/**
 * A processor that evaluates a set of compactors to optionally compact
 * the conversation history (events) prior to generating an LLM request.
 *
 * It evaluates each compactor in priority order. The first one that indicates
 * it should compact will perform the compaction and iteration stops.
 */
export class ContextCompactorRequestProcessor implements BaseLlmRequestProcessor {
  private compactors: BaseContextCompactor[];

  /**
   * @param compactors - Ordered list of compactors to evaluate; the first one
   *   that reports it should compact will perform the compaction.
   */
  constructor(compactors: BaseContextCompactor[]) {
    this.compactors = compactors;
  }

  /**
   * Evaluates compactors in priority order. The first compactor that indicates
   * it should compact will compact the session history, fire plugin hooks, and
   * yield any newly generated events. Iteration stops after one compaction.
   * If the compaction fails, the error is logged and the request goes ahead
   * with the uncompacted history.
   *
   * @param invocationContext - The current invocation context.
   * @param _llmRequest - Unused; present to satisfy the {@link BaseLlmRequestProcessor} interface.
   */
  async *runAsync(
    invocationContext: InvocationContext,
    _llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    // Turns undone by `Runner.rewindAsync` stay in the session. Compactors read
    // the events directly, so drop those turns before they reach a summary.
    const events = invocationContext.session.events;
    const activeEvents = filterRewoundEvents(events);
    if (activeEvents.length !== events.length) {
      events.splice(0, events.length, ...activeEvents);
    }

    for (const compactor of this.compactors) {
      const shouldCompact = await Promise.resolve(
        compactor.shouldCompact(invocationContext),
      );
      if (shouldCompact) {
        const trigger = compactor.trigger ?? ContextCompactionTrigger.Auto;
        await invocationContext.pluginManager.runBeforeContextCompaction({
          invocationContext,
          trigger,
        });

        const oldEvents = new Set(invocationContext.session.events);
        try {
          await recordCompaction({invocationContext, trigger}, async () =>
            compactor.compact(invocationContext),
          );
        } catch (error) {
          if (isInvocationCancellation(error, invocationContext.abortSignal)) {
            throw error;
          }
          // The full history is still usable, so a failed summary (a 429, an
          // empty reply) must not end the turn. The compaction span already
          // records the error.
          logger.warn(
            'Context compaction failed; continuing with the uncompacted history.',
            error,
          );
          return;
        }

        await invocationContext.pluginManager.runAfterContextCompaction({
          invocationContext,
          trigger,
        });

        const newEvents = invocationContext.session.events.filter(
          (e) => !oldEvents.has(e),
        );
        for (const e of newEvents) {
          yield e;
        }
        return; // Stop after one compactor has compacted the history.
      }
    }
  }
}
