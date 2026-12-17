/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import {HttpOptions} from '@google/genai';

import {InputValidationError} from '../errors/input_validation_error.js';
import {getEnvVar, isBrowser} from '../utils/env_aware_utils.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeUrlSegment,
  hasAuthorityBackslash,
  hasControlChar,
  isCloudMetadataHostname,
  stripTrailingDots,
} from '../utils/resource_name_validation.js';
import {
  isHttpUrl,
  isIpAddress,
  isLinkLocalAddress,
  normalizeHost,
} from '../utils/ssrf_guard.js';

import {BaseLlmConnection} from './base_llm_connection.js';
import {Gemini, geminiInitParams, GeminiParams} from './google_llm.js';
import {LlmRequest} from './llm_request.js';
import {LlmResponse} from './llm_response.js';

const APIGEE_PROXY_URL_ENV_VARIABLE_NAME = 'APIGEE_PROXY_URL';
const VALID_APIGEE_PROVIDERS = new Set(['vertex_ai', 'gemini']);

export interface ApigeeLlmParams extends GeminiParams {
  /**
   * The name of the model to use. The model string specifies the LLM provider
   * (e.g., Vertex AI, Gemini), API version, and the model ID. Supported format:
   *     `apigee/[<provider>/][<version>/]<model_id>`
   *     Components:
   *       `provider` (optional): `vertex_ai` or `gemini`. If omitted, `vertexai`
   *         or `GOOGLE_GENAI_USE_ENTERPRISE` (and the deprecated
   *         `GOOGLE_GENAI_USE_VERTEXAI`) determines the backend, defaulting to
   *         `gemini`. An explicit `provider` takes precedence over `vertexai`
   *         and environment variables.
   *       `version` (optional): The API version (e.g., `v1`, `v1beta`). If
   *         omitted, the default version for the provider is used.
   *       `model_id` (required): The model identifier (e.g.,
   *         `gemini-2.5-flash`).
   *     Examples:
   *       - `apigee/gemini-2.5-flash`
   *       - `apigee/v1/gemini-2.5-flash`
   *       - `apigee/vertex_ai/gemini-2.5-flash`
   *       - `apigee/gemini/v1/gemini-2.5-flash`
   *       - `apigee/vertex_ai/v1beta/gemini-2.5-flash`
   */
  model: string;
  /**
   * The proxy URL for the provider API. If not provided, it will look for
   * the APIGEE_PROXY_URL environment variable.
   */
  proxyUrl?: string;
  /**
   * API key to use. If not provided, it will look for the GOOGLE_GENAI_API_KEY,
   * GOOGLE_API_KEY or GEMINI_API_KEY environment variable, in that order. If
   * gemini provider is selected and no key is provided, the fake key "-" will
   * be used for the "x-goog-api-key" header.
   */
  apiKey?: string;
}

export class ApigeeLlm extends Gemini {
  private readonly proxyUrl: string;
  private readonly apiVersion?: string;

  /**
   * A list of model name patterns that are supported by this LLM.
   *
   * @returns A list of supported models.
   */
  static override readonly supportedModels: Array<string | RegExp> = [
    /apigee\/.*/,
  ];

  constructor({
    model,
    proxyUrl,
    apiKey,
    vertexai,
    location,
    project,
    headers,
    retryOptions,
    speechConfig,
  }: ApigeeLlmParams) {
    if (!validateModel(model)) {
      throw new Error(
        `Model ${
          model
        } is not a valid Apigee model, expected apigee/[<provider>/][<version>/]<model_id>`,
      );
    }

    super({
      ...apigeeToGeminiInitParams({model, vertexai, project, location, apiKey}),
      headers,
      retryOptions,
      speechConfig,
    });

    this.apiVersion = identifyApiVersion(model);
    this.proxyUrl = proxyUrl ?? '';
    if (!isBrowser() && !this.proxyUrl) {
      this.proxyUrl = getEnvVar(APIGEE_PROXY_URL_ENV_VARIABLE_NAME) ?? '';
    }
    if (!this.proxyUrl) {
      throw new Error(
        `Proxy URL must be provided via the constructor or ${
          APIGEE_PROXY_URL_ENV_VARIABLE_NAME
        } environment variable.`,
      );
    }
    validateProxyUrl(this.proxyUrl);
  }

  protected override getHttpOptions(): HttpOptions {
    const opts = super.getHttpOptions();
    opts.baseUrl = this.proxyUrl;
    if (this.apiVersion) {
      opts.apiVersion = this.apiVersion;
    }
    return opts;
  }

  protected override getLiveHttpOptions(): HttpOptions {
    const opts = super.getLiveHttpOptions();
    opts.baseUrl = this.proxyUrl;
    return opts;
  }

  override get liveApiVersion(): string {
    return this.apiVersion ?? (this.vertexai ? 'v1beta1' : 'v1alpha');
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    const modelToUse = llmRequest.model ?? this.model;
    llmRequest.model = getModelId(modelToUse);
    yield* super.generateContentAsync(llmRequest, stream, abortSignal);
  }

