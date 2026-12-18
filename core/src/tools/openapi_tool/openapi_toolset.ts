/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as yaml from 'js-yaml';
import {OpenAPIV3} from 'openapi-types';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {AuthCredential} from '../../auth/auth_credential.js';
import {experimental} from '../../utils/experimental.js';
import {logger} from '../../utils/logger.js';
import {BaseTool} from '../base_tool.js';
import {BaseToolset, ToolPredicate} from '../base_toolset.js';
import {OpenApiSpecParser} from './openapi_spec_parser/openapi_spec_parser.js';
import {createRestApiTool, RestApiTool} from './rest_api_tool.js';

/**
 * Toolset that parses an OpenAPI specification into {@link RestApiTool}
 * instances.
 *
 * By default (`allowPrivateNetworkAccess: false`), generated tools validate
 * outbound URLs before auth to block private, loopback, link-local, cloud
 * metadata, and internal hosts. All requests pass `redirect: 'error'` so HTTP
 * redirects fail instead of being followed.
 */
@experimental
export class OpenAPIToolset extends BaseToolset {
  private tools: RestApiTool[] = [];

  constructor(
    options: {
      specDict?: OpenAPIV3.Document;
      specStr?: string;
      specType?: 'json' | 'yaml';
      toolFilter?: ToolPredicate | string[];
      prefix?: string;
      preservePropertyNames?: boolean;
      authScheme?: OpenAPIV3.SecuritySchemeObject;
      authCredential?: AuthCredential;
      credentialKey?: string;
      headerProvider?: (context: ReadonlyContext) => Record<string, string>;
      /**
       * Whether to allow requests to loopback, private, link-local (including
       * cloud metadata), and `*.internal` / `*.local` endpoints. Defaults to
       * `false` to reduce SSRF risk; only set to `true` for trusted internal or
       * local APIs. HTTP redirects are not followed regardless of this setting.
       */
      allowPrivateNetworkAccess?: boolean;
      /**
       * @deprecated Emits a whole-body parameter for unconstrained object schemas.
       * Will be removed in a future release.
       */
      unconstrainedObjectBodyAsParameter?: boolean;
    } = {},
  ) {
    super(options.toolFilter || [], options.prefix);

    let spec = options.specDict;
    if (!spec && options.specStr) {
      if (
        options.specType === 'yaml' ||
        (!options.specType && options.specStr.trim().startsWith('---'))
      ) {
        spec = yaml.load(options.specStr) as OpenAPIV3.Document;
      } else if (options.specType === 'json' || !options.specType) {
        spec = JSON.parse(options.specStr) as OpenAPIV3.Document;
      } else {
        throw new Error(`Unsupported spec type: ${options.specType}`);
      }
    }

    if (!spec) {
      throw new Error('Either specDict or specStr must be provided.');
    }

    const parser = new OpenApiSpecParser({
      preservePropertyNames: options.preservePropertyNames,
      unconstrainedObjectBodyAsParameter:
        options.unconstrainedObjectBodyAsParameter,
    });
    const parsedOperations = parser.parse(spec);

    for (const op of parsedOperations) {
      let toolName = op.name;
      if (this.prefix) {
        toolName = `${this.prefix}_${toolName}`;
      }

      const tool = createRestApiTool(
        {
          name: toolName,
          description: op.description,
          endpoint: op.endpoint,
          operation: op.operation,
          authScheme: op.authScheme,
          parameters: op.parameters,
          authCredential: op.authCredential,
        },
        {
          preservePropertyNames: options.preservePropertyNames,
          headerProvider: options.headerProvider,
          credentialKey: options.credentialKey,
          allowPrivateNetworkAccess: options.allowPrivateNetworkAccess ?? false,
          unconstrainedObjectBodyAsParameter:
            options.unconstrainedObjectBodyAsParameter,
        },
      );

      this.tools.push(tool);
      logger.info(`Parsed tool: ${tool.name}`);
    }

    // Apply global auth overrides if provided
    if (options.authScheme || options.authCredential) {
      for (const tool of this.tools) {
        if (options.authScheme) tool.configureAuthScheme(options.authScheme);
        if (options.authCredential)
          tool.configureAuthCredential(options.authCredential);
      }
    }
  }

  @experimental
  override async getTools(context?: ReadonlyContext): Promise<BaseTool[]> {
    return this.tools.filter((tool) => this.isToolSelected(tool, context));
  }

  /**
   * Returns the parsed tool with the given name, or `undefined` when the spec
   * produced no such tool.
   *
   * The lookup is over every tool parsed from the spec and does not apply
   * `toolFilter`, which selects what an agent exposes to the model rather than
   * what the toolset holds. When the toolset was constructed with `prefix`,
   * pass the prefixed name.
   */
  @experimental
  getTool(toolName: string): RestApiTool | undefined {
    return this.tools.find((tool) => tool.name === toolName);
  }

  @experimental
  override async close(): Promise<void> {
    // No persistent connections to close in this implementation
    return Promise.resolve();
  }
}
