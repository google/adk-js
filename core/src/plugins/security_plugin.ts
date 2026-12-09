/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {FunctionCall} from '@google/genai';
import {isEqual} from 'lodash-es';

import type {Context} from '../agents/context.js';
import {
  extractConfirmationResponseFields,
  NEGATIVE_CONFIRMATION_WORDS,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
} from '../agents/framework_function_calls.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {
  type Event,
  getFunctionCalls,
  getFunctionResponses,
  isContentlessUserEvent,
} from '../events/event.js';
import type {EventActions} from '../events/event_actions.js';
import {INTERNAL_METADATA_PREFIX} from '../events/internal_metadata.js';
import {BasePlugin} from '../plugins/base_plugin.js';
import {tempInternalStateKey} from '../sessions/internal_state.js';
import type {BaseTool} from '../tools/base_tool.js';
import {isComputerUseTool} from '../tools/computer_use/computer_use_tool.js';
import {isFunctionTool} from '../tools/function_tool.js';
import {isSegmentPrefix} from '../utils/branch_trie.js';
import {isInvocationCancellation} from '../utils/error_utils.js';
import {isNodeTool} from '../workflow/nodes/node_tool.js';

// Re-exported from framework_function_calls as the single definition.
export {REQUEST_CONFIRMATION_FUNCTION_CALL_NAME};

const INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR =
  'This tool call needs external confirmation before completion.';
const REJECTED_FROM_CONFIRMATION_ERROR =
  'Tool call rejected from confirmation flow.';
const UNRECOGNIZED_POLICY_OUTCOME_ERROR =
  'This tool call is rejected by policy engine due to an unrecognized policy outcome.';
