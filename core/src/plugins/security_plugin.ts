/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, FunctionCall} from '@google/genai';

import type {BaseAgent} from '../agents/base_agent.js';
import {Context} from '../agents/context.js';
import {REQUEST_CONFIRMATION_FUNCTION_CALL_NAME} from '../agents/functions.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';
import {
  createEventActions,
  type EventActions,
} from '../events/event_actions.js';
import {BasePlugin} from '../plugins/base_plugin.js';
import {
  defineStateProperty,
  internalStateKey,
} from '../sessions/internal_state.js';
import {
  getDeltaWriteStamp,
  getStateWriteStamp,
  recordStateWrite,
} from '../sessions/state_write_order.js';
import {BaseTool} from '../tools/base_tool.js';
import {isNodeTool} from '../workflow/nodes/node_tool.js';

// Constants
// Re-exported, not redefined: `agents/functions.ts` is the single definition.
export {REQUEST_CONFIRMATION_FUNCTION_CALL_NAME};

const TOOL_CALL_SECURITY_CHECK_STATES = internalStateKey(
  'orcas_tool_call_security_check_states',
);
const FUNCTION_CALL_STATE_KEY_PREFIX = 'fc:';
// Cap recursion depth and visited nodes per call so adversarial deeply nested
// or oversized argument graphs fail closed within bounded CPU and stack.
const MAX_CANONICALIZE_DEPTH = 128;
const DEFAULT_MAX_CANONICALIZE_NODES = 100_000;
const MAX_SECURITY_CHECK_STATE_ENTRIES = 256;
const MAX_TRACKED_CLEARED_KEYS = 4096;
const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;
const INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR =
  'This tool call needs external confirmation before completion.';
const REJECTED_FROM_CONFIRMATION_ERROR =
  'Tool call rejected from confirmation flow.';
const NON_CANONICALIZABLE_ARGS_ERROR =
  'This tool call is rejected because its arguments cannot be serialized for policy evaluation.';
const ARGS_LIMIT_EXCEEDED_ERROR =
  'This tool call is rejected because its arguments exceed the maximum canonicalization size or depth limit for policy evaluation.';
const CRYPTO_UNAVAILABLE_ERROR =
  'This tool call is rejected because cryptographic hashing is unavailable for policy evaluation.';
const UNRECOGNIZED_POLICY_STATE_ERROR =
  'This tool call is rejected due to an unrecognized policy state.';
const UNRECOGNIZED_POLICY_OUTCOME_ERROR =
  'This tool call is rejected by policy engine due to an unrecognized policy outcome.';

interface ToolConfirmationRecord {
  confirmed: boolean;
  hint?: string;
}

interface ToolCallCheckEntry {
  toolName: string;
  argsHash: string;
  state: string | ToolConfirmationRecord;
  reason?: string;
  callToken?: string;
  author?: string;
}

interface RecordedEntryState {
  stamp: number;
  deleted: boolean;
  entry?: unknown;
}

type HashToolArgsResult = {ok: true; hash: string} | {ok: false; error: string};

/**
 * Namespaces a function call ID so stored keys cannot collide with
 * `Object.prototype` properties or `mergeEventActions` unsafe-key filters.
 */
function toolCallStateKey(functionCallId: string): string {
  return `${FUNCTION_CALL_STATE_KEY_PREFIX}${functionCallId}`;
}

/**
 * Returns whether `value` is a plain or null-prototype object record.
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneSecurityStates(
  rawStates: unknown,
  shouldOmit?: (key: string, value: unknown) => boolean,
): Record<string, unknown> {
  const nextStates: Record<string, unknown> = Object.create(null);
  if (!isPlainRecord(rawStates)) {
    return nextStates;
  }
  for (const key of Object.keys(rawStates)) {
    const value = rawStates[key];
    if (shouldOmit?.(key, value)) {
      continue;
    }
    defineStateProperty(nextStates, key, value);
  }
  return nextStates;
}

/**
 * Structurally checks whether `value` is a tool confirmation record (`{confirmed}`
 * or a `ToolConfirmation` shape).
 */
function isToolConfirmationRecord(
  value: unknown,
): value is ToolConfirmationRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (!('confirmed' in value) || !Object.hasOwn(value, 'confirmed')) {
    return false;
  }
  if (typeof value.confirmed !== 'boolean') {
    return false;
  }
  if (
    'hint' in value &&
    Object.hasOwn(value, 'hint') &&
    value.hint !== undefined &&
    typeof value.hint !== 'string'
  ) {
    return false;
  }
  return true;
}

/**
 * Returns whether `value` is a bound per-call policy decision entry.
 */
function isToolCallCheckEntry(value: unknown): value is ToolCallCheckEntry {
  if (!isPlainRecord(value)) {
    return false;
  }
  if (
    !Object.hasOwn(value, 'toolName') ||
    typeof value['toolName'] !== 'string' ||
    !Object.hasOwn(value, 'argsHash') ||
    typeof value['argsHash'] !== 'string' ||
    !SHA256_HEX_REGEX.test(value['argsHash']) ||
    !Object.hasOwn(value, 'state')
  ) {
    return false;
  }
  const state = value['state'];
  if (typeof state !== 'string' && !isToolConfirmationRecord(state)) {
    return false;
  }
  if (
    Object.hasOwn(value, 'reason') &&
    value['reason'] !== undefined &&
    typeof value['reason'] !== 'string'
  ) {
    return false;
  }
  if (
    Object.hasOwn(value, 'callToken') &&
    value['callToken'] !== undefined &&
    (typeof value['callToken'] !== 'string' || value['callToken'].length === 0)
  ) {
    return false;
  }
  if (
    Object.hasOwn(value, 'author') &&
    value['author'] !== undefined &&
    (typeof value['author'] !== 'string' || value['author'].length === 0)
  ) {
    return false;
  }
  return true;
}

function isPendingConfirmationEntry(entry: unknown): boolean {
  return isToolCallCheckEntry(entry) && entry.state === PolicyOutcome.CONFIRM;
}

function selectEvictionKeys(
  states: Record<string, unknown>,
  excessCount: number,
): string[] {
  if (excessCount <= 0) {
    return [];
  }
  const existingKeys = Object.keys(states);
  const evicted: string[] = [];
  for (const key of existingKeys) {
    if (!isPendingConfirmationEntry(states[key])) {
      evicted.push(key);
      if (evicted.length >= excessCount) {
        return evicted;
      }
    }
  }
  for (const key of existingKeys) {
    if (isPendingConfirmationEntry(states[key])) {
      evicted.push(key);
      if (evicted.length >= excessCount) {
        return evicted;
      }
    }
  }
  return evicted;
}

function getEntryAuthor(entry: ToolCallCheckEntry): string | undefined {
  return Object.hasOwn(entry, 'author') ? entry.author : undefined;
}

function areToolCallCheckEntriesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) {
    return true;
  }
  if (!isToolCallCheckEntry(left) || !isToolCallCheckEntry(right)) {
    return false;
  }
  if (
    left.toolName !== right.toolName ||
    left.argsHash !== right.argsHash ||
    (Object.hasOwn(left, 'reason') ? left.reason : undefined) !==
      (Object.hasOwn(right, 'reason') ? right.reason : undefined) ||
    (Object.hasOwn(left, 'callToken') ? left.callToken : undefined) !==
      (Object.hasOwn(right, 'callToken') ? right.callToken : undefined) ||
    getEntryAuthor(left) !== getEntryAuthor(right)
  ) {
    return false;
  }
  if (typeof left.state === 'string' || typeof right.state === 'string') {
    return left.state === right.state;
  }
  return (
    left.state.confirmed === right.state.confirmed &&
    (Object.hasOwn(left.state, 'hint') ? left.state.hint : undefined) ===
      (Object.hasOwn(right.state, 'hint') ? right.state.hint : undefined)
  );
}

