/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {BaseNode} from './base_node.js';
import {
  DynamicNodeFailError,
  isDynamicNodeFailError,
  isNodeInterruptedError,
} from './errors.js';
import {NodeContext, NodeResult} from './node_context.js';
import {executeChildNode} from './node_runner.js';
import {createNodeState} from './node_state.js';
import {NodeStatus} from './node_status.js';
import {
  DynamicNodeRun,
  DynamicNodeState,
  ScheduleDynamicNode,
  ScheduleDynamicNodeOptions,
} from './schedule_dynamic_node.js';
import {
  eventsForCurrentRun,
  isFastForwardable,
  makeFastForwardResult,
  reconstructNodeStatesByPath,
  type RehydratedNode,
  waitingInterrupts,
} from './utils/rehydration_utils.js';

/**
 * Handles `ctx.runNode()` calls for a {@link Workflow} subtree.
 *
 * Ported (Phase 4 subset) from `google/adk-python`
 * `workflow/_dynamic_node_scheduler.py`. Implemented now: fresh execution and
 * deduplication of concurrent calls to the same node path. Resumption from
 * session events (rehydration + replay interception) is added in Phase 5 at the
 * marked hook point.
 */
export class DynamicNodeScheduler implements ScheduleDynamicNode {
  /**
   * @param state Shared dynamic-node bookkeeping for this workflow subtree.
   * @param abortSignal Workflow-scoped cancellation signal, forwarded to each
   *   dynamic child so a workflow shutting down on error can cancel in-flight
   *   `ctx.runNode()` children too.
   */
  constructor(
    private readonly state: DynamicNodeState,
    private readonly abortSignal?: AbortSignal,
  ) {}

  /**
   * Runs a `ctx.runNode()` call and reports any interrupt it is still waiting
   * on to the caller's own context.
   *
   * A child's interrupt is the caller's problem: the caller cannot produce a
   * trustworthy result until the human answers, and until the engine knows the
   * caller is waiting it marks it COMPLETED and schedules its successor —
   * which then runs on the `undefined` the caller returned when it bailed out.
   * `ParallelWorker` has always copied its items' interrupt ids onto its own
   * context for exactly this reason; doing it here extends that to every
   * caller instead of only the one that remembered.
   *
   * Only unresolved interrupts arrive here. A child fast-forwarded from a
   * checkpoint, or handed a resolved reply as its output, reports none.
   */
  async schedule(
    ctx: NodeContext,
    node: BaseNode,
    input: unknown,
    options: ScheduleDynamicNodeOptions,
  ): Promise<NodeContext | NodeResult> {
    const result = await this.scheduleRun(ctx, node, input, options);
    for (const id of result.interruptIds) {
      if (!ctx.interruptIds.includes(id)) {
        ctx.interruptIds.push(id);
      }
    }
    return result;
  }

  private async scheduleRun(
    ctx: NodeContext,
    node: BaseNode,
    input: unknown,
    options: ScheduleDynamicNodeOptions,
  ): Promise<NodeContext | NodeResult> {
    const name = options.nodeName ?? node.name;
    const runId = options.runId;
    const nodePath = ctx.nodePath
      ? `${ctx.nodePath}.${name}@${runId}`
      : `${name}@${runId}`;

    const existing = this.state.runs.get(nodePath);
    if (existing?.task) {
      // Deduplicate concurrent calls: await the in-flight task.
      return existing.task;
    }
    if (existing?.result) {
      // Already settled this turn without executing its body. Re-running it
      // here would discard the recorded run and duplicate its side effects.
      return this.handBack(ctx, existing.result, options);
    }

    // Cross-turn resume: rehydrate this dynamic run from the events of the run
    // still in progress (a run that already completed must not be replayed).
    if (!this.state.runs.has(nodePath)) {
      const prior = reconstructNodeStatesByPath(
        eventsForCurrentRun(ctx.session?.events ?? [], ctx.invocationId),
        ctx.invocationId,
      ).get(nodePath);
      if (prior && isFastForwardable(prior)) {
        // Completed in a prior turn -> return cached output, do not re-execute.
        // `rerunOnResume` is deliberately not consulted, as in the static twin
        // (`Workflow.startNodeTask`): it says what to do with an interrupt the
        // node is still waiting on, and `isFastForwardable` has already ruled
        // a waiting node out. Consulted here it would replay the whole run.
        return this.completeWithoutRunning(
          ctx,
          {nodePath, runId, options},
          makeFastForwardResult(ctx, prior),
        );
      }
      // An interrupt of this child is still unanswered: it keeps waiting on it
      // rather than running again and asking a second time, as in the static
      // twin (`Workflow.startNodeTask`). For a `ParallelWorker`, that keeps an
      // item waiting while another item's answer arrives.
      const waitingOn = waitingInterrupts(
        prior,
        node.rerunOnResume,
        ctx.resumeInputs,
      );
      if (waitingOn) {
        return this.keepWaiting(
          ctx,
          {nodePath, runId, options},
          {
            output: undefined,
            route: undefined,
            branch: prior!.branch ?? ctx.branch,
            interruptIds: waitingOn,
          },
        );
      }
      // Resume with rerunOnResume=false: a child that interrupted last turn
      // (raised interrupts, produced no output) does NOT re-run its body. It
      // completes with the resolved resume value(s) as its output, which
      // `ctx.runNode()` hands back to the caller. Mirrors the static-graph
      // handoff in `Workflow.startNodeTask`; without it such a child re-runs,
      // raises a brand-new interrupt, and the workflow can never resume.
      const handoff = this.resumeHandoff(ctx, node, prior);
      if (handoff) {
        return this.completeWithoutRunning(
          ctx,
          {nodePath, runId, options},
          handoff,
        );
      }
      // Otherwise (a rerunOnResume child with some or all of its interrupts
      // answered): resume inputs were already merged into ctx.resumeInputs by
      // the Workflow; fall through to a fresh run.
    }

    return this.runFresh(ctx, node, input, name, runId, nodePath, options);
  }

