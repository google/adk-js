/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Content,
  FunctionDeclaration,
  GroundingMetadata,
  Type,
} from '@google/genai';

import {BaseAgent} from '../agents/base_agent.js';
import {
  createContextCacheConfig,
  type ResolvedContextCacheConfig,
} from '../agents/context_cache_config.js';
import {isLlmAgent} from '../agents/llm_agent.js';
import {InMemoryMemoryService} from '../memory/in_memory_memory_service.js';
import {Runner} from '../runner/runner.js';
import {InMemorySessionService} from '../sessions/in_memory_session_service.js';
import {
  defineStateProperty,
  isInternalStateKey,
  publicState,
} from '../sessions/internal_state.js';
import {GoogleLLMVariant} from '../utils/variant_utils.js';

import {State} from '../sessions/state.js';

import {BaseTool, RunAsyncToolRequest} from './base_tool.js';
import {ForwardingArtifactService} from './forwarding_artifact_service.js';

import {Aclosing} from '../utils/context_utils.js';
import {parseWithSchema} from '../utils/schema.js';
import {isZodSchema} from '../utils/simple_zod_to_json.js';

type LlmAgentInstance = typeof isLlmAgent extends (
  obj: unknown,
) => obj is infer T
  ? T
  : never;

function excludeNone<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => excludeNone(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (val !== null && val !== undefined) {
        defineStateProperty(result, key, excludeNone(val));
      }
    }
    return result as T;
  }
  return value;
}

function validateAndStripAgentInput(
  agent: LlmAgentInstance,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('AgentTool input args must be a plain object.');
  }
  const schema = isZodSchema(agent.inputSchema)
    ? agent.inputSchema
    : (agent.inputSchemaSource ?? agent.inputSchema);
  const validated = parseWithSchema(schema, args);
  return excludeNone(validated);
}

function validateAndStripAgentOutput(
  agent: LlmAgentInstance,
  mergedText: string,
): unknown {
  const parsed: unknown = JSON.parse(mergedText);
  const validated =
    typeof agent.validateOutput === 'function'
      ? agent.validateOutput(parsed)
      : parseWithSchema(
          isZodSchema(agent.outputSchema)
            ? agent.outputSchema
            : (agent.outputSchemaSource ?? agent.outputSchema),
          parsed,
        );
  return excludeNone(validated);
}

/**
 * The configuration of the agent tool.
 */
export interface AgentToolConfig {
  /**
   * The reference to the agent instance.
   */
  agent: BaseAgent;

  /**
   * Whether to skip summarization of the agent output.
   */
  skipSummarization?: boolean;

  /**
   * Whether to inherit plugins registered on the parent runner context.
   * Defaults to `true`, so parent plugins observe and gate nested child runs
   * (including {@link ToolCallIntegrityPlugin}). Set to `false` to isolate the
   * child runner and restore plugin-free nested execution.
   */
  includePlugins?: boolean;

  /**
   * Whether to forward `GroundingMetadata` from the last child response event
   * with content into `toolContext.state` at `temp:_adk_grounding_metadata`
   * when present (leaving any prior value unchanged if omitted). Defaults to
   * `false`.
   */
  propagateGroundingMetadata?: boolean;
}

/**
 * A unique symbol to identify ADK agent classes.
 * Defined once and shared by all BaseTool instances.
 */
const AGENT_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.agentTool');

/**
 * Type guard to check if an object is an instance of BaseTool.
 * @param obj The object to check.
 * @returns True if the object is an instance of BaseTool, false otherwise.
 */
