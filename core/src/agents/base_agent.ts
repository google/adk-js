/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Content} from '@google/genai';

import {createEvent, Event} from '../events/event.js';
import {
  createEventActions,
  isDefaultEventActions,
} from '../events/event_actions.js';

import {recordAgentInvocation} from '../telemetry/api/instrumentation.js';
import {Aclosing} from '../utils/context_utils.js';
import {isInvocationCancellation, toError} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {BaseNode, BaseNodeConfig} from '../workflow/base_node.js';
import type {NodeContext} from '../workflow/node_context.js';
import {Context} from './context.js';
import {
  type BaseAgentState,
  createBaseAgentState,
  InvocationContext,
} from './invocation_context.js';

export {createBaseAgentState};
export type {BaseAgentState};

/**
 * A single callback function for an agent.
 */
export type SingleAgentCallback = (
  context: Context,
) => Promise<Content | undefined> | (Content | undefined);

/**
 * Type for before agent callbacks, which can be a single callback or
 * an array of callbacks.
 */
export type BeforeAgentCallback = SingleAgentCallback | SingleAgentCallback[];

/**
 * Type for after agent callbacks, which can be a single callback or
 * an array of callbacks.
 */
export type AfterAgentCallback = SingleAgentCallback | SingleAgentCallback[];

/**
 * The config of a base agent.
 *
 * Extends {@link BaseNodeConfig}, so every agent also accepts the node-level
 * options — `retryConfig`, `timeout`, `inputSchema`, `outputSchema`,
 * `stateSchema`, `rerunOnResume`, `waitForOutput` — which apply when the agent
 * runs inside a workflow.
 */
