/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionCall} from '@google/genai';
import {isEqual} from 'lodash-es';
import {
  createEvent,
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../../events/event.js';
import {createEventActions} from '../../events/event_actions.js';
import {registerTool} from '../../models/llm_request.js';
import {BaseTool} from '../../tools/base_tool.js';
import {
  IntentMismatchError,
  IntentMismatchReason,
  ToolConfirmation,
} from '../../tools/tool_confirmation.js';
import {isSegmentPrefix} from '../../utils/branch_trie.js';
import {isJsonObject} from '../../utils/json_utils.js';
import {logger} from '../../utils/logger.js';
import {Context} from '../context.js';
import {
  generateAuthEvent,
  generateRequestConfirmationEvent,
  handleFunctionCallList,
  hasSettledResponses,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  runResumedToolsWithEventQueue,
} from '../functions.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent} from '../llm_agent.js';
import {ReadonlyContext} from '../readonly_context.js';
import {
  buildTransferTool,
  getTransferTargets,
} from './agent_transfer_llm_request_processor.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

/** A pinned tool call an approval unlocked, with the decision it carries. */
interface ResumableCall {
  /** The pinned call to execute, exactly as it was presented for approval. */
  call: FunctionCall;
  /** The user's decision. */
  confirmation: ToolConfirmation;
}

/** An agent-raised gate that an approval answers and nothing has spent yet. */
interface GateCandidate {
  /** The call pinned when the gate was raised. */
  pinned: FunctionCall;
  /** The decision the user gave for it. */
  confirmation: ToolConfirmation;
}

/**
 * Resumes tool calls that were paused for user confirmation. Scans the session
 * event history for pending confirmation responses and re-invokes the
 * corresponding tools before the next LLM turn.
 */
export class RequestConfirmationLlmRequestProcessor extends BaseLlmRequestProcessor {
  /**
   * Resumes tool calls that were paused for user confirmation, re-invoking
   * them with the confirmed or denied decision before the next LLM turn.
   *
   * @param invocationContext - The current invocation context, including the
   *   session event history used to locate pending confirmation responses.
   * @yields Function response events for tools that have been confirmed and
   *   are ready to resume.
   */
  override async *runAsync(
    invocationContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }
    const events = eventsInScope(invocationContext);
    if (events.length === 0) {
      return;
    }

    // A human-in-the-loop gate cannot be satisfied by a message that arrived
    // over A2A: the peer that sent it is not the operator whose judgement the
    // gate is asking for. A deployment where the peer is a trusted relay for a
    // real person opts back in explicitly.
    const runConfig = invocationContext.runConfig;
    if (runConfig?.remoteDelivered && !runConfig.allowRemoteToolConfirmation) {
      logger.warn(
        'Ignoring tool confirmation(s) delivered over A2A: a remote peer ' +
          'cannot answer a human-in-the-loop gate. Set ' +
          '`allowRemoteToolConfirmation` on the run config if the peer relays ' +
          'a real operator decision.',
      );
      return;
    }

    // Step 1: read the decisions out of the user's latest turn.
    const approvals = collectApprovals(
      events,
      runConfig?.plainTextToolConfirmation ?? false,
      agent.name,
    );
    if (approvals.size === 0) {
      return;
    }

    // Step 2: map each decision back to the gate it answers, dropping any
    // approval that has already been acted on. Cheap and non-committal — a
    // spent approval must be dropped before the checks below, which are strict
    // about a session that has since moved on.
    const candidates = collectGateCandidates(events, approvals, agent.name);
    if (candidates.length === 0) {
      return;
    }

    // Step 3: resolve the agent's tools. After the dedup above, deliberately:
    // resolving a toolset can mean a remote call, and a spent approval should
    // not pay for one.
    const toolsList = await agent.canonicalTools(
      new ReadonlyContext(invocationContext),
    );
    const toolsDict: Record<string, BaseTool> = Object.create(null);

    // Register `transfer_to_agent` before canonical tools when transfer targets
    // exist so a confirmed or denied transfer passes intent binding while
    // keeping user-defined tool precedence consistent with
    // `LlmAgent.runOneStepAsync`. When confirmed, the emitted function response
    // carries `actions.transferToAgent`, which `LlmAgent.runOneStepAsync`
    // dispatches to the target agent during preprocess.
    const transferTargets = getTransferTargets(agent);
    if (transferTargets.length > 0) {
      registerTool(toolsDict, buildTransferTool(transferTargets));
    }

    for (const tool of toolsList) {
      registerTool(toolsDict, tool);
    }

    // Step 4: check that each approval binds to the action it claims, and only
    // then run it.
    const resumable = await bindApprovedCalls({
      candidates,
      events,
      toolsDict,
      agentName: agent.name,
      invocationContext,
    });

    const toolConfirmationDict: Record<string, ToolConfirmation> =
      Object.create(null);
    for (const [id, entry] of resumable) {
      toolConfirmationDict[id] = entry.confirmation;
    }

    const resumableCalls = [...resumable.values()].map((entry) => entry.call);
    const {event: functionResponseEvent, pausedForInput} =
      yield* runResumedToolsWithEventQueue({
        invocationContext,
        calls: resumableCalls,
        toolsDict,
        run: () =>
          handleFunctionCallList({
            invocationContext,
            functionCalls: resumableCalls,
            toolsDict,
            beforeToolCallbacks: agent.canonicalBeforeToolCallbacks,
            afterToolCallbacks: agent.canonicalAfterToolCallbacks,
            filters: new Set(resumable.keys()),
            toolConfirmationDict,
          }),
      });

    if (!functionResponseEvent) {
      if (pausedForInput) {
        invocationContext.endInvocation = true;
      }
      return;
    }

    const authEvent = generateAuthEvent(
      invocationContext,
      functionResponseEvent,
    );
    if (authEvent) {
      invocationContext.endInvocation = true;
      yield authEvent;
    }

    const functionCallEvent = createEvent({
      invocationId: invocationContext.invocationId,
      author: agent.name,
      branch: invocationContext.branch,
      content: {
        role: 'model',
        parts: resumableCalls.map((call) => ({functionCall: call})),
      },
    });
    const toolConfirmationEvent = generateRequestConfirmationEvent({
      invocationContext,
      functionCallEvent,
      functionResponseEvent,
    });
    if (toolConfirmationEvent) {
      invocationContext.endInvocation = true;
      if (hasSettledResponses(functionResponseEvent)) {
        const {requestedToolConfirmations, skipSummarization, ...settled} =
          functionResponseEvent.actions;
        functionResponseEvent.actions = createEventActions(settled);
        toolConfirmationEvent.actions = createEventActions({
          requestedToolConfirmations,
          skipSummarization,
        });
        stageSessionEvent(invocationContext, functionResponseEvent);
        yield functionResponseEvent;
      }
      yield toolConfirmationEvent;
      return;
    }

    // Put the response in the in-memory session before yielding it. The
    // content builder runs immediately behind this processor in the same
    // step and reads `session.events`, while a yielded event only reaches
    // the runner — which is what durably appends it — once the step is
    // done. Without this the model is rebuilt with neither the tool call
    // nor its result in view, and re-issues the call every turn.
    //
    // In memory only, deliberately: the runner appends this same event
    // through the session service, and `VertexAiSessionService` posts to
    // the remote store unconditionally rather than deduping by event id,
    // so appending here too would write it twice on Agent Engine.
    if (pausedForInput) {
      invocationContext.endInvocation = true;
    }
    stageSessionEvent(invocationContext, functionResponseEvent);
    yield functionResponseEvent;
  }
}