  /**
   * Books a dynamic run that completed WITHOUT executing its body — either
   * fast-forwarded from a cached output or handed the resolved resume value —
   * and returns `result` for `ctx.runNode()` to give back to the caller.
   */
  private completeWithoutRunning(
    ctx: NodeContext,
    run: {
      nodePath: string;
      runId: string;
      options: ScheduleDynamicNodeOptions;
    },
    result: NodeResult,
  ): NodeResult {
    this.state.runs.set(run.nodePath, {
      state: createNodeState({
        status: NodeStatus.COMPLETED,
        runId: run.runId,
        parentRunId: ctx.runId,
      }),
      output: result.output,
      result,
    });
    return this.handBack(ctx, result, run.options);
  }

  /**
   * Books a dynamic run that keeps waiting on interrupts from a prior turn
   * WITHOUT executing its body, and returns `result` (which carries those
   * interrupt ids) for `ctx.runNode()` to report to the caller.
   */
  private keepWaiting(
    ctx: NodeContext,
    run: {
      nodePath: string;
      runId: string;
      options: ScheduleDynamicNodeOptions;
    },
    result: NodeResult,
  ): NodeResult {
    this.state.runs.set(run.nodePath, {
      state: createNodeState({
        status: NodeStatus.WAITING,
        runId: run.runId,
        parentRunId: ctx.runId,
        interrupts: [...result.interruptIds],
      }),
      result,
    });
    result.interruptIds.forEach((id) => this.state.interruptIds.add(id));
    return this.handBack(ctx, result, run.options);
  }

  /**
   * Applies a settled result to the caller's context and returns it, so a first
   * call and a repeat call for the same path are indistinguishable.
   */
  private handBack(
    ctx: NodeContext,
    result: NodeResult,
    options: ScheduleDynamicNodeOptions,
  ): NodeResult {
    if (options.useAsOutput) {
      ctx.output = result.output;
      ctx.route = result.route;
    }
    return result;
  }

  /**
   * Builds the completion result for a child that interrupted in a prior turn
   * and whose interrupts are now all resolved, or `undefined` when the child is
   * not in that state (so the caller falls through to a fresh run).
   */
  private resumeHandoff(
    ctx: NodeContext,
    node: BaseNode,
    prior: RehydratedNode | undefined,
  ): NodeResult | undefined {
    if (
      !prior ||
      node.rerunOnResume ||
      prior.output !== undefined ||
      prior.interruptIds.size === 0
    ) {
      return undefined;
    }
    const values = [...prior.interruptIds].map((id) =>
      Object.hasOwn(ctx.resumeInputs, id) ? ctx.resumeInputs[id] : undefined,
    );
    if (!values.every((value) => value !== undefined)) {
      return undefined;
    }
    return {
      output: values.length === 1 ? values[0] : values,
      route: undefined,
      branch: prior.branch ?? ctx.branch,
      interruptIds: [],
    };
  }

  private async runFresh(
    ctx: NodeContext,
    node: BaseNode,
    input: unknown,
    name: string,
    runId: string,
    nodePath: string,
    options: ScheduleDynamicNodeOptions,
  ): Promise<NodeContext> {
    const run: DynamicNodeRun = {
      state: createNodeState({
        status: NodeStatus.RUNNING,
        input,
        runId,
        parentRunId: ctx.runId,
      }),
    };
    this.state.runs.set(nodePath, run);

    run.task = executeChildNode({
      parent: ctx,
      node,
      input,
      abortSignal: this.abortSignal,
      options: {
        nodeName: name,
        runId,
        overrideNodePath: nodePath,
        useAsOutput: options.useAsOutput,
        useSubBranch: options.useSubBranch,
        overrideBranch: options.overrideBranch,
        overrideIsolationScope: options.overrideIsolationScope,
      },
    });

    let childCtx: NodeContext;
    try {
      childCtx = await run.task;
    } catch (err) {
      if (isNodeInterruptedError(err) || isDynamicNodeFailError(err)) {
        throw err;
      }
      run.state.status = NodeStatus.FAILED;
      const error = err instanceof Error ? err : new Error(String(err));
      throw new DynamicNodeFailError({
        message: `Dynamic node ${name} failed: ${error.message}`,
        error,
        errorNodePath: nodePath,
      });
    }
    this.recordResult(run, childCtx, node);
    return childCtx;
  }

  private recordResult(
    run: DynamicNodeRun,
    childCtx: NodeContext,
    node: BaseNode,
  ): void {
    if (childCtx.interruptIds.length > 0) {
      run.state.status = NodeStatus.WAITING;
      run.state.interrupts = [...childCtx.interruptIds];
      childCtx.interruptIds.forEach((id) => this.state.interruptIds.add(id));
    } else if (
      node.waitForOutput &&
      childCtx.output === undefined &&
      childCtx.route === undefined
    ) {
      run.state.status = NodeStatus.WAITING;
    } else {
      run.state.status = NodeStatus.COMPLETED;
      run.output = childCtx.output;
    }
  }
}
