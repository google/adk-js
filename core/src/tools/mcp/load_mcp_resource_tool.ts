/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration, Part, Type} from '@google/genai';
import type {
  BlobResourceContents,
  TextResourceContents,
} from '@modelcontextprotocol/sdk/types.js';

import {
  appendInstructions,
  isTransientUserContent,
  LlmRequest,
  markTransientUserContents,
} from '../../models/llm_request.js';
import {logger} from '../../utils/logger.js';
import {
  BaseTool,
  RunAsyncToolRequest,
  ToolProcessLlmRequest,
} from '../base_tool.js';

import {McpToolset} from './mcp_toolset.js';

/**
 * A tool that loads MCP server resources and adds them to the session.
 *
 * This mirrors the in-repo `LoadArtifactsTool` idiom: the model calls
 * `load_mcp_resource` with the names of the resources it wants, and on the next
 * turn {@link processLlmRequest} reads those resources over the MCP session and
 * appends their contents (text and base64-encoded binary) to the request
 * context.
 */
export class LoadMcpResourceTool extends BaseTool {
  private readonly mcpToolset: McpToolset;

  constructor(mcpToolset: McpToolset) {
    super({
      name: 'load_mcp_resource',
      description: `Loads resources from the MCP server.\n\nNOTE: Call when you need access to resources.`,
    });
    this.mcpToolset = mcpToolset;
  }

  override _getDeclaration(): FunctionDeclaration {
    return {
      name: this.name,
      description: this.description,
      parameters: {
        type: Type.OBJECT,
        properties: {
          resource_names: {
            type: Type.ARRAY,
            items: {
              type: Type.STRING,
            },
            description: 'The names of the MCP resources to load.',
          },
        },
      },
    };
  }

  override async runAsync({args}: RunAsyncToolRequest): Promise<unknown> {
    const resourceNames = (args['resource_names'] as string[]) || [];
    return {
      resource_names: resourceNames,
      status:
        'resource contents temporarily inserted and removed. to access these resources, call load_mcp_resource tool again.',
    };
  }

  override async processLlmRequest(
    request: ToolProcessLlmRequest,
  ): Promise<void> {
    await super.processLlmRequest(request);
    await this.appendResourcesToLlmRequest(request.llmRequest);
  }

  private async appendResourcesToLlmRequest(
    llmRequest: LlmRequest,
  ): Promise<void> {
    try {
      const availableResourceNames = await this.mcpToolset.listResources();
      if (availableResourceNames.length > 0) {
        appendInstructions(llmRequest, [
          `You have a list of MCP resources:\n${JSON.stringify(
            availableResourceNames,
          )}\n\nWhen the user asks questions about any of the resources, you should call the\n\`load_mcp_resource\` function to load the resource. Always call load_mcp_resource\nbefore answering questions related to the resources.`,
        ]);
      }
    } catch (e) {
      logger.warn(`Failed to list MCP resources: ${e}`);
    }

    const contents = llmRequest.contents;
    if (!contents || contents.length === 0) {
      return;
    }

    let startIndex = 0;
    for (let i = contents.length - 1; i >= 0; i--) {
      const content = contents[i];
      // Dynamic instructions and loader payloads are appended after the tool
      // result. Skip them so the current turn's function response is still found.
      if (isTransientUserContent(llmRequest, content)) {
        continue;
      }
      const hasFunctionResponse = content.parts?.some(
        (part) => part.functionResponse !== undefined,
      );
      const hasFunctionCall = content.parts?.some(
        (part) => part.functionCall !== undefined,
      );

      if (
        (content.role === 'model' && !hasFunctionCall) ||
        (content.role === 'user' && !hasFunctionResponse)
      ) {
        startIndex = i;
        break;
      }
    }

    const requestedResourceNames: string[] = [];
    for (let i = startIndex; i < contents.length; i++) {
      const content = contents[i];
      if (content.role === 'user' && content.parts) {
        for (const part of content.parts) {
          const functionResponse = part.functionResponse;
          if (functionResponse && functionResponse.name === this.name) {
            const response =
              (functionResponse.response as Record<string, unknown>) || {};
            const names = (response['resource_names'] as string[]) || [];
            for (const name of names) {
              if (name && !requestedResourceNames.includes(name)) {
                requestedResourceNames.push(name);
              }
            }
          }
        }
      }
    }

    for (const resourceName of requestedResourceNames) {
      try {
        const resourceContents =
          await this.mcpToolset.readResource(resourceName);
        for (const content of resourceContents) {
          const resourceContent = {
            role: 'user' as const,
            parts: [
              {text: `Resource ${resourceName} is:`},
              this.mcpContentToPart(content, resourceName),
            ],
          };
          llmRequest.contents.push(resourceContent);
          markTransientUserContents(llmRequest, [resourceContent]);
        }
      } catch (e) {
        logger.warn(`Failed to read MCP resource '${resourceName}': ${e}`);
      }
    }
  }

  private mcpContentToPart(
    content: TextResourceContents | BlobResourceContents,
    resourceName: string,
  ): Part {
    if ('text' in content) {
      return {text: content.text};
    }
    if ('blob' in content) {
      // The MCP SDK blob and Part.inlineData.data are both base64 strings, so
      // the blob is assigned directly with no decode/re-encode step.
      return {
        inlineData: {
          data: content.blob,
          mimeType: content.mimeType ?? 'application/octet-stream',
        },
      };
    }
    return {text: `[Unknown content type for ${resourceName}]`};
  }
}
