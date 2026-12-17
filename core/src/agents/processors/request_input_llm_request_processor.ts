/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionCall} from '@google/genai';

import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isContentlessUserEvent,
} from '../../events/event.js';
import type {BaseTool} from '../../tools/base_tool.js';
import {ResumeInputs} from '../../tools/resume_inputs.js';
import {AsyncQueue} from '../../utils/async_queue.js';
import {isNodeTool} from '../../workflow/nodes/node_tool.js';
import {
  interruptResponseMismatch,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  responseSchemasByInterruptId,
} from '../../workflow/utils/hitl_utils.js';
import {unwrapResponse} from '../../workflow/utils/rehydration_utils.js';
import {handleFunctionCallList} from '../functions.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent} from '../llm_agent.js';
import {ReadonlyContext} from '../readonly_context.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

/**
 * Resumes a {@link NodeTool} call that paused for input. When a node/workflow
 * run inside a node-tool raises a `RequestInput` interrupt, the node-tool's
 * function call is left pending (no response) and the invocation pauses. On the
 * next turn, once the user answers the `adk_request_input` interrupt, this
 * processor re-runs the pending node-tool with the answer(s) threaded as
 * `resumeInputs`, then emits the tool's function response so the agent can
 * continue. Analogous to {@link RequestConfirmationLlmRequestProcessor}.
 */
export class RequestInputLlmRequestProcessor extends BaseLlmRequestProcessor {
  override async *runAsync(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }
    const events = invocationContext.session.events;
    if (!events || events.length === 0) {
      return;
    }

    // 1. Collect resume inputs (interruptId -> value): prefer structured
    //    `adk_request_input` responses, else map a plain-text reply to any
    //    pending interrupt (so an interactive client can resume by typing).
    const resumeInputs = collectResumeInputs(events);
    if (Object.keys(resumeInputs).length === 0) {
      return;
    }

    // 2. Resolve the agent's node-tools.
    const toolsList = await agent.canonicalTools(
      new ReadonlyContext(invocationContext),
    );
    const toolsDict: Record<string, BaseTool> = Object.create(null);
    for (const tool of toolsList) {
      toolsDict[tool.name] = tool;
    }
    const nodeToolNames = new Set(
      toolsList.filter((t) => isNodeTool(t)).map((t) => t.name),
    );
    if (nodeToolNames.size === 0) {
      return;
    }

    // 3. Find pending node-tool function calls (raised but not yet answered).
    const answeredIds = new Set<string>();
    for (const event of events) {
      for (const fr of getFunctionResponses(event)) {
        if (fr.id) {
          answeredIds.add(fr.id);
        }
      }
    }
    const pending = new Map<string, FunctionCall>();
    for (const event of events) {
      // A pending call is one THIS agent made and has not finished. A client
      // that writes a node-tool call into the session as an ordinary message is
      // not reminding the agent of unfinished work — it is asking for work to
      // start, with arguments and resume inputs of its own choosing — and a
      // sibling agent's call is that agent's to resume.
      if (event.author !== agent.name) {
        continue;
      }
      for (const fc of getFunctionCalls(event)) {
        if (
          fc.id &&
          fc.name &&
          nodeToolNames.has(fc.name) &&
          !answeredIds.has(fc.id)
        ) {
          pending.set(fc.id, fc);
        }
      }
    }
    if (pending.size === 0) {
      return;
    }

    // 4. Re-run each pending node-tool, threading the resume inputs through
    //    their own mapping (read by NodeTool as the node's resumeInputs).
    //
    //    Deliberately NOT a ToolConfirmation: answering a node's question is
    //    not approving an action, and the two must not be interchangeable. A
    //    node tool that gates on confirmation therefore still gates here, and
    //    the only thing that can open that gate is an approval a human gave.
    const resumeInputsDict: Record<string, ResumeInputs> = Object.create(null);
    for (const id of pending.keys()) {
      resumeInputsDict[id] = resumeInputs;
    }

