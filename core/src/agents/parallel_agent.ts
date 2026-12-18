/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../events/event.js';
import {Aclosing} from '../utils/context_utils.js';
import {deprecated} from '../utils/deprecated.js';
import {BaseAgent} from './base_agent.js';
import {
  createBaseAgentState,
  InvocationContext,
  PauseTracker,
} from './invocation_context.js';

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all ParallelAgent instances.
 */
const PARALLEL_AGENT_SIGNATURE_SYMBOL = Symbol.for('google.adk.parallelAgent');

/**
 * Type guard to check if an object is an instance of ParallelAgent.
 * @param obj The object to check.
 * @returns True if the object is an instance of ParallelAgent, false otherwise.
 */
export function isParallelAgent(obj: unknown): obj is ParallelAgent {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    PARALLEL_AGENT_SIGNATURE_SYMBOL in obj &&
    obj[PARALLEL_AGENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * A shell agent that runs its sub-agents in parallel on separate branches.
 *
 * This approach is beneficial for scenarios requiring multiple perspectives or
 * attempts on a single task, such as:
 *
 *  - Running different algorithms simultaneously.
 *  - Generating multiple responses for review by a subsequent evaluation agent.
 *
 * @deprecated Use `Workflow` instead, which expresses the same ordering as a
 * graph and adds routing, retries, HITL and resumability. This class will be
 * removed in a future version. Note that a `Workflow` cannot yet be an
 * `LlmAgent` sub-agent.
 */
@deprecated(
  'ParallelAgent is deprecated in favor of Workflow and will be removed in a' +
    ' future version. Workflow cannot yet be used as an LlmAgent sub-agent.',
)
export class ParallelAgent extends BaseAgent {
  /**
   * A unique symbol to identify ADK parallel agent class.
   */
  readonly [PARALLEL_AGENT_SIGNATURE_SYMBOL] = true;

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (context.abortSignal?.aborted || this.subAgents.length === 0) {
      return;
    }

    const agentState = this.loadAgentState(context, (raw) =>
      createBaseAgentState(raw),
    );
    if (context.isResumable && agentState === undefined) {
      context.setAgentState(this.name, {agentState: createBaseAgentState()});
      yield this.createAgentStateEvent(context);
      if (context.abortSignal?.aborted) {
        return;
      }
    }

    const directSubAgentNames = new Set(
      this.subAgents.map((subAgent) => subAgent.name),
    );
    const branchAbort = createBranchAbort(context.abortSignal);
    let escalated = false;
    const pauseTracker = new PauseTracker();
    try {
      const agentRuns: AsyncGenerator<Event, void, void>[] = [];
      for (const subAgent of this.subAgents) {
        if (agentState === undefined) {
          context.setAgentState(subAgent.name);
          context.resetSubAgentStates(subAgent.name);
        }

        const subAgentCtx = createBranchCtxForSubAgent({
          agent: this,
          subAgent,
          originalContext: context,
          abortSignal: branchAbort.controller.signal,
        });
        const isFinished =
          Object.hasOwn(subAgentCtx.endOfAgents, subAgent.name) &&
          Boolean(subAgentCtx.endOfAgents[subAgent.name]);
        if (!isFinished) {
          agentRuns.push(subAgent.runAsync(subAgentCtx));
        }
      }

      for await (const event of new Aclosing(
        mergeAgentRuns(agentRuns, branchAbort.controller, directSubAgentNames),
      )) {
        if (context.abortSignal?.aborted) {
          return;
        }

        pauseTracker.observe(context, event);
        if (asksThisAgentToExit(event, directSubAgentNames)) {
          escalated = true;
        }
        yield event;

        if (context.abortSignal?.aborted) {
          return;
        }
      }
    } finally {
      branchAbort.dispose();
    }

    if (pauseTracker.shouldPause || context.abortSignal?.aborted) {
      return;
    }

    const allSubAgentsFinished = this.subAgents.every(
      (subAgent) =>
        Object.hasOwn(context.endOfAgents, subAgent.name) &&
        Boolean(context.endOfAgents[subAgent.name]),
    );
    if (context.isResumable && (escalated || allSubAgentsFinished)) {
      context.setAgentState(this.name, {endOfAgent: true});
      yield this.createAgentStateEvent(context);
    }
  }

  // eslint-disable-next-line require-yield
  protected async *runLiveImpl(
    _context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    throw new Error('This is not supported yet for ParallelAgent.');
  }
}

interface BranchAbort {
  readonly controller: AbortController;
  readonly dispose: () => void;
}

/**
 * Creates a branch-scoped `AbortController` chained to `parentSignal` so early
 * consumer exit or sibling failure cancels sibling branches without mutating
 * the parent's `AbortSignal`.
 */
function createBranchAbort(parentSignal?: AbortSignal): BranchAbort {
  const controller = new AbortController();
  if (!parentSignal) {
    return {controller, dispose: () => {}};
  }
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return {controller, dispose: () => {}};
  }
  const onParentAbort = () => {
    controller.abort(parentSignal.reason);
  };
  parentSignal.addEventListener('abort', onParentAbort, {once: true});
  return {
    controller,
    dispose: () => {
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

interface CreateBranchContextParams {
  readonly agent: BaseAgent;
  readonly subAgent: BaseAgent;
  readonly originalContext: InvocationContext;
  readonly abortSignal: AbortSignal;
}

/**
 * Create isolated branch for every sub-agent.
 */
function createBranchCtxForSubAgent({
  agent,
  subAgent,
  originalContext,
  abortSignal,
}: CreateBranchContextParams): InvocationContext {
  const branchSuffix = `${agent.name}.${subAgent.name}`;
  const branch = originalContext.branch
    ? `${originalContext.branch}.${branchSuffix}`
    : branchSuffix;

  return new InvocationContext({
    ...originalContext,
    branch,
    abortSignal,
  });
}

interface AgentRunStep {
  readonly result: IteratorResult<Event, void>;
  readonly index: number;
}

function nextAgentRunStep(
  run: Aclosing<Event, void, void>,
  index: number,
): Promise<AgentRunStep> {
  const promise = run.next().then((result) => ({result, index}));
  // Attach a catch handler immediately so rejections occurring while
  // mergeAgentRuns is suspended at yield or closing another branch do not fire
  // Node's unhandledRejection event before Promise.race observes them.
  void promise.catch(() => {});
  return promise;
}

function asksThisAgentToExit(
  event: Event,
  directSubAgentNames: ReadonlySet<string>,
): boolean {
  return Boolean(
    event.actions.escalate &&
    event.author !== undefined &&
    directSubAgentNames.has(event.author),
  );
}

/**
 * Merges the agent run event generator.
 *
 * This implementation guarantees for each agent, it won't move on until the
 * generated event is processed by upstream runner.
 *
 * @param agentRuns A list of async generators that yield events from each
 *     agent.
 * @param branchAbortController Controller aborted before closing sibling runs
 *     when merging terminates early or due to an error.
 * @param directSubAgentNames Names of direct sub-agents whose escalations
 *     should stop this parallel agent and cancel sibling branches.
 *
 * @yield The next event from the merged generator.
 */
async function* mergeAgentRuns(
  agentRuns: AsyncGenerator<Event, void, void>[],
  branchAbortController: AbortController,
  directSubAgentNames: ReadonlySet<string>,
): AsyncGenerator<Event, void, void> {
  const closingRuns = agentRuns.map((run) => new Aclosing(run));
  const pendingPromises = new Map<number, Promise<AgentRunStep>>();
  let completedNormally = false;

  try {
    for (const [index, run] of closingRuns.entries()) {
      pendingPromises.set(index, nextAgentRunStep(run, index));
    }

    while (pendingPromises.size > 0) {
      const {result, index} = await Promise.race(pendingPromises.values());

      if (result.done) {
        pendingPromises.delete(index);
        await closingRuns[index].close();
        continue;
      }

      yield result.value;
      if (asksThisAgentToExit(result.value, directSubAgentNames)) {
        return;
      }

      pendingPromises.set(index, nextAgentRunStep(closingRuns[index], index));
    }

    completedNormally = true;
  } finally {
    if (!completedNormally) {
      // Abort siblings before awaiting close() so in-flight next() calls waiting
      // on abortSignal unblock rather than queuing return() behind them.
      branchAbortController.abort();
    }
    await Promise.allSettled(closingRuns.map((run) => run.close()));
  }
}
