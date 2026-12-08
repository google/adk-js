/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {FunctionCall} from '@google/genai';
import {
  AuthCredential,
  AuthCredentialTypes,
  OAuth2Auth,
} from '../../auth/auth_credential.js';
import {AuthSchemeType} from '../../auth/auth_schemes.js';
import {AuthConfig} from '../../auth/auth_tool.js';
import {
  createEvent,
  Event,
  getFunctionCalls,
  getFunctionResponses,
  isEvent,
} from '../../events/event.js';
import {carryDeltaStamp} from '../../sessions/state_write_order.js';
import {isSegmentPrefix} from '../../utils/branch_trie.js';
import {camelCaseKeys} from '../../utils/case_utils.js';
import {BaseNode, BaseNodeConfig, isContent, toContent} from '../base_node.js';
import {NodeContext} from '../node_context.js';
import {
  createAuthRequestEvent,
  hasAuthCredential,
  isApiKeyAuthConfig,
  isOAuthAuthConfig,
  isPlainRecord,
  processAuthResume,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
} from '../utils/hitl_utils.js';

/**
 * A value a {@link FunctionNodeHandler} may return or yield.
 */
export type FunctionNodeResult<TOutput> =
  TOutput | Event | null | undefined | void;

/**
 * The handler wrapped by a {@link FunctionNode}.
 *
 * Unlike Python's `FunctionNode` (which binds named parameters from `ctx.state`
 * or `node_input` via runtime signature introspection), the TypeScript form
 * uses the idiomatic explicit `(ctx, input)` signature. Read `ctx.state`
 * directly for state-bound values. It may return a value/`Event`, a Promise, or
 * a (sync/async) generator of those.
 */
export type FunctionNodeHandler<TInput = unknown, TOutput = unknown> = (
  ctx: NodeContext,
  input: TInput,
) =>
  | FunctionNodeResult<TOutput>
  | Promise<FunctionNodeResult<TOutput>>
  | Generator<FunctionNodeResult<TOutput>, void, unknown>
  | AsyncGenerator<FunctionNodeResult<TOutput>, void, unknown>;

/**
 * Options for a {@link FunctionNode}.
 */
export interface FunctionNodeConfig extends Partial<
  Omit<BaseNodeConfig, 'name'>
> {
  /**
   * If set, the framework requests user authentication before running (Phase 5
   * enables the auth gate; stored here now for API parity).
   */
  authConfig?: AuthConfig;
}

/**
 * A node that wraps a plain function, async function, or (sync/async) generator.
 *
 * Ported (TS-idiomatic subset) from `google/adk-python` `_function_node.py`.
 * Return-value handling:
 *  - `Event` → emitted as-is (output validated against `outputSchema`)
 *  - genai `Content` → emitted as the event content
 *  - `null`/`undefined` → skipped (unless there are pending state deltas)
 *  - anything else → emitted as `Event(output=value)`
 * State written via `ctx.state` during execution is attached to emitted events.
 */
export class FunctionNode<TInput = unknown, TOutput = unknown> extends BaseNode<
  TInput,
  TOutput