    const eventQueue = new AsyncQueue<Event>();
    invocationContext.eventQueue = eventQueue;
    const task = (async (): Promise<Event | null> => {
      try {
        return await handleFunctionCallList({
          invocationContext,
          functionCalls: [...pending.values()],
          toolsDict,
          beforeToolCallbacks: agent.canonicalBeforeToolCallbacks,
          afterToolCallbacks: agent.canonicalAfterToolCallbacks,
          onToolErrorCallbacks: agent.canonicalOnToolErrorCallbacks,
          filters: new Set(pending.keys()),
          resumeInputsDict,
        });
      } finally {
        eventQueue.close();
      }
    })();
    for await (const queuedEvent of eventQueue) {
      yield queuedEvent;
    }
    const functionResponseEvent = await task;
    invocationContext.eventQueue = undefined;
    if (functionResponseEvent) {
      yield functionResponseEvent;
    }
  }
}

/**
 * Collects resume inputs from the session: structured `adk_request_input`
 * function responses take precedence; otherwise a plain-text reply is mapped to
 * every still-pending interrupt id.
 *
 * A reply that does not match its interrupt's schema is rejected loudly while
 * it is the turn being processed, and skipped on later turns — it never
 * resolved its interrupt, so the pause is still open for the next answer.
 */
function collectResumeInputs(events: Event[]): Record<string, unknown> {
  const responseSchemas = responseSchemasByInterruptId(events);
  let isCurrentTurn = true;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.author !== 'user' || isContentlessUserEvent(event)) {
      continue;
    }
    const structured: Record<string, unknown> = Object.create(null);
    let found = false;
    for (const fr of getFunctionResponses(event)) {
      if (fr.name === REQUEST_INPUT_FUNCTION_CALL_NAME && fr.id) {
        const schema = responseSchemas.get(fr.id);
        const response = unwrapResponse(fr.response, schema);
        const mismatch = interruptResponseMismatch(fr.id, response, schema);
        if (mismatch) {
          if (isCurrentTurn) {
            throw new Error(mismatch);
          }
          continue;
        }
        structured[fr.id] = response;
        found = true;
      }
    }
    if (found) {
      return structured;
    }
    isCurrentTurn = false;
  }

  // Plain-text fallback: map the latest plain-text user turn to pending
  // interrupts (mirrors a workflow root's interactive resume).
  const pending = pendingInterruptIds(events, responseSchemas);
  if (pending.size === 0) {
    return Object.create(null);
  }
  const lastUser = [...events]
    .reverse()
    .find((e) => e.author === 'user' && !isContentlessUserEvent(e));
  const parts = lastUser?.content?.parts ?? [];
  const isPlainText =
    parts.length > 0 && parts.every((p) => typeof p.text === 'string');
  if (!isPlainText) {
    return Object.create(null);
  }
  const text = parts.map((p) => p.text).join('');
  const inputs: Record<string, unknown> = Object.create(null);
  for (const id of pending) {
    inputs[id] = text;
  }
  return inputs;
}

/**
 * Interrupt ids raised via `adk_request_input` that have no user response.
 *
 * A reply rejected by its schema does not count as one: it was never handed to
 * the waiting node, so the interrupt is still owed an answer.
 */
function pendingInterruptIds(
  events: Event[],
  responseSchemas: Map<string, unknown>,
): Set<string> {
  const answered = new Set<string>();
  for (const event of events) {
    if (event.author !== 'user') {
      continue;
    }
    for (const fr of getFunctionResponses(event)) {
      if (!fr.id) {
        continue;
      }
      const schema = responseSchemas.get(fr.id);
      const mismatch = interruptResponseMismatch(
        fr.id,
        unwrapResponse(fr.response, schema),
        schema,
      );
      if (!mismatch) {
        answered.add(fr.id);
      }
    }
  }
  const pending = new Set<string>();
  for (const event of events) {
    // An interrupt is raised by the framework, never by the party answering it:
    // a client-authored one is a question the client asked itself.
    //
    // Tested against the client rather than against the agent's own name, which
    // is what the confirmation and credential paths do: a node raises its
    // interrupt under the node's name (`workflow/node_runner.ts` stamps it), so
    // an agent-name test would never match one. The distinction that matters
    // here is only that the party answering is not the party that asked.
    if (event.author === 'user') {
      continue;
    }
    for (const fc of getFunctionCalls(event)) {
      if (
        fc.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
        fc.id &&
        !answered.has(fc.id)
      ) {
        pending.add(fc.id);
      }
    }
  }
  return pending;
}

export const REQUEST_INPUT_LLM_REQUEST_PROCESSOR =
  new RequestInputLlmRequestProcessor();