const POLICY_GATE_METADATA_KEY = `${INTERNAL_METADATA_PREFIX}security_policy_gates`;
const CONSUMED_LRO_GATES_METADATA_KEY = `${INTERNAL_METADATA_PREFIX}security_consumed_lro_gates`;
const TEMP_CONSUMED_LRO_GATES_STATE_KEY = tempInternalStateKey(
  'security_consumed_lro_gates',
);
const MAX_CONSUMED_GATES = 1024;
const AFFIRMATIVE_CONFIRMATION_WORDS: ReadonlySet<string> = new Set([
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
const CONTROL_PLANE_FUNCTION_CALL_NAMES: ReadonlySet<string> = new Set([
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
]);

interface ConfirmationGateMatch {
  index: number;
  confirmationCallId: string;
  author: string;
  originalCall: Record<string, unknown>;
  isPolicyGate: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwnKey<K extends PropertyKey>(
  value: object,
  key: K,
): value is Record<K, unknown> {
  return Object.hasOwn(value, key);
}

function readOwnConfirmedFlag(value: unknown): boolean | undefined {
  if (
    !isObjectRecord(value) ||
    !hasOwnKey(value, 'confirmed') ||
    typeof value.confirmed !== 'boolean'
  ) {
    return undefined;
  }
  return value.confirmed;
}

function formatPolicyConfirmHint(toolName: string, reason?: string): string {
  return `Policy engine requires confirmation calling tool: ${toolName}. Reason: ${reason}`;
}

function hasMetadataString(
  event: Event,
  metadataKey: string,
  target: string,
): boolean {
  if (
    !isObjectRecord(event.customMetadata) ||
    !Object.hasOwn(event.customMetadata, metadataKey)
  ) {
    return false;
  }
  const entries = event.customMetadata[metadataKey];
  return Array.isArray(entries) && entries.includes(target);
}

function appendMetadataStrings(
  event: Event,
  metadataKey: string,
  additions: readonly string[],
): void {
  if (additions.length === 0) {
    return;
  }
  const existingMetadata = isObjectRecord(event.customMetadata)
    ? event.customMetadata
    : {};
  const rawExisting = Object.hasOwn(existingMetadata, metadataKey)
    ? existingMetadata[metadataKey]
    : undefined;
  const existingEntries = Array.isArray(rawExisting)
    ? rawExisting.filter((item): item is string => typeof item === 'string')
    : [];
  const merged = Array.from(new Set([...existingEntries, ...additions]));
  event.customMetadata = {
    ...existingMetadata,
    [metadataKey]: merged,
  };
}

function collectOriginatedPolicyGateIds(
  event: Event,
  originatedConfirmations: WeakSet<object>,
): string[] {
  const requested = event.actions?.requestedToolConfirmations;
  if (!isPlainRecord(requested)) {
    return [];
  }
  const gateIds: string[] = [];
  for (const fcId of Object.keys(requested)) {
    const entry = requested[fcId];
    if (isObjectRecord(entry) && originatedConfirmations.has(entry)) {
      gateIds.push(fcId);
    }
  }
  return gateIds;
}

function takeTempConsumedLroGateKeys(event: Event): string[] {
  const stateDelta = event.actions?.stateDelta;
  if (
    !isPlainRecord(stateDelta) ||
    !Object.hasOwn(stateDelta, TEMP_CONSUMED_LRO_GATES_STATE_KEY)
  ) {
    return [];
  }
  const raw = stateDelta[TEMP_CONSUMED_LRO_GATES_STATE_KEY];
  delete stateDelta[TEMP_CONSUMED_LRO_GATES_STATE_KEY];
  if (!isPlainRecord(raw)) {
    return [];
  }
  return Object.keys(raw).filter((key) => raw[key] === true);
}

function hasTempConsumedLroGateKey(
  event: Event,
  persistedGateKey: string,
): boolean {
  const stateDelta = event.actions?.stateDelta;
  if (
    !isPlainRecord(stateDelta) ||
    !Object.hasOwn(stateDelta, TEMP_CONSUMED_LRO_GATES_STATE_KEY)
  ) {
    return false;
  }
  const raw = stateDelta[TEMP_CONSUMED_LRO_GATES_STATE_KEY];
  return (
    isPlainRecord(raw) &&
    Object.hasOwn(raw, persistedGateKey) &&
    raw[persistedGateKey] === true
  );
}

function hasPendingEventAction({
  actions,
  functionCallId,
  treatAuthAsPending = false,
}: {
  actions: EventActions | undefined;
  functionCallId: string;
  treatAuthAsPending?: boolean;
}): boolean {
  if (!actions) {
    return false;
  }
  return (
    (isPlainRecord(actions.requestedToolConfirmations) &&
      Object.hasOwn(actions.requestedToolConfirmations, functionCallId)) ||
    (treatAuthAsPending &&
      isPlainRecord(actions.requestedAuthConfigs) &&
      Object.hasOwn(actions.requestedAuthConfigs, functionCallId))
  );
}

function getAgentName(
  invocationContext: InvocationContext | undefined,
): string | undefined {
  const name = invocationContext?.agent?.name;
  return typeof name === 'string' && name.length > 0 ? name : undefined;
}

function isEventInScope(event: Event, currentBranch: string): boolean {
  return !event.branch || isSegmentPrefix(currentBranch, event.branch);
}

function findLatestConfirmationGate({
  events,
  functionCallId,
  currentBranch,
  agentName,
  originatedConfirmations,
}: {
  events: Event[];
  functionCallId: string;
  currentBranch: string;
  agentName?: string;
  originatedConfirmations: WeakSet<object>;
}): ConfirmationGateMatch | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.partial ||
      !event.author ||
      event.author === 'user' ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    if (agentName !== undefined && event.author !== agentName) {
      continue;
    }
    // Genuine confirmation gates raised via generateRequestConfirmationEvent
    // always carry requestedToolConfirmations[functionCallId]; model-emitted
    // functionCall events without it are ignored.
    const requestedConfirmations = event.actions?.requestedToolConfirmations;
    if (
      !isPlainRecord(requestedConfirmations) ||
      !Object.hasOwn(requestedConfirmations, functionCallId)
    ) {
      continue;
    }
    const calls = getFunctionCalls(event);
    for (let j = calls.length - 1; j >= 0; j--) {
      const fc = calls[j];
      if (
        fc.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME ||
        typeof fc.id !== 'string' ||
        fc.id.length === 0 ||
        !isPlainRecord(fc.args) ||
        !Object.hasOwn(fc.args, 'originalFunctionCall')
      ) {
        continue;
      }
      const orig = fc.args['originalFunctionCall'];
      if (
        isPlainRecord(orig) &&
        Object.hasOwn(orig, 'id') &&
        orig['id'] === functionCallId
      ) {
        const requestedEntry = requestedConfirmations[functionCallId];
        return {
          index: i,
          confirmationCallId: fc.id,
          author: event.author,
          originalCall: orig,
          isPolicyGate:
            hasMetadataString(
              event,
              POLICY_GATE_METADATA_KEY,
              functionCallId,
            ) ||
            (isObjectRecord(requestedEntry) &&
              originatedConfirmations.has(requestedEntry)),
        };
      }
    }
  }
  return undefined;
}

interface PlainTextResolution {
  gateIndex: number;
  confirmationCallId: string;
  confirmed: boolean;
}

function getPlainTextContent(event: Event): string | undefined {
  const parts = event.content?.parts ?? [];
  if (
    parts.length === 0 ||
    !parts.every((part) => typeof part.text === 'string')
  ) {
    return undefined;
  }
  return parts.map((part) => part.text).join('');
}

function resolvePlainTextConfirmationAtTurn({
  events,
  turnIndex,
  gateAuthor,
  currentBranch,
}: {
  events: Event[];
  turnIndex: number;
  gateAuthor: string;
  currentBranch: string;
}): PlainTextResolution | undefined {
  const turnEvent = events[turnIndex];
  if (!turnEvent) {
    return undefined;
  }
  const text = getPlainTextContent(turnEvent);
  if (text === undefined) {
    return undefined;
  }
  const normalized = text.trim().toLowerCase();
  let confirmed: boolean;
  if (AFFIRMATIVE_CONFIRMATION_WORDS.has(normalized)) {
    confirmed = true;
  } else if (NEGATIVE_CONFIRMATION_WORDS.has(normalized)) {
    confirmed = false;
  } else {
    return undefined;
  }

  const answered = new Set<string>();
  for (let i = 0; i < turnIndex; i++) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== 'user' ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    for (const fr of getFunctionResponses(event)) {
      if (fr.id) {
        answered.add(fr.id);
      }
    }
  }

  for (let i = turnIndex - 1; i >= 0; i--) {
    const event = events[i];
    if (event.partial || !isEventInScope(event, currentBranch)) {
      continue;
    }
    if (event.author === 'user' && !isContentlessUserEvent(event)) {
      break;
    }
    if (event.author !== gateAuthor) {
      continue;
    }
    for (const fc of getFunctionCalls(event)) {
      if (
        fc.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME &&
        typeof fc.id === 'string' &&
        fc.id.length > 0 &&
        !answered.has(fc.id)
      ) {
        return {
          gateIndex: i,
          confirmationCallId: fc.id,
          confirmed,
        };
      }
    }
  }
  return undefined;
}