function areSecurityStateRecordsEqual(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) {
    return false;
  }
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key)) {
      return false;
    }
    if (!areToolCallCheckEntriesEqual(left[key], right[key])) {
      return false;
    }
  }
  return true;
}

function areEntryValuesEqual(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || areToolCallCheckEntriesEqual(left, right);
}

function cloneRecordedEntryValue(value: unknown): unknown {
  if (!isToolCallCheckEntry(value)) {
    return value;
  }
  const clonedState: string | ToolConfirmationRecord =
    typeof value.state === 'string'
      ? value.state
      : {
          confirmed: value.state.confirmed,
          ...(Object.hasOwn(value.state, 'hint') &&
          value.state.hint !== undefined
            ? {hint: value.state.hint}
            : {}),
        };
  return {
    toolName: value.toolName,
    argsHash: value.argsHash,
    state: clonedState,
    ...(Object.hasOwn(value, 'reason') && value.reason !== undefined
      ? {reason: value.reason}
      : {}),
    ...(Object.hasOwn(value, 'callToken') && value.callToken !== undefined
      ? {callToken: value.callToken}
      : {}),
    ...(Object.hasOwn(value, 'author') && value.author !== undefined
      ? {author: value.author}
      : {}),
  };
}

function setBoundedEntryState(
  map: Map<string, RecordedEntryState>,
  key: string,
  value: RecordedEntryState,
): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= MAX_TRACKED_CLEARED_KEYS) {
    let evictKey: string | undefined;
    for (const [candidateKey, candidateState] of map) {
      if (candidateState.deleted) {
        evictKey = candidateKey;
        break;
      }
      if (evictKey === undefined) {
        evictKey = candidateKey;
      }
    }
    if (evictKey !== undefined) {
      map.delete(evictKey);
    }
  }
  map.set(key, value);
}

function toHex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
}

function canonicalizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  budget: {nodes: number; maxNodes: number},
): unknown {
  if (depth > MAX_CANONICALIZE_DEPTH) {
    throw new RangeError('Tool arguments exceed maximum nesting depth.');
  }
  budget.nodes++;
  if (budget.nodes > budget.maxNodes) {
    throw new RangeError('Tool arguments exceed maximum node count.');
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('Non-finite number in tool arguments.');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value !== 'object') {
    throw new TypeError(
      `Unsupported value type '${typeof value}' in tool arguments.`,
    );
  }
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) {
      throw new TypeError('Invalid Date in tool arguments.');
    }
    return value.toISOString();
  }
  if (seen.has(value)) {
    throw new TypeError('Circular reference in tool arguments.');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const normalized: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) {
          throw new TypeError('Sparse array in tool arguments.');
        }
        normalized.push(canonicalizeValue(value[i], seen, depth + 1, budget));
      }
      return normalized;
    }
    if (!isPlainRecord(value)) {
      throw new TypeError('Non-plain object in tool arguments.');
    }
    const sorted: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value).sort()) {
      const propValue = value[key];
      if (propValue === undefined) {
        continue;
      }
      defineStateProperty(
        sorted,
        key,
        canonicalizeValue(propValue, seen, depth + 1, budget),
      );
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

/**
 * Produces a key-order-independent SHA-256 hex digest for binding cached policy
 * decisions to tool arguments without persisting raw argument values, failing
 * closed with a distinct error when arguments are non-canonicalizable or Web
 * Crypto hashing is unavailable.
 */
async function hashToolArgs(
  toolArgs: Record<string, unknown>,
  maxNodes = DEFAULT_MAX_CANONICALIZE_NODES,
): Promise<HashToolArgsResult> {
  if (!isPlainRecord(toolArgs)) {
    return {ok: false, error: NON_CANONICALIZABLE_ARGS_ERROR};
  }
  let canonical: string;
  try {
    const serialized = JSON.stringify(
      canonicalizeValue(toolArgs, new WeakSet<object>(), 0, {
        nodes: 0,
        maxNodes,
      }),
    );
    if (typeof serialized !== 'string') {
      return {ok: false, error: NON_CANONICALIZABLE_ARGS_ERROR};
    }
    canonical = serialized;
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'RangeError') {
      return {ok: false, error: ARGS_LIMIT_EXCEEDED_ERROR};
    }
    return {ok: false, error: NON_CANONICALIZABLE_ARGS_ERROR};
  }
  const subtle = globalThis.crypto?.subtle;
  if (
    !subtle ||
    typeof subtle.digest !== 'function' ||
    typeof TextEncoder !== 'function'
  ) {
    return {ok: false, error: CRYPTO_UNAVAILABLE_ERROR};
  }
  try {
    const digest = await subtle.digest(
      'SHA-256',
      new TextEncoder().encode(canonical),
    );
    return {ok: true, hash: toHex(digest)};
  } catch {
    return {ok: false, error: CRYPTO_UNAVAILABLE_ERROR};
  }
}

function isIntermediateConfirmationResponse(
  response: Record<string, unknown> | undefined,
): boolean {
  if (!isPlainRecord(response)) {
    return false;
  }
  const keys = Object.keys(response);
  return (
    keys.length === 1 &&
    keys[0] === 'partial' &&
    response['partial'] === INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR
  );
}

function isSettledCheckState(state: string | ToolConfirmationRecord): boolean {
  return (
    state === PolicyOutcome.ALLOW ||
    state === PolicyOutcome.DENY ||
    isToolConfirmationRecord(state)
  );
}

function hasPendingEventAction(
  actions: EventActions | undefined,
  functionCallId: string,
): boolean {
  if (!actions) {
    return false;
  }
  return (
    (isPlainRecord(actions.requestedToolConfirmations) &&
      Object.hasOwn(actions.requestedToolConfirmations, functionCallId)) ||
    (isPlainRecord(actions.requestedAuthConfigs) &&
      Object.hasOwn(actions.requestedAuthConfigs, functionCallId))
  );
}

function isConfirmationGateEventForCall(
  event: Event,
  functionCallId: string,
): boolean {
  if (event.partial || event.author === 'user') {
    return false;
  }
  if (
    isPlainRecord(event.actions?.requestedToolConfirmations) &&
    Object.hasOwn(event.actions.requestedToolConfirmations, functionCallId)
  ) {
    return true;
  }
  return getFunctionCalls(event).some(
    (fc) =>
      fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME &&
      isPlainRecord(fc.args) &&
      Object.hasOwn(fc.args, 'originalFunctionCall') &&
      isPlainRecord(fc.args['originalFunctionCall']) &&
      Object.hasOwn(fc.args['originalFunctionCall'], 'id') &&
      fc.args['originalFunctionCall']['id'] === functionCallId,
  );
}

function countNonConfirmationFunctionCalls(
  event: Event,
  functionCallId: string,
): number {
  let count = 0;
  for (const fc of getFunctionCalls(event)) {
    if (
      fc.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME &&
      fc.id === functionCallId
    ) {
      count++;
    }
  }
  return count;
}

function hasNonConfirmationFunctionCall(
  event: Event,
  functionCallId: string,
): boolean {
  return countNonConfirmationFunctionCalls(event, functionCallId) > 0;
}

/**
 * Returns a persistence-invariant call token and duplicate-ID status for the
 * latest non-partial, non-user event containing a non-confirmation
 * `functionCall` matching `functionCallId`.
 *
 * Uses the event's `invocationId` and per-invocation occurrence index rather
 * than `event.id` so backends that reassign `event.id` on persistence (such as
 * `VertexAiSessionService`) preserve call identity across confirmation and
 * `NodeTool` resumptions, falling back to `event.id` only when `invocationId`
 * is empty.
 */