function stageSessionEvent(
  invocationContext: InvocationContext,
  event: Event,
): void {
  const sessionEvents = invocationContext.session.events;
  const existing = sessionEvents.findIndex((e) => e.id === event.id);
  if (existing >= 0) {
    sessionEvents[existing] = event;
  } else {
    sessionEvents.push(event);
  }
}

/**
 * The session events this invocation may act on: those on the current branch.
 *
 * A confirmation belongs to the branch that raised it. Without this an agent
 * could resume a sibling branch's paused call — an approval that was never
 * shown in this context, for a tool this agent may not even have. Mirrors
 * Python's `_get_events(current_branch=True)`.
 */
function eventsInScope(invocationContext: InvocationContext): Event[] {
  const events = invocationContext.session.events;
  const currentBranch = invocationContext.branch;
  if (!currentBranch) {
    return events;
  }
  return events.filter(
    (event) => !event.branch || isSegmentPrefix(currentBranch, event.branch),
  );
}

/**
 * The decisions carried by the user's latest turn, keyed by the id of the
 * `adk_request_confirmation` call each one answers.
 *
 * Only the latest user turn is read. An approval answers a question the
 * framework asked at that moment; letting an older, already-superseded turn
 * supply one lets a decision be resurrected out of its context. Mirrors Python,
 * which reads confirmations from the last user-authored event and stops there.
 */
