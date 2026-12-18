/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {OpenAPIV3} from 'openapi-types';
import {ReadonlyContext} from '../../agents/readonly_context.js';
import {ServiceAccount} from '../../auth/auth_credential.js';
import {OpenIdConnectWithConfig} from '../../auth/auth_schemes.js';
import {experimental} from '../../utils/experimental.js';
import {mergeHeadersCaseInsensitive} from '../../utils/http_header_utils.js';
import {BaseToolset, ToolPredicate} from '../base_toolset.js';
import {OpenAPIToolset} from '../openapi_tool/openapi_toolset.js';
import {RestApiTool} from '../openapi_tool/rest_api_tool.js';
import {GoogleApiTool} from './google_api_tool.js';
import {GoogleApiToOpenApiConverter} from './googleapi_to_openapi_converter.js';

const GOOGLE_API_TOOLSET_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.googleApiToolset',
);

const GOOGLE_OIDC_AUTH_ENDPOINT =
  'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_OIDC_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_OIDC_USERINFO_ENDPOINT =
  'https://openidconnect.googleapis.com/v1/userinfo';
const GOOGLE_OIDC_REVOCATION_ENDPOINT = 'https://oauth2.googleapis.com/revoke';

/**
 * Options for constructing a {@link GoogleApiToolset}.
 */
export interface GoogleApiToolsetOptions {
  apiName?: string;
  apiVersion?: string;
  clientId?: string;
  clientSecret?: string;
  toolFilter?: ToolPredicate | string[];
  /**
   * Prefix that {@link BaseToolset.getToolsWithPrefix} prepends to each tool
   * name as `${toolNamePrefix}_`.
   */
  toolNamePrefix?: string;
  scopes?: string[];
  serviceAccount?: ServiceAccount;
  /**
   * Default HTTP headers injected into every request executed by tools in this
   * toolset without overwriting headers already set on the request.
   */
  additionalHeaders?: Record<string, string>;
  /**
   * Whether to allow requests to loopback, private, link-local (including
   * cloud metadata), and `*.internal` / `*.local` endpoints. Defaults to
   * `false` to reduce SSRF risk; only set to `true` for trusted internal or
   * local APIs. HTTP redirects are not followed regardless of this setting.
   */
  allowPrivateNetworkAccess?: boolean;
}

/**
 * Type guard to check if an object is an instance of {@link GoogleApiToolset}.
 */
export function isGoogleApiToolset(obj: unknown): obj is GoogleApiToolset {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_API_TOOLSET_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[GOOGLE_API_TOOLSET_SIGNATURE_SYMBOL] ===
      true
  );
}

/**
 * Toolset that wraps Google Discovery API operations as {@link GoogleApiTool}
 * instances configured for Google OpenID Connect or service account
 * authentication.
 */
@experimental
export class GoogleApiToolset extends BaseToolset {
  readonly [GOOGLE_API_TOOLSET_SIGNATURE_SYMBOL] = true;
  override toolFilter: ToolPredicate | string[];
  readonly apiName?: string;
  readonly apiVersion?: string;
  readonly scopes?: string[];
  private clientId?: string;
  private clientSecret?: string;
  private serviceAccount?: ServiceAccount;
  private readonly additionalHeaders?: Record<string, string>;
  private readonly allowPrivateNetworkAccess: boolean;
  private openapiToolset?: OpenAPIToolset;
  private loadingPromise?: Promise<void>;
  private tools: GoogleApiTool[] = [];

  constructor(options: GoogleApiToolsetOptions = {}) {
    const toolFilter = options.toolFilter ?? [];
    super({toolFilter, toolNamePrefix: options.toolNamePrefix});
    this.toolFilter = toolFilter;
    this.apiName = options.apiName;
    this.apiVersion = options.apiVersion;
    this.scopes = options.scopes ? [...options.scopes] : undefined;
    this.additionalHeaders =
      options.additionalHeaders !== undefined
        ? mergeHeadersCaseInsensitive(options.additionalHeaders)
        : undefined;
    this.allowPrivateNetworkAccess = options.allowPrivateNetworkAccess ?? false;
    if (options.serviceAccount !== undefined) {
      this.serviceAccount = options.serviceAccount;
    } else {
      this.clientId = options.clientId;
      this.clientSecret = options.clientSecret;
    }
  }

