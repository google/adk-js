/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {FunctionDeclaration} from '@google/genai';
import {OpenAPIV3} from 'openapi-types';
import {
  AuthCredentialTypes,
  ServiceAccount,
} from '../../auth/auth_credential.js';
import {experimental} from '../../utils/experimental.js';
import {BaseTool, RunAsyncToolRequest} from '../base_tool.js';
import {serviceAccountSchemeCredential} from '../openapi_tool/auth/auth_helpers.js';
import {RestApiTool} from '../openapi_tool/rest_api_tool.js';

const GOOGLE_API_TOOL_SIGNATURE_SYMBOL = Symbol.for('google.adk.googleApiTool');

/**
 * Options for constructing a {@link GoogleApiTool}.
 */
export interface GoogleApiToolOptions {
  clientId?: string;
  clientSecret?: string;
  serviceAccount?: ServiceAccount;
  /**
   * Default HTTP headers merged into every request executed by this tool
   * without overwriting headers already set on the request.
   */
  additionalHeaders?: Record<string, string>;
}

/**
 * Type guard to check if an object is an instance of {@link GoogleApiTool}.
 */
export function isGoogleApiTool(obj: unknown): obj is GoogleApiTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GOOGLE_API_TOOL_SIGNATURE_SYMBOL in obj &&
    (obj as Record<symbol, unknown>)[GOOGLE_API_TOOL_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Wraps a {@link RestApiTool} created from a Google API specification and adds
 * helper methods for configuring Google OpenID Connect or service account
 * credentials.
 */
@experimental
export class GoogleApiTool extends BaseTool {
  readonly [GOOGLE_API_TOOL_SIGNATURE_SYMBOL] = true;
  private readonly restApiTool: RestApiTool;
  private readonly initialAuthScheme?: OpenAPIV3.SecuritySchemeObject;

  constructor(restApiTool: RestApiTool, options: GoogleApiToolOptions = {}) {
    super({
      name: restApiTool.name,
      description: restApiTool.description,
      isLongRunning: restApiTool.isLongRunning,
    });
    this.restApiTool = restApiTool;
    this.initialAuthScheme = restApiTool.getAuthScheme();
    if (
      options.additionalHeaders &&
      Object.keys(options.additionalHeaders).length > 0
    ) {
      this.restApiTool.setDefaultHeaders(options.additionalHeaders);
    }
    if (options.serviceAccount !== undefined) {
      this.configureSaAuth(options.serviceAccount);
    } else if (
      options.clientId !== undefined ||
      options.clientSecret !== undefined
    ) {
      this.configureAuth(options.clientId, options.clientSecret);
    }
  }

  @experimental
  override _getDeclaration(): FunctionDeclaration {
    return this.restApiTool._getDeclaration();
  }

  @experimental
  override runAsync(request: RunAsyncToolRequest): Promise<unknown> {
    return this.restApiTool.runAsync(request);
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return this.restApiTool.detectErrorInResponse(response);
  }

  /**
   * Configures OpenID Connect OAuth2 client credentials on the underlying
   * {@link RestApiTool}, restoring its original auth scheme if service account
   * authentication was configured previously.
   */
  @experimental
  configureAuth(clientId?: string, clientSecret?: string): void {
    if (this.initialAuthScheme !== undefined) {
      this.restApiTool.configureAuthScheme(this.initialAuthScheme);
    }
    this.restApiTool.configureAuthCredential({
      authType: AuthCredentialTypes.OPEN_ID_CONNECT,
      oauth2: {
        clientId,
        clientSecret,
      },
    });
  }

  /**
   * Configures Google service account credentials and bearer auth scheme on
   * the underlying {@link RestApiTool}.
   */
  @experimental
  configureSaAuth(serviceAccount: ServiceAccount): void {
    const [authScheme, authCredential] =
      serviceAccountSchemeCredential(serviceAccount);
    this.restApiTool.configureAuthScheme(authScheme);
    this.restApiTool.configureAuthCredential(authCredential);
  }
}
