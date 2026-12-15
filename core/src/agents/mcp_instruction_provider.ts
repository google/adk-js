/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  GetPromptRequest,
  GetPromptResult,
} from '@modelcontextprotocol/sdk/types.js';

import {
  MCPSessionManager,
  type MCPConnectionParams,
} from '../tools/mcp/mcp_session_manager.js';

import type {InstructionProviderObject} from './llm_agent.js';
import type {ReadonlyContext} from './readonly_context.js';

const MCP_INSTRUCTION_PROVIDER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.mcpInstructionProvider',
);

/** Callback that computes prompt arguments from the current read-only context. */
export type McpPromptArgumentsProvider = (
  context: ReadonlyContext,
) =>
  | Record<string, string>
  | undefined
  | Promise<Record<string, string> | undefined>;

/** Configuration options for {@link McpInstructionProvider}. */
export interface McpInstructionProviderOptions {
  /** Parameters for connecting to the MCP server. */
  connectionParams: MCPConnectionParams;
  /** Name of the MCP prompt to fetch. */
  promptName: string;
  /** Explicit prompt arguments or a callback producing them; omitted by default. */
  arguments?: Record<string, string> | McpPromptArgumentsProvider;
}

/** Type guard checking whether an object is an {@link McpInstructionProvider}. */
export function isMcpInstructionProvider(
  obj: unknown,
): obj is McpInstructionProvider {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    MCP_INSTRUCTION_PROVIDER_SIGNATURE_SYMBOL in obj &&
    obj[MCP_INSTRUCTION_PROVIDER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Fetches agent instructions from a Model Context Protocol (MCP) prompt.
 *
 * Only explicit `options.arguments` are sent (`listPrompts` is never called and
 * `context.state` is never forwarded implicitly). Each `getInstruction` call
 * opens and closes an MCP session, so prefer HTTP transports or caller-side
 * caching over `StdioConnectionParams` for multi-step agents. Retain your own
 * reference to call {@link close} when passing this provider to `LlmAgent` or
 * `GlobalInstructionPlugin`.
 */
export class McpInstructionProvider implements InstructionProviderObject {
  readonly [MCP_INSTRUCTION_PROVIDER_SIGNATURE_SYMBOL] = true;
  readonly promptName: string;
  private readonly mcpSessionManager: MCPSessionManager;
  private readonly promptArguments?:
    Record<string, string> | McpPromptArgumentsProvider;

  constructor(options: McpInstructionProviderOptions) {
    if (!options?.connectionParams) {
      throw new Error('McpInstructionProvider needs connectionParams.');
    }
    if (!options.promptName?.trim()) {
      throw new Error('McpInstructionProvider needs a non-empty promptName.');
    }
    this.promptName = options.promptName;
    this.mcpSessionManager = new MCPSessionManager(options.connectionParams);
    this.promptArguments =
      options.arguments && typeof options.arguments !== 'function'
        ? {...options.arguments}
        : options.arguments;
  }

  /** Fetches and concatenates all text messages from the configured MCP prompt. */
  async getInstruction(context: ReadonlyContext): Promise<string> {
    const signal = context.invocationContext?.abortSignal;
    signal?.throwIfAborted();

    const rawArguments =
      typeof this.promptArguments === 'function'
        ? await this.promptArguments(context)
        : this.promptArguments;
    signal?.throwIfAborted();

    const promptParams: GetPromptRequest['params'] =
      rawArguments == null
        ? {name: this.promptName}
        : {name: this.promptName, arguments: {...rawArguments}};

    const session = await this.mcpSessionManager.createSession();
    let promptResult: GetPromptResult;
    try {
      signal?.throwIfAborted();
      promptResult = await session.getPrompt(
        promptParams,
        this.mcpSessionManager.getRequestOptions(signal),
      );
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }

    if (!promptResult?.messages?.length) {
      throw new Error(`Failed to load MCP prompt '${this.promptName}'.`);
    }

    return promptResult.messages
      .map((m) => (m.content.type === 'text' ? m.content.text : ''))
      .join('');
  }

  /** Closes any active MCP sessions opened by this provider. */
  async close(): Promise<void> {
    const sessions = this.mcpSessionManager.getActiveSessions();
    await Promise.allSettled(
      sessions.map((session) => this.mcpSessionManager.closeSession(session)),
    );
  }
}
