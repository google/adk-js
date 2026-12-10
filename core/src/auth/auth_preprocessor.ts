/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  generateAuthEvent,
  handleFunctionCallsAsync,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
} from '../agents/functions.js';
import {InvocationContext} from '../agents/invocation_context.js';
import {isLlmAgent} from '../agents/llm_agent.js';
import {BaseLlmRequestProcessor} from '../agents/processors/base_llm_processor.js';
import {ReadonlyContext} from '../agents/readonly_context.js';
import {
  createEvent,
  Event,
  getFunctionCalls,
  getFunctionResponses,
} from '../events/event.js';
import {createEventActions} from '../events/event_actions.js';
import {registerTool} from '../models/llm_request.js';
import {
  defineStateProperty,
  internalStateKey,
} from '../sessions/internal_state.js';
import {State} from '../sessions/state.js';
import {BaseTool} from '../tools/base_tool.js';
import {camelCaseKeys} from '../utils/case_utils.js';
import {logger} from '../utils/logger.js';
import {AuthHandler} from './auth_handler.js';
import {AuthConfig} from './auth_tool.js';
import {bindCredentialResponse} from './credential_response_binding.js';

const TOOLSET_AUTH_CREDENTIAL_ID_PREFIX = '_adk_toolset_auth_';
const IN_FLIGHT_CLAIM_TTL_MS = 5 * 60 * 1000;

interface InFlightClaim {
  readonly token: symbol;
  readonly expiresAt: number;
}

function tryAcquireClaim(
  claims: Map<string, InFlightClaim>,
  key: string,
  now: number,
): InFlightClaim | undefined {
  for (const [entryKey, entry] of claims) {
    if (entry.expiresAt <= now) {
      claims.delete(entryKey);
    }
  }
  const existing = claims.get(key);
  if (existing && existing.expiresAt > now) {
    return undefined;
  }
  const claim: InFlightClaim = {
    token: Symbol('inFlightClaim'),
    expiresAt: now + IN_FLIGHT_CLAIM_TTL_MS,
  };
  claims.set(key, claim);
  return claim;
}

interface RequestCredentialArgs {
  authConfig?: AuthConfig;
  functionCallId?: string;
}

interface TrackedAuthRequest {
  config: AuthConfig;
  args: RequestCredentialArgs;
  requestIndex: number;
}

/**
 * The credential requests this agent raised, by function call id.
 *
 * Author-checked, because the request is what makes the response meaningful:
 * it says which tool is waiting and under which key the credential belongs. A
 * request in a client-authored event is the client describing its own errand —
 * a credential to store wherever it likes, and a tool of its choosing to
 * resume. Only requests the agent itself raised are honoured.
 */
function requestedAuthConfigs(
  events: Event[],
  beforeIndex: number,
  authFcIds: Set<string>,
  agentName: string,
): Map<string, TrackedAuthRequest> {
  const requests = new Map<string, TrackedAuthRequest>();
  for (let i = 0; i < beforeIndex; i++) {
    const event = events[i];
    if (event.author !== agentName) {
      continue;
    }
    for (const functionCall of getFunctionCalls(event)) {
      if (
        !functionCall.id ||
        !authFcIds.has(functionCall.id) ||
        functionCall.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME
      ) {
        continue;
      }
      const args = camelCaseKeys(functionCall.args) as RequestCredentialArgs;
      if (args?.authConfig) {
        requests.set(functionCall.id, {
          config: args.authConfig,
          args,
          requestIndex: i,
        });
      }
    }
  }
  return requests;
}

function consumedAuthCallStateKey(fcId: string): string {
  return internalStateKey(`auth_consumed_${fcId}`);
}

function hasConsumedMarkerAfter(
  events: Event[],
  afterIndex: number,
  beforeIndex: number,
  agentName: string,
  fcId: string,
): boolean {
  const consumedKey = consumedAuthCallStateKey(fcId);
  for (let j = afterIndex + 1; j < beforeIndex; j++) {
    const event = events[j];
    if (event.author !== agentName) {
      continue;
    }
    const delta = event.actions?.stateDelta;
    if (
      delta &&
      Object.hasOwn(delta, consumedKey) &&
      delta[consumedKey] === true
    ) {
      return true;
    }
  }
  return false;
}