> {
  readonly authConfig?: AuthConfig;
  private readonly handler: FunctionNodeHandler<TInput, TOutput>;
  /** Per-run shadow of the state entries already attached to an emitted event. */
  private readonly attachedStateByCtx = new WeakMap<
    NodeContext,
    Map<string, unknown>
  >();

  constructor(
    name: string,
    handler: FunctionNodeHandler<TInput, TOutput>,
    config: FunctionNodeConfig = {},
  ) {
    if (typeof handler !== 'function') {
      throw new TypeError('FunctionNode handler must be a function.');
    }
    // Spread first so an explicit `undefined` name in `config` can't clobber
    // the resolved name (which BaseNode requires to be non-empty).
    super({...config, name});
    this.handler = handler;
    this.authConfig = config.authConfig;
  }

  protected async *runImpl(
    ctx: NodeContext,
    input: TInput,
  ): AsyncGenerator<Event | TOutput | unknown, void, void> {
    // Auth gate: request credentials (and interrupt) if not yet available.
    if (this.authConfig) {
      const authRequest = await this.runAuthGate(ctx);
      if (authRequest) {
        yield authRequest;
        return;
      }
    }

    const result = this.handler(ctx, input);

    if (isAsyncIterable(result)) {
      for await (const item of result) {
        yield item;
      }
    } else if (isSyncGenerator(result)) {
      for (const item of result) {
        yield item;
      }
    } else {
      // Plain value or Promise of a value.
      yield await (result as Promise<FunctionNodeResult<TOutput>>);
    }

    yield undefined;
  }

  /**
   * Ensures a credential for `authConfig` is available. Returns an
   * `adk_request_credential` interrupt event if the credential must be
   * requested from the user, or `undefined` if the node may proceed.
   *
   * On resume, a credential provided via `ctx.resumeInputs[credentialKey]` is
   * stored into state before re-checking.
   */
  private async runAuthGate(ctx: NodeContext): Promise<Event | undefined> {
    const authConfig = this.authConfig!;
    if (hasAuthCredential(authConfig, ctx.state)) {
      return undefined;
    }
    const resumeResponse = Object.hasOwn(
      ctx.resumeInputs,
      authConfig.credentialKey,
    )
      ? ctx.resumeInputs[authConfig.credentialKey]
      : undefined;
    if (resumeResponse !== undefined) {
      const pendingAuthConfig = findPendingAuthConfig(ctx, authConfig);
      if (isOAuthAuthConfig(authConfig) && !pendingAuthConfig) {
        return createAuthRequestEvent(authConfig, authConfig.credentialKey);
      }
      const resolvedAuthConfig = pendingAuthConfig ?? authConfig;
      const responseData = recoverRawApiKeyResumeValue(
        ctx,
        resolvedAuthConfig,
        resumeResponse,
      );
      await processAuthResume({
        responseData,
        authConfig: resolvedAuthConfig,
        state: ctx.state,
      });
      if (hasAuthCredential(authConfig, ctx.state)) {
        return undefined;
      }
    }
    // The credential key doubles as a deterministic interrupt id so the resume
    // response matches across turns.
    return createAuthRequestEvent(authConfig, authConfig.credentialKey);
  }

  /**
   * Returns the state-delta entries written since the last event was emitted
   * for this run (new keys or changed values). A multi-event handler would
   * otherwise re-emit the whole growing delta on every event.
   *
   * `ctx.actions.stateDelta` can't be drained — `NodeContext` builds its
   * `State` over it — so we track what has already been attached in a shadow
   * map keyed by the run's context (GC'd with the context).
   */
  private pendingStateDelta(
    ctx: NodeContext,
  ): Record<string, unknown> | undefined {
    let shadow = this.attachedStateByCtx.get(ctx);
    if (!shadow) {
      shadow = new Map<string, unknown>();
      this.attachedStateByCtx.set(ctx, shadow);
    }
    const delta: Record<string, unknown> = Object.create(null);
    for (const [key, value] of Object.entries(ctx.actions.stateDelta)) {
      if (!shadow.has(key) || shadow.get(key) !== value) {
        delta[key] = value;
        shadow.set(key, value);
        // Carry the write order onto the drained copy, reading the stamp as it
        // stands now — this is the write that this event reports.
        carryDeltaStamp(ctx.actions.stateDelta, delta, key);
      }
    }
    return Object.keys(delta).length > 0 ? delta : undefined;
  }

  /**
   * Writes an emitted event's state delta into the node's own state view, and
   * records it as already attached so {@link pendingStateDelta} does not emit a
   * second event carrying the same keys.
   */
  private applyEmittedState(
    ctx: NodeContext,
    delta: Record<string, unknown> | undefined,
  ): void {
    if (!delta || Object.keys(delta).length === 0) {
      return;
    }
    ctx.state.update(delta);
    const shadow = this.attachedStateByCtx.get(ctx);
    if (shadow) {
      for (const [key, value] of Object.entries(delta)) {
        shadow.set(key, value);
      }
    }
  }

  protected override toEvent(ctx: NodeContext, data: unknown): Event | null {
    const stateDelta = this.pendingStateDelta(ctx);

    if (data === null || data === undefined) {
      return stateDelta
        ? createEvent({
            author: this.name,
            invocationId: ctx.invocationId,
            branch: ctx.branch,
            actions: {stateDelta},
          })
        : null;
    }

    if (isEvent(data)) {
      const event = data as Event;
      if (event.output !== undefined) {
        event.output = this.validateOutput(event.output);
      }
      if (stateDelta) {
        // The handler's own writes on the event it yielded win over the
        // node's accumulated context state.
        const eventDelta = event.actions.stateDelta;
        const merged: Record<string, unknown> = Object.create(null);
        Object.assign(merged, stateDelta, eventDelta);
        for (const key of Object.keys(merged)) {
          carryDeltaStamp(
            eventDelta && Object.hasOwn(eventDelta, key)
              ? eventDelta
              : stateDelta,
            merged,
            key,
          );
        }
        event.actions.stateDelta = merged;
      }
      this.applyEmittedState(ctx, event.actions.stateDelta);
      return event;
    }

    if (isContent(data)) {
      return createEvent({
        author: this.name,
        invocationId: ctx.invocationId,
        branch: ctx.branch,
        content: data,
        actions: stateDelta ? {stateDelta} : undefined,
      });
    }

    const output = this.validateOutput(data);
    return createEvent({
      author: this.name,
      invocationId: ctx.invocationId,
      branch: ctx.branch,
      content: toContent(output),
      output,
      actions: stateDelta ? {stateDelta} : undefined,
    });
  }
}

