/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {LlmAgent} from '../agents/llm_agent.js';
import {BaseLlm} from '../models/base_llm.js';

import {AgentTool, AgentToolConfig} from './agent_tool.js';
import {
  GOOGLE_SEARCH,
  registerGoogleSearchAgentToolFactory,
} from './google_search_tool.js';

const GOOGLE_SEARCH_AGENT_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleSearchAgentTool',
);

/**
 * Configuration options for {@link GoogleSearchAgentTool}.
 */
export interface GoogleSearchAgentToolConfig extends Omit<
  AgentToolConfig,
  'agent' | 'propagateGroundingMetadata'
> {
  /** The Google Search sub-agent wrapped by this tool. */
  agent: LlmAgent;
}

/**
 * Type guard checking whether an object is a {@link GoogleSearchAgentTool}
 * instance.
 */
export function isGoogleSearchAgentTool(
  obj: unknown,
): obj is GoogleSearchAgentTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_SEARCH_AGENT_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[GOOGLE_SEARCH_AGENT_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Creates a sub-agent configured exclusively with {@link GOOGLE_SEARCH} so it
 * can answer queries using built-in Google Search grounding.
 */
export function createGoogleSearchAgent(model: string | BaseLlm): LlmAgent {
  return new LlmAgent({
    name: 'google_search_agent',
    model,
    description:
      'An agent for performing Google search using built-in search grounding',
    instruction:
      'You are a specialized Google search agent.\n\n' +
      'Answer the given search query directly using your built-in Google Search ' +
      'grounding capabilities. Do not attempt to invoke a client-side function call.',
    tools: [GOOGLE_SEARCH],
  });
}

/**
 * Wraps a Google Search sub-agent as an {@link AgentTool} and forwards its
 * `GroundingMetadata` into temporary session state (`temp:_adk_grounding_metadata`).
 */
export class GoogleSearchAgentTool extends AgentTool {
  /** A unique symbol identifying {@link GoogleSearchAgentTool} instances. */
  readonly [GOOGLE_SEARCH_AGENT_TOOL_SIGNATURE_SYMBOL] = true;

  constructor(config: GoogleSearchAgentToolConfig) {
    super({...config, propagateGroundingMetadata: true});
  }
}

registerGoogleSearchAgentToolFactory(
  (model) =>
    new GoogleSearchAgentTool({
      agent: createGoogleSearchAgent(model),
    }),
);
