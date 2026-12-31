/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration} from '@google/genai';
import type {
  CallToolRequest,
  CallToolResult,
  Tool,
} from '@modelcontextprotocol/sdk/types.js';

import type {Context} from '../../agents/context.js';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {AuthCredential} from '../../auth/auth_credential.js';
import {AuthScheme} from '../../auth/auth_schemes.js';
import {AuthConfig} from '../../auth/auth_tool.js';
import {
  FeatureName,
  isFeatureEnabled,
} from '../../features/feature_registry.js';
import {injectTraceContext} from '../../telemetry/api/instrumentation.js';
import {isPlainObject} from '../../utils/content_utils.js';
import {base64Encode} from '../../utils/env_aware_utils.js';
import {toGeminiSchema} from '../../utils/gemini_schema_util.js';
import {
  assertSafeHeaderName,
  mergeHeadersCaseInsensitive,
} from '../../utils/http_header_utils.js';
import {logger} from '../../utils/logger.js';
import {
  BaseAuthenticatedTool,
  RunAsyncAuthenticatedToolRequest,
} from '../base_authenticated_tool.js';
import type {RunAsyncToolRequest} from '../base_tool.js';
import {evaluateToolConfirmation} from '../tool_confirmation.js';

import {mergeHeaders, resolveAuthConfig} from './mcp_auth_utils.js';
import {MCPSessionManager, retryOnErrors} from './mcp_session_manager.js';

/**
 * Callback that supplies dynamic per-request HTTP headers for an MCP session
 * from the current invocation's {@link ReadonlyContext}.
 */
export type McpHeaderProvider = (
  readonlyContext: ReadonlyContext,
) => Record<string, string> | Promise<Record<string, string>>;

/**
 * Whether an {@link McpTool} requires user confirmation before it runs: a
 * boolean, or a predicate over the call arguments and tool context.
 */
export type McpRequireConfirmation =
  | boolean
  | ((
      args: Record<string, unknown>,
      toolContext?: Context,
    ) => boolean | Promise<boolean>);

/**
 * Options for the {@link McpTool} constructor.
 */
export interface McpToolOptions {
  /** The tool definition received from the MCP server. */
  mcpTool: Tool;
  /** The session manager used to reach the MCP server. */
  mcpSessionManager: MCPSessionManager;
  /**
   * The name of the tool on the MCP server, when `mcpTool.name` carries a
   * toolset prefix. Defaults to `mcpTool.name`.
   */
  originalName?: string;
  /**
   * The authentication configuration of the tool. When set, each call
   * resolves a credential first and sends it to the server as HTTP headers.
   * Give either this or `authScheme`, not both.
   */
  authConfig?: AuthConfig;
  /**
   * The auth scheme of the tool. With `authCredential` and `credentialKey`,
   * an alternative to `authConfig`.
   */
  authScheme?: AuthScheme;
  /** The raw credential for `authScheme`. Requires `authScheme`. */
  authCredential?: AuthCredential;
  /**
   * The key the credential is saved under in the credential service. Requires
   * `authScheme`. Defaults to a key derived from `authScheme` and
   * `authCredential`.
   */
  credentialKey?: string;
  /**
   * Whether this tool requires user confirmation before it runs: a boolean, or
   * a predicate over the call arguments and tool context. Defaults to `false`.
   */
  requireConfirmation?: McpRequireConfirmation;
  /**
   * Callback that supplies dynamic per-request HTTP headers from the current
   * invocation's {@link ReadonlyContext}. Explicit authentication headers take
   * precedence over conflicting provider headers (matched case-insensitively).
   */
  headerProvider?: McpHeaderProvider;
  /**
   * Controls whether the MCP tool's `outputSchema` is sent as
   * `responseJsonSchema` when `FeatureName.JSON_SCHEMA_FOR_FUNC_DECL` is
   * enabled: `true` always sends non-empty schemas, `false` never sends them,
   * and `undefined` (default) drops schemas whose compact serialized length
   * exceeds 16,384 UTF-16 code units.
   */
  includeOutputSchema?: boolean;
}

/**
 * Maximum compact serialized length (in UTF-16 code units) for an MCP
 * `outputSchema` sent as `responseJsonSchema` when `includeOutputSchema` is
 * unset. Oversized schemas can push model requests past input token limits.
 */
const MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024;

const MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024;
const warnedOutputSchemaDrops = new Set<string>();