export interface BaseAgentConfig extends BaseNodeConfig {
  name: string;
  description?: string;
  parentAgent?: BaseAgent;
  subAgents?: BaseAgent[];
  beforeAgentCallback?: BeforeAgentCallback;
  afterAgentCallback?: AfterAgentCallback;
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all BaseAgent instances.
 */
const BASE_AGENT_SIGNATURE_SYMBOL = Symbol.for('google.adk.baseAgent');

/**
 * Type guard to check if an object is an instance of BaseAgent.
 * @param obj The object to check.
 * @returns True if the object is an instance of BaseAgent, false otherwise.
 */
export function isBaseAgent(obj: unknown): obj is BaseAgent {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    BASE_AGENT_SIGNATURE_SYMBOL in obj &&
    obj[BASE_AGENT_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Base class for all agents in Agent Development Kit.
 *
 * The class is generic over its config type so that {@link clone} can be typed
 * per subclass (e.g. `LlmAgent.clone({instruction})`). The default keeps bare
 * `BaseAgent` references valid as `BaseAgent<BaseAgentConfig>`.
 *
 * An agent **is** a {@link BaseNode}, so any agent can be dropped straight into
 * a workflow graph without a wrapper — mirroring adk-python, where
 * `BaseAgent(BaseNode)`. {@link runImpl} bridges the two contracts: the node
 * runner calls it, and it delegates to the agent's own {@link runAsync}.
 */
export abstract class BaseAgent<
  TConfig extends BaseAgentConfig = BaseAgentConfig,
> extends BaseNode {
  /**
   * A unique symbol to identify ADK agent classes.
   */
  readonly [BASE_AGENT_SIGNATURE_SYMBOL] = true;

  /**
   * The config this agent was constructed from.
   *
   * Stored so {@link clone} can rebuild the agent by re-running the concrete
   * constructor with overrides applied, which re-derives all state correctly
   * instead of copying an already-mutated instance. Shallow-copied so later
   * external mutation of the caller's object does not leak into clones.
   */
  protected readonly config: TConfig;

  /**
   * The agent's name.
   * Agent name must be a JS identifier and unique within the agent tree.
   * Agent name cannot be "user", since it's reserved for end-user's input.
   */
  readonly name: string;

  // `description` is inherited from BaseNode, which declares it `string` and
  // defaults it to ''. It used to be `string | undefined` here; every consumer
  // already coalesced (`agent.description || ''`), so the default is
  // equivalent for them.

  /**
   * Root agent of this agent.
   * Computed dynamically by traversing up the parent chain.
   */
  get rootAgent(): BaseAgent {
    return getRootAgent(this);
  }

  /**
   * The parent agent of this agent.
   *
   * Note that an agent can ONLY be added as sub-agent once.
   *
   * If you want to add one agent twice as sub-agent, consider to create two
   * agent instances with identical config, but with different name and add them
   * to the agent tree.
   *
   * The parent agent is the agent that created this agent.
   */
  parentAgent?: BaseAgent;

  /**
   * The sub-agents of this agent.
   */
  readonly subAgents: BaseAgent[];

  /**
   * Callback or list of callbacks to be invoked before the agent run.
   *
   * When a list of callbacks is provided, the callbacks will be called in the
   * order they are listed until a callback does not return undefined.
   *
   * Each callback takes a single {@link Context} argument. Returning `Content`
   * skips this agent's own run — its `runAsyncImpl` body and its
   * `afterAgentCallback` — and emits the returned content as this agent's
   * response; return `undefined` to let the run proceed.
   *
   * That skip is scoped to this agent. It sets `endInvocation` on the
   * invocation context the agent created for itself, which is a copy of its
   * parent's, so callers above are unaffected: a `SequentialAgent` still runs
   * the remaining sub-agents.
   */
  readonly beforeAgentCallback: SingleAgentCallback[];

  /**
   * Callback or list of callbacks to be invoked after the agent run.
   *
   * When a list of callbacks is provided, the callbacks will be called in the
   * order they are listed until a callback does not return undefined.
   *
   * Each callback takes a single {@link Context} argument. Returning `Content`
   * appends an additional event with the provided content to the event history
   * as an additional agent response; return `undefined` to leave the response
   * as the agent produced it.
   */
  readonly afterAgentCallback: SingleAgentCallback[];

  constructor(config: BaseAgentConfig) {
    // An agent name is stricter than a node name (a JS identifier, and never
    // "user"), so it is validated here and handed to BaseNode already checked.
    const validatedName = validateAgentName(config.name);
    super({...config, name: validatedName});
    // Captures every field the concrete subclass passed to super(...), even
    // though the parameter is typed BaseAgentConfig, so clone() can rebuild it.
    this.config = {...config} as TConfig;
    this.name = validatedName;
    this.parentAgent = config.parentAgent;
    this.subAgents = config.subAgents || [];
    this.beforeAgentCallback = getCannonicalCallback(
      config.beforeAgentCallback,
    );
    this.afterAgentCallback = getCannonicalCallback(config.afterAgentCallback);

    warnDuplicateSubAgentNames(this.subAgents, this.name);
    this.setParentAgentForSubAgents();
  }

  /**
   * Loads this agent's serialized checkpoint state from the invocation context.
   *
   * @param ctx The invocation context.
   * @returns A shallow copy of the stored state if present, otherwise `undefined`.
   */
  protected loadAgentState(ctx: InvocationContext): BaseAgentState | undefined;
  /**
   * Loads and parses this agent's serialized checkpoint state from the
   * invocation context.
   *
   * @param ctx The invocation context.
   * @param parseState Parser that validates or normalizes a copy of the stored state.
   * @returns The parsed state if present, otherwise `undefined`.
   */
  protected loadAgentState<S extends object>(
    ctx: InvocationContext,
    parseState: (raw: BaseAgentState) => S,
  ): S | undefined;
  protected loadAgentState<S extends object = BaseAgentState>(
    ctx: InvocationContext,
    parseState?: (raw: BaseAgentState) => S,
  ): S | BaseAgentState | undefined {
    if (!ctx.agentStates || !Object.hasOwn(ctx.agentStates, this.name)) {
      return undefined;
    }
    const rawState = ctx.agentStates[this.name];
    if (rawState == null) {
      return undefined;
    }
    const stateCopy = createBaseAgentState(rawState);
    return parseState ? parseState(stateCopy) : stateCopy;
  }

  /**
   * Creates an event carrying this agent's current serialized state and
   * end-of-agent flag from the invocation context.
   *
   * @param ctx The invocation context.
   * @returns A checkpoint event for this agent.
   */
  protected createAgentStateEvent(ctx: InvocationContext): Event {
    const eventActions = createEventActions();
    if (ctx.agentStates && Object.hasOwn(ctx.agentStates, this.name)) {
      const agentState = ctx.agentStates[this.name];
      if (agentState != null) {
        eventActions.agentState = createBaseAgentState(agentState);
      }
    }
    if (
      ctx.endOfAgents &&
      Object.hasOwn(ctx.endOfAgents, this.name) &&
      ctx.endOfAgents[this.name]
    ) {
      eventActions.endOfAgent = true;
    }
    return createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      branch: ctx.branch,
      actions: eventActions,
    });
  }

  /**
   * Creates a copy of this agent with the given config fields overridden.
   *
   * The clone is a detached root: its `parentAgent` is always `undefined`.
   * Sub-agents are recursively cloned (and re-parented to the clone) unless
   * `subAgents` is overridden. Rebuilding via the concrete constructor
   * re-derives all state, so a cloned `LlmAgent` gets a fresh
   * `requestProcessors` array rather than sharing the original's.
   * See google/adk-js#534.
   *
   * @param overrides Config fields to override on the clone. Overriding
   *     `parentAgent` is rejected: parentage is assigned only when a parent
   *     agent is constructed with its sub-agents.
   * @returns A new detached agent instance of the same concrete class.
   */
  clone(overrides?: Partial<TConfig>): this {
    if (overrides && 'parentAgent' in overrides) {
      throw new Error(
        'Cannot update `parentAgent` field in clone. Parent agent is set ' +
          'only when the parent agent is instantiated with the sub-agents.',
      );
    }

    const merged: TConfig = {...this.config, ...overrides};

    // A clone is always a detached root; the rebuilt parent constructor
    // re-parents any cloned children.
    merged.parentAgent = undefined;

    // Shallow-copy any array-typed field not provided in overrides so the
    // clone never shares a mutable array (e.g. `tools`) with the original.
    const mergedRecord = merged as Record<string, unknown>;
    for (const key of Object.keys(mergedRecord)) {
      if (key === 'subAgents' || (overrides && key in overrides)) {
        continue;
      }
      const value = mergedRecord[key];
      if (Array.isArray(value)) {
        mergedRecord[key] = value.slice();
      }
    }

    // Recursively clone sub-agents unless explicitly overridden, so the rebuilt
    // constructor re-parents fresh, unparented children instead of throwing
    // "already has a parent agent".
    if (!overrides || !('subAgents' in overrides)) {
      merged.subAgents = this.subAgents.map((subAgent) => subAgent.clone());
    }

    const ctor = this.constructor as new (config: TConfig) => this;
    return new ctor(merged);
  }

  /**
   * Entry method to run an agent via text-based conversation.
   *
   * @param parentContext The invocation context of the parent agent.
   * @yields The events generated by the agent.
   * @returns An AsyncGenerator that yields the events generated by the agent.
   */
  async *runAsync(
    parentContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const agentCtx = this;
    yield* recordAgentInvocation(
      {agent: this, invocationContext: parentContext},
      async function* () {
        const context = agentCtx.createInvocationContext(parentContext);

        try {
          const beforeAgentCallbackEvent =
            await agentCtx.handleBeforeAgentCallback(context);
          if (beforeAgentCallbackEvent) {
            yield beforeAgentCallbackEvent;
          }

          if (context.endInvocation || parentContext.abortSignal?.aborted) {
            return;
          }

          for await (const event of new Aclosing(
            agentCtx.runAsyncImpl(context),
          )) {
            yield event;
          }

          if (context.endInvocation || parentContext.abortSignal?.aborted) {
            return;
          }

          const afterAgentCallbackEvent =
            await agentCtx.handleAfterAgentCallback(context);
          if (afterAgentCallbackEvent) {
            yield afterAgentCallbackEvent;
          }
        } catch (error) {
          if (!isInvocationCancellation(error, context.abortSignal)) {
            await agentCtx.handleAgentErrorCallback(context, error);
          }
          throw error;
        }
      },
    );
  }

  /**
   * Runs this agent as a workflow node.
   *
   * The node runner calls this; it delegates to {@link runAsync}, so an agent
   * behaves identically whether it is run directly or as a node. Mirrors
   * adk-python `BaseAgent._run_impl`.
   *
   * The invocation context comes from {@link NodeContext.getInvocationContext}
   * rather than the raw field, so the agent runs against whatever view of the
   * session the workflow wants it to see.
   *
   * Unlike adk-python's `_run_impl`, nothing is stamped onto the events here.
   * Python has to fix up the author and the node path because it authors
   * in-workflow events as the workflow itself; the TypeScript node runner
   * already owns both (`enrichEvent` keeps an author the node set, and always
   * stamps the true node path), so repeating it would be dead code.
   *
   * `nodeInput` is intentionally unused: an agent's input is its conversation,
   * which the workflow supplies through the session. A node that needs to read
   * its input — an `LlmAgent` injecting it into the prompt, say — does so in
   * its own wrapper.
   */
  protected async *runImpl(
    ctx: NodeContext,
    _nodeInput: unknown,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsync(ctx.getInvocationContext());
  }

  /**
   * Entry method to run an agent via video/audio-based conversation.
   *
   * @param parentContext The invocation context of the parent agent.
   * @yields The events generated by the agent.
   * @returns An AsyncGenerator that yields the events generated by the agent.
   */
  async *runLive(
    parentContext: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const agentCtx = this;
    yield* recordAgentInvocation(
      {agent: this, invocationContext: parentContext},
      async function* () {
        const context = agentCtx.createInvocationContext(parentContext);

        try {
          const beforeAgentCallbackEvent =
            await agentCtx.handleBeforeAgentCallback(context);
          if (beforeAgentCallbackEvent) {
            yield beforeAgentCallbackEvent;
          }

          if (context.endInvocation || parentContext.abortSignal?.aborted) {
            return;
          }

          for await (const event of new Aclosing(
            agentCtx.runLiveImpl(context),
          )) {
            yield event;
          }

          if (context.endInvocation || parentContext.abortSignal?.aborted) {
            return;
          }

          const afterAgentCallbackEvent =
            await agentCtx.handleAfterAgentCallback(context);
          if (afterAgentCallbackEvent) {
            yield afterAgentCallbackEvent;
          }
        } catch (error) {
          if (!isInvocationCancellation(error, context.abortSignal)) {
            await agentCtx.handleAgentErrorCallback(context, error);
          }
          throw error;
        }
      },
    );
  }

  /** Reports execution failures without replacing the original thrown value. */
  private async handleAgentErrorCallback(
    invocationContext: InvocationContext,
    error: unknown,
  ): Promise<void> {
    try {
      await invocationContext.pluginManager.runOnAgentErrorCallback({
        agent: this,
        callbackContext: new Context({invocationContext}),
        error: toError(error),
      });
    } catch (callbackError) {
      logger.error(
        'Agent error notification failed; preserving the original error.',
        callbackError,
      );
    }
  }

  /**
   * Core logic to run this agent via text-based conversation.
   *
   * @param context The invocation context of the agent.
   * @yields The events generated by the agent.
   * @returns An AsyncGenerator that yields the events generated by the agent.
   */
  protected abstract runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void>;

  /**
   * Core logic to run this agent via video/audio-based conversation.
   *
   * @param context The invocation context of the agent.
   * @yields The events generated by the agent.
   * @returns An AsyncGenerator that yields the events generated by the agent.
   */
  protected abstract runLiveImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void>;

  /**
   * Finds the agent with the given name in this agent and its descendants.
   *
   * @param name The name of the agent to find.
   * @return The agent with the given name, or undefined if not found.
   */
  findAgent(name: string): BaseAgent | undefined {
    if (this.name === name) {
      return this;
    }

    return this.findSubAgent(name);
  }

  /**
   * Finds the agent with the given name in this agent's descendants.
   *
   * @param name The name of the agent to find.
   * @return The agent with the given name, or undefined if not found.
   */
  findSubAgent(name: string): BaseAgent | undefined {
    for (const subAgent of this.subAgents) {
      const result = subAgent.findAgent(name);
      if (result) {
        return result;
      }
    }

    return undefined;
  }

  /**
   * Returns whether this agent exposes a `NodeTool` (or auto-wrapped node)
   * with the given tool name.
   *
   * @internal
   */
  isNodeToolName(_toolName: string): boolean {
    return false;
  }

  /**
   * Creates an invocation context for this agent.
   *
   * @param parentContext The invocation context of the parent agent.
   * @return The invocation context for this agent.
   */
  protected createInvocationContext(
    parentContext: InvocationContext,
  ): InvocationContext {
    return new InvocationContext({
      ...parentContext,
      agent: this,
      canonicalToolsCache: undefined,
    });
  }

  /**
   * The resolved beforeAgentCallback field as an array of SingleAgentCallback.
   *
   * This getter is only for use by Agent Development Kit.
   */
  get canonicalBeforeAgentCallbacks(): SingleAgentCallback[] {
    return this.beforeAgentCallback;
  }

  /**
   * The resolved afterAgentCallback field as an array of SingleAgentCallback.
   *
   * This getter is only for use by Agent Development Kit.
   */
  get canonicalAfterAgentCallbacks(): SingleAgentCallback[] {
    return this.afterAgentCallback;
  }

  /**
   * Runs the before agent callback if it exists.
   *
   * @param invocationContext The invocation context of the agent.
   * @return The event to return to the user, or undefined if no event is
   *     generated.
   */
  protected async handleBeforeAgentCallback(
    invocationContext: InvocationContext,
  ): Promise<Event | undefined> {
    const hasPlugins = Boolean(invocationContext.pluginManager?.hasPlugins);
    if (!hasPlugins && this.canonicalBeforeAgentCallbacks.length === 0) {
      return undefined;
    }

    const callbackContext = new Context({invocationContext});
    let content = hasPlugins
      ? await invocationContext.pluginManager.runBeforeAgentCallback({
          agent: this,
          callbackContext,
        })
      : undefined;

    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    if (!content) {
      for (const callback of this.canonicalBeforeAgentCallbacks) {
        content = await callback(callbackContext);

        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        if (content) {
          break;
        }
      }
    }

    if (content) {
      invocationContext.endInvocation = true;

      return createEvent({
        invocationId: invocationContext.invocationId,
        author: this.name,
        branch: invocationContext.branch,
        content,
        actions: callbackContext.eventActions,
      });
    }

    if (
      callbackContext.state.hasDelta() ||
      !isDefaultEventActions(callbackContext.eventActions)
    ) {
      return createEvent({
        invocationId: invocationContext.invocationId,
        author: this.name,
        branch: invocationContext.branch,
        actions: callbackContext.eventActions,
      });
    }

    return undefined;
  }

  /**
   * Runs the after agent callback if it exists.
   *
   * @param invocationContext The invocation context of the agent.
   * @return The event to return to the user, or undefined if no event is
   *     generated.
   */
  protected async handleAfterAgentCallback(
    invocationContext: InvocationContext,
  ): Promise<Event | undefined> {
    const hasPlugins = Boolean(invocationContext.pluginManager?.hasPlugins);
    if (!hasPlugins && this.canonicalAfterAgentCallbacks.length === 0) {
      return undefined;
    }

    const callbackContext = new Context({invocationContext});
    let content = hasPlugins
      ? await invocationContext.pluginManager.runAfterAgentCallback({
          agent: this,
          callbackContext,
        })
      : undefined;

    if (invocationContext.abortSignal?.aborted) {
      return;
    }

    if (!content) {
      for (const callback of this.canonicalAfterAgentCallbacks) {
        content = await callback(callbackContext);

        if (invocationContext.abortSignal?.aborted) {
          return;
        }

        if (content) {
          break;
        }
      }
    }

    if (content) {
      return createEvent({
        invocationId: invocationContext.invocationId,
        author: this.name,
        branch: invocationContext.branch,
        content,
        actions: callbackContext.eventActions,
      });
    }

    if (
      callbackContext.state.hasDelta() ||
      !isDefaultEventActions(callbackContext.eventActions)
    ) {
      return createEvent({
        invocationId: invocationContext.invocationId,
        author: this.name,
        branch: invocationContext.branch,
        actions: callbackContext.eventActions,
      });
    }

    return undefined;
  }

  private setParentAgentForSubAgents(): void {
    for (const subAgent of this.subAgents) {
      if (subAgent.parentAgent) {
        throw new Error(
          `Agent "${
            subAgent.name
          }" already has a parent agent, current parent: "${
            subAgent.parentAgent.name
          }", trying to add: "${this.name}"`,
        );
      }

      subAgent.parentAgent = this;
    }
  }
}

/**
 * Validates that an agent name is an identifier (letters, digits, `_`, `$`, and
 * `-`, starting with a letter, `_`, or `$`) and not the reserved name `'user'`.
 *
 * @param name The name of the agent.
 * @returns The validated agent name.
 */
export function validateAgentName(name: string): string {
  if (typeof name !== 'string' || !isIdentifier(name)) {
    throw new Error(
      `Found invalid agent name: "${
        name
      }". Agent name must be a valid identifier. It should start with a letter (a-z, A-Z) or an underscore (_), and can only contain letters, digits (0-9), underscores, and hyphens.`,
    );
  }

  if (name === 'user') {
    throw new Error(
      `Agent name cannot be 'user'. 'user' is reserved for end-user's input.`,
    );
  }

  return name;
}

function collectSubtreeNames(root: BaseAgent): Set<string> {
  const names = new Set<string>();
  const visited = new Set<BaseAgent>();
  const stack: BaseAgent[] = [root];
  while (stack.length > 0) {
    const agent = stack.pop();
    if (!agent || visited.has(agent)) continue;
    visited.add(agent);
    if (typeof agent.name === 'string') names.add(agent.name);
    if (Array.isArray(agent.subAgents)) stack.push(...agent.subAgents);
  }
  return names;
}

function warnDuplicateSubAgentNames(
  subAgents: readonly BaseAgent[],
  parentName: string,
): void {
  const seenNames = new Set<string>();
  const duplicates = new Set<string>();
  for (const subAgent of subAgents) {
    for (const name of collectSubtreeNames(subAgent)) {
      if (seenNames.has(name)) {
        duplicates.add(name);
      } else {
        seenNames.add(name);
      }
    }
  }
  if (seenNames.has(parentName)) duplicates.add(parentName);
  if (duplicates.size === 0) return;
  const duplicateNames = [...duplicates]
    .sort()
    .map((name) => `\`${name}\``)
    .join(', ');
  logger.warn(
    `Found duplicate agent names: ${duplicateNames}. All agents in the tree must have unique names. findAgent() returns the first match in a depth-first walk.`,
  );
}

/**
 * Checks if the given string is a valid identifier.
 *
 * @param str The string to check.
 * @return True if the string is a valid identifier, false otherwise.
 */
function isIdentifier(str: string): boolean {
  return /^[\p{ID_Start}$_][\p{ID_Continue}$_-]*$/u.test(str);
}

/**
 * Gets the root agent of the given agent.
 *
 * @param rootAgent The root agent to get the root agent of.
 * @return The root agent.
 */
function getRootAgent(rootAgent: BaseAgent): BaseAgent {
  while (rootAgent.parentAgent) {
    rootAgent = rootAgent.parentAgent;
  }

  return rootAgent;
}

/**
 * Gets the canonical callback from the given callback.
 *
 * @param callbacks The callback or list of callbacks to get the canonical
 *     callback from.
 * @return The canonical callback.
 */
export function getCannonicalCallback<T>(callbacks?: T | T[]): T[] {
  if (!callbacks) {
    return [];
  }

  return Array.isArray(callbacks) ? callbacks : [callbacks];
}