function inspectLatestFunctionCall(
  events: Event[] | undefined,
  functionCallId: string | undefined,
): {callToken?: string; hasDuplicateIdInLatestEvent: boolean} {
  if (!functionCallId || !Array.isArray(events)) {
    return {callToken: undefined, hasDuplicateIdInLatestEvent: false};
  }
  let latestEvent: Event | undefined;
  let latestMatchingCount = 0;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.partial || event.author === 'user') {
      continue;
    }
    const count = countNonConfirmationFunctionCalls(event, functionCallId);
    if (count > 0) {
      latestEvent = event;
      latestMatchingCount = count;
      break;
    }
  }
  if (!latestEvent) {
    return {callToken: undefined, hasDuplicateIdInLatestEvent: false};
  }
  const hasDuplicateIdInLatestEvent = latestMatchingCount > 1;
  if (!latestEvent.invocationId) {
    return {
      callToken: latestEvent.id ? `evt:${latestEvent.id}` : undefined,
      hasDuplicateIdInLatestEvent,
    };
  }
  let occurrenceCount = 0;
  for (const event of events) {
    if (
      event.partial ||
      event.author === 'user' ||
      event.invocationId !== latestEvent.invocationId
    ) {
      continue;
    }
    if (hasNonConfirmationFunctionCall(event, functionCallId)) {
      occurrenceCount++;
      if (event === latestEvent) {
        break;
      }
    }
  }
  return {
    callToken: `inv:${occurrenceCount}:${latestEvent.invocationId}`,
    hasDuplicateIdInLatestEvent,
  };
}

function findLatestCycleStartIndex(
  events: Event[],
  functionCallId: string,
  requiredAuthor?: string,
): number {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.partial || event.author === 'user') {
      continue;
    }
    if (requiredAuthor && event.author !== requiredAuthor) {
      continue;
    }
    if (isConfirmationGateEventForCall(event, functionCallId)) {
      return i;
    }
    if (hasNonConfirmationFunctionCall(event, functionCallId)) {
      return i;
    }
  }
  return -1;
}