function collectApprovals(
  events: Event[],
  allowPlainText: boolean,
  agentName: string,
): Map<string, ToolConfirmation> {
  const approvals = new Map<string, ToolConfirmation>();

  const latestUserEvent = findLatestUserEvent(events);
  if (!latestUserEvent) {
    return approvals;
  }

  for (const functionResponse of getFunctionResponses(latestUserEvent)) {
    if (functionResponse.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME) {
      continue;
    }
    if (!functionResponse.id || !functionResponse.response) {
      continue;
    }
    approvals.set(
      functionResponse.id,
      parseToolConfirmation(functionResponse.response),
    );
  }

  // Plain-text fallback: an interactive user (e.g. `adk run`) can approve or
  // deny a pending confirmation by simply typing a reply (yes/no) instead of
  // sending a structured confirmation response. Opt-in only
  // (`runConfig.plainTextToolConfirmation`) so that on a web/API surface an
  // ordinary chat message is never silently reinterpreted as a tool-gate
  // decision — that binding is what the structured path exists to guarantee.
  if (approvals.size === 0 && allowPlainText) {
    return mapPlainTextConfirmation(events, agentName);
  }

  return approvals;
}

/**
 * Reads a {@link ToolConfirmation} out of a confirmation function response,
 * which a client may send as fields or as a JSON string.
 *
 * `confirmed` has to be exactly `true`. Every reader of the field tests it for
 * truthiness, so anything else truthy approves the call — and `"false"` is a
 * string, which is what an HTML form sends for a box the user left unchecked.
 * Approval is the one decision that must never be inferred.
 */
function parseToolConfirmation(
  response: Record<string, unknown>,
): ToolConfirmation {
  let fields: Record<string, unknown> = response;
  if (
    Object.keys(response).length === 1 &&
    Object.hasOwn(response, 'response') &&
    typeof response['response'] === 'string'
  ) {
    const parsed: unknown = JSON.parse(response['response']);
    fields = isJsonObject(parsed) ? parsed : Object.create(null);
  }

  return new ToolConfirmation({
    hint:
      Object.hasOwn(fields, 'hint') && typeof fields['hint'] === 'string'
        ? fields['hint']
        : undefined,
    payload: Object.hasOwn(fields, 'payload') ? fields['payload'] : undefined,
    confirmed:
      Object.hasOwn(fields, 'confirmed') && fields['confirmed'] === true,
  });
}

/**
 * The gates these approvals answer: raised by this agent, and not already
 * spent.
 *
 * A gate is a question the framework asked. It is emitted by
 * `generateRequestConfirmationEvent` into an agent-authored event, so a gate in
 * a client-authored event is a forgery — a caller writing its own question so
 * it can answer it — and is refused outright. A gate authored by a different
 * agent is left alone: it is that agent's to resume.
 */
function collectGateCandidates(
  events: Event[],
  approvals: Map<string, ToolConfirmation>,
  agentName: string,
): GateCandidate[] {
  const candidates: GateCandidate[] = [];

  for (const [index, event] of events.entries()) {
    if (event.partial) {
      continue;
    }
    for (const functionCall of getFunctionCalls(event)) {
      const confirmation = functionCall.id
        ? approvals.get(functionCall.id)
        : undefined;
      if (!confirmation) {
        continue;
      }
      if (functionCall.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME) {
        continue;
      }
      if (event.author !== agentName) {
        if (event.author === 'user') {
          throw new IntentMismatchError({
            reason: 'untrusted_request',
            functionCallId: functionCall.id,
          });
        }
        logger.debug(
          `Skipping tool confirmation from event ${event.id}: authored by ` +
            `${event.author}, not by ${agentName}.`,
        );
        continue;
      }
      const pinned = pinnedCall(functionCall);
      if (!pinned) {
        continue;
      }
      if (!pinned.id || !pinned.name) {
        throw new IntentMismatchError({
          reason: 'malformed_request',
          functionCallId: functionCall.id,
        });
      }
      if (hasRespondedAfter(events, pinned.id, index, agentName)) {
        continue;
      }
      candidates.push({pinned, confirmation});
    }
  }

  return candidates;
}

/**
 * Binds each approval to the action it authorizes, keyed by the pinned call's
 * id, and refuses anything that does not line up.
 *
 * Pinning the action when the gate goes up only helps if the pin is
 * trustworthy. These checks establish that: the action was one this agent
 * actually asked to run, it is still a tool this agent has, that tool really
 * does gate on approval, and what is about to run is byte-for-byte what the
 * human was shown. A mismatch aborts the invocation — the caller asked to run
 * something nobody approved. Mirrors adk-python's
 * `_resolve_confirmation_targets`.
 */