function logOutputSchemaDrop(
  toolName: string,
  warnKey: string,
  serializedLength: number,
): void {
  let alreadyWarned = false;
  if (warnedOutputSchemaDrops.has(warnKey)) {
    warnedOutputSchemaDrops.delete(warnKey);
    warnedOutputSchemaDrops.add(warnKey);
    alreadyWarned = true;
  } else {
    warnedOutputSchemaDrops.add(warnKey);
    if (warnedOutputSchemaDrops.size > MAX_WARNED_OUTPUT_SCHEMA_DROPS) {
      const oldestKey = warnedOutputSchemaDrops.values().next().value;
      if (oldestKey !== undefined) {
        warnedOutputSchemaDrops.delete(oldestKey);
      }
    }
  }
  const message =
    `Dropping outputSchema for MCP tool '${toolName}': serialized length ` +
    `${serializedLength} exceeds ${MAX_RESPONSE_JSON_SCHEMA_LENGTH} ` +
    'characters; sending it as responseJsonSchema can push the request past ' +
    'the model input token limit. Pass includeOutputSchema: true to always ' +
    'send it, or false to never send it.';
  if (alreadyWarned) {
    logger.debug(message);
  } else {
    logger.warn(message);
  }
}

/**
 * Builds the HTTP headers that carry `credential` to the MCP server.
 *
 * OAuth2 access tokens and HTTP bearer tokens become an `Authorization:
 * Bearer` header, HTTP basic credentials an `Authorization: Basic` header,
 * and a token for any other HTTP scheme `Authorization: <scheme> <token>`.
 * HTTP `additionalHeaders` are added as well, and replace an auth header of
 * the same name in any casing. An API key is sent in the header
 * that `authScheme` names, which must be an `apiKey` scheme located in the
 * header.
 *
 * @param credential The resolved credential, if any.
 * @param authScheme The auth scheme of the tool, if any.
 * @return The headers to send, or `undefined` when there are none.
 * @throws If an API key credential has no header-located `apiKey` scheme
 *     with a header name.
 */
function getAuthHeaders(
  credential: AuthCredential | undefined,
  authScheme: AuthScheme | undefined,
): Record<string, string> | undefined {
  if (!credential) {
    return undefined;
  }

  if (credential.oauth2) {
    // An OAuth2 credential without a token yields no header, rather than
    // falling through to another credential field on the same object.
    const accessToken = credential.oauth2.accessToken;
    return accessToken ? {Authorization: `Bearer ${accessToken}`} : undefined;
  }

  if (credential.http) {
    // `credentials` can be missing on a credential the client sent back,
    // whatever the type says, so each read below is guarded.
    const {scheme, credentials, additionalHeaders} = credential.http;
    let headers: Record<string, string> | undefined;
    const lowerScheme = scheme.toLowerCase();
    if (lowerScheme === 'bearer' && credentials?.token) {
      headers = {Authorization: `Bearer ${credentials.token}`};
    } else if (lowerScheme === 'basic') {
      // Empty strings are valid Basic credentials; only a missing username or
      // password means there is nothing to send.
      if (
        typeof credentials?.username === 'string' &&
        typeof credentials?.password === 'string'
      ) {
        const encoded = base64Encode(
          `${credentials.username}:${credentials.password}`,
        );
        headers = {Authorization: `Basic ${encoded}`};
      }
    } else if (credentials?.token) {
      headers = {Authorization: `${scheme} ${credentials.token}`};
    }
    return additionalHeaders
      ? mergeHeaders(headers, additionalHeaders)
      : headers;
  }

  if (credential.apiKey) {
    if (authScheme?.type !== 'apiKey') {
      throw new Error(
        `MCPTool needs an apiKey auth scheme to send an API key credential, but the auth scheme type is '${authScheme?.type}'.`,
      );
    }
    if (authScheme.in !== 'header') {
      throw new Error(
        `MCPTool only supports header-based API key authentication. Configured location: '${authScheme.in}'.`,
      );
    }
    if (!authScheme.name?.trim()) {
      throw new Error(
        'MCPTool needs a header name in the apiKey auth scheme to send an API key credential.',
      );
    }
    assertSafeHeaderName(authScheme.name);
    return mergeHeadersCaseInsensitive({[authScheme.name]: credential.apiKey});
  }

  if (credential.serviceAccount) {
    logger.warn(
      'Service account credentials should be exchanged before MCP session creation.',
    );
  }
  return undefined;
}