function findPositiveApprovalIndexForGate({
  events,
  gateIndex,
  confirmationCallId,
  gateAuthor,
  currentBranch,
  allowPlainText,
}: {
  events: Event[];
  gateIndex: number;
  confirmationCallId: string;
  gateAuthor: string;
  currentBranch: string;
  allowPlainText: boolean;
}): number | undefined {
  let seenUserTurnAfterGate = false;
  for (let i = gateIndex + 1; i < events.length; i++) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== 'user' ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    const isContentless = isContentlessUserEvent(event);
    const isFirstUserTurnAfterGate = !isContentless && !seenUserTurnAfterGate;
    if (!isContentless) {
      seenUserTurnAfterGate = true;
    }
    let matchedStructuredConfirmation = false;
    let structuredConfirmed = false;
    for (const fr of getFunctionResponses(event)) {
      if (
        fr.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME ||
        fr.id !== confirmationCallId ||
        fr.response === undefined
      ) {
        continue;
      }
      matchedStructuredConfirmation = true;
      if (!isPlainRecord(fr.response)) {
        structuredConfirmed = false;
        continue;
      }
      const fields = extractConfirmationResponseFields(fr.response, {
        ignoreInvalidJson: true,
      });
      structuredConfirmed =
        Object.hasOwn(fields, 'confirmed') && fields['confirmed'] === true;
    }
    if (matchedStructuredConfirmation) {
      if (structuredConfirmed) {
        return i;
      }
      continue;
    }
    if (
      allowPlainText &&
      isFirstUserTurnAfterGate &&
      getPlainTextContent(event) !== undefined
    ) {
      const resolution = resolvePlainTextConfirmationAtTurn({
        events,
        turnIndex: i,
        gateAuthor,
        currentBranch,
      });
      if (
        resolution &&
        resolution.gateIndex === gateIndex &&
        resolution.confirmationCallId === confirmationCallId &&
        resolution.confirmed
      ) {
        return i;
      }
    }
  }
  return undefined;
}

function collectMoreSpecificSiblingBranches({
  events,
  expectedBranch,
  toolName,
  functionCallId,
  currentBranch,
}: {
  events: Event[];
  expectedBranch: string;
  toolName: string;
  functionCallId: string;
  currentBranch: string;
}): string[] {
  const siblingPrefix = `${expectedBranch}.`;
  const branches = new Set<string>();
  for (const event of events) {
    if (event.partial || !event.author || event.author === 'user') {
      continue;
    }
    const eventBranch = typeof event.branch === 'string' ? event.branch : '';
    // Only consider calls in scope on the current or ancestor branch so a
    // nested NodeTool inside this NodeTool is not treated as a sibling.
    if (!isSegmentPrefix(currentBranch, eventBranch)) {
      continue;
    }
    const candidateBases = new Set<string>([currentBranch, eventBranch]);
    for (const fc of getFunctionCalls(event)) {
      if (
        typeof fc.name !== 'string' ||
        fc.name.length === 0 ||
        typeof fc.id !== 'string' ||
        fc.id.length === 0 ||
        CONTROL_PLANE_FUNCTION_CALL_NAMES.has(fc.name) ||
        (fc.name === toolName && fc.id === functionCallId)
      ) {
        continue;
      }
      for (const base of candidateBases) {
        const segment = `${fc.name}@${fc.id}`;
        const branch = base ? `${base}.${segment}` : segment;
        if (branch.startsWith(siblingPrefix)) {
          branches.add(branch);
        }
      }
    }
  }
  return Array.from(branches);
}

function buildNodeToolBranch(
  currentBranch: string,
  toolName: string,
  functionCallId: string,
): string {
  const segment = `${toolName}@${functionCallId}`;
  return currentBranch ? `${currentBranch}.${segment}` : segment;
}