  private async loadToolsetWithOidcAuth(): Promise<OpenAPIToolset> {
    if (!this.apiName || !this.apiVersion) {
      throw new Error(
        'Both apiName and apiVersion are required to load a GoogleApiToolset.',
      );
    }
    const openApiSpec = await new GoogleApiToOpenApiConverter(
      this.apiName,
      this.apiVersion,
    ).convert();
    const oauth2Scheme = openApiSpec.components?.securitySchemes?.['oauth2'] as
      OpenAPIV3.OAuth2SecurityScheme | undefined;
    const scopesMap = oauth2Scheme?.flows?.authorizationCode?.scopes ?? {};
    const firstScope = Object.keys(scopesMap)[0];
    const scopes =
      this.scopes !== undefined
        ? [...this.scopes]
        : firstScope
          ? [firstScope]
          : undefined;

    const authScheme: OpenIdConnectWithConfig = {
      type: 'openIdConnect',
      openIdConnectUrl: '',
      authorizationEndpoint: GOOGLE_OIDC_AUTH_ENDPOINT,
      tokenEndpoint: GOOGLE_OIDC_TOKEN_ENDPOINT,
      userinfoEndpoint: GOOGLE_OIDC_USERINFO_ENDPOINT,
      revocationEndpoint: GOOGLE_OIDC_REVOCATION_ENDPOINT,
      tokenEndpointAuthMethodsSupported: [
        'client_secret_post',
        'client_secret_basic',
      ],
      grantTypesSupported: ['authorization_code'],
      scopes,
    };

    return new OpenAPIToolset({
      specDict: openApiSpec,
      specType: 'yaml',
      authScheme,
      allowPrivateNetworkAccess: this.allowPrivateNetworkAccess,
    });
  }

  private async ensureToolsLoaded(): Promise<void> {
    if (this.openapiToolset) {
      return;
    }
    this.loadingPromise ??= (async () => {
      try {
        const openapiToolset = await this.loadToolsetWithOidcAuth();
        const restTools = (await openapiToolset.getTools()) as RestApiTool[];
        this.tools = restTools.map(
          (tool) =>
            new GoogleApiTool(tool, {
              clientId: this.clientId,
              clientSecret: this.clientSecret,
              serviceAccount: this.serviceAccount,
              additionalHeaders: this.additionalHeaders,
            }),
        );
        this.openapiToolset = openapiToolset;
      } catch (error: unknown) {
        this.loadingPromise = undefined;
        throw error;
      }
    })();
    await this.loadingPromise;
  }

  /**
   * Returns all tools in the toolset matching the active `toolFilter`.
   */
  @experimental
  override async getTools(context?: ReadonlyContext): Promise<GoogleApiTool[]> {
    await this.ensureToolsLoaded();
    return this.tools.filter((tool) => this.isToolSelected(tool, context));
  }

  /**
   * Updates the tool filter used by {@link getTools}.
   */
  @experimental
  setToolFilter(toolFilter: ToolPredicate | string[]): void {
    this.toolFilter = toolFilter;
  }

  /**
   * Configures OAuth2 client ID and secret across all tools in the toolset,
   * clearing any previously configured service account credentials and restoring
   * the OpenID Connect auth scheme on loaded tools.
   */
  @experimental
  configureAuth(clientId?: string, clientSecret?: string): void {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.serviceAccount = undefined;
    for (const tool of this.tools) {
      tool.configureAuth(clientId, clientSecret);
    }
  }

  /**
   * Configures Google service account credentials across all tools in the
   * toolset and clears any previously configured OAuth2 client credentials.
   */
  @experimental
  configureSaAuth(serviceAccount: ServiceAccount): void {
    this.serviceAccount = serviceAccount;
    this.clientId = undefined;
    this.clientSecret = undefined;
    for (const tool of this.tools) {
      tool.configureSaAuth(serviceAccount);
    }
  }

  @experimental
  override async close(): Promise<void> {
    if (this.openapiToolset) {
      await this.openapiToolset.close();
    }
  }
}
