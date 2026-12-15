/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {Event} from '../events/event.js';
import {FunctionTool} from '../tools/function_tool.js';
import {Aclosing} from '../utils/context_utils.js';
import {deprecated} from '../utils/deprecated.js';
import {logger} from '../utils/logger.js';
import {BaseAgent} from './base_agent.js';
import {
  type BaseAgentState,
  InvocationContext,
  isLastBranchEventPaused,
  PauseTracker,
} from './invocation_context.js';
import {isLlmAgent} from './llm_agent.js';
import {ReadonlyContext} from './readonly_context.js';

/**
 * Serialized checkpoint state for {@link SequentialAgent}.
 */
export interface SequentialAgentState {
  /** The name of the current sub-agent to run. */
  currentSubAgent: string;
}

/**
 * Creates a {@link SequentialAgentState} with default values.
 *
 * @param params Optional partial state overriding defaults.
 * @returns A {@link SequentialAgentState} object.
 */
export function createSequentialAgentState(
  params: Partial<SequentialAgentState> = {},
): SequentialAgentState {
  return {
    currentSubAgent: '',
    ...params,
  };
}

function parseSequentialAgentState(raw: BaseAgentState): SequentialAgentState {
  return createSequentialAgentState({
    currentSubAgent:
      typeof raw['currentSubAgent'] === 'string' ? raw['currentSubAgent'] : '',
  });
}

const TASK_COMPLETED_TOOL_NAME = 'task_completed';

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all SequentialAgent instances.
 */
const SEQUENTIAL_AGENT_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.sequentialAgent',
);

/**
 * Type guard to check if an object is an instance of SequentialAgent.
 * @param obj The object to check.
 * @returns True if the object is an instance of SequentialAgent, false otherwise.
 */
export function isSequentialAgent(obj: unknown): obj is SequentialAgent {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    SEQUENTIAL_AGENT_SIGNATURE_SYMBOL in obj &&
    obj[SEQUENTIAL_AGENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * A shell agent that runs its sub-agents in a sequential order.
 *
 * @deprecated Use `Workflow` instead, which expresses the same ordering as a
 * graph and adds routing, retries, HITL and resumability. This class will be
 * removed in a future version. Note that a `Workflow` cannot yet be an
 * `LlmAgent` sub-agent.
 */
@deprecated(
  'SequentialAgent is deprecated in favor of Workflow and will be removed in a' +
    ' future version. Workflow cannot yet be used as an LlmAgent sub-agent.',
)
export class SequentialAgent extends BaseAgent {
  /**
   * A unique symbol to identify ADK sequential agent class.
   */
  readonly [SEQUENTIAL_AGENT_SIGNATURE_SYMBOL] = true;

  protected async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (context.abortSignal?.aborted || this.subAgents.length === 0) {
      return;
    }

    const agentState = this.loadAgentState(context, parseSequentialAgentState);
    const startIndex = this.getStartIndex(agentState);

    let resumingSubAgent = agentState !== undefined;
    for (let i = startIndex; i < this.subAgents.length; i++) {
      if (context.abortSignal?.aborted) {
        return;
      }

      const subAgent = this.subAgents[i];
      if (!resumingSubAgent) {
        if (context.isResumable) {
          context.setAgentState(this.name, {
            agentState: createSequentialAgentState({
              currentSubAgent: subAgent.name,
            }),
          });
          yield this.createAgentStateEvent(context);
          if (context.abortSignal?.aborted) {
            return;
          }
        }
        context.setAgentState(subAgent.name);
        context.resetSubAgentStates(subAgent.name);
      }

      const pauseTracker = new PauseTracker();
      for await (const event of new Aclosing(subAgent.runAsync(context))) {
        if (context.abortSignal?.aborted) {
          return;
        }

        pauseTracker.observe(context, event);
        yield event;

        if (context.abortSignal?.aborted) {
          return;
        }
      }

      const subAgentEnded =
        Object.hasOwn(context.endOfAgents, subAgent.name) &&
        Boolean(context.endOfAgents[subAgent.name]);
      if (
        pauseTracker.shouldPause ||
        (!subAgentEnded && isLastBranchEventPaused(context))
      ) {
        return;
      }

      resumingSubAgent = false;
    }

    if (context.isResumable && !context.abortSignal?.aborted) {
      context.setAgentState(this.name, {endOfAgent: true});
      yield this.createAgentStateEvent(context);
    }
  }

  private getStartIndex(agentState?: SequentialAgentState): number {
    if (!agentState) {
      return 0;
    }

    if (!agentState.currentSubAgent) {
      return this.subAgents.length;
    }

    const index = this.subAgents.findIndex(
      (subAgent) => subAgent.name === agentState.currentSubAgent,
    );
    if (index === -1) {
      logger.warn(
        `Sub-agent ${agentState.currentSubAgent} was removed so the agent name is not found. Restarting from the beginning.`,
      );
      return 0;
    }
    return index;
  }

  /**
   * Implementation for live SequentialAgent.
   *
   * Compared to the non-live case, live agents process a continuous stream of
   * audio or video, so there is no way to tell if it's finished and should pass
   * to the next agent or not. So we introduce a task_completed() function so
   * the model can call this function to signal that it's finished the task and
   * we can move on to the next agent.
   *
   * @param context The invocation context of the agent.
   */
  protected async *runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    if (context.abortSignal?.aborted || this.subAgents.length === 0) {
      return;
    }

    for (const subAgent of this.subAgents) {
      if (context.abortSignal?.aborted) {
        return;
      }

      if (isLlmAgent(subAgent)) {
        const agentTools = await subAgent.canonicalTools(
          new ReadonlyContext(context),
        );
        if (context.abortSignal?.aborted) {
          return;
        }
        const taskCompletedToolAlreadyAdded = agentTools.some(
          (tool) => tool.name === TASK_COMPLETED_TOOL_NAME,
        );

        if (!taskCompletedToolAlreadyAdded) {
          subAgent.tools.push(
            new FunctionTool({
              name: TASK_COMPLETED_TOOL_NAME,
              description: `Signals that the agent has successfully completed the user's question or task.`,
              execute: () => 'Task completion signaled.',
            }),
          );
          subAgent.instruction += `If you finished the user's request according to its description, call the ${
            TASK_COMPLETED_TOOL_NAME
          } function to exit so the next agents can take over. When calling this function, do not generate any text other than the function call.`;
        }
      }
    }

    for (const subAgent of this.subAgents) {
      if (context.abortSignal?.aborted) {
        return;
      }

      for await (const event of new Aclosing(subAgent.runLive(context))) {
        if (context.abortSignal?.aborted) {
          return;
        }

        yield event;

        if (context.abortSignal?.aborted) {
          return;
        }
      }
    }
  }
}