function isEventOnNodeToolBranch({
  event,
  expectedBranch,
  moreSpecificSiblingBranches,
}: {
  event: Event;
  expectedBranch: string;
  moreSpecificSiblingBranches: string[];
}): boolean {
  if (event.partial || !event.author || event.author === 'user') {
    return false;
  }
  const eventBranch = event.branch;
  return (
    typeof eventBranch === 'string' &&
    eventBranch.length > 0 &&
    isSegmentPrefix(eventBranch, expectedBranch) &&
    !moreSpecificSiblingBranches.some((siblingBranch) =>
      isSegmentPrefix(eventBranch, siblingBranch),
    )
  );
}

function hasPostGateNodeBranchEvent({
  events,
  gateIndex,
  toolName,
  functionCallId,
  currentBranch,
}: {
  events: Event[];
  gateIndex: number;
  toolName: string;
  functionCallId: string;
  currentBranch: string;
}): boolean {
  const expectedBranch = buildNodeToolBranch(
    currentBranch,
    toolName,
    functionCallId,
  );
  const moreSpecificSiblingBranches = collectMoreSpecificSiblingBranches({
    events,
    expectedBranch,
    toolName,
    functionCallId,
    currentBranch,
  });
  for (let i = gateIndex + 1; i < events.length; i++) {
    if (
      isEventOnNodeToolBranch({
        event: events[i],
        expectedBranch,
        moreSpecificSiblingBranches,
      })
    ) {
      return true;
    }
  }
  return false;
}

