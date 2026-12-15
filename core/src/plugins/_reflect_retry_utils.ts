/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  extractEventInterruptIds,
  type InvocationContext,
} from '../agents/invocation_context.js';
import {isAbortEvent} from '../events/abort_events.js';
import {getFunctionCalls, getFunctionResponses} from '../events/event.js';
import {isJsonObject} from '../utils/json_utils.js';
import {branchPathFromString} from '../workflow/branch_path.js';

export const REFLECT_AND_RETRY_RESPONSE_TYPE =
  'ERROR_HANDLED_BY_REFLECT_AND_RETRY_PLUGIN';
export const GLOBAL_SCOPE_KEY = '__global_reflect_and_retry_scope__';

function isNodeToolCall(
  ctx: InvocationContext,
  author: string | undefined,
  name: string | undefined,
): boolean {
  const agent = author ? ctx.agent?.rootAgent.findAgent(author) : ctx.agent;
  return Boolean(name && agent?.isNodeToolName(name));
}

/**
 * Returns whether an invocation ended paused on an unanswered interrupt.
 *
 * Bare `Workflow` roots mint a fresh invocation ID per turn, so they return
 * `false`.
 */
export function isPausedInvocation(ctx: InvocationContext): boolean {
  if (
    ctx.abortSignal?.aborted ||
    !ctx.invocationId ||
    (ctx.agent &&
      Object.hasOwn(ctx.endOfAgents, ctx.agent.name) &&
      ctx.endOfAgents[ctx.agent.name])
  ) {
    return false;
  }
  const events = (ctx.session?.events ?? []).filter(
    (e) => !e.partial && e.invocationId === ctx.invocationId,
  );
  if (!events.length || (!ctx.agent && events.some((e) => e.nodeInfo?.path))) {
    return false;
  }

  const open = new Map<
    string,
    {author?: string; ancestors: string[]; runIds?: ReadonlySet<string>}
  >();
  const callInfo = new Map<string, {author?: string; name?: string}>();
  const seenBranchRunIds = new Set<string>();

  for (const event of events) {
    if (isAbortEvent(event)) {
      open.clear();
      continue;
    }
    const runIds = event.branch
      ? branchPathFromString(event.branch).getRunIds()
      : undefined;
    if (runIds) {
      for (const runId of runIds) seenBranchRunIds.add(runId);
    }
    const eventCallIds = new Set<string>();
    for (const fc of getFunctionCalls(event)) {
      if (!fc.id) continue;
      eventCallIds.add(fc.id);
      callInfo.set(fc.id, {
        author: event.author !== 'user' ? event.author : undefined,
        name: fc.name,
      });
    }

    const frs = getFunctionResponses(event);
    for (const fr of frs) {
      if (!fr.id) continue;
      const info = callInfo.get(fr.id);
      const isRetryFailure =
        isJsonObject(fr.response) &&
        fr.response['response_type'] === REFLECT_AND_RETRY_RESPONSE_TYPE;
      const settledByAgent =
        isRetryFailure ||
        (event.author !== 'user' &&
          (ctx.isCompletedNodeToolCall(fr.id) ||
            seenBranchRunIds.has(fr.id) ||
            isNodeToolCall(
              ctx,
              info?.author ?? event.author,
              info?.name ?? fr.name,
            )));
      if (
        event.author === 'user' ||
        event.errorCode !== undefined ||
        settledByAgent
      ) {
        open.delete(fr.id);
        if (settledByAgent) {
          for (const [id, entry] of open) {
            if (entry.runIds?.has(fr.id)) open.delete(id);
          }
        }
      }
    }

    if (event.errorCode !== undefined && frs.length === 0) {
      for (const [id, entry] of open) {
        if (
          !event.author ||
          entry.author === event.author ||
          entry.ancestors.includes(event.author)
        ) {
          open.delete(id);
        }
      }
    }

    if (event.author === 'user' && runIds?.size && frs.length > 0) {
      for (const id of open.keys()) {
        if (runIds.has(id)) open.delete(id);
      }
    }

    const interruptIds = eventCallIds.size
      ? extractEventInterruptIds(event)
      : undefined;
    if (!interruptIds?.size) continue;
    const ancestors = runIds
      ? [...runIds]
          .reverse()
          .map((id) => callInfo.get(id)?.author)
          .filter((a): a is string => Boolean(a))
      : [];
    for (const id of interruptIds) {
      if (eventCallIds.has(id) && !ctx.isCompletedNodeToolCall(id)) {
        open.set(id, {author: event.author, ancestors, runIds});
      }
    }
  }

  return open.size > 0;
}