async function bindApprovedCalls(options: {
  candidates: GateCandidate[];
  events: Event[];
  toolsDict: Record<string, BaseTool>;
  agentName: string;
  invocationContext: InvocationContext;
}): Promise<Map<string, ResumableCall>> {
  const {candidates, events, toolsDict, agentName, invocationContext} = options;
  const history = agentAuthoredCalls(events, agentName);
  const dynamicallyRequested = dynamicallyRequestedCallIds(events, agentName);
  const resumable = new Map<string, ResumableCall>();

  for (const {pinned, confirmation} of candidates) {
    const pinnedId = pinned.id!;
    const refuse = (reason: IntentMismatchReason): IntentMismatchError =>
      new IntentMismatchError({reason, functionCallId: pinnedId});

    const original = history.get(pinnedId);
    if (!original) {
      throw refuse('unknown_original_call');
    }
    const tool =
      pinned.name && Object.hasOwn(toolsDict, pinned.name)
        ? toolsDict[pinned.name]
        : undefined;
    if (!tool) {
      throw refuse('unregistered_tool');
    }
    if (original.name !== pinned.name) {
      throw refuse('tool_name_mismatch');
    }
    if (!isEqual(original.args ?? {}, pinned.args ?? {})) {
      throw refuse('arguments_mismatch');
    }

    // Asked with the arguments from history, which the checks above have just
    // established the pinned ones equal: a predicate never sees a payload that
    // has not already been matched against what the agent asked to run.
    const gates = await tool.checkRequireConfirmation(
      original.args ?? {},
      new Context({invocationContext, functionCallId: pinnedId}),
    );
    if (!gates && !dynamicallyRequested.has(pinnedId)) {
      throw refuse('confirmation_not_required');
    }

    resumable.set(pinnedId, {call: pinned, confirmation});
  }

  return resumable;
}

/**
 * The tool calls this agent issued, by id. Gates are excluded: a gate is the
 * framework's question about a call, never the call itself.
 */
function agentAuthoredCalls(
  events: Event[],
  agentName: string,
): Map<string, FunctionCall> {
  const calls = new Map<string, FunctionCall>();
  for (const event of events) {
    if (event.partial || event.author !== agentName) {
      continue;
    }
    for (const functionCall of getFunctionCalls(event)) {
      if (
        functionCall.id &&
        functionCall.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
      ) {
        calls.set(functionCall.id, functionCall);
      }
    }
  }
  return calls;
}

/**
 * Calls a tool asked to have confirmed at runtime, rather than by declaring
 * `requireConfirmation` up front.
 *
 * Such a tool answers "no" to {@link BaseTool.checkRequireConfirmation} for the
 * very call it paused, so without this the approval it asked for would be
 * refused as unnecessary.
 *
 * The ids are read straight off `requestedToolConfirmations`, whose keys are
 * the paused calls. An earlier version also required the same event to carry a
 * matching function *response* part, which no persisted session satisfies: by
 * the time the run pauses, the response event has been folded away and the map
 * survives on the event holding the `adk_request_confirmation` *call*. Nothing
 * matched, so every dynamically requested confirmation was refused with
 * `confirmation_not_required` — the CLI asked "approve?", the user said yes,
 * and the run died. Forgery is already excluded by the author check above: the
 * map is only ever written by `Context.requestConfirmation()` while a tool of
 * this agent is executing.
 */
function dynamicallyRequestedCallIds(
  events: Event[],
  agentName: string,
): Set<string> {
  const requested = new Set<string>();
  for (const event of events) {
    if (event.partial || event.author !== agentName) {
      continue;
    }
    for (const functionCallId of Object.keys(
      event.actions.requestedToolConfirmations ?? {},
    )) {
      requested.add(functionCallId);
    }
  }
  return requested;
}

/** The call an `adk_request_confirmation` request pinned for approval. */
function pinnedCall(functionCall: FunctionCall): FunctionCall | undefined {
  const args = functionCall.args;
  if (!args || !('originalFunctionCall' in args)) {
    return undefined;
  }
  const pinned = args['originalFunctionCall'];
  if (typeof pinned !== 'object' || pinned === null || Array.isArray(pinned)) {
    return undefined;
  }
  return pinned as FunctionCall;
}

/**
 * Whether the pinned call already produced a result after its gate was raised —
 * that is, whether this approval has already been spent.
 *
 * An approval authorizes one execution. The window opens at the gate rather
 * than covering all of history because the paused call already has a response
 * before the gate: the "requires confirmation" placeholder that raised it. It
 * never closes, so a captured decision replayed later in the session finds its
 * execution already on record and is refused — the hazard a window anchored on
 * the approval turn misses.
 *
 * Only a response this agent produced counts. An event landing in this window
 * that reuses the pinned call's id — for example an A2A peer's response
 * converted into a model-role event, or any other event this agent did not
 * author — would otherwise convince this scan the tool had already run,
 * silently dropping a real approval before the caller even gets a result.
 */