function isPairedConfirmationPlaceholder(
  events: Event[],
  eventIndex: number,
  functionCallId: string,
  response: Record<string, unknown> | undefined,
): boolean {
  const event = events[eventIndex];
  if (
    event.partial ||
    event.author === 'user' ||
    !isIntermediateConfirmationResponse(response)
  ) {
    return false;
  }
  if (hasPendingEventAction(event.actions, functionCallId)) {
    return true;
  }
  for (let i = eventIndex + 1; i < events.length; i++) {
    const candidate = events[i];
    if (candidate.author === 'user') {
      break;
    }
    if (
      candidate.partial ||
      candidate.invocationId !== event.invocationId ||
      (event.author && candidate.author !== event.author)
    ) {
      continue;
    }
    if (isConfirmationGateEventForCall(candidate, functionCallId)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns whether the latest call or confirmation-gate cycle for
 * `functionCallId` already has a settled response.
 *
 * When `allowUserResponse` is `false` (for pending `PolicyOutcome.CONFIRM`
 * gates), only a non-partial, non-placeholder response authored by the owning
 * agent (`agentName` or cycle owner, or any non-user author when neither is
 * known) counts as settled, preventing user-authored or foreign-agent
 * `functionResponse` parts from invalidating a pending gate.
 */
function hasSettledFunctionResponse({
  events,
  functionCallId,
  agentName,
  fallbackAgentName,
  allowUserResponse = true,
}: {
  events: Event[] | undefined;
  functionCallId: string | undefined;
  agentName?: string;
  fallbackAgentName?: string;
  allowUserResponse?: boolean;
}): boolean {
  if (!functionCallId || !Array.isArray(events)) {
    return false;
  }
  const requiredAuthor =
    !allowUserResponse && agentName ? agentName : undefined;
  const cycleStartIndex = findLatestCycleStartIndex(
    events,
    functionCallId,
    requiredAuthor,
  );
  const scanStartIndex = cycleStartIndex >= 0 ? cycleStartIndex + 1 : 0;
  const cycleOwner =
    cycleStartIndex >= 0 ? events[cycleStartIndex].author : undefined;
  const expectedAuthor = !allowUserResponse
    ? (requiredAuthor ??
      (cycleOwner && cycleOwner !== 'user' ? cycleOwner : fallbackAgentName))
    : undefined;

  for (let i = scanStartIndex; i < events.length; i++) {
    const event = events[i];
    if (event.partial) {
      continue;
    }
    if (!allowUserResponse) {
      if (event.author === 'user') {
        continue;
      }
      if (expectedAuthor ? event.author !== expectedAuthor : !event.author) {
        continue;
      }
    }
    for (const response of getFunctionResponses(event)) {
      if (
        response.id === functionCallId &&
        !hasPendingEventAction(event.actions, response.id) &&
        !isPairedConfirmationPlaceholder(
          events,
          i,
          response.id,
          response.response,
        )
      ) {
        return true;
      }
    }
  }
  return false;
}

function getClearedEntryTrackingTarget(
  invocationContext: InvocationContext | undefined,
): object | undefined {
  const session = invocationContext?.session;
  if (typeof session === 'object' && session !== null) {
    return session;
  }
  const sessionState = invocationContext?.session?.state;
  return isPlainRecord(sessionState) ? sessionState : undefined;
}

/**
 * Merges `session.state` and `toolContext.state` security check records using
 * per-entry stamps keyed by session target (surviving `session.state`
 * replacement in `DatabaseSessionService`) and `state_write_order` stamps so
 * stale `stateDelta` snapshots cannot overwrite newer committed entries on the
 * same or sibling keys and cleared entries are never resurrected.
 */
function mergeToolCallCheckStateMapsWithStamps({
  sessionState,
  sessionStates,
  stateDelta,
  contextStates,
  clearedKeys,
  sessionMap,
  deltaMap,
  sessionOrderSnapshot,
}: {
  sessionState: unknown;
  sessionStates: Record<string, unknown> | undefined;
  stateDelta: unknown;
  contextStates: Record<string, unknown> | undefined;
  clearedKeys: Set<string> | undefined;
  sessionMap: Map<string, RecordedEntryState> | undefined;
  deltaMap: Map<string, RecordedEntryState> | undefined;
  sessionOrderSnapshot:
    {stamp: number; snapshot: Record<string, unknown>} | undefined;
}): {merged: Record<string, unknown>; stamps: Map<string, RecordedEntryState>} {
  const hasLiveSessionState = isPlainRecord(sessionState);
  const rawSessionOrderStamp = hasLiveSessionState
    ? getStateWriteStamp(sessionState, TOOL_CALL_SECURITY_CHECK_STATES)
    : undefined;
  const effectiveSessionOrderStamp =
    rawSessionOrderStamp !== undefined
      ? rawSessionOrderStamp
      : sessionOrderSnapshot !== undefined &&
          sessionStates !== undefined &&
          areSecurityStateRecordsEqual(
            sessionStates,
            sessionOrderSnapshot.snapshot,
          )
        ? sessionOrderSnapshot.stamp
        : undefined;
  const deltaOrderStamp = isPlainRecord(stateDelta)
    ? getDeltaWriteStamp(stateDelta, TOOL_CALL_SECURITY_CHECK_STATES)
    : undefined;
  const mapSessionIsAuthoritative =
    effectiveSessionOrderStamp !== undefined &&
    (deltaOrderStamp === undefined ||
      effectiveSessionOrderStamp >= deltaOrderStamp);

  const merged: Record<string, unknown> = Object.create(null);
  const stamps = new Map<string, RecordedEntryState>();
  const allKeys = new Set<string>();
  if (isPlainRecord(sessionStates)) {
    for (const key of Object.keys(sessionStates)) {
      allKeys.add(key);
    }
  }
  if (isPlainRecord(contextStates)) {
    for (const key of Object.keys(contextStates)) {
      allKeys.add(key);
    }
  }

  for (const key of allKeys) {
    if (clearedKeys?.has(key)) {
      continue;
    }
    const sHas =
      isPlainRecord(sessionStates) && Object.hasOwn(sessionStates, key);
    const dHas =
      isPlainRecord(contextStates) && Object.hasOwn(contextStates, key);

    const sRec = hasLiveSessionState ? sessionMap?.get(key) : undefined;
    let sStamp: number | undefined;
    if (sRec !== undefined) {
      if (sHas) {
        if (
          !sRec.deleted &&
          areEntryValuesEqual(sessionStates[key], sRec.entry)
        ) {
          sStamp = sRec.stamp;
        }
      } else if (sRec.deleted) {
        sStamp = sRec.stamp;
      }
    }

    const dRec = deltaMap?.get(key);
    let dStamp: number | undefined;
    if (dRec !== undefined) {
      if (dHas) {
        if (
          !dRec.deleted &&
          areEntryValuesEqual(contextStates[key], dRec.entry)
        ) {
          dStamp = dRec.stamp;
        }
      } else if (dRec.deleted) {
        dStamp = dRec.stamp;
      }
    }

    let chooseSession: boolean;
    if (sStamp !== undefined && dStamp !== undefined) {
      chooseSession = sStamp >= dStamp;
    } else if (sStamp !== undefined) {
      chooseSession = true;
    } else if (dStamp !== undefined) {
      chooseSession =
        rawSessionOrderStamp !== undefined &&
        (deltaOrderStamp === undefined ||
          rawSessionOrderStamp > deltaOrderStamp);
    } else if (sHas && dHas) {
      chooseSession = mapSessionIsAuthoritative;
    } else {
      chooseSession = sHas;
    }

    if (chooseSession) {
      if (sHas) {
        defineStateProperty(merged, key, sessionStates[key]);
        if (sRec !== undefined && !sRec.deleted && sStamp !== undefined) {
          stamps.set(key, sRec);
        }
      } else if (sRec?.deleted && sStamp !== undefined) {
        stamps.set(key, sRec);
      }
    } else {
      if (dHas) {
        defineStateProperty(merged, key, contextStates[key]);
        if (dRec !== undefined && !dRec.deleted && dStamp !== undefined) {
          stamps.set(key, dRec);
        }
      } else if (dRec?.deleted && dStamp !== undefined) {
        stamps.set(key, dRec);
      }
    }
  }

  return {merged, stamps};
}

function formatPolicyDenyError(reason?: string): string {
  return `This tool call is rejected by policy engine. Reason: ${reason}`;
}

// --------------------------------------------------------------------------
// #START Policy Engine Interface
// --------------------------------------------------------------------------

/**
 * The outcome of a policy check.
 */
export enum PolicyOutcome {
  // The tool call is rejected by the policy engine.
  DENY = 'DENY',
  // The tool call needs external confirmation before proceeding.
  CONFIRM = 'CONFIRM',
  // The tool call is allowed by the policy engine.
  ALLOW = 'ALLOW',
}

/** The result returned by a policy engine after evaluating a tool call. */
export interface PolicyCheckResult {
  /** The policy decision: `ALLOW`, `DENY`, or `CONFIRM`. */
  outcome: string;
  /** Optional human-readable explanation of the decision. */
  reason?: string;
}

/** Context passed to a policy engine when evaluating a tool call. */
export interface ToolCallPolicyContext {
  /** The tool being invoked. */
  tool: BaseTool;
  /** The arguments supplied to the tool call. */
  toolArgs: Record<string, unknown>;
}

/** Interface for policy engines that gate tool call execution. */
export interface BasePolicyEngine {
  /**
   * Evaluates whether a tool call should be allowed, denied, or confirmed.
   *
   * @param context - The tool and its arguments to evaluate.
   * @returns A promise resolving to the policy decision.
   */
  evaluate(context: ToolCallPolicyContext): Promise<PolicyCheckResult>;
}

/** In-memory policy engine that permits all tool calls. Intended for prototyping. */
export class InMemoryPolicyEngine implements BasePolicyEngine {
  /**
   * Always returns {@link PolicyOutcome.ALLOW} for every tool call.
   *
   * @param _context - The tool and its arguments; ignored.
   * @returns A promise resolving to an ALLOW result.
   */
  async evaluate(_context: ToolCallPolicyContext): Promise<PolicyCheckResult> {
    // Default permissive implementation
    return Promise.resolve({
      outcome: PolicyOutcome.ALLOW,
      reason: 'For prototyping purpose, all tool calls are allowed.',
    });
  }
}
// --------------------------------------------------------------------------
// #END Policy Engine Interface
// --------------------------------------------------------------------------

/**
 *  Security Plugin for running Orcas agents.
 */
export class SecurityPlugin extends BasePlugin {
  private readonly policyEngine: BasePolicyEngine;
  private readonly maxCanonicalizeNodes: number;
  private writeStampClock = 0;
  private readonly clearedEntryKeysBySession = new WeakMap<
    object,
    Set<string>
  >();
  private readonly sessionEntryStates = new WeakMap<
    object,
    Map<string, RecordedEntryState>
  >();
  private readonly deltaEntryStates = new WeakMap<
    object,
    Map<string, RecordedEntryState>
  >();
  private readonly sessionOrderStamps = new WeakMap<
    object,
    {stamp: number; snapshot: Record<string, unknown>}
  >();
  private readonly inFlightContextsBySession = new WeakMap<
    object,
    Map<string, Set<Context>>
  >();
  private readonly inFlightContextEntry = new WeakMap<
    Context,
    {target: object; entryKey: string}
  >();
  private readonly completedInFlightActions = new WeakSet<EventActions>();

  /**
   * @param params - Optional configuration. Defaults to {@link InMemoryPolicyEngine}
   *   when no policy engine is provided and a 100,000-node canonicalization cap.
   */
  constructor(params?: {
    policyEngine?: BasePolicyEngine;
    maxCanonicalizeNodes?: number;
  }) {
    super('security_plugin');
    if (params?.maxCanonicalizeNodes !== undefined) {
      if (
        typeof params.maxCanonicalizeNodes !== 'number' ||
        !Number.isInteger(params.maxCanonicalizeNodes) ||
        params.maxCanonicalizeNodes <= 0
      ) {
        throw new RangeError(
          'maxCanonicalizeNodes must be a positive integer.',
        );
      }
    }
    this.policyEngine = params?.policyEngine ?? new InMemoryPolicyEngine();
    this.maxCanonicalizeNodes =
      params?.maxCanonicalizeNodes ?? DEFAULT_MAX_CANONICALIZE_NODES;
  }

  /**
   * Prunes any previously settled policy entries (for example, after a user
   * completes a deferred tool call or when an earlier plugin bypassed tool
   * cleanup) before an agent turn begins.
   */
  override async beforeAgentCallback({
    agent,
    callbackContext,
  }: {
    agent: BaseAgent;
    callbackContext: Context;
  }): Promise<Content | undefined> {
    const {value: rawStates, stamps: baseStamps} =
      this.getToolCallCheckStatesWithStamps(callbackContext);
    if (!isPlainRecord(rawStates)) {
      return;
    }
    const events = callbackContext.invocationContext?.session?.events;
    const fallbackAgentName =
      callbackContext.invocationContext?.agent?.name ?? agent?.name;
    const keysToPrune = new Set<string>();
    for (const key of Object.keys(rawStates)) {
      if (!key.startsWith(FUNCTION_CALL_STATE_KEY_PREFIX)) {
        continue;
      }
      const entry = rawStates[key];
      if (
        !isToolCallCheckEntry(entry) ||
        (!isSettledCheckState(entry.state) &&
          entry.state !== PolicyOutcome.CONFIRM)
      ) {
        continue;
      }
      const callId = key.slice(FUNCTION_CALL_STATE_KEY_PREFIX.length);
      const entryAuthor = getEntryAuthor(entry);
      if (
        hasSettledFunctionResponse({
          events,
          functionCallId: callId,
          agentName: entryAuthor,
          fallbackAgentName,
          allowUserResponse: entry.state !== PolicyOutcome.CONFIRM,
        })
      ) {
        keysToPrune.add(key);
      }
    }
    if (keysToPrune.size > 0) {
      for (const key of keysToPrune) {
        this.recordClearedEntryKey(callbackContext.invocationContext, key);
      }
      const cleanedStates = cloneSecurityStates(rawStates, (key) =>
        keysToPrune.has(key),
      );
      callbackContext.state.set(TOOL_CALL_SECURITY_CHECK_STATES, cleanedStates);
      this.recordSecurityEntryUpdates({
        trackingTarget: getClearedEntryTrackingTarget(
          callbackContext.invocationContext,
        ),
        sessionState: callbackContext.invocationContext?.session?.state,
        stateDelta: callbackContext.actions?.stateDelta,
        nextStates: cleanedStates,
        baseStamps,
        deletedKeys: keysToPrune,
      });
    }
    return;
  }

  /**
   * Intercepts tool calls, evaluating them against the policy engine before
   * execution and handling confirmation flows for calls that require it.
   *
   * @returns A partial or error response object if the call is blocked or
   *   awaiting confirmation, or `undefined` to allow execution to proceed.
   */
  override async beforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: {[key: string]: unknown};
    toolContext: Context;
  }): Promise<{[key: string]: unknown} | undefined> {
    this.markInFlightContext(toolContext);
    let allowed = false;
    try {
      const result = await this.resolveBeforeToolCallback({
        tool,
        toolArgs,
        toolContext,
      });
      allowed = result === undefined;
      return result;
    } finally {
      if (!allowed) {
        this.clearInFlightContext(toolContext);
      }
    }
  }

  private async resolveBeforeToolCallback({
    tool,
    toolArgs,
    toolContext,
  }: {
    tool: BaseTool;
    toolArgs: {[key: string]: unknown};
    toolContext: Context;
  }): Promise<{[key: string]: unknown} | undefined> {
    const hashResult = await hashToolArgs(toolArgs, this.maxCanonicalizeNodes);
    if (!hashResult.ok) {
      return {error: hashResult.error};
    }
    const argsHash = hashResult.hash;
    const {callToken: currentCallToken, hasDuplicateIdInLatestEvent} =
      inspectLatestFunctionCall(
        toolContext.invocationContext?.session?.events,
        toolContext.functionCallId,
      );
    const isConcurrentOrDuplicate =
      hasDuplicateIdInLatestEvent || this.hasOtherInFlightContext(toolContext);
    const rawAgentName = toolContext.invocationContext?.agent?.name;
    const currentAuthor =
      typeof rawAgentName === 'string' && rawAgentName.length > 0
        ? rawAgentName
        : undefined;

    const rawEntry = this.getToolCallCheckState(toolContext);

    if (rawEntry === undefined) {
      return this.checkToolCallPolicy({
        tool,
        toolArgs,
        toolContext,
        argsHash,
        callToken: currentCallToken,
        isConcurrentOrDuplicate,
      });
    }

    if (!isToolCallCheckEntry(rawEntry)) {
      return {error: UNRECOGNIZED_POLICY_STATE_ERROR};
    }

    const entryCallToken = Object.hasOwn(rawEntry, 'callToken')
      ? rawEntry.callToken
      : undefined;
    const entryAuthor = getEntryAuthor(rawEntry);
    if (
      rawEntry.toolName !== tool.name ||
      rawEntry.argsHash !== argsHash ||
      entryCallToken !== currentCallToken ||
      (entryAuthor !== undefined &&
        currentAuthor !== undefined &&
        entryAuthor !== currentAuthor)
    ) {
      return this.checkToolCallPolicy({
        tool,
        toolArgs,
        toolContext,
        argsHash,
        callToken: currentCallToken,
        isConcurrentOrDuplicate,
      });
    }

    const checkState = rawEntry.state;
    if (
      !isSettledCheckState(checkState) &&
      checkState !== PolicyOutcome.CONFIRM
    ) {
      return {error: UNRECOGNIZED_POLICY_STATE_ERROR};
    }

    if (
      hasSettledFunctionResponse({
        events: toolContext.invocationContext?.session?.events,
        functionCallId: toolContext.functionCallId,
        agentName: entryAuthor,
        fallbackAgentName: currentAuthor,
        allowUserResponse: checkState !== PolicyOutcome.CONFIRM,
      })
    ) {
      return this.checkToolCallPolicy({
        tool,
        toolArgs,
        toolContext,
        argsHash,
        callToken: currentCallToken,
        isConcurrentOrDuplicate,
      });
    }

    if (checkState === PolicyOutcome.ALLOW) {
      if (isConcurrentOrDuplicate) {
        return this.checkToolCallPolicy({
          tool,
          toolArgs,
          toolContext,
          argsHash,
          callToken: currentCallToken,
          isConcurrentOrDuplicate,
        });
      }
      return;
    }

    if (checkState === PolicyOutcome.DENY) {
      const denyReason = Object.hasOwn(rawEntry, 'reason')
        ? rawEntry.reason
        : undefined;
      return {error: formatPolicyDenyError(denyReason)};
    }

    if (checkState === PolicyOutcome.CONFIRM) {
      const confirmation = toolContext.toolConfirmation;
      if (!confirmation) {
        if (isConcurrentOrDuplicate) {
          return this.checkToolCallPolicy({
            tool,
            toolArgs,
            toolContext,
            argsHash,
            callToken: currentCallToken,
            isConcurrentOrDuplicate,
          });
        }
        return {partial: INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR};
      }

      const confirmed =
        Object.hasOwn(confirmation, 'confirmed') &&
        confirmation.confirmed === true;
      this.setToolCallCheckState({
        toolContext,
        toolName: tool.name,
        argsHash,
        state: {confirmed},
        callToken: currentCallToken,
        author: currentAuthor ?? entryAuthor,
      });
      if (!confirmed) {
        return {error: REJECTED_FROM_CONFIRMATION_ERROR};
      }
      toolContext.toolConfirmation = undefined;
      return;
    }

    if (isToolConfirmationRecord(checkState)) {
      if (
        Object.hasOwn(checkState, 'confirmed') &&
        checkState.confirmed === true
      ) {
        if (isConcurrentOrDuplicate) {
          return this.checkToolCallPolicy({
            tool,
            toolArgs,
            toolContext,
            argsHash,
            callToken: currentCallToken,
            isConcurrentOrDuplicate,
          });
        }
        return;
      }
      return {error: REJECTED_FROM_CONFIRMATION_ERROR};
    }

    return {error: UNRECOGNIZED_POLICY_STATE_ERROR};
  }

  /**
   * Consumes settled policy entries once a tool call finishes (including
   * denials, rejections, and deferred non-node long-running tools) so prior
   * decisions cannot be replayed and stored state stays bounded.
   */
  override async afterToolCallback({
    tool,
    toolContext,
    result,
  }: {
    tool: BaseTool;
    toolArgs: {[key: string]: unknown};
    toolContext: Context;
    result: {[key: string]: unknown};
  }): Promise<{[key: string]: unknown} | undefined> {
    this.clearInFlightContext(toolContext);
    const {functionCallId} = toolContext;
    if (!functionCallId) {
      return;
    }
    if (
      hasPendingEventAction(toolContext.actions, functionCallId) ||
      (isNodeTool(tool) && Object.keys(result).length === 0)
    ) {
      return;
    }

    const rawEntry = this.getToolCallCheckState(toolContext);
    if (!isToolCallCheckEntry(rawEntry) || rawEntry.toolName !== tool.name) {
      return;
    }
    if (isSettledCheckState(rawEntry.state)) {
      this.clearToolCallCheckState(toolContext);
    }
    return;
  }

  /**
   * Prunes settled policy entries from `stateDelta` snapshots and live
   * `session.state`, reconciling newer live entries and advancing write-order
   * stamps so parallel tool calls, `NodeTool` completions, and deferred
   * completions cannot retain or resurrect settled decisions.
   */
  override async onEventCallback({
    invocationContext,
    event,
  }: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    if (event.partial) {
      return;
    }

    const nonPendingResponseIds = new Set<string>();
    const intermediateConfirmationIds = new Set<string>();
    for (const response of getFunctionResponses(event)) {
      if (!response.id || hasPendingEventAction(event.actions, response.id)) {
        continue;
      }
      nonPendingResponseIds.add(response.id);
      if (
        event.author !== 'user' &&
        isIntermediateConfirmationResponse(response.response)
      ) {
        intermediateConfirmationIds.add(response.id);
      }
    }
    if (event.author !== 'user' && nonPendingResponseIds.size > 0) {
      for (const callId of nonPendingResponseIds) {
        if (!intermediateConfirmationIds.has(callId)) {
          this.clearSettledInFlightContexts({
            invocationContext,
            functionCallId: callId,
            event,
          });
        }
      }
    }
    const sessionState = invocationContext?.session?.state;
    const clearedKeys = this.getClearedEntryKeys(invocationContext);
    const stateDelta = event.actions?.stateDelta;
    const rawDeltaStates =
      isPlainRecord(stateDelta) &&
      Object.hasOwn(stateDelta, TOOL_CALL_SECURITY_CHECK_STATES)
        ? stateDelta[TOOL_CALL_SECURITY_CHECK_STATES]
        : undefined;
    const hasDeltaStates = isPlainRecord(rawDeltaStates);
    const hasClearedKeys = Boolean(clearedKeys && clearedKeys.size > 0);
    const rawSessionStates =
      isPlainRecord(sessionState) &&
      Object.hasOwn(sessionState, TOOL_CALL_SECURITY_CHECK_STATES)
        ? sessionState[TOOL_CALL_SECURITY_CHECK_STATES]
        : undefined;
    const hasSessionStates = isPlainRecord(rawSessionStates);
    if (!hasDeltaStates && !hasSessionStates) {
      return;
    }
    if (
      nonPendingResponseIds.size === 0 &&
      !(hasDeltaStates && (hasClearedKeys || hasSessionStates))
    ) {
      return;
    }

    const events = invocationContext?.session?.events;
    const fallbackAgentName = invocationContext?.agent?.name;
    const shouldPruneForResponse = (key: string, entry: unknown): boolean => {
      if (
        !key.startsWith(FUNCTION_CALL_STATE_KEY_PREFIX) ||
        !isToolCallCheckEntry(entry)
      ) {
        return false;
      }
      const callId = key.slice(FUNCTION_CALL_STATE_KEY_PREFIX.length);
      if (!nonPendingResponseIds.has(callId)) {
        return false;
      }
      if (entry.state === PolicyOutcome.CONFIRM) {
        if (
          event.author === 'user' ||
          intermediateConfirmationIds.has(callId)
        ) {
          return false;
        }
        const entryAuthor = getEntryAuthor(entry);
        const cycleStartIndex = Array.isArray(events)
          ? findLatestCycleStartIndex(events, callId, entryAuthor)
          : -1;
        const cycleOwner =
          cycleStartIndex >= 0 && Array.isArray(events)
            ? events[cycleStartIndex].author
            : undefined;
        const expectedAuthor =
          entryAuthor ??
          (cycleOwner && cycleOwner !== 'user'
            ? cycleOwner
            : fallbackAgentName);
        return expectedAuthor
          ? event.author === expectedAuthor
          : Boolean(event.author);
      }
      return isSettledCheckState(entry.state);
    };

    const trackingTarget = getClearedEntryTrackingTarget(invocationContext);
    const {merged: candidateStates, stamps: candidateStamps} =
      mergeToolCallCheckStateMapsWithStamps({
        sessionState,
        sessionStates: hasSessionStates ? rawSessionStates : undefined,
        stateDelta,
        contextStates: hasDeltaStates ? rawDeltaStates : undefined,
        clearedKeys: undefined,
        sessionMap: trackingTarget
          ? this.sessionEntryStates.get(trackingTarget)
          : undefined,
        deltaMap: isPlainRecord(stateDelta)
          ? this.deltaEntryStates.get(stateDelta)
          : undefined,
        sessionOrderSnapshot: trackingTarget
          ? this.sessionOrderStamps.get(trackingTarget)
          : undefined,
      });

    const prunedKeys: string[] = [];
    const cleanedStates = cloneSecurityStates(candidateStates, (key, entry) => {
      const shouldPrune =
        (hasDeltaStates && Boolean(clearedKeys?.has(key))) ||
        shouldPruneForResponse(key, entry);
      if (shouldPrune) {
        prunedKeys.push(key);
        return true;
      }
      return false;
    });

    const deltaMatchesCleaned =
      hasDeltaStates &&
      areSecurityStateRecordsEqual(rawDeltaStates, cleanedStates);
    if (prunedKeys.length === 0 && (!hasDeltaStates || deltaMatchesCleaned)) {
      return;
    }

    for (const key of prunedKeys) {
      this.recordClearedEntryKey(invocationContext, key);
    }

    const actions = event.actions ?? createEventActions();
    if (!event.actions) {
      event.actions = actions;
    }
    if (!isPlainRecord(actions.stateDelta)) {
      actions.stateDelta = {};
    }
    defineStateProperty(
      actions.stateDelta,
      TOOL_CALL_SECURITY_CHECK_STATES,
      cleanedStates,
    );

    if (isPlainRecord(sessionState)) {
      defineStateProperty(
        sessionState,
        TOOL_CALL_SECURITY_CHECK_STATES,
        cleanedStates,
      );
      recordStateWrite(
        sessionState,
        actions.stateDelta,
        TOOL_CALL_SECURITY_CHECK_STATES,
      );
    }

    this.recordSecurityEntryUpdates({
      trackingTarget,
      sessionState,
      stateDelta: actions.stateDelta,
      nextStates: cleanedStates,
      baseStamps: candidateStamps,
      deletedKeys: prunedKeys,
      syncAllSurvivingToSession: true,
    });

    return;
  }

  private getClearedEntryKeys(
    invocationContext: InvocationContext | undefined,
  ): Set<string> | undefined {
    const target = getClearedEntryTrackingTarget(invocationContext);
    return target ? this.clearedEntryKeysBySession.get(target) : undefined;
  }

  private hasOtherInFlightContext(toolContext: Context): boolean {
    const {functionCallId} = toolContext;
    const trackingTarget = getClearedEntryTrackingTarget(
      toolContext.invocationContext,
    );
    if (!functionCallId || !trackingTarget) {
      return false;
    }
    const contexts = this.inFlightContextsBySession
      .get(trackingTarget)
      ?.get(toolCallStateKey(functionCallId));
    if (!contexts || contexts.size === 0) {
      return false;
    }
    for (const activeContext of contexts) {
      if (activeContext !== toolContext) {
        return true;
      }
    }
    return false;
  }

  private clearSettledInFlightContexts({
    invocationContext,
    functionCallId,
    event,
  }: {
    invocationContext: InvocationContext;
    functionCallId: string;
    event: Event;
  }): void {
    const trackingTarget = getClearedEntryTrackingTarget(invocationContext);
    if (!trackingTarget) {
      return;
    }
    const contexts = this.inFlightContextsBySession
      .get(trackingTarget)
      ?.get(toolCallStateKey(functionCallId));
    if (!contexts || contexts.size === 0) {
      return;
    }
    const matchingByActions = [...contexts].filter(
      (ctx) => ctx.actions === event.actions,
    );
    const toClear =
      matchingByActions.length > 0
        ? matchingByActions
        : typeof event.actions === 'object' &&
            event.actions !== null &&
            this.completedInFlightActions.has(event.actions)
          ? []
          : [...contexts].filter(
              (ctx) =>
                ctx.invocationContext?.invocationId === event.invocationId &&
                ctx.invocationContext?.branch === event.branch &&
                (ctx.invocationContext?.agent?.name ?? '') ===
                  (event.author ?? ''),
            );
    for (const ctx of toClear) {
      this.clearInFlightContext(ctx);
    }
  }

  private markInFlightContext(toolContext: Context): void {
    const {functionCallId} = toolContext;
    const trackingTarget = getClearedEntryTrackingTarget(
      toolContext.invocationContext,
    );
    if (!functionCallId || !trackingTarget) {
      return;
    }
    if (
      typeof toolContext.actions === 'object' &&
      toolContext.actions !== null
    ) {
      this.completedInFlightActions.delete(toolContext.actions);
    }
    const entryKey = toolCallStateKey(functionCallId);
    const existing = this.inFlightContextEntry.get(toolContext);
    if (
      existing &&
      existing.target === trackingTarget &&
      existing.entryKey === entryKey
    ) {
      return;
    }
    if (existing) {
      this.clearInFlightContext(toolContext);
    }
    let sessionMap = this.inFlightContextsBySession.get(trackingTarget);
    if (!sessionMap) {
      sessionMap = new Map<string, Set<Context>>();
      this.inFlightContextsBySession.set(trackingTarget, sessionMap);
    }
    let contexts = sessionMap.get(entryKey);
    if (!contexts) {
      contexts = new Set<Context>();
      sessionMap.set(entryKey, contexts);
    }
    contexts.add(toolContext);
    this.inFlightContextEntry.set(toolContext, {
      target: trackingTarget,
      entryKey,
    });
  }

  private clearInFlightContext(toolContext: Context): void {
    const existing = this.inFlightContextEntry.get(toolContext);
    if (!existing) {
      return;
    }
    this.inFlightContextEntry.delete(toolContext);
    if (
      typeof toolContext.actions === 'object' &&
      toolContext.actions !== null
    ) {
      this.completedInFlightActions.add(toolContext.actions);
    }
    const sessionMap = this.inFlightContextsBySession.get(existing.target);
    const contexts = sessionMap?.get(existing.entryKey);
    if (!contexts) {
      return;
    }
    contexts.delete(toolContext);
    if (contexts.size === 0) {
      sessionMap?.delete(existing.entryKey);
      if (sessionMap && sessionMap.size === 0) {
        this.inFlightContextsBySession.delete(existing.target);
      }
    }
  }

  private recordSecurityEntryUpdates({
    trackingTarget,
    sessionState,
    stateDelta,
    nextStates,
    baseStamps,
    updatedKeys,
    deletedKeys,
    syncAllSurvivingToSession = false,
  }: {
    trackingTarget: object | undefined;
    sessionState: unknown;
    stateDelta: unknown;
    nextStates: Record<string, unknown>;
    baseStamps: Map<string, RecordedEntryState>;
    updatedKeys?: Iterable<string>;
    deletedKeys?: Iterable<string>;
    syncAllSurvivingToSession?: boolean;
  }): void {
    const stamp = ++this.writeStampClock;
    const updatedSet = new Set<string>(updatedKeys);
    const deletedSet = new Set<string>(deletedKeys);

    const nextDeltaStamps = new Map<string, RecordedEntryState>();
    for (const key of Object.keys(nextStates)) {
      if (updatedSet.has(key)) {
        nextDeltaStamps.set(key, {
          stamp,
          deleted: false,
          entry: cloneRecordedEntryValue(nextStates[key]),
        });
      } else {
        const inherited = baseStamps.get(key);
        if (inherited !== undefined) {
          nextDeltaStamps.set(key, inherited);
        }
      }
    }
    for (const deletedKey of deletedSet) {
      nextDeltaStamps.set(deletedKey, {stamp, deleted: true});
    }
    if (isPlainRecord(stateDelta)) {
      this.deltaEntryStates.set(stateDelta, nextDeltaStamps);
    }

    if (trackingTarget && isPlainRecord(sessionState)) {
      let sessionMap = this.sessionEntryStates.get(trackingTarget);
      if (!sessionMap) {
        sessionMap = new Map<string, RecordedEntryState>();
        this.sessionEntryStates.set(trackingTarget, sessionMap);
      }
      for (const updatedKey of updatedSet) {
        if (Object.hasOwn(nextStates, updatedKey)) {
          setBoundedEntryState(sessionMap, updatedKey, {
            stamp,
            deleted: false,
            entry: cloneRecordedEntryValue(nextStates[updatedKey]),
          });
        }
      }
      for (const deletedKey of deletedSet) {
        setBoundedEntryState(sessionMap, deletedKey, {stamp, deleted: true});
      }
      if (syncAllSurvivingToSession) {
        for (const key of Object.keys(nextStates)) {
          if (updatedSet.has(key)) {
            continue;
          }
          const deltaStamp = nextDeltaStamps.get(key);
          if (deltaStamp === undefined || deltaStamp.deleted) {
            continue;
          }
          const existing = sessionMap.get(key);
          if (existing === undefined || existing.stamp <= deltaStamp.stamp) {
            setBoundedEntryState(sessionMap, key, {
              stamp: deltaStamp.stamp,
              deleted: false,
              entry: cloneRecordedEntryValue(nextStates[key]),
            });
          }
        }
      }

      const stateOrderStamp = getStateWriteStamp(
        sessionState,
        TOOL_CALL_SECURITY_CHECK_STATES,
      );
      const deltaOrderStamp = isPlainRecord(stateDelta)
        ? getDeltaWriteStamp(stateDelta, TOOL_CALL_SECURITY_CHECK_STATES)
        : undefined;
      const orderStamp = stateOrderStamp ?? deltaOrderStamp;
      if (orderStamp !== undefined) {
        this.sessionOrderStamps.set(trackingTarget, {
          stamp: orderStamp,
          snapshot: cloneSecurityStates(nextStates),
        });
      }
    }
  }

  private getToolCallCheckStatesWithStamps(toolContext: Context): {
    value: unknown;
    stamps: Map<string, RecordedEntryState>;
  } {
    const sessionState = toolContext.invocationContext?.session?.state;
    const hasSessionKey =
      isPlainRecord(sessionState) &&
      Object.hasOwn(sessionState, TOOL_CALL_SECURITY_CHECK_STATES);
    const sessionStates = hasSessionKey
      ? sessionState[TOOL_CALL_SECURITY_CHECK_STATES]
      : undefined;
    const contextStates = toolContext.state.get<unknown>(
      TOOL_CALL_SECURITY_CHECK_STATES,
    );
    const stateDelta = toolContext.actions?.stateDelta;

    if (!isPlainRecord(sessionStates) && !isPlainRecord(contextStates)) {
      return {
        value: hasSessionKey ? sessionStates : contextStates,
        stamps: new Map<string, RecordedEntryState>(),
      };
    }

    const trackingTarget = getClearedEntryTrackingTarget(
      toolContext.invocationContext,
    );
    const {merged, stamps} = mergeToolCallCheckStateMapsWithStamps({
      sessionState,
      sessionStates: isPlainRecord(sessionStates) ? sessionStates : undefined,
      stateDelta,
      contextStates: isPlainRecord(contextStates) ? contextStates : undefined,
      clearedKeys: this.getClearedEntryKeys(toolContext.invocationContext),
      sessionMap: trackingTarget
        ? this.sessionEntryStates.get(trackingTarget)
        : undefined,
      deltaMap: isPlainRecord(stateDelta)
        ? this.deltaEntryStates.get(stateDelta)
        : undefined,
      sessionOrderSnapshot: trackingTarget
        ? this.sessionOrderStamps.get(trackingTarget)
        : undefined,
    });
    return {value: merged, stamps};
  }

  private getToolCallCheckState(toolContext: Context): unknown {
    const {functionCallId} = toolContext;
    if (!functionCallId) {
      return;
    }

    const rawStates = this.getToolCallCheckStatesWithStamps(toolContext).value;
    const entryKey = toolCallStateKey(functionCallId);
    return isPlainRecord(rawStates) && Object.hasOwn(rawStates, entryKey)
      ? rawStates[entryKey]
      : undefined;
  }

  private setToolCallCheckState({
    toolContext,
    toolName,
    argsHash,
    state,
    reason,
    callToken,
    author,
  }: {
    toolContext: Context;
    toolName: string;
    argsHash: string;
    state: PolicyOutcome | ToolConfirmationRecord;
    reason?: string;
    callToken?: string;
    author?: string;
  }): void {
    const {functionCallId} = toolContext;
    if (!functionCallId) {
      return;
    }

    const entryKey = toolCallStateKey(functionCallId);
    const trackingTarget = getClearedEntryTrackingTarget(
      toolContext.invocationContext,
    );
    if (trackingTarget) {
      const clearedKeys = this.clearedEntryKeysBySession.get(trackingTarget);
      if (clearedKeys) {
        clearedKeys.delete(entryKey);
        if (clearedKeys.size === 0) {
          this.clearedEntryKeysBySession.delete(trackingTarget);
        }
      }
    }

    const {value: rawStates, stamps: baseStamps} =
      this.getToolCallCheckStatesWithStamps(toolContext);
    const nextStates = cloneSecurityStates(rawStates);
    // Refresh insertion order so capacity eviction drops the stalest entry.
    if (Object.hasOwn(nextStates, entryKey)) {
      delete nextStates[entryKey];
    }
    const evictedKeys: string[] = [];
    const existingKeys = Object.keys(nextStates);
    if (existingKeys.length >= MAX_SECURITY_CHECK_STATE_ENTRIES) {
      const excessCount =
        existingKeys.length - MAX_SECURITY_CHECK_STATE_ENTRIES + 1;
      for (const evictedKey of selectEvictionKeys(nextStates, excessCount)) {
        delete nextStates[evictedKey];
        evictedKeys.push(evictedKey);
        this.recordClearedEntryKey(toolContext.invocationContext, evictedKey);
      }
    }
    const entry: ToolCallCheckEntry = {
      toolName,
      argsHash,
      state,
      ...(reason !== undefined ? {reason} : {}),
      ...(callToken !== undefined ? {callToken} : {}),
      ...(author !== undefined && author.length > 0 ? {author} : {}),
    };
    defineStateProperty(nextStates, entryKey, entry);
    toolContext.state.set(TOOL_CALL_SECURITY_CHECK_STATES, nextStates);
    this.recordSecurityEntryUpdates({
      trackingTarget,
      sessionState: toolContext.invocationContext?.session?.state,
      stateDelta: toolContext.actions?.stateDelta,
      nextStates,
      baseStamps,
      updatedKeys: [entryKey],
      deletedKeys: evictedKeys,
    });
  }

  private clearToolCallCheckState(toolContext: Context): void {
    const {functionCallId} = toolContext;
    if (!functionCallId) {
      return;
    }

    const {value: rawStates, stamps: baseStamps} =
      this.getToolCallCheckStatesWithStamps(toolContext);
    const entryKey = toolCallStateKey(functionCallId);
    if (!isPlainRecord(rawStates) || !Object.hasOwn(rawStates, entryKey)) {
      return;
    }

    this.recordClearedEntryKey(toolContext.invocationContext, entryKey);
    const cleanedStates = cloneSecurityStates(
      rawStates,
      (key) => key === entryKey,
    );
    toolContext.state.set(TOOL_CALL_SECURITY_CHECK_STATES, cleanedStates);
    this.recordSecurityEntryUpdates({
      trackingTarget: getClearedEntryTrackingTarget(
        toolContext.invocationContext,
      ),
      sessionState: toolContext.invocationContext?.session?.state,
      stateDelta: toolContext.actions?.stateDelta,
      nextStates: cleanedStates,
      baseStamps,
      deletedKeys: [entryKey],
    });
  }

  private recordClearedEntryKey(
    invocationContext: InvocationContext | undefined,
    entryKey: string,
  ): void {
    const trackingTarget = getClearedEntryTrackingTarget(invocationContext);
    if (!trackingTarget) {
      return;
    }
    let clearedKeys = this.clearedEntryKeysBySession.get(trackingTarget);
    if (!clearedKeys) {
      clearedKeys = new Set<string>();
      this.clearedEntryKeysBySession.set(trackingTarget, clearedKeys);
    }
    if (
      clearedKeys.size >= MAX_TRACKED_CLEARED_KEYS &&
      !clearedKeys.has(entryKey)
    ) {
      const oldestKey = clearedKeys.values().next().value;
      if (oldestKey !== undefined) {
        clearedKeys.delete(oldestKey);
      }
    }
    clearedKeys.add(entryKey);
  }

  private async checkToolCallPolicy({
    tool,
    toolArgs,
    toolContext,
    argsHash,
    callToken,
    isConcurrentOrDuplicate,
  }: {
    tool: BaseTool;
    toolArgs: {[key: string]: unknown};
    toolContext: Context;
    argsHash: string;
    callToken?: string;
    isConcurrentOrDuplicate: boolean;
  }): Promise<{[key: string]: unknown} | undefined> {
    const policyCheckResult = await this.policyEngine.evaluate({
      tool,
      toolArgs,
    });
    const rawAgentName = toolContext.invocationContext?.agent?.name;
    const author =
      typeof rawAgentName === 'string' && rawAgentName.length > 0
        ? rawAgentName
        : undefined;
    const concurrentOrDuplicate =
      isConcurrentOrDuplicate || this.hasOtherInFlightContext(toolContext);

    switch (policyCheckResult.outcome) {
      case PolicyOutcome.DENY: {
        const existingEntry = this.getToolCallCheckState(toolContext);
        const preservesPendingConfirm =
          concurrentOrDuplicate &&
          isToolCallCheckEntry(existingEntry) &&
          existingEntry.state === PolicyOutcome.CONFIRM &&
          (Object.hasOwn(existingEntry, 'callToken')
            ? existingEntry.callToken
            : undefined) === callToken;
        if (!preservesPendingConfirm) {
          this.setToolCallCheckState({
            toolContext,
            toolName: tool.name,
            argsHash,
            state: PolicyOutcome.DENY,
            reason: policyCheckResult.reason,
            callToken,
            author,
          });
        }
        return {
          error: formatPolicyDenyError(policyCheckResult.reason),
        };
      }
      case PolicyOutcome.CONFIRM:
        this.setToolCallCheckState({
          toolContext,
          toolName: tool.name,
          argsHash,
          state: PolicyOutcome.CONFIRM,
          callToken,
          author,
        });
        toolContext.requestConfirmation({
          hint: `Policy engine requires confirmation calling tool: ${
            tool.name
          }. Reason: ${policyCheckResult.reason}`,
        });
        return {partial: INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR};
      case PolicyOutcome.ALLOW:
        if (!concurrentOrDuplicate) {
          this.setToolCallCheckState({
            toolContext,
            toolName: tool.name,
            argsHash,
            state: PolicyOutcome.ALLOW,
            callToken,
            author,
          });
        }
        return;
      default:
        return {error: UNRECOGNIZED_POLICY_OUTCOME_ERROR};
    }
  }
}

/**
 * Gets the ask user confirmation function calls from the event.
 * @param event The event to get the function calls from.
 * @returns The ask user confirmation function calls.
 */
export function getAskUserConfirmationFunctionCalls(
  event: Event,
): FunctionCall[] {
  if (!event.content || !event.content.parts) {
    return [];
  }
  const results: FunctionCall[] = [];

  for (const part of event.content.parts) {
    if (
      part &&
      part.functionCall &&
      part.functionCall.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME
    ) {
      results.push(part.functionCall);
    }
  }
  return results;
}