function hasPostApprovalNodeInterrupt({
  events,
  approvalIndex,
  expectedBranch,
  moreSpecificSiblingBranches,
}: {
  events: Event[];
  approvalIndex: number;
  expectedBranch: string;
  moreSpecificSiblingBranches: string[];
}): boolean {
  for (let i = approvalIndex + 1; i < events.length; i++) {
    const event = events[i];
    if (
      !isEventOnNodeToolBranch({
        event,
        expectedBranch,
        moreSpecificSiblingBranches,
      })
    ) {
      continue;
    }
    for (const fc of getFunctionCalls(event)) {
      if (
        fc.name === REQUEST_INPUT_FUNCTION_CALL_NAME &&
        typeof fc.id === 'string' &&
        fc.id.length > 0
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasSettledAgentResponseSince({
  events,
  gateIndex,
  functionCallId,
  gateAuthor,
  currentBranch,
  ignoreAuthPending = false,
}: {
  events: Event[];
  gateIndex: number;
  functionCallId: string;
  gateAuthor: string;
  currentBranch: string;
  ignoreAuthPending?: boolean;
}): boolean {
  for (let i = gateIndex + 1; i < events.length; i++) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== gateAuthor ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    for (const response of getFunctionResponses(event)) {
      if (
        response.id === functionCallId &&
        !hasPendingEventAction({
          actions: event.actions,
          functionCallId,
          treatAuthAsPending: ignoreAuthPending,
        })
      ) {
        return true;
      }
    }
  }
  return false;
}

function hasConsumedLongRunningGateSince({
  events,
  gateIndex,
  persistedGateKey,
  gateAuthor,
  currentBranch,
  ignoreAuthPendingForCallId,
}: {
  events: Event[];
  gateIndex: number;
  persistedGateKey: string;
  gateAuthor: string;
  currentBranch: string;
  ignoreAuthPendingForCallId?: string;
}): boolean {
  for (let i = gateIndex + 1; i < events.length; i++) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== gateAuthor ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    if (
      ignoreAuthPendingForCallId !== undefined &&
      isPlainRecord(event.actions?.requestedAuthConfigs) &&
      Object.hasOwn(
        event.actions.requestedAuthConfigs,
        ignoreAuthPendingForCallId,
      )
    ) {
      continue;
    }
    if (
      hasMetadataString(
        event,
        CONSUMED_LRO_GATES_METADATA_KEY,
        persistedGateKey,
      ) ||
      hasTempConsumedLroGateKey(event, persistedGateKey)
    ) {
      return true;
    }
  }
  return false;
}

interface ActiveConfirmationGate {
  events: Event[];
  currentBranch: string;
  functionCallId: string;
  gate: ConfirmationGateMatch;
}

function buildPersistedLongRunningGateKey({
  confirmationCallId,
  functionCallId,
}: {
  confirmationCallId: string;
  functionCallId: string;
}): string {
  return JSON.stringify([confirmationCallId, functionCallId]);
}

function recordConsumedLongRunningGate(
  toolContext: Context,
  activeGate: ActiveConfirmationGate,
): void {
  const stateDelta = toolContext.actions.stateDelta;
  const rawExisting = Object.hasOwn(
    stateDelta,
    TEMP_CONSUMED_LRO_GATES_STATE_KEY,
  )
    ? stateDelta[TEMP_CONSUMED_LRO_GATES_STATE_KEY]
    : undefined;
  const consumedMap: Record<string, unknown> = Object.create(null);
  if (isPlainRecord(rawExisting)) {
    for (const key of Object.keys(rawExisting)) {
      Object.defineProperty(consumedMap, key, {
        value: rawExisting[key],
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }
  Object.defineProperty(
    consumedMap,
    buildPersistedLongRunningGateKey({
      confirmationCallId: activeGate.gate.confirmationCallId,
      functionCallId: activeGate.functionCallId,
    }),
    {
      value: true,
      writable: true,
      enumerable: true,
      configurable: true,
    },
  );
  Object.defineProperty(stateDelta, TEMP_CONSUMED_LRO_GATES_STATE_KEY, {
    value: consumedMap,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function findActiveConfirmationGate({
  tool,
  toolContext,
  originatedConfirmations,
  ignoreAuthPending = false,
}: {
  tool: BaseTool;
  toolContext: Context;
  originatedConfirmations: WeakSet<object>;
  ignoreAuthPending?: boolean;
}): ActiveConfirmationGate | undefined {
  const functionCallId = toolContext.functionCallId;
  const ic = toolContext.invocationContext;
  const events = ic?.session?.events;
  if (!functionCallId || !Array.isArray(events)) {
    return undefined;
  }
  const currentBranch = ic.branch ?? '';
  const gate = findLatestConfirmationGate({
    events,
    functionCallId,
    currentBranch,
    agentName: getAgentName(ic),
    originatedConfirmations,
  });
  if (
    !gate ||
    !Object.hasOwn(gate.originalCall, 'name') ||
    gate.originalCall['name'] !== tool.name ||
    hasSettledAgentResponseSince({
      events,
      gateIndex: gate.index,
      functionCallId,
      gateAuthor: gate.author,
      currentBranch,
      ignoreAuthPending,
    })
  ) {
    return undefined;
  }
  if (tool.isLongRunning && !isNodeTool(tool)) {
    const persistedGateKey = buildPersistedLongRunningGateKey({
      confirmationCallId: gate.confirmationCallId,
      functionCallId,
    });
    if (
      hasConsumedLongRunningGateSince({
        events,
        gateIndex: gate.index,
        persistedGateKey,
        gateAuthor: gate.author,
        currentBranch,
        ignoreAuthPendingForCallId: ignoreAuthPending
          ? functionCallId
          : undefined,
      })
    ) {
      return undefined;
    }
  }
  return {events, currentBranch, functionCallId, gate};
}

function doesLatestUserTurnMatchGate({
  events,
  activeGate,
  confirmed,
  allowPlainText,
}: {
  events: Event[];
  activeGate: ActiveConfirmationGate;
  confirmed: boolean;
  allowPlainText: boolean;
}): boolean {
  let latestUserEventIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== 'user' ||
      !isEventInScope(event, activeGate.currentBranch) ||
      isContentlessUserEvent(event)
    ) {
      continue;
    }
    latestUserEventIndex = i;
    break;
  }
  if (latestUserEventIndex <= activeGate.gate.index) {
    return false;
  }

  const latestUserEvent = events[latestUserEventIndex];
  const structuredDecisions = new Map<string, boolean>();
  for (const fr of getFunctionResponses(latestUserEvent)) {
    if (
      fr.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME ||
      typeof fr.id !== 'string' ||
      fr.id.length === 0 ||
      fr.response === undefined
    ) {
      continue;
    }
    if (!isPlainRecord(fr.response)) {
      structuredDecisions.set(fr.id, false);
      continue;
    }
    const fields = extractConfirmationResponseFields(fr.response, {
      ignoreInvalidJson: true,
    });
    structuredDecisions.set(
      fr.id,
      Object.hasOwn(fields, 'confirmed') && fields['confirmed'] === true,
    );
  }
  if (structuredDecisions.size > 0) {
    return (
      structuredDecisions.get(activeGate.gate.confirmationCallId) === confirmed
    );
  }

  if (allowPlainText && getPlainTextContent(latestUserEvent) !== undefined) {
    const resolution = resolvePlainTextConfirmationAtTurn({
      events,
      turnIndex: latestUserEventIndex,
      gateAuthor: activeGate.gate.author,
      currentBranch: activeGate.currentBranch,
    });
    return (
      resolution !== undefined &&
      resolution.gateIndex === activeGate.gate.index &&
      resolution.confirmationCallId === activeGate.gate.confirmationCallId &&
      resolution.confirmed === confirmed
    );
  }

  return false;
}

function buildConfirmationGateKey(
  invocationContext: InvocationContext | undefined,
  activeGate: ActiveConfirmationGate,
): string {
  const session = invocationContext?.session;
  return JSON.stringify([
    session?.appName ?? '',
    session?.userId ?? '',
    session?.id ?? '',
    activeGate.currentBranch,
    activeGate.gate.author,
    activeGate.gate.confirmationCallId,
    activeGate.functionCallId,
  ]);
}

function matchesOriginalCallArgs(
  originalCall: Record<string, unknown>,
  toolArgs: Record<string, unknown>,
): boolean {
  const rawOriginalArgs = Object.hasOwn(originalCall, 'args')
    ? originalCall['args']
    : undefined;
  if (rawOriginalArgs != null && !isPlainRecord(rawOriginalArgs)) {
    return false;
  }
  return isEqual(rawOriginalArgs ?? {}, toolArgs);
}

function findVerifiedNodeToolResumeGate({
  tool,
  toolArgs,
  toolContext,
  originatedConfirmations,
}: {
  tool: BaseTool;
  toolArgs: {[key: string]: unknown};
  toolContext: Context;
  originatedConfirmations: WeakSet<object>;
}): ActiveConfirmationGate | undefined {
  if (
    !isNodeTool(tool) ||
    !isPlainRecord(toolContext.resumeInputs) ||
    Object.keys(toolContext.resumeInputs).length === 0
  ) {
    return undefined;
  }
  const activeGate = findActiveConfirmationGate({
    tool,
    toolContext,
    originatedConfirmations,
  });
  if (!activeGate) {
    return undefined;
  }
  const {events, currentBranch, functionCallId, gate} = activeGate;
  // RequestInputLlmRequestProcessor does not bind toolArgs against the
  // confirmation gate (unlike RequestConfirmationLlmRequestProcessor in the
  // toolConfirmation path), so compare against the pinned args here. An
  // earlier beforeToolCallback plugin that transforms toolArgs will mismatch
  // this check and fall back to policy evaluation.
  if (!matchesOriginalCallArgs(gate.originalCall, toolArgs)) {
    return undefined;
  }
  const approvalIndex = findPositiveApprovalIndexForGate({
    events,
    gateIndex: gate.index,
    confirmationCallId: gate.confirmationCallId,
    gateAuthor: gate.author,
    currentBranch,
    allowPlainText: Boolean(
      toolContext.invocationContext?.runConfig?.plainTextToolConfirmation,
    ),
  });
  if (approvalIndex === undefined) {
    return undefined;
  }
  const expectedBranch = buildNodeToolBranch(
    currentBranch,
    tool.name,
    functionCallId,
  );
  const moreSpecificSiblingBranches = collectMoreSpecificSiblingBranches({
    events,
    expectedBranch,
    toolName: tool.name,
    functionCallId,
    currentBranch,
  });
  return hasPostApprovalNodeInterrupt({
    events,
    approvalIndex,
    expectedBranch,
    moreSpecificSiblingBranches,
  })
    ? activeGate
    : undefined;
}

function findVerifiedAuthResumeGate({
  tool,
  toolArgs,
  toolContext,
  originatedConfirmations,
}: {
  tool: BaseTool;
  toolArgs: {[key: string]: unknown};
  toolContext: Context;
  originatedConfirmations: WeakSet<object>;
}): ActiveConfirmationGate | undefined {
  const functionCallId = toolContext.functionCallId;
  const ic = toolContext.invocationContext;
  const events = ic?.session?.events;
  if (!functionCallId || !Array.isArray(events)) {
    return undefined;
  }
  const currentBranch = ic.branch ?? '';
  let latestContentEventIndex = -1;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.partial ||
      !isEventInScope(event, currentBranch) ||
      event.content === undefined
    ) {
      continue;
    }
    latestContentEventIndex = i;
    break;
  }
  if (
    latestContentEventIndex === -1 ||
    events[latestContentEventIndex].author !== 'user'
  ) {
    return undefined;
  }

  const answeredAuthCallIds = new Set<string>();
  for (const fr of getFunctionResponses(events[latestContentEventIndex])) {
    if (
      fr.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME &&
      typeof fr.id === 'string' &&
      fr.id.length > 0 &&
      isPlainRecord(fr.response)
    ) {
      answeredAuthCallIds.add(fr.id);
    }
  }
  if (answeredAuthCallIds.size === 0) {
    return undefined;
  }

  const activeGate = findActiveConfirmationGate({
    tool,
    toolContext,
    originatedConfirmations,
    ignoreAuthPending: true,
  });
  if (!activeGate || activeGate.gate.index >= latestContentEventIndex) {
    return undefined;
  }
  const {gate} = activeGate;
  if (!matchesOriginalCallArgs(gate.originalCall, toolArgs)) {
    return undefined;
  }
  const approvalIndex = findPositiveApprovalIndexForGate({
    events,
    gateIndex: gate.index,
    confirmationCallId: gate.confirmationCallId,
    gateAuthor: gate.author,
    currentBranch,
    allowPlainText: Boolean(ic.runConfig?.plainTextToolConfirmation),
  });
  if (approvalIndex === undefined || approvalIndex >= latestContentEventIndex) {
    return undefined;
  }

  let hasRequestedAuthAction = false;
  let hasAnsweredCredentialCall = false;
  for (let i = approvalIndex + 1; i < latestContentEventIndex; i++) {
    const event = events[i];
    if (
      event.partial ||
      event.author !== gate.author ||
      !isEventInScope(event, currentBranch)
    ) {
      continue;
    }
    if (
      isPlainRecord(event.actions?.requestedAuthConfigs) &&
      Object.hasOwn(event.actions.requestedAuthConfigs, functionCallId)
    ) {
      hasRequestedAuthAction = true;
    }
    for (const fc of getFunctionCalls(event)) {
      if (
        fc.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
        typeof fc.id !== 'string' ||
        !answeredAuthCallIds.has(fc.id) ||
        !isPlainRecord(fc.args)
      ) {
        continue;
      }
      const matchesTarget =
        (Object.hasOwn(fc.args, 'function_call_id') &&
          fc.args['function_call_id'] === functionCallId) ||
        (Object.hasOwn(fc.args, 'functionCallId') &&
          fc.args['functionCallId'] === functionCallId);
      if (matchesTarget) {
        hasAnsweredCredentialCall = true;
      }
    }
  }
  return hasRequestedAuthAction && hasAnsweredCredentialCall
    ? activeGate
    : undefined;
}

function formatPolicyDenyError(reason?: string): string {
  return `This tool call is rejected by policy engine. Reason: ${reason}`;
}

async function shouldPreservePolicyConfirmation({
  tool,
  toolArgs,
  toolContext,
}: {
  tool: BaseTool;
  toolArgs: Record<string, unknown>;
  toolContext: Context;
}): Promise<boolean> {
  if (!isFunctionTool(tool) || isComputerUseTool(tool)) {
    return false;
  }
  try {
    return await tool.checkRequireConfirmation(toolArgs, toolContext);
  } catch (error: unknown) {
    if (isInvocationCancellation(error, toolContext.abortSignal)) {
      throw error;
    }
    return false;
  }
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
 * Plugin that evaluates tool calls against a policy engine and gates execution
 * on user confirmation when required.
 *
 * Policy evaluation is stateless across `session.state` and backed by
 * immutable session events. Non-public internal metadata keys on events record
 * policy-gate provenance and durable deferred long-running gate consumption
 * (and are stripped on egress by `publicEvent` / `publicSession`). Register
 * `SecurityPlugin` ahead of plugins whose `onEventCallback` replaces events
 * so metadata stamping runs before early exit.
 *
 * When a policy `CONFIRM` decision is approved, `toolContext.toolConfirmation`
 * is cleared before tool execution except for declared `requireConfirmation`
 * `FunctionTool`s (excluding `ComputerUseTool`). Tools whose own runtime prompt
 * surfaces tool-specific details (such as `ComputerUseTool` safety
 * explanations or `RunSkillInlineScriptTool` script text) therefore fail safe
 * instead of bypassing their own prompt, and should return `PolicyOutcome.ALLOW`
 * from the policy engine so the tool raises its own gate and preserves its own
 * rejection response contract.
 */
export class SecurityPlugin extends BasePlugin {
  private readonly policyEngine: BasePolicyEngine;
  private readonly consumedGates = new Set<string>();
  private readonly originatedConfirmations = new WeakSet<object>();

  /**
   * @param params - Optional configuration. Defaults to {@link InMemoryPolicyEngine}
   *   when no policy engine is provided.
   */
  constructor(params?: {policyEngine?: BasePolicyEngine}) {
    super('security_plugin');
    this.policyEngine = params?.policyEngine ?? new InMemoryPolicyEngine();
  }

  private tryConsumeGate(gateKey: string): boolean {
    if (this.consumedGates.has(gateKey)) {
      return false;
    }
    if (this.consumedGates.size >= MAX_CONSUMED_GATES) {
      const oldest = this.consumedGates.values().next().value;
      if (oldest !== undefined) {
        this.consumedGates.delete(oldest);
      }
    }
    this.consumedGates.add(gateKey);
    return true;
  }

  private consumeGate({
    tool,
    toolContext,
    activeGate,
    gateKey,
  }: {
    tool: BaseTool;
    toolContext: Context;
    activeGate: ActiveConfirmationGate;
    gateKey: string;
  }): boolean {
    if (!this.tryConsumeGate(gateKey)) {
      return false;
    }
    if (tool.isLongRunning && !isNodeTool(tool)) {
      recordConsumedLongRunningGate(toolContext, activeGate);
    }
    return true;
  }

  /**
   * Stamps internal event metadata for policy-originated confirmation gates and
   * consumed deferred long-running confirmations without writing to
   * `session.state`.
   */
  override async onEventCallback({
    event,
  }: {
    invocationContext: InvocationContext;
    event: Event;
  }): Promise<Event | undefined> {
    if (event.partial || !event.author || event.author === 'user') {
      return undefined;
    }
    appendMetadataStrings(
      event,
      POLICY_GATE_METADATA_KEY,
      collectOriginatedPolicyGateIds(event, this.originatedConfirmations),
    );
    appendMetadataStrings(
      event,
      CONSUMED_LRO_GATES_METADATA_KEY,
      takeTempConsumedLroGateKeys(event),
    );
    return undefined;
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
    const confirmation = toolContext.toolConfirmation;
    if (confirmation !== undefined) {
      const confirmed = readOwnConfirmedFlag(confirmation);
      if (confirmed === undefined) {
        toolContext.toolConfirmation = undefined;
        return {error: REJECTED_FROM_CONFIRMATION_ERROR};
      }
      const activeGate = findActiveConfirmationGate({
        tool,
        toolContext,
        originatedConfirmations: this.originatedConfirmations,
      });
      if (
        !activeGate ||
        !doesLatestUserTurnMatchGate({
          events: activeGate.events,
          activeGate,
          confirmed,
          allowPlainText: Boolean(
            toolContext.invocationContext?.runConfig?.plainTextToolConfirmation,
          ),
        }) ||
        (isNodeTool(tool) &&
          hasPostGateNodeBranchEvent({
            events: activeGate.events,
            gateIndex: activeGate.gate.index,
            toolName: tool.name,
            functionCallId: activeGate.functionCallId,
            currentBranch: activeGate.currentBranch,
          }))
      ) {
        toolContext.toolConfirmation = undefined;
        return {error: REJECTED_FROM_CONFIRMATION_ERROR};
      }
      const gateKey = buildConfirmationGateKey(
        toolContext.invocationContext,
        activeGate,
      );
      if (this.consumedGates.has(gateKey)) {
        toolContext.toolConfirmation = undefined;
        return {error: REJECTED_FROM_CONFIRMATION_ERROR};
      }
      if (activeGate.gate.isPolicyGate) {
        if (
          !confirmed ||
          !this.consumeGate({
            tool,
            toolContext,
            activeGate,
            gateKey,
          })
        ) {
          toolContext.toolConfirmation = undefined;
          return {error: REJECTED_FROM_CONFIRMATION_ERROR};
        }
        if (
          !(await shouldPreservePolicyConfirmation({
            tool,
            toolArgs,
            toolContext,
          }))
        ) {
          toolContext.toolConfirmation = undefined;
        }
        return undefined;
      }

      const policyCheckResult = await this.policyEngine.evaluate({
        tool,
        toolArgs,
      });
      switch (policyCheckResult?.outcome) {
        case PolicyOutcome.ALLOW:
          if (
            !this.consumeGate({
              tool,
              toolContext,
              activeGate,
              gateKey,
            })
          ) {
            toolContext.toolConfirmation = undefined;
            return {error: REJECTED_FROM_CONFIRMATION_ERROR};
          }
          // Preserve both approved and rejected toolConfirmation so self-gating
          // tools retain their own rejection contracts under PolicyOutcome.ALLOW.
          return undefined;
        case PolicyOutcome.CONFIRM:
          if (
            !confirmed ||
            !this.consumeGate({
              tool,
              toolContext,
              activeGate,
              gateKey,
            })
          ) {
            toolContext.toolConfirmation = undefined;
            return {error: REJECTED_FROM_CONFIRMATION_ERROR};
          }
          return undefined;
        case PolicyOutcome.DENY:
          toolContext.toolConfirmation = undefined;
          return {error: formatPolicyDenyError(policyCheckResult.reason)};
        default:
          toolContext.toolConfirmation = undefined;
          return {error: UNRECOGNIZED_POLICY_OUTCOME_ERROR};
      }
    }

    const verifiedNodeResume = findVerifiedNodeToolResumeGate({
      tool,
      toolArgs,
      toolContext,
      originatedConfirmations: this.originatedConfirmations,
    });
    const verifiedAuthResume = verifiedNodeResume
      ? undefined
      : findVerifiedAuthResumeGate({
          tool,
          toolArgs,
          toolContext,
          originatedConfirmations: this.originatedConfirmations,
        });
    const verifiedResume = verifiedNodeResume ?? verifiedAuthResume;
    if (verifiedResume) {
      if (verifiedResume.gate.isPolicyGate) {
        if (verifiedAuthResume && tool.isLongRunning && !isNodeTool(tool)) {
          recordConsumedLongRunningGate(toolContext, verifiedAuthResume);
        }
        return undefined;
      }
      const policyCheckResult = await this.policyEngine.evaluate({
        tool,
        toolArgs,
      });
      switch (policyCheckResult?.outcome) {
        case PolicyOutcome.ALLOW:
        case PolicyOutcome.CONFIRM:
          if (verifiedAuthResume && tool.isLongRunning && !isNodeTool(tool)) {
            recordConsumedLongRunningGate(toolContext, verifiedAuthResume);
          }
          return undefined;
        case PolicyOutcome.DENY:
          return {error: formatPolicyDenyError(policyCheckResult.reason)};
        default:
          return {error: UNRECOGNIZED_POLICY_OUTCOME_ERROR};
      }
    }

    const policyCheckResult = await this.policyEngine.evaluate({
      tool,
      toolArgs,
    });
    switch (policyCheckResult?.outcome) {
      case PolicyOutcome.ALLOW:
        return undefined;
      case PolicyOutcome.CONFIRM: {
        toolContext.requestConfirmation({
          hint: formatPolicyConfirmHint(tool.name, policyCheckResult.reason),
        });
        const fcId = toolContext.functionCallId;
        const requested = toolContext.actions.requestedToolConfirmations;
        if (fcId && Object.hasOwn(requested, fcId)) {
          this.originatedConfirmations.add(requested[fcId]);
        }
        return {partial: INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR};
      }
      case PolicyOutcome.DENY:
        return {error: formatPolicyDenyError(policyCheckResult.reason)};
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