  override async connect(llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    const modelToUse = llmRequest.model ?? this.model;
    llmRequest.model = getModelId(modelToUse);
    return super.connect(llmRequest);
  }
}

function identifyApiVersion(model: string): string | undefined {
  const modelTrimmed = model.startsWith('apigee/')
    ? model.substring('apigee/'.length)
    : model;
  const components = modelTrimmed.split('/');
  if (components.length === 3) {
    // Format: <provider>/<version>/<model_id>
    return components[1];
  }
  if (
    components.length === 2 &&
    !VALID_APIGEE_PROVIDERS.has(components[0]) &&
    components[0].startsWith('v')
  ) {
    // Format: <version>/<model_id>, excluding <provider>/<model_id>
    return components[0];
  }
  return undefined;
}

function apigeeToGeminiInitParams({
  model,
  vertexai,
  project,
  location,
  apiKey,
}: GeminiParams) {
  const resolvedVertexai = model?.startsWith('apigee/gemini/')
    ? false
    : model?.startsWith('apigee/vertex_ai/')
      ? true
      : vertexai;
  const params = geminiInitParams({
    model,
    vertexai: resolvedVertexai,
    project,
    location,
    apiKey,
  });
  if (params.vertexai) {
    return params;
  }
  if (!params.apiKey) {
    logger.warn(
      `No API key provided when using a Gemini model, using a fake key "-".`,
    );
    params.apiKey = '-';
  }
  return params;
}

/**
 * Extracts the model ID from the model string.
 *
 * @param model - The model string (e.g. "apigee/gemini-2.5-flash")
 * @returns The the model id (e.g. "gemini-2.5-flash")
 */
function getModelId(model: string): string {
  if (!validateModel(model)) {
    throw new Error(
      `Model ${
        model
      } is not a valid Apigee model, expected apigee/[<provider>/][<version>/]<model_id>`,
    );
  }
  const components = model.split('/');
  return components[components.length - 1];
}

function validateProxyUrl(rawUrl: string): void {
  if (hasControlChar(rawUrl)) {
    throw new InputValidationError(
      'Apigee proxy URL must not contain control characters.',
    );
  }
  const trimmed = rawUrl.trim();
  if (hasAuthorityBackslash(trimmed)) {
    throw new InputValidationError(
      'Apigee proxy URL authority must not contain backslashes.',
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InputValidationError('Invalid Apigee proxy URL.');
  }
  if (!isHttpUrl(parsed) || parsed.hostname.length === 0) {
    throw new InputValidationError(
      'Apigee proxy URL must use the http: or https: protocol and include a hostname.',
    );
  }
  if (parsed.username || parsed.password) {
    throw new InputValidationError(
      'Apigee proxy URL must not contain embedded credentials.',
    );
  }
  if (
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    throw new InputValidationError(
      'Apigee proxy URL must not contain a query string or fragment.',
    );
  }
  const host = stripTrailingDots(normalizeHost(parsed.hostname).toLowerCase());
  if (
    !host ||
    isCloudMetadataHostname(host) ||
    (isIpAddress(host) && isLinkLocalAddress(host))
  ) {
    throw new InputValidationError(
      'Apigee proxy URL must not target a cloud metadata or link-local host.',
    );
  }
}

function isSafeApigeeSegment(segment: string, fieldName: string): boolean {
  if (segment.includes('..')) {
    return false;
  }
  try {
    assertSafeUrlSegment(segment, fieldName);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validates the Apigee model string format.
 *
 * @param model - The model string.
 * @returns True if the model string is valid, false otherwise.
 */
function validateModel(model: string): boolean {
  if (!model.startsWith('apigee/')) {
    return false;
  }
  const modelPart = model.substring('apigee/'.length);
  if (modelPart.length === 0) {
    return false;
  }
  const components = modelPart.split('/');
  const modelId = components[components.length - 1];
  if (!isSafeApigeeSegment(modelId, 'model_id')) {
    return false;
  }
  // If the model string has exactly 1 component, it means only the model_id
  // is present. This is a valid format (e.g. "apigee/my-model").
  if (components.length === 1) {
    return true;
  }
  if (components.length === 2) {
    // allowed format: apigee/<provider>/<model_id>
    // (e.g. apigee/vertex_ai/my-model)
    if (VALID_APIGEE_PROVIDERS.has(components[0])) {
      return true;
    }
    // allowed format: apigee/<version>/<model_id>
    // (e.g. apigee/v1beta1/my-model)
    return (
      components[0].startsWith('v') &&
      isSafeApigeeSegment(components[0], 'version')
    );
  }
  if (components.length === 3) {
    // allowed format: apigee/<provider>/<version>/<model_id>
    // (e.g. apigee/vertex_ai/v1beta1/my-model)
    if (!VALID_APIGEE_PROVIDERS.has(components[0])) {
      return false;
    }
    return (
      components[1].startsWith('v') &&
      isSafeApigeeSegment(components[1], 'version')
    );
  }
  return false;
}