function hasAgentToolResponseAfter(
  events: Event[],
  afterIndex: number,
  beforeIndex: number,
  agentName: string,
  targetCallId: string,
): boolean {
  for (let j = afterIndex + 1; j < beforeIndex; j++) {
    const event = events[j];
    if (event.author !== agentName) {
      continue;
    }
    for (const functionResponse of getFunctionResponses(event)) {
      if (functionResponse.id === targetCallId) {
        return true;
      }
    }
  }
  return false;
}

function hasAgentEventAfter(
  events: Event[],
  afterIndex: number,
  beforeIndex: number,
  agentName: string,
): boolean {
  for (let j = afterIndex + 1; j < beforeIndex; j++) {
    if (events[j].author === agentName) {
      return true;
    }
  }
  return false;
}

/**
 * Collects `adk_request_credential` call ids already bound and completed in
 * prior turns so a replayed credential response cannot re-store credentials or
 * re-execute the original tool call.
 *
 * Tool-bound requests check both the explicit `__adk_internal_auth_consumed_*`
 * marker (covering `LongRunningFunctionTool` calls that return `undefined`/`null`
 * without emitting a `functionResponse`) and an agent-authored
 * `functionResponse` for the waiting `functionCallId`. Unconsumed transient
 * exchange failures followed by an unrelated agent turn still allow retrying
 * that `fcId`. Toolset-auth and unlinked requests fall back to checking for a
 * subsequent agent-authored event.
 */
function answeredAuthCallIds(
  events: Event[],
  beforeIndex: number,
  requests: ReadonlyMap<string, TrackedAuthRequest>,
  agentName: string,
  authFcIds: ReadonlySet<string>,
  state: State,
): Set<string> {
  const answered = new Set<string>();
  for (const fcId of authFcIds) {
    if (state.get(consumedAuthCallStateKey(fcId)) === true) {
      answered.add(fcId);
    }
  }
  for (let i = 0; i < beforeIndex; i++) {
    const event = events[i];
    if (event.author !== 'user') {
      continue;
    }
    for (const functionResponse of getFunctionResponses(event)) {
      if (
        functionResponse.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
        !functionResponse.id
      ) {
        continue;
      }
      const fcId = functionResponse.id;
      if (answered.has(fcId)) {
        continue;
      }
      const request = requests.get(fcId);
      if (
        !request ||
        i <= request.requestIndex ||
        !bindCredentialResponse(request.config, functionResponse.response)
      ) {
        continue;
      }
      const targetCallId = request.args.functionCallId;
      const completed =
        targetCallId &&
        !targetCallId.startsWith(TOOLSET_AUTH_CREDENTIAL_ID_PREFIX)
          ? hasConsumedMarkerAfter(events, i, beforeIndex, agentName, fcId) ||
            hasAgentToolResponseAfter(
              events,
              i,
              beforeIndex,
              agentName,
              targetCallId,
            )
          : hasAgentEventAfter(events, i, beforeIndex, agentName);
      if (completed) {
        answered.add(fcId);
      }
    }
  }
  return answered;
}

interface ClaimedAuthResponse {
  fcId: string;
  authConfig: AuthConfig;
  request: TrackedAuthRequest;
}

interface ResumeAuthTargets {
  toolsToResume: Set<string>;
  authFcIdsByTargetCallId: Map<string, string[]>;
}

function recordConsumedAuthCalls(
  authFcIds: readonly string[],
  state: State,
): Record<string, unknown> {
  const delta: Record<string, unknown> = Object.create(null);
  for (const fcId of authFcIds) {
    const key = consumedAuthCallStateKey(fcId);
    state.set(key, true);
    defineStateProperty(delta, key, true);
  }
  return delta;
}

async function storeClaimedAuthAndCollectResumeTargets(
  claimedResponses: readonly ClaimedAuthResponse[],
  state: State,
): Promise<ResumeAuthTargets> {
  const toolsToResume: Set<string> = new Set();
  const authFcIdsByTargetCallId = new Map<string, string[]>();
  for (const {fcId, authConfig, request} of claimedResponses) {
    await new AuthHandler(authConfig).parseAndStoreAuthResponse(state);

    const functionCallId = request.args?.functionCallId;
    if (
      functionCallId &&
      !functionCallId.startsWith(TOOLSET_AUTH_CREDENTIAL_ID_PREFIX)
    ) {
      toolsToResume.add(functionCallId);
      const existingFcIds = authFcIdsByTargetCallId.get(functionCallId);
      if (existingFcIds) {
        existingFcIds.push(fcId);
      } else {
        authFcIdsByTargetCallId.set(functionCallId, [fcId]);
      }
    }
  }

  return {toolsToResume, authFcIdsByTargetCallId};
}

