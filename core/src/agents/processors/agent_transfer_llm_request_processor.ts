/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Event} from '../../events/event.js';
import {appendInstructions, LlmRequest} from '../../models/llm_request.js';
import {EnterpriseWebSearchTool} from '../../tools/enterprise_web_search_tool.js';
import {isGoogleSearchTool} from '../../tools/google_search_tool.js';
import {TransferToAgentTool} from '../../tools/transfer_to_agent_tool.js';
import {isVertexAiSearchTool} from '../../tools/vertex_ai_search_tool.js';
import {supportsBuiltinToolsWithFunctionCalling} from '../../utils/model_name.js';
import {BaseAgent} from '../base_agent.js';
import {Context} from '../context.js';
import {InvocationContext} from '../invocation_context.js';
import {isLlmAgent, LlmAgent} from '../llm_agent.js';
import {BaseLlmRequestProcessor} from './base_llm_processor.js';

const AGENT_TRANSFER_PROCESSOR_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.agentTransferLlmRequestProcessor',
);

/**
 * Checks whether an object is an {@link AgentTransferLlmRequestProcessor}.
 */
export function isAgentTransferLlmRequestProcessor(
  obj: unknown,
): obj is AgentTransferLlmRequestProcessor {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    AGENT_TRANSFER_PROCESSOR_SIGNATURE_SYMBOL in obj &&
    obj[AGENT_TRANSFER_PROCESSOR_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Returns the candidate agents that `agent` may transfer execution to.
 */
export function getTransferTargets(agent: LlmAgent): BaseAgent[] {
  const targets: BaseAgent[] = [];
  targets.push(...agent.subAgents);

  if (!agent.parentAgent || !isLlmAgent(agent.parentAgent)) {
    return targets;
  }

  if (!agent.disallowTransferToParent) {
    targets.push(agent.parentAgent);
  }

  if (!agent.disallowTransferToPeers) {
    targets.push(
      ...agent.parentAgent.subAgents.filter(
        (peerAgent) => peerAgent.name !== agent.name,
      ),
    );
  }

  return targets;
}

/**
 * Returns whether `agent` has at least one reachable transfer target.
 */
export function hasTransferTargets(agent: LlmAgent): boolean {
  return getTransferTargets(agent).length > 0;
}

export function buildTransferTool(
  transferTargets: readonly BaseAgent[],
): TransferToAgentTool {
  if (transferTargets.length === 0) {
    throw new Error('transferTargets must contain at least one agent.');
  }
  return new TransferToAgentTool({
    agentNames: transferTargets.map((target) => target.name),
  });
}

/**
 * Returns an error message when `agent` configures a built-in search tool that
 * cannot be combined with function calling on `model`, or `undefined` when the
 * configuration is compatible.
 */
function getIncompatibleBuiltinToolError(
  agent: LlmAgent,
  model: string | undefined,
): string | undefined {
  if (!agent.tools?.length || supportsBuiltinToolsWithFunctionCalling(model)) {
    return undefined;
  }

  for (const tool of agent.tools) {
    const isGoogleSearch = isGoogleSearchTool(tool);
    if (isGoogleSearch || isVertexAiSearchTool(tool)) {
      if (!tool.bypassMultiToolsLimit) {
        const toolName = isGoogleSearch
          ? 'GoogleSearchTool'
          : 'VertexAiSearchTool';
        return (
          `Agent '${agent.name}' has sub-agent transfer targets but is ` +
          `configured with ${toolName} without bypassMultiToolsLimit: true. ` +
          'Gemini models before 3.0 do not allow built-in search tools to be ' +
          'combined with function calling (agent delegation). To enable both ' +
          'search and sub-agent delegation, use a Gemini 3+ model or set ' +
          `bypassMultiToolsLimit: true on ${toolName}.`
        );
      }
      continue;
    }

    if (tool instanceof EnterpriseWebSearchTool) {
      return (
        `Agent '${agent.name}' has sub-agent transfer targets but is ` +
        'configured with EnterpriseWebSearchTool. Gemini models before 3.0 ' +
        'do not allow EnterpriseWebSearchTool to be combined with function ' +
        'calling (agent delegation). To enable both, use a Gemini 3+ model ' +
        'or move EnterpriseWebSearchTool into a sub-agent.'
      );
    }
  }

  return undefined;
}

/**
 * Augments the {@link LlmRequest} to support agent transfer. When the current
 * agent has reachable transfer targets (sub-agents, peer agents, or a parent
 * agent), this processor registers a `transfer_to_agent` function tool and
 * appends instructions describing each candidate so the model can choose to
 * hand off control.
 */
export class AgentTransferLlmRequestProcessor extends BaseLlmRequestProcessor {
  readonly [AGENT_TRANSFER_PROCESSOR_SIGNATURE_SYMBOL] = true;

  /**
   * Appends transfer instructions and registers the `transfer_to_agent` tool
   * when the agent has reachable transfer targets.
   *
   * On models before Gemini 3.0, throws when the agent combines an unbypassed
   * built-in search tool with direct sub-agent transfer targets, and skips
   * transfer setup when only parent or peer targets are reachable.
   *
   * @param invocationContext - The current invocation context.
   * @param llmRequest - The request to augment with transfer instructions and the transfer tool.
   */
  // eslint-disable-next-line require-yield
  override async *runAsync(
    invocationContext: InvocationContext,
    llmRequest: LlmRequest,
  ): AsyncGenerator<Event, void, void> {
    const agent = invocationContext.agent;
    if (!isLlmAgent(agent)) {
      return;
    }

    const transferTargets = this.getTransferTargets(agent);
    if (!transferTargets.length) {
      return;
    }

    const errMsg = getIncompatibleBuiltinToolError(agent, llmRequest.model);
    if (errMsg) {
      const hasSubAgentTargets = transferTargets.some((target) =>
        agent.subAgents.includes(target),
      );
      if (hasSubAgentTargets) {
        throw new Error(errMsg);
      }
      return;
    }

    const transferTool = buildTransferTool(transferTargets);

    appendInstructions(llmRequest, [
      this.buildTargetAgentsInstructions(
        transferTool.name,
        agent,
        transferTargets,
      ),
    ]);

    const toolContext = new Context({invocationContext});
    await transferTool.processLlmRequest({
      toolContext,
      llmRequest,
    });
  }

  private buildTargetAgentsInfo(targetAgent: BaseAgent): string {
    return `
Agent name: ${targetAgent.name}
Agent description: ${targetAgent.description}
`;
  }

  private buildTargetAgentsInstructions(
    toolName: string,
    agent: LlmAgent,
    targetAgents: BaseAgent[],
  ): string {
    const formattedAgentNames = targetAgents
      .map((targetAgent) => targetAgent.name)
      .sort()
      .map((name) => `\`${name}\``)
      .join(', ');

    let instructions = `
You have a list of other agents to transfer to:

${targetAgents.map((t) => this.buildTargetAgentsInfo(t)).join('\n')}

If you are the best to answer the question according to your description, you
can answer it.

If another agent is better for answering the question according to its
description, call \`${toolName}\` function to transfer the
question to that agent. When transferring, do not generate any text other than
the function call.

**NOTE**: the only available agents for \`${toolName}\` function are
${formattedAgentNames}.
`;

    if (
      agent.parentAgent &&
      isLlmAgent(agent.parentAgent) &&
      !agent.disallowTransferToParent
    ) {
      instructions += `
If neither you nor the other agents are best for the question, transfer to your parent agent ${agent.parentAgent.name}.
`;
    }
    return instructions;
  }

  private getTransferTargets(agent: LlmAgent): BaseAgent[] {
    return getTransferTargets(agent);
  }
}

export const AGENT_TRANSFER_LLM_REQUEST_PROCESSOR =
  new AgentTransferLlmRequestProcessor();
