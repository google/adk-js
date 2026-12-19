/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {FunctionDeclaration} from '@google/genai';
import {z as z4} from 'zod/v4';
import type {Context} from '../agents/context.js';
import {isPlainObject} from '../utils/content_utils.js';
import {FunctionTool} from './function_tool.js';

/** Tool name exposed to the model for agent handoffs. */
export const TRANSFER_TO_AGENT_TOOL_NAME = 'transfer_to_agent';

const TRANSFER_TO_AGENT_DESCRIPTION =
  'Transfer the question to another agent. This tool hands off control to another agent when it is more suitable to answer the user question according to the agent description.';

const TRANSFER_TO_AGENT_PARAMETERS = z4.object({
  agent_name: z4.string().describe('the agent name to transfer to.'),
});

const TRANSFER_TO_AGENT_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.transferToAgentTool',
);

/** Configuration options for constructing a {@link TransferToAgentTool}. */
export interface TransferToAgentToolOptions {
  /** Valid agent names that may be targeted by a transfer call. */
  agentNames: readonly string[];
}

/** Checks whether an object is a {@link TransferToAgentTool} instance. */
export function isTransferToAgentTool(
  obj: unknown,
): obj is TransferToAgentTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    TRANSFER_TO_AGENT_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[TRANSFER_TO_AGENT_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Specialized {@link FunctionTool} for agent transfers with enum constraints on
 * `agent_name`.
 */
export class TransferToAgentTool extends FunctionTool<
  z4.ZodObject<{agent_name: z4.ZodString}>
> {
  /** Unique symbol identifying {@link TransferToAgentTool} instances. */
  readonly [TRANSFER_TO_AGENT_TOOL_SIGNATURE_SYMBOL] = true;

  /** Read-only list of valid agent names that can be transferred to. */
  readonly agentNames: readonly string[];

  /** Creates a transfer tool restricted to the given `agentNames`. */
  constructor(options: TransferToAgentToolOptions) {
    const allowedAgentNames = Object.freeze([...options.agentNames]);
    const allowedAgentNameSet = new Set(allowedAgentNames);

    super({
      name: TRANSFER_TO_AGENT_TOOL_NAME,
      description: TRANSFER_TO_AGENT_DESCRIPTION,
      parameters: TRANSFER_TO_AGENT_PARAMETERS,
      execute: ({agent_name}, toolContext?: Context) => {
        if (!allowedAgentNameSet.has(agent_name)) {
          throw new Error(
            `Agent '${agent_name}' is not a valid transfer target. Available agents: ${allowedAgentNames.join(', ') || 'none'}.`,
          );
        }
        if (!toolContext) {
          throw new Error('toolContext is required.');
        }
        toolContext.actions.transferToAgent = agent_name;
        return 'Transfer queued';
      },
    });

    this.agentNames = allowedAgentNames;
  }

  /**
   * Returns a `FunctionDeclaration` with `enum` constraints attached to
   * `agent_name` on both `parameters` and `parametersJsonSchema`.
   */
  override _getDeclaration(): FunctionDeclaration {
    const declaration = super._getDeclaration();
    let updatedDeclaration: FunctionDeclaration = declaration;

    const agentNameSchema = declaration.parameters?.properties?.['agent_name'];
    if (declaration.parameters?.properties && agentNameSchema) {
      updatedDeclaration = {
        ...updatedDeclaration,
        parameters: {
          ...declaration.parameters,
          properties: {
            ...declaration.parameters.properties,
            agent_name: {
              ...agentNameSchema,
              enum: [...this.agentNames],
            },
          },
        },
      };
    }

    if (isPlainObject(declaration.parametersJsonSchema)) {
      const properties = declaration.parametersJsonSchema['properties'];
      if (isPlainObject(properties)) {
        const agentNameJsonSchema = properties['agent_name'];
        if (isPlainObject(agentNameJsonSchema)) {
          updatedDeclaration = {
            ...updatedDeclaration,
            parametersJsonSchema: {
              ...declaration.parametersJsonSchema,
              properties: {
                ...properties,
                agent_name: {
                  ...agentNameJsonSchema,
                  enum: [...this.agentNames],
                },
              },
            },
          };
        }
      }
    }

    return updatedDeclaration;
  }
}