function hasRespondedAfter(
  events: Event[],
  pinnedCallId: string,
  gateIndex: number,
  agentName: string,
): boolean {
  return events
    .slice(gateIndex + 1)
    .some(
      (event) =>
        !event.partial &&
        event.author === agentName &&
        getFunctionResponses(event).some(
          (functionResponse) => functionResponse.id === pinnedCallId,
        ),
    );
}

/** The most recent non-partial user-authored event, if the session has one. */
function findLatestUserEvent(events: Event[]): Event | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (!events[i].partial && events[i].author === 'user') {
      return events[i];
    }
  }
  return undefined;
}

/** Words interpreted as an approval when a user confirms by plain text. */
const AFFIRMATIVE = new Set([
  'yes',
  'y',
  'true',
  'approve',
  'approved',
  'ok',
  'okay',
  'confirm',
  'confirmed',
]);

/** Words interpreted as an explicit denial when a user confirms by plain text. */
const NEGATIVE = new Set([
  'no',
  'n',
  'false',
  'reject',
  'rejected',
  'deny',
  'denied',
  'cancel',
  'cancelled',
]);

/**
 * Maps a plain-text user reply to a confirmation for the single pending
 * `adk_request_confirmation` call it is answering, so an interactive user can
 * approve/deny by typing. Deliberately conservative (see the security review on
 * PR #594):
 *
 * - Only the SINGLE most-recent pending confirmation is resolved — never a
 *   broadcast across every unanswered gate in the history.
 * - The plain-text reply must IMMEDIATELY follow the confirmation request (no
 *   intervening user turn), so an unrelated later message can't resolve a stale
 *   gate.
 * - Only recognized affirmative/negative words decide; any other text (a
 *   question, a typo, an answer to something else) is left as NO decision so the
 *   gate stays pending rather than being silently denied.
 */
function mapPlainTextConfirmation(
  events: Event[],
  agentName: string,
): Map<string, ToolConfirmation> {
  const none = new Map<string, ToolConfirmation>();

  // The reply is the most recent user turn, and only if it is plain text.
  let turnIndex = -1;
  let text = '';
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.partial || event.author !== 'user') {
      continue;
    }
    const parts = event.content?.parts ?? [];
    const isPlainText =
      parts.length > 0 && parts.every((p) => typeof p.text === 'string');
    if (isPlainText) {
      turnIndex = i;
      text = parts.map((p) => p.text).join('');
    }
    break;
  }
  if (turnIndex < 0) {
    return none;
  }

  const answered = new Set<string>();
  for (const event of events) {
    if (event.partial || event.author !== 'user') {
      continue;
    }
    for (const fr of getFunctionResponses(event)) {
      if (fr.id) {
        answered.add(fr.id);
      }
    }
  }

  // Find the pending confirmation call the reply is answering: scan back from
  // the reply for the most recent unanswered `adk_request_confirmation`, and
  // require it to immediately precede the reply (stop at any other user turn).
  let pendingId: string | undefined;
  for (let i = turnIndex - 1; i >= 0; i--) {
    const event = events[i];
    if (event.partial) {
      continue;
    }
    if (event.author === 'user') {
      break; // another user turn between request and reply -> not immediate
    }
    if (event.author !== agentName) {
      // Same threat model as collectGateCandidates: a foreign-authored
      // event -- e.g. an A2A peer's response converted into a model-role
      // event -- must not be treated as the pending confirmation this
      // reply resolves. Skip it, but don't break: it doesn't count as an
      // intervening user turn either.
      continue;
    }
    for (const fc of getFunctionCalls(event)) {
      if (
        fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME &&
        fc.id &&
        !answered.has(fc.id)
      ) {
        pendingId = fc.id;
        break;
      }
    }
    if (pendingId) {
      break;
    }
  }
  if (!pendingId) {
    return none;
  }

  const normalized = text.trim().toLowerCase();
  let confirmed: boolean;
  if (AFFIRMATIVE.has(normalized)) {
    confirmed = true;
  } else if (NEGATIVE.has(normalized)) {
    confirmed = false;
  } else {
    return none; // unrecognized -> no decision, leave the gate pending
  }

  return new Map([[pendingId, new ToolConfirmation({confirmed})]]);
}

export const REQUEST_CONFIRMATION_LLM_REQUEST_PROCESSOR =
  new RequestConfirmationLlmRequestProcessor();