function isEventFromCurrentOrAncestorBranch(
  event: Event,
  currentBranch: string,
): boolean {
  return !event.branch || isSegmentPrefix(currentBranch, event.branch);
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function isMatchingCredentialRequestCall(
  functionCall: FunctionCall,
  credentialKey: string,
): Record<string, unknown> | undefined {
  if (functionCall.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME) {
    return undefined;
  }
  if (!isPlainRecord(functionCall.args)) {
    return undefined;
  }
  const normalizedArgs = camelCaseKeys(functionCall.args);
  if (!isPlainRecord(normalizedArgs)) {
    return undefined;
  }
  const callIdMatches =
    functionCall.id === credentialKey ||
    (Object.hasOwn(normalizedArgs, 'functionCallId') &&
      normalizedArgs['functionCallId'] === credentialKey);
  if (!callIdMatches) {
    return undefined;
  }
  return normalizedArgs;
}

function buildPendingOAuth2Auth(
  configuredOAuth2: OAuth2Auth | undefined,
  eventOAuth2: Record<string, unknown>,
): OAuth2Auth {
  const oauth2: OAuth2Auth = {};
  for (const key of [
    'clientId',
    'clientSecret',
    'redirectUri',
    'codeChallengeMethod',
    'audience',
    'prompt',
    'tokenEndpointAuthMethod',
  ] as const) {
    const value =
      configuredOAuth2?.[key] ?? readOptionalString(eventOAuth2, key);
    if (value !== undefined) {
      oauth2[key] = value;
    }
  }
  for (const key of ['authUri', 'state', 'codeVerifier', 'nonce'] as const) {
    const value = readOptionalString(eventOAuth2, key);
    if (value !== undefined) {
      oauth2[key] = value;
    }
  }
  return oauth2;
}

function findPendingAuthConfig(
  ctx: NodeContext,
  authConfig: AuthConfig,
): AuthConfig | undefined {
  const events = ctx.invocationContext.session?.events;
  if (!Array.isArray(events)) {
    return undefined;
  }
  const currentBranch = ctx.branch ?? '';
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.partial ||
      event.author === 'user' ||
      !isEventFromCurrentOrAncestorBranch(event, currentBranch)
    ) {
      continue;
    }
    const calls = getFunctionCalls(event);
    for (let j = calls.length - 1; j >= 0; j--) {
      const args = isMatchingCredentialRequestCall(
        calls[j],
        authConfig.credentialKey,
      );
      if (!args) {
        continue;
      }
      const eventAuthConfig = Object.hasOwn(args, 'authConfig')
        ? args['authConfig']
        : undefined;
      if (
        !isPlainRecord(eventAuthConfig) ||
        !Object.hasOwn(eventAuthConfig, 'credentialKey') ||
        eventAuthConfig['credentialKey'] !== authConfig.credentialKey
      ) {
        continue;
      }
      if (!isOAuthAuthConfig(authConfig)) {
        return {
          authScheme: authConfig.authScheme,
          credentialKey: authConfig.credentialKey,
          rawAuthCredential: authConfig.rawAuthCredential,
        };
      }
      const eventCredential = Object.hasOwn(
        eventAuthConfig,
        'exchangedAuthCredential',
      )
        ? eventAuthConfig['exchangedAuthCredential']
        : undefined;
      if (!isPlainRecord(eventCredential)) {
        return undefined;
      }
      const eventOAuth2 = Object.hasOwn(eventCredential, 'oauth2')
        ? eventCredential['oauth2']
        : undefined;
      if (!isPlainRecord(eventOAuth2)) {
        return undefined;
      }
      const authUri = readOptionalString(eventOAuth2, 'authUri');
      if (!authUri) {
        return undefined;
      }
      const rawAuthType = readOptionalString(eventCredential, 'authType');
      const authType =
        rawAuthType === AuthCredentialTypes.OAUTH2 ||
        rawAuthType === AuthCredentialTypes.OPEN_ID_CONNECT
          ? rawAuthType
          : authConfig.rawAuthCredential?.authType ===
                AuthCredentialTypes.OAUTH2 ||
              authConfig.rawAuthCredential?.authType ===
                AuthCredentialTypes.OPEN_ID_CONNECT
            ? authConfig.rawAuthCredential.authType
            : authConfig.authScheme.type === AuthSchemeType.OPEN_ID_CONNECT
              ? AuthCredentialTypes.OPEN_ID_CONNECT
              : AuthCredentialTypes.OAUTH2;
      const exchangedAuthCredential: AuthCredential = {
        authType,
        oauth2: buildPendingOAuth2Auth(
          authConfig.rawAuthCredential?.oauth2,
          eventOAuth2,
        ),
      };
      return {
        authScheme: authConfig.authScheme,
        credentialKey: authConfig.credentialKey,
        rawAuthCredential: authConfig.rawAuthCredential,
        exchangedAuthCredential,
      };
    }
  }
  return undefined;
}