export class AuthPreprocessor extends BaseLlmRequestProcessor {
  private readonly inFlightBySessionId = new Map<string, InFlightClaim>();
  private readonly inFlightBySessionRef = new WeakMap<
    object,
    Map<string, InFlightClaim>
  >();

  /**
   * Synchronously claims an in-flight `(session, agentName, fcId)` tuple so
   * overlapping requests in the same process cannot run duplicate credential
   * exchanges or tool executions.
   *
   * This guard only covers requests that overlap in time within a single
   * process: non-overlapping requests operating on a stale session snapshot
   * loaded before a prior turn persisted its consumed marker, as well as
   * concurrent requests across separate processes, rely on concurrency control
   * in the backing session service. Claims expire after
   * `IN_FLIGHT_CLAIM_TTL_MS` so an abandoned generator that never reaches
   * `finally` does not permanently lock a session.
   */
  private claimInFlight(
    session: InvocationContext['session'],
    agentName: string,
    fcId: string,
  ): (() => void) | undefined {
    const now = Date.now();
    if (typeof session.id === 'string' && session.id.length > 0) {
      const key = JSON.stringify([
        session.appName ?? '',
        session.userId ?? '',
        session.id,
        agentName,
        fcId,
      ]);
      const claim = tryAcquireClaim(this.inFlightBySessionId, key, now);
      if (!claim) {
        return undefined;
      }
      return () => {
        if (this.inFlightBySessionId.get(key)?.token === claim.token) {
          this.inFlightBySessionId.delete(key);
        }
      };
    }

    const key = JSON.stringify([agentName, fcId]);
    let sessionInFlight = this.inFlightBySessionRef.get(session);
    if (!sessionInFlight) {
      sessionInFlight = new Map<string, InFlightClaim>();
      this.inFlightBySessionRef.set(session, sessionInFlight);
    }
    const claim = tryAcquireClaim(sessionInFlight, key, now);
    if (!claim) {
      if (
        sessionInFlight.size === 0 &&
        this.inFlightBySessionRef.get(session) === sessionInFlight
      ) {
        this.inFlightBySessionRef.delete(session);
      }
      return undefined;
    }
    const trackedMap = sessionInFlight;
    return () => {
      if (trackedMap.get(key)?.token === claim.token) {
        trackedMap.delete(key);
      }
      if (
        trackedMap.size === 0 &&
        this.inFlightBySessionRef.get(session) === trackedMap
      ) {
        this.inFlightBySessionRef.delete(session);
      }
    };
  }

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