/**
 * Defines the lifecycle scope for tracking failure counts.
 */
export enum TrackingScope {
  /** Track failures within the current agent invocation. */
  INVOCATION = 'invocation',
  /** Track failures globally across all invocations. */
  GLOBAL = 'global',
}

/**
 * A mapping from an item's (tool or model) name to its consecutive failure count.
 */
export type PerItemFailuresCounter = Map<string, number>;

/**
 * Response containing tool failure details and retry guidance.
 *
 * Field names use `snake_case` to match the model-facing reflection payload
 * schema.
 */
export interface ToolFailureResponse {
  response_type: string;
  error_type: string;
  error_details: string;
  retry_count: number;
  reflection_guidance: string;
  [key: string]: unknown;
}

/**
 * Resolves the scope key based on tracking scope and invocation ID.
 *
 * @param scope - The tracking scope (INVOCATION or GLOBAL).
 * @param invocationId - The invocation ID (required for INVOCATION scope).
 * @returns The resolved scope key string.
 */
export function resolveScopeKey(
  scope: TrackingScope,
  invocationId?: string,
): string {
  if (scope === TrackingScope.INVOCATION) {
    if (!invocationId) {
      throw new Error('invocationId must be provided for INVOCATION scope');
    }
    return invocationId;
  } else if (scope === TrackingScope.GLOBAL) {
    return GLOBAL_SCOPE_KEY;
  }
  throw new Error(`Unknown scope: ${scope}`);
}

/**
 * Validates that `maxRetries` is a non-negative integer.
 */
export function validateMaxRetries(maxRetries: number): number {
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('maxRetries must be a non-negative integer.');
  }
  return maxRetries;
}

/**
 * Thread-safe failure counter scoped by invocation or global key.
 */
export class ScopedFailureTracker {
  private readonly scopedFailureCounters = new Map<
    string,
    Map<string, number>
  >();
  private lockPromise: Promise<void> = Promise.resolve();

  private async acquireLock(): Promise<() => void> {
    let release: () => void = () => {};
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const currentLock = this.lockPromise;
    this.lockPromise = this.lockPromise.then(() => nextLock);
    await currentLock;
    return release;
  }

  /**
   * Atomically increments and returns the failure count for an item.
   *
   * @param scopeKey - The scope identifier (e.g. invocation ID or global key).
   * @param itemName - The name of the tool or model.
   * @returns The updated failure count.
   */
  async increment(scopeKey: string, itemName: string): Promise<number> {
    const release = await this.acquireLock();
    try {
      let counter = this.scopedFailureCounters.get(scopeKey);
      if (!counter) {
        counter = new Map<string, number>();
        this.scopedFailureCounters.set(scopeKey, counter);
      }
      const current = (counter.get(itemName) ?? 0) + 1;
      counter.set(itemName, current);
      return current;
    } finally {
      release();
    }
  }

  /**
   * Atomically resets the failure count for an item and cleans up state.
   *
   * @param scopeKey - The scope identifier.
   * @param itemName - The name of the tool or model.
   */
  async reset(scopeKey: string, itemName: string): Promise<void> {
    const release = await this.acquireLock();
    try {
      const counter = this.scopedFailureCounters.get(scopeKey);
      if (counter) {
        counter.delete(itemName);
        if (counter.size === 0) {
          this.scopedFailureCounters.delete(scopeKey);
        }
      }
    } finally {
      release();
    }
  }

  /**
   * Gets the current failure count for an item.
   *
   * @param scopeKey - The scope identifier.
   * @param itemName - The name of the tool or model.
   */
  async getCount(scopeKey: string, itemName: string): Promise<number> {
    const release = await this.acquireLock();
    try {
      return this.scopedFailureCounters.get(scopeKey)?.get(itemName) ?? 0;
    } finally {
      release();
    }
  }

  /**
   * Atomically drops every failure count recorded under a scope.
   *
   * @param scopeKey - The scope identifier to remove.
   */
  async clearScope(scopeKey: string): Promise<void> {
    const release = await this.acquireLock();
    try {
      this.scopedFailureCounters.delete(scopeKey);
    } finally {
      release();
    }
  }
}
