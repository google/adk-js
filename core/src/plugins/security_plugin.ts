/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {FunctionCall} from '@google/genai';
import {isEqual} from 'lodash-es';

import {Context} from '../agents/context.js';
import {
  extractConfirmationResponseFields,
  REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
} from '../agents/framework_function_calls.js';
import type {InvocationContext} from '../agents/invocation_context.js';
import {
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isContentlessUserEvent,
} from '../events/event.js';
import {BaseTool} from '../tools/base_tool.js';
import {isSegmentPrefix} from '../utils/branch_trie.js';
import {isNodeTool} from '../workflow/nodes/node_tool.js';
import {BasePlugin} from './base_plugin.js';

export {REQUEST_CONFIRMATION_FUNCTION_CALL_NAME};

const POLICY_CONFIRMATION_HINT_PREFIX =
  'Policy engine requires confirmation calling tool: ';
const INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR =
  'This tool call needs external confirmation before completion.';
const REJECTED_FROM_CONFIRMATION_ERROR =
  'Tool call rejected from confirmation flow.';
const UNRECOGNIZED_POLICY_OUTCOME_ERROR =
  'This tool call is rejected by policy engine due to an unrecognized policy outcome.';

interface ConfirmationGate {
  gateIndex: number;
  confirmationCallId: string;
  originalFunctionCall: Record<string, unknown>;
  hint?: string;
}

interface VerifiedPolicyGate {
  rawEvents: readonly Event[];
  rawGateIndex: number;
  confirmationCallId: string;
  currentBranch: string | undefined;
  nodeBranch: string;
}

interface GateLookupOptions {
  scopedEvents: readonly Event[];
  functionCallId: string;
  agentName: string | undefined;
}

function isNonArrayObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isNonArrayObject(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isConfirmed(value: unknown): boolean {
  return (
    isNonArrayObject(value) &&
    'confirmed' in value &&
    Object.hasOwn(value, 'confirmed') &&
    value.confirmed === true
  );
}

function getConfirmationHint(value: unknown): string | undefined {
  return isNonArrayObject(value) &&
    'hint' in value &&
    Object.hasOwn(value, 'hint') &&
    typeof value.hint === 'string'
    ? value.hint
    : undefined;
}

function hasResumeInputs(toolContext: Context): boolean {
  // Context initializes `resumeInputs` to an empty null-prototype record, so
  // check for non-empty keys rather than `!== undefined`.
  return (
    isPlainRecord(toolContext.resumeInputs) &&
    Object.keys(toolContext.resumeInputs).length > 0
  );
}

function isEventInScope(
  event: Event,
  currentBranch: string | undefined,
): boolean {
  return (
    !event.branch ||
    (typeof currentBranch === 'string' &&
      currentBranch.length > 0 &&
      isSegmentPrefix(currentBranch, event.branch))
  );
}

function eventsInScope(
  invocationContext: InvocationContext | undefined,
): Event[] {
  if (!invocationContext || !Array.isArray(invocationContext.session?.events)) {
    return [];
  }
  const currentBranch = invocationContext.branch;
  return invocationContext.session.events.filter((event) =>
    isEventInScope(event, currentBranch),
  );
}

function findLatestAgentConfirmationGate({
  scopedEvents,
  functionCallId,
  agentName,
}: GateLookupOptions): ConfirmationGate | undefined {
  if (
    typeof agentName !== 'string' ||
    agentName.length === 0 ||
    agentName === 'user'
  ) {
    return undefined;
  }
  for (let i = scopedEvents.length - 1; i >= 0; i--) {
    const event = scopedEvents[i];
    if (event.partial || event.author !== agentName) {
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
      const original = fc.args['originalFunctionCall'];
      if (
        !isPlainRecord(original) ||
        !Object.hasOwn(original, 'id') ||
        original['id'] !== functionCallId
      ) {
        continue;
      }
      const hasCallConfirmation =
        Object.hasOwn(fc.args, 'toolConfirmation') &&
        fc.args['toolConfirmation'] !== undefined;
      const actionConfirmations = event.actions?.requestedToolConfirmations;
      const fallbackConfirmation =
        !hasCallConfirmation &&
        isPlainRecord(actionConfirmations) &&
        Object.hasOwn(actionConfirmations, functionCallId)
          ? actionConfirmations[functionCallId]
          : undefined;
      return {
        gateIndex: i,
        confirmationCallId: fc.id,
        originalFunctionCall: original,
        hint: hasCallConfirmation
          ? getConfirmationHint(fc.args['toolConfirmation'])
          : getConfirmationHint(fallbackConfirmation),
      };
    }
  }
  return undefined;
}

function isConfirmationPlaceholder({
  event,
  response,
  functionCallId,
}: {
  event: Event;
  response: Record<string, unknown> | undefined;
  functionCallId: string;
}): boolean {
  if (event.author === 'user') {
    return false;
  }
  const confirmations = event.actions?.requestedToolConfirmations;
  if (
    isPlainRecord(confirmations) &&
    Object.hasOwn(confirmations, functionCallId)
  ) {
    return true;
  }
  return (
    isPlainRecord(response) &&
    Object.keys(response).length === 1 &&
    Object.hasOwn(response, 'partial') &&
    response['partial'] === INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR
  );
}

function findVerifiedUnsettledPolicyGate({
  toolContext,
  toolName,
  toolArgs,
}: {
  toolContext: Context;
  toolName: string;
  toolArgs: Record<string, unknown>;
}): VerifiedPolicyGate | undefined {
  const {functionCallId, invocationContext} = toolContext;
  if (
    typeof functionCallId !== 'string' ||
    functionCallId.length === 0 ||
    !Array.isArray(invocationContext?.session?.events)
  ) {
    return undefined;
  }
  const rawEvents = invocationContext.session.events;
  const scopedEvents = eventsInScope(invocationContext);
  const gate = findLatestAgentConfirmationGate({
    scopedEvents,
    functionCallId,
    agentName: invocationContext.agent?.name,
  });
  if (!gate?.hint?.startsWith(POLICY_CONFIRMATION_HINT_PREFIX)) {
    return undefined;
  }
  const original = gate.originalFunctionCall;
  if (!Object.hasOwn(original, 'name') || original['name'] !== toolName) {
    return undefined;
  }
  const hasArgs =
    Object.hasOwn(original, 'args') && original['args'] !== undefined;
  const gateArgs = hasArgs ? original['args'] : {};
  if (
    !isPlainRecord(gateArgs) ||
    !isPlainRecord(toolArgs) ||
    !isEqual(gateArgs, toolArgs)
  ) {
    return undefined;
  }
  for (let i = gate.gateIndex + 1; i < scopedEvents.length; i++) {
    const event = scopedEvents[i];
    if (event.partial) {
      continue;
    }
    for (const response of getFunctionResponses(event)) {
      if (
        response.id === functionCallId &&
        !isConfirmationPlaceholder({
          event,
          response: response.response,
          functionCallId,
        })
      ) {
        return undefined;
      }
    }
  }
  const rawGateIndex = rawEvents.indexOf(scopedEvents[gate.gateIndex]);
  if (rawGateIndex < 0) {
    return undefined;
  }
  const segment = `${toolName}@${functionCallId}`;
  const currentBranch = invocationContext.branch;
  const nodeBranch = currentBranch ? `${currentBranch}.${segment}` : segment;
  return {
    rawEvents,
    rawGateIndex,
    confirmationCallId: gate.confirmationCallId,
    currentBranch,
    nodeBranch,
  };
}

function hasConfirmedUserResponse({
  rawEvents,
  rawGateIndex,
  confirmationCallId,
  currentBranch,
  nodeBranch,
}: VerifiedPolicyGate): boolean {
  let confirmed = false;
  let sawUserTurnAfterGate = false;
  let startedNodeBranch = false;
  for (let i = rawGateIndex + 1; i < rawEvents.length; i++) {
    const event = rawEvents[i];
    if (event.partial) {
      continue;
    }
    if (event.author === 'user') {
      if (!isEventInScope(event, currentBranch)) {
        continue;
      }
      for (const response of getFunctionResponses(event)) {
        if (
          response.name !== REQUEST_CONFIRMATION_FUNCTION_CALL_NAME ||
          response.id !== confirmationCallId
        ) {
          continue;
        }
        const raw = response.response;
        if (!isNonArrayObject(raw)) {
          return false;
        }
        const fields = isPlainRecord(raw)
          ? extractConfirmationResponseFields(raw, {ignoreInvalidJson: true})
          : raw;
        if (!isConfirmed(fields)) {
          return false;
        }
        confirmed = true;
      }
      if (!isContentlessUserEvent(event)) {
        sawUserTurnAfterGate = true;
      }
      continue;
    }
    if (
      sawUserTurnAfterGate &&
      typeof event.author === 'string' &&
      event.author.length > 0 &&
      typeof event.branch === 'string' &&
      event.branch.length > 0 &&
      isSegmentPrefix(event.branch, nodeBranch)
    ) {
      startedNodeBranch = true;
    }
  }
  return confirmed || startedNodeBranch;
}

function formatPolicyDenyError(reason?: string): string {
  return typeof reason === 'string' && reason.length > 0
    ? `This tool call is rejected by policy engine. Reason: ${reason}`
    : 'This tool call is rejected by policy engine.';
}

function requestPolicyConfirmation({
  tool,
  toolArgs,
  toolContext,
  reason,
}: {
  tool: BaseTool;
  toolArgs: Record<string, unknown>;
  toolContext: Context;
  reason?: string;
}): {partial: string} {
  const normalizedReason =
    typeof reason === 'string' && reason.length > 0 ? reason : undefined;
  const hint = normalizedReason
    ? `${POLICY_CONFIRMATION_HINT_PREFIX}${tool.name}. Reason: ${normalizedReason}`
    : `${POLICY_CONFIRMATION_HINT_PREFIX}${tool.name}`;
  toolContext.requestConfirmation({
    hint,
    payload: {toolName: tool.name, toolArgs},
  });
  return {partial: INTERMEDIATE_REQUIRE_TOOL_CALL_CONFIRMATION_ERROR};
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
 * Security Plugin for running Orcas agents.
 */
export class SecurityPlugin extends BasePlugin {
  private readonly policyEngine: BasePolicyEngine;

  /**
   * @param params - Optional configuration. Defaults to {@link InMemoryPolicyEngine}
   *   when no policy engine is provided.
   */
  constructor(params?: {policyEngine?: BasePolicyEngine}) {
    super('security_plugin');
    this.policyEngine = params?.policyEngine ?? new InMemoryPolicyEngine();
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
    toolArgs: Record<string, unknown>;
    toolContext: Context;
  }): Promise<Record<string, unknown> | undefined> {
    const result = await this.policyEngine.evaluate({tool, toolArgs});

    switch (result.outcome) {
      case PolicyOutcome.DENY:
        return {error: formatPolicyDenyError(result.reason)};
      case PolicyOutcome.ALLOW: {
        const {toolConfirmation, functionCallId, invocationContext} =
          toolContext;
        if (
          toolConfirmation !== undefined &&
          typeof functionCallId === 'string' &&
          functionCallId.length > 0 &&
          findLatestAgentConfirmationGate({
            scopedEvents: eventsInScope(invocationContext),
            functionCallId,
            agentName: invocationContext?.agent?.name,
          })?.hint?.startsWith(POLICY_CONFIRMATION_HINT_PREFIX)
        ) {
          toolContext.toolConfirmation = undefined;
          if (!isConfirmed(toolConfirmation)) {
            return {error: REJECTED_FROM_CONFIRMATION_ERROR};
          }
        }
        return undefined;
      }
      case PolicyOutcome.CONFIRM: {
        if (toolContext.toolConfirmation !== undefined) {
          const confirmation = toolContext.toolConfirmation;
          toolContext.toolConfirmation = undefined;
          if (!isConfirmed(confirmation)) {
            return {error: REJECTED_FROM_CONFIRMATION_ERROR};
          }
          if (
            findVerifiedUnsettledPolicyGate({
              toolContext,
              toolName: tool.name,
              toolArgs,
            })
          ) {
            return undefined;
          }
        } else if (isNodeTool(tool) && hasResumeInputs(toolContext)) {
          const gate = findVerifiedUnsettledPolicyGate({
            toolContext,
            toolName: tool.name,
            toolArgs,
          });
          if (gate && hasConfirmedUserResponse(gate)) {
            return undefined;
          }
        }

        return requestPolicyConfirmation({
          tool,
          toolArgs,
          toolContext,
          reason: result.reason,
        });
      }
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
  return (event.content?.parts ?? [])
    .map((part) => part?.functionCall)
    .filter(
      (fc): fc is FunctionCall =>
        fc?.name === REQUEST_CONFIRMATION_FUNCTION_CALL_NAME,
    );
}