    let lastEventWithContent: Event | null = null;
    let lastEventWithContentIndex = -1;
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.content !== undefined) {
        lastEventWithContent = event;
        lastEventWithContentIndex = i;
        break;
      }
    }

    if (!lastEventWithContent || lastEventWithContent.author !== 'user') {
      return;
    }

    const responses = getFunctionResponses(lastEventWithContent);
    if (!responses || responses.length === 0) {
      return;
    }

    const authFcIds: Set<string> = new Set();
    const authResponses = new Map<string, unknown>();

    for (const functionCallResponse of responses) {
      if (functionCallResponse.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME) {
        continue;
      }
      if (functionCallResponse.id) {
        authFcIds.add(functionCallResponse.id);
        authResponses.set(
          functionCallResponse.id,
          functionCallResponse.response,
        );
      }
    }

    if (authFcIds.size === 0) {
      return;
    }

    const state = new State(invocationContext.session.state);
    const requests = requestedAuthConfigs(
      events,
      lastEventWithContentIndex,
      authFcIds,
      agent.name,
    );
    const answeredIds = answeredAuthCallIds(
      events,
      lastEventWithContentIndex,
      requests,
      agent.name,
      authFcIds,
      state,
    );

    const claimedResponses: ClaimedAuthResponse[] = [];
    const releaseCallbacks: Array<() => void> = [];
    try {
      for (const fcId of authFcIds) {
        if (answeredIds.has(fcId)) {
          logger.warn(
            `Ignoring replayed credential response '${fcId}': this request was already answered in a prior turn.`,
          );
          continue;
        }
        const request = requests.get(fcId);
        if (!request) {
          // A credential nobody asked for. Storing it would let a caller seed
          // the session's credential store under a key of its own choosing.
          logger.warn(
            `Ignoring credential response '${fcId}': no matching request from this agent.`,
          );
          continue;
        }

        // The response answers the request; it does not get to restate it. The
        // scheme, the client identity and the key all come from the request, and
        // only the credential material comes from the response.
        const authConfig = bindCredentialResponse(
          request.config,
          authResponses.get(fcId),
        );
        if (!authConfig) {
          logger.warn(
            `Ignoring credential response '${fcId}': it carries no credential for the request this agent raised.`,
          );
          continue;
        }

        const release = this.claimInFlight(
          invocationContext.session,
          agent.name,
          fcId,
        );
        if (!release) {
          logger.warn(
            `Ignoring concurrent credential response '${fcId}': this request is already being processed.`,
          );
          continue;
        }

        releaseCallbacks.push(release);
        claimedResponses.push({fcId, authConfig, request});
      }

      if (claimedResponses.length === 0) {
        return;
      }

      const {toolsToResume, authFcIdsByTargetCallId} =
        await storeClaimedAuthAndCollectResumeTargets(claimedResponses, state);

      if (toolsToResume.size === 0) {
        return;
      }

      for (let i = lastEventWithContentIndex - 1; i >= 0; i--) {
        const event = events[i];
        if (event.author !== agent.name) {
          continue;
        }
        const functionCalls = getFunctionCalls(event);
        if (!functionCalls || functionCalls.length === 0) {
          continue;
        }

        const resumedAuthFcIds: string[] = [];
        const seenFcIds = new Set<string>();
        for (const call of functionCalls) {
          if (
            call.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
            !call.id ||
            !toolsToResume.has(call.id)
          ) {
            continue;
          }
          const fcIds = authFcIdsByTargetCallId.get(call.id);
          if (!fcIds) {
            continue;
          }
          for (const fcId of fcIds) {
            if (!seenFcIds.has(fcId)) {
              seenFcIds.add(fcId);
              resumedAuthFcIds.push(fcId);
            }
          }
        }

        if (resumedAuthFcIds.length > 0) {
          const canonicalTools = await agent.canonicalTools(
            new ReadonlyContext(invocationContext),
          );
          const toolsDict: Record<string, BaseTool> = Object.create(null);
          for (const tool of canonicalTools) {
            registerTool(toolsDict, tool);
          }

          const functionResponseEvent = await handleFunctionCallsAsync({
            invocationContext,
            functionCallEvent: event,
            toolsDict,
            beforeToolCallbacks: agent.canonicalBeforeToolCallbacks,
            afterToolCallbacks: agent.canonicalAfterToolCallbacks,
            filters: toolsToResume,
          });

          const consumedStateDelta = recordConsumedAuthCalls(
            resumedAuthFcIds,
            state,
          );

          if (functionResponseEvent) {
            if (functionResponseEvent.actions) {
              functionResponseEvent.actions.stateDelta ??= {};
              for (const [key, value] of Object.entries(consumedStateDelta)) {
                defineStateProperty(
                  functionResponseEvent.actions.stateDelta,
                  key,
                  value,
                );
              }
            }
            yield functionResponseEvent;
            // A resumed tool can ask for a credential again, for instance when
            // the token exchange failed transiently and the response it was
            // handed carries no access token. The request only reaches the
            // client as an `adk_request_credential` call, which the normal
            // tool-call path in `LlmAgent` emits and this one otherwise would
            // not, leaving the tool waiting on a prompt nobody was shown.
            const authEvent = generateAuthEvent(
              invocationContext,
              functionResponseEvent,
            );
            if (authEvent) {
              yield authEvent;
            }
          } else if (Object.keys(consumedStateDelta).length > 0) {
            yield createEvent({
              invocationId: invocationContext.invocationId,
              author: agent.name,
              branch: invocationContext.branch,
              actions: createEventActions({stateDelta: consumedStateDelta}),
            });
          }
          return;
        }
      }
    } finally {
      for (const release of releaseCallbacks) {
        release();
      }
    }
  }
}

export const AUTH_PREPROCESSOR = new AuthPreprocessor();