function recoverRawApiKeyResumeValue(
  ctx: NodeContext,
  authConfig: AuthConfig,
  resumeResponse: unknown,
): unknown {
  if (
    !isApiKeyAuthConfig(authConfig) ||
    (typeof resumeResponse !== 'number' &&
      typeof resumeResponse !== 'boolean' &&
      resumeResponse !== null)
  ) {
    return resumeResponse;
  }
  const events = ctx.invocationContext.session?.events;
  if (!Array.isArray(events)) {
    return resumeResponse;
  }
  const currentBranch = ctx.branch ?? '';
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (
      event.partial ||
      !isEventFromCurrentOrAncestorBranch(event, currentBranch)
    ) {
      continue;
    }
    if (event.author === 'user') {
      for (const fr of getFunctionResponses(event)) {
        if (
          fr.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
          fr.id !== authConfig.credentialKey
        ) {
          continue;
        }
        if (
          isPlainRecord(fr.response) &&
          Object.keys(fr.response).length === 1 &&
          Object.hasOwn(fr.response, 'result')
        ) {
          const rawResult = fr.response['result'];
          if (typeof rawResult === 'string') {
            try {
              if (JSON.parse(rawResult) === resumeResponse) {
                return rawResult;
              }
            } catch {
              // Ignore non-JSON strings.
            }
          }
        }
        return resumeResponse;
      }
      continue;
    }
    if (
      getFunctionCalls(event).some(
        (fc) =>
          isMatchingCredentialRequestCall(fc, authConfig.credentialKey) !==
          undefined,
      )
    ) {
      break;
    }
  }
  return resumeResponse;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    value != null &&
    typeof (value as AsyncIterable<unknown>)[Symbol.asyncIterator] ===
      'function'
  );
}

function isSyncGenerator(value: unknown): value is Generator<unknown> {
  // A string is iterable but has no `.next`, so the `.next` check already
  // excludes it — no separate string guard needed.
  return (
    value != null &&
    typeof (value as Iterable<unknown>)[Symbol.iterator] === 'function' &&
    typeof (value as Generator<unknown>).next === 'function'
  );
}

// The builder that turns a plain function into a FunctionNode is wired into the
// static NODE_BUILDERS list in ../node_builders.ts.