/**
 * Represents a tool exposed via the Model Context Protocol (MCP).
 *
 * This class acts as a wrapper around a tool definition received from an MCP
 * server. It translates the MCP tool's schema into a format compatible with
 * the Gemini AI platform (FunctionDeclaration) and handles the remote
 * execution of the tool by communicating with the MCP server through an
 * {@link MCPSessionManager}.
 *
 * When an LLM decides to call this tool, the `runAsync` method will be
 * invoked, which in turn establishes an MCP session (retrying session setup
 * once on non-cancellation errors), sends a `callTool` request with the
 * provided arguments without retrying, and returns the result from the remote
 * tool.
 *
 * The originalName parameter allows the tool to track the native tool name
 * exposed by the MCP server. This is critical when the toolset applies a
 * prefix to tool names (e.g., for LLM namespace disambiguation), ensuring
 * the correct original name is used when executing on the server.
 *
 * Authentication is experimental. When the tool has an `authConfig`, each call
 * first resolves a credential, asking the client for one if none is available
 * yet. The credential is sent as HTTP headers on the session opened for that
 * call; stdio connections ignore them. API keys are supported only in a
 * header. Dynamic headers from `headerProvider` are merged before explicit
 * authentication headers so auth headers always take precedence.
 *
 * When `requireConfirmation` is `true` (or a predicate returning `true`),
 * `runAsync` pauses and requests human approval before resolving credentials
 * or calling the MCP server.
 */
export class McpTool extends BaseAuthenticatedTool {
  private readonly mcpTool: Tool;
  private readonly mcpSessionManager: MCPSessionManager;
  private readonly originalName: string;
  private readonly requireConfirmation: McpRequireConfirmation;
  private readonly headerProvider?: McpHeaderProvider;
  private readonly includeOutputSchema?: boolean;

  /**
   * @param options The tool definition, session manager, and optional
   *     authentication, confirmation, and header-provider configuration.
   */
  constructor(options: McpToolOptions);
  /**
   * @param mcpTool The tool definition received from the MCP server.
   * @param mcpSessionManager The session manager used to reach the server.
   * @param originalName The name of the tool on the server, when
   *     `mcpTool.name` carries a toolset prefix.
   */
  constructor(
    mcpTool: Tool,
    mcpSessionManager: MCPSessionManager,
    originalName?: string,
  );
  constructor(
    toolOrOptions: Tool | McpToolOptions,
    mcpSessionManager?: MCPSessionManager,
    originalName?: string,
  ) {
    const options = toMcpToolOptions(
      toolOrOptions,
      mcpSessionManager,
      originalName,
    );
    super({
      name: options.mcpTool.name,
      description: options.mcpTool.description || '',
      authConfig: resolveAuthConfig(options, 'MCPTool'),
    });
    this.mcpTool = options.mcpTool;
    this.mcpSessionManager = options.mcpSessionManager;
    this.originalName = options.originalName || options.mcpTool.name;
    this.requireConfirmation = options.requireConfirmation ?? false;
    this.headerProvider = options.headerProvider;
    this.includeOutputSchema = options.includeOutputSchema;
  }

  /**
   * Returns the MCP tool definition this tool was constructed with (renamed
   * when the toolset uses `prefix`).
   */
  get rawMcpTool(): Tool {
    return this.mcpTool;
  }

  private resolveResponseJsonSchema(): unknown {
    if (this.includeOutputSchema === false) {
      return undefined;
    }
    const outputSchema = this.mcpTool.outputSchema;
    if (!outputSchema || Object.keys(outputSchema).length === 0) {
      return undefined;
    }
    if (this.includeOutputSchema === undefined) {
      // String length counts UTF-16 code units, so supplementary-plane
      // characters count as two units against the 16,384 limit.
      const serialized = JSON.stringify(outputSchema);
      if (serialized.length > MAX_RESPONSE_JSON_SCHEMA_LENGTH) {
        logOutputSchemaDrop(this.name, this.originalName, serialized.length);
        return undefined;
      }
    }
    return outputSchema;
  }

  override _getDeclaration(): FunctionDeclaration {
    if (isFeatureEnabled(FeatureName.JSON_SCHEMA_FOR_FUNC_DECL)) {
      const responseJsonSchema = this.resolveResponseJsonSchema();
      return {
        name: this.name,
        description: this.description,
        parametersJsonSchema: this.mcpTool.inputSchema,
        ...(responseJsonSchema !== undefined ? {responseJsonSchema} : {}),
      };
    }

    return {
      name: this.name,
      description: this.description,
      parameters: toGeminiSchema(this.mcpTool.inputSchema),
      // TODO: need revisit, refer to this
      // https://modelcontextprotocol.io/specification/2025-06-18/server/tools#tool-result
      response: toGeminiSchema(this.mcpTool.outputSchema),
    };
  }