export function isAgentTool(obj: unknown): obj is AgentTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    AGENT_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[AGENT_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/** Prefix for framework-managed state keys omitted from child sessions. */
const ADK_STATE_PREFIX = '_adk';

/** Maximum cache TTL in seconds propagated to nested {@link AgentTool} runs. */
const MAX_CHILD_AGENT_CACHE_TTL_SECONDS = 300;

function resolveChildContextCacheConfig(
  parentConfig: ResolvedContextCacheConfig | undefined,
): ResolvedContextCacheConfig | undefined {
  if (parentConfig === undefined) {
    return undefined;
  }
  if (parentConfig.ttlSeconds <= MAX_CHILD_AGENT_CACHE_TTL_SECONDS) {
    return createContextCacheConfig(parentConfig);
  }
  return createContextCacheConfig({
    ...parentConfig,
    ttlSeconds: MAX_CHILD_AGENT_CACHE_TTL_SECONDS,
  });
}

function propagateGroundingMetadataIfPresent(
  state: State,
  shouldPropagate: boolean,
  groundingMetadata: GroundingMetadata | undefined,
): void {
  if (shouldPropagate && groundingMetadata) {
    state.set('temp:_adk_grounding_metadata', groundingMetadata);
  }
}

/**
 * A tool that wraps an agent.
 *
 * This tool allows an agent to be called as a tool within a larger
 * application. The agent's input schema is used to define the tool's input
 * parameters, and the agent's output is returned as the tool's result.
 *
 * Each invocation runs in a fresh ephemeral {@link InMemorySessionService}
 * session inheriting the parent `appName` (falling back to the wrapped agent's
 * name when absent), forwarding non-internal parent state (excluding `temp:`,
 * `_adk*`, and `__adk_internal_*` keys), and merging non-internal, non-`temp:`
 * emitted state deltas back into `toolContext.state`. The child {@link Runner}
 * is closed once on exit, and inherited parent plugins are marked to skip
 * closing when `includePlugins` is enabled.
 *
 * @param config The configuration of the agent tool.
 */
export class AgentTool extends BaseTool {
  /** A unique symbol to identify ADK agent tool class. */
  readonly [AGENT_TOOL_SIGNATURE_SYMBOL] = true;

  private readonly agent: BaseAgent;

  private readonly skipSummarization: boolean;

  private readonly includePlugins: boolean;

  /**
   * Whether `GroundingMetadata` from the last child response event with
   * content is forwarded to `toolContext.state` at
   * `temp:_adk_grounding_metadata`.
   */
  readonly propagateGroundingMetadata: boolean;

  constructor(config: AgentToolConfig) {
    super({
      name: config.agent.name,
      description: config.agent.description || '',
    });
    this.agent = config.agent;
    this.skipSummarization = config.skipSummarization || false;
    this.includePlugins = config.includePlugins ?? true;
    this.propagateGroundingMetadata =
      config.propagateGroundingMetadata ?? false;
  }

  override _getDeclaration(): FunctionDeclaration {
    let declaration: FunctionDeclaration;

    if (isLlmAgent(this.agent) && this.agent.inputSchema) {
      declaration = {
        name: this.name,
        description: this.description,
        // TODO(b/425992518): We should not use the agent's input schema as is.
        // It should be validated and possibly transformed first.
        parameters: this.agent.inputSchema,
      };
    } else {
      declaration = {
        name: this.name,
        description: this.description,
        parameters: {
          type: Type.OBJECT,
          properties: {
            'request': {
              type: Type.STRING,
            },
          },
          required: ['request'],
        },
      };
    }

    if (this.apiVariant !== GoogleLLMVariant.GEMINI_API) {
      const hasOutputSchema = isLlmAgent(this.agent) && this.agent.outputSchema;
      declaration.response = hasOutputSchema
        ? {type: Type.OBJECT}
        : {type: Type.STRING};
    }

    return declaration;
  }

  override async runAsync({
    args,
    toolContext,
  }: RunAsyncToolRequest): Promise<unknown> {
    // Note: skipSummarization is intentionally not propagated to
    // toolContext.actions here. Setting it on the shared EventActions would
    // leak onto the tool-response event returned to the parent agent, causing
    // isFinalResponse() to treat that event as terminal and prematurely
    // terminate the parent's run loop. The sub-agent's output is already
    // returned verbatim below, which is the intended effect of
    // skipSummarization.

    const hasInputSchema = isLlmAgent(this.agent) && this.agent.inputSchema;
    if (hasInputSchema && isLlmAgent(this.agent)) {
      args = validateAndStripAgentInput(this.agent, args);
    }
    const content: Content = {
      role: 'user',
      parts: [
        {
          // TODO(b/425992518): Args should be validated against the agent's
          // input schema before being forwarded.
          text: hasInputSchema
            ? JSON.stringify(args)
            : (args['request'] as string),
        },
      ],
    };

    if (toolContext.abortSignal?.aborted) {
      return '';
    }

    const parentAppName =
      toolContext.invocationContext.appName ??
      toolContext.invocationContext.session?.appName;
    const childAppName = parentAppName ? parentAppName : this.agent.name;

    const runner = new Runner({
      appName: childAppName,
      agent: this.agent,
      artifactService: new ForwardingArtifactService(toolContext),
      sessionService: new InMemorySessionService(),
      memoryService:
        toolContext.invocationContext.memoryService ??
        new InMemoryMemoryService(),
      credentialService: toolContext.invocationContext.credentialService,
      plugins: this.includePlugins
        ? [...(toolContext.invocationContext.pluginManager?.getPlugins() ?? [])]
        : undefined,
      contextCacheConfig: resolveChildContextCacheConfig(
        toolContext.invocationContext.contextCacheConfig,
      ),
    });

    if (this.includePlugins) {
      // Parent runner owns inherited plugins; keep them open once Runner.close()
      // closes its plugin manager.
      runner.pluginManager.setSkipClosingPlugins(true);
    }
    // Guard against double-closing while Runner.runAsync still closes itself in
    // its own finally block.
    let closed = false;
    const baseClose = runner.close.bind(runner);
    runner.close = async () => {
      if (!closed) {
        closed = true;
        await baseClose();
      }
    };

    let lastContent: Content | undefined;
    let lastErrorMessage: string | undefined;
    let lastGroundingMetadata: GroundingMetadata | undefined;
    try {
      // Strip ADK-internal, _adk*, and temp: keys so internal and framework
      // control-plane state stays isolated to its owning session while
      // non-internal app:/user:/session keys propagate into the ephemeral child.
      const parentState = Object.fromEntries(
        Object.entries(publicState(toolContext.state.toRecord())).filter(
          ([key]) =>
            !key.startsWith(State.TEMP_PREFIX) &&
            !key.startsWith(ADK_STATE_PREFIX),
        ),
      );
      const session = await runner.sessionService.createSession({
        appName: childAppName,
        userId: toolContext.invocationContext.userId,
        state: parentState,
      });

      if (toolContext.abortSignal?.aborted) {
        return '';
      }

      for await (const event of new Aclosing(
        runner.runAsync({
          userId: session.userId,
          sessionId: session.id,
          newMessage: content,
          abortSignal: toolContext.abortSignal,
        }),
      )) {
        if (toolContext.abortSignal?.aborted) {
          return;
        }

        if (event.actions.stateDelta) {
          const filteredDelta = Object.fromEntries(
            Object.entries(event.actions.stateDelta).filter(
              ([key]) =>
                !key.startsWith(State.TEMP_PREFIX) && !isInternalStateKey(key),
            ),
          );
          if (Object.keys(filteredDelta).length > 0) {
            toolContext.state.update(filteredDelta);
          }
        }

        if (event.errorMessage) {
          lastErrorMessage = event.errorMessage;
        }
        if (event.content?.parts?.length) {
          lastContent = event.content;
          lastGroundingMetadata = event.groundingMetadata;
        }
      }
    } finally {
      await runner.close();
    }

    if (!lastContent?.parts?.length) {
      return lastErrorMessage ?? '';
    }

    const hasOutputSchema = isLlmAgent(this.agent) && this.agent.outputSchema;
    const mergedText = lastContent.parts
      .filter((part) => !part.thought)
      .map((part) => {
        // Keep code and its output out of the JSON passed to schema validation.
        if (hasOutputSchema || part.text) {
          return part.text;
        }
        const output = part.codeExecutionResult?.output;
        if (!output) {
          return part.executableCode?.code;
        }
        let end = output.length;
        while (end > 0 && output[end - 1] === '\n') {
          end--;
        }
        return output.slice(0, end);
      })
      .filter((text) => text)
      .join('\n');

    if (!mergedText && lastErrorMessage) {
      propagateGroundingMetadataIfPresent(
        toolContext.state,
        this.propagateGroundingMetadata,
        lastGroundingMetadata,
      );
      return lastErrorMessage;
    }

    if (hasOutputSchema && isLlmAgent(this.agent)) {
      const toolResult = validateAndStripAgentOutput(this.agent, mergedText);
      propagateGroundingMetadataIfPresent(
        toolContext.state,
        this.propagateGroundingMetadata,
        lastGroundingMetadata,
      );
      return toolResult;
    }

    // TODO - b/425992518: In case of output schema, the output should be
    // validated against that schema before being returned.
    const toolResult = hasOutputSchema ? JSON.parse(mergedText) : mergedText;
    propagateGroundingMetadataIfPresent(
      toolContext.state,
      this.propagateGroundingMetadata,
      lastGroundingMetadata,
    );
    return toolResult;
  }
}