  /**
   * Whether this call is gated on human approval — the static flag, or the
   * predicate evaluated against the call arguments and optional tool context.
   *
   * @param args The arguments the tool would run with.
   * @param toolContext The context of the call, when there is one.
   * @return Whether the call requires confirmation.
   */
  override async checkRequireConfirmation(
    args: Record<string, unknown>,
    toolContext?: Context,
  ): Promise<boolean> {
    return typeof this.requireConfirmation === 'function'
      ? this.requireConfirmation(args, toolContext)
      : this.requireConfirmation;
  }

  override async runAsync(request: RunAsyncToolRequest): Promise<unknown> {
    if (
      await this.checkRequireConfirmation(request.args, request.toolContext)
    ) {
      const pending = evaluateToolConfirmation({
        toolName: this.name,
        toolContext: request.toolContext,
      });
      if (pending !== undefined) {
        return pending;
      }
    }
    return super.runAsync(request);
  }

  protected override async runAsyncImpl({
    args,
    toolContext,
    credential,
  }: RunAsyncAuthenticatedToolRequest): Promise<unknown> {
    const authHeaders = getAuthHeaders(credential, this.authConfig?.authScheme);
    const dynamicHeaders = this.headerProvider
      ? await this.headerProvider(
          new ReadonlyContext(toolContext.invocationContext),
        )
      : undefined;
    const mergedHeaders = mergeHeaders(dynamicHeaders, authHeaders);
    const headers =
      Object.keys(mergedHeaders).length > 0 ? mergedHeaders : undefined;
    const session = await retryOnErrors(
      () => this.mcpSessionManager.createSession(headers),
      {signal: toolContext.abortSignal, operationName: 'createSession'},
    )();

    try {
      const traceContext = injectTraceContext();
      const callParams: CallToolRequest['params'] = {
        name: this.originalName,
        arguments: args,
        ...(traceContext ? {_meta: traceContext} : {}),
      };
      const result = await session.callTool(
        callParams,
        undefined,
        this.mcpSessionManager.getRequestOptions(toolContext.abortSignal),
      );
      return result as CallToolResult;
    } finally {
      await this.mcpSessionManager.closeSession(session);
    }
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return isPlainObject(response) &&
      Object.hasOwn(response, 'isError') &&
      response['isError'] === true
      ? 'MCP_TOOL_ERROR'
      : undefined;
  }
}

/**
 * Reports whether the constructor got the options form: one object argument
 * that carries `mcpTool`, with no positional session manager after it.
 */
function isMcpToolOptions(
  toolOrOptions: Tool | McpToolOptions,
  mcpSessionManager: MCPSessionManager | undefined,
): toolOrOptions is McpToolOptions {
  return (
    mcpSessionManager === undefined &&
    typeof toolOrOptions === 'object' &&
    toolOrOptions !== null &&
    'mcpTool' in toolOrOptions
  );
}

/**
 * Normalizes the two constructor forms of {@link McpTool} into one options
 * object, and checks that the required fields are present in either form.
 */
function toMcpToolOptions(
  toolOrOptions: Tool | McpToolOptions,
  mcpSessionManager: MCPSessionManager | undefined,
  originalName: string | undefined,
): McpToolOptions {
  const options: Partial<McpToolOptions> = isMcpToolOptions(
    toolOrOptions,
    mcpSessionManager,
  )
    ? toolOrOptions
    : {mcpTool: toolOrOptions, mcpSessionManager, originalName};
  if (typeof options.mcpTool?.name !== 'string') {
    throw new Error('MCPTool needs an MCP tool definition with a name.');
  }
  if (!options.mcpSessionManager) {
    throw new Error(
      `MCPTool '${options.mcpTool.name}' needs an MCPSessionManager.`,
    );
  }
  return {
    ...options,
    mcpTool: options.mcpTool,
    mcpSessionManager: options.mcpSessionManager,
  };
}

/** @deprecated Use {@link McpToolOptions} instead. */
export type MCPToolOptions = McpToolOptions;

/** @deprecated Use {@link McpTool} instead. */
export const MCPTool = McpTool;

/** @deprecated Use {@link McpTool} instead. */
export type MCPTool = McpTool; // eslint-disable-line no-redeclare -- TypeScript companion type for deprecated value alias; js/recommended enables JS no-redeclare.
