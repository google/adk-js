/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ApiError,
  Blob,
  type CallableTool,
  type Content,
  type ContentUnion,
  createPartFromText,
  FileData,
  type FunctionDeclaration,
  type GenerateContentConfig,
  GoogleGenAI,
  HttpOptions,
  HttpRetryOptions,
  type LiveConnectConfig,
  LiveServerMessage,
  type Part,
  type PartUnion,
  type SpeechConfig,
  Tool,
  type ToolListUnion,
  type ToolUnion,
} from '@google/genai';

import {recordContextCaching} from '../telemetry/api/instrumentation.js';
import {adaptComputerUseTool} from '../tools/computer_use/computer_use_toolset.js';
import {toClosableAsyncIterable} from '../utils/async_generator_utils.js';
import {AsyncQueue} from '../utils/async_queue.js';
import {mergeTrackingHeaders} from '../utils/client_labels.js';
import {
  base64Encode,
  isBrowser,
  isEnterpriseModeEnabled,
} from '../utils/env_aware_utils.js';
import {formatError} from '../utils/error_utils.js';
import {isLevelEnabled, logger, LogLevel} from '../utils/logger.js';
import {isGemini3OrNewer, isGeminiModel} from '../utils/model_name.js';
import {GCP_DOMAIN_PREFIX_PATTERN} from '../utils/resource_name_validation.js';
import {GeminiStreamingResponseAggregator} from '../utils/streaming_utils.js';
import {GoogleLLMVariant} from '../utils/variant_utils.js';
import {BaseLlm} from './base_llm.js';
import {BaseLlmConnection} from './base_llm_connection.js';
import {
  type CacheMetadata,
  validateCachedContentName,
} from './cache_metadata.js';
import {GeminiContextCacheManager} from './gemini_context_cache_manager.js';
import {GeminiLlmConnection} from './gemini_llm_connection.js';
import {generateContentViaInteractions} from './interactions_utils.js';
import {isContentObject, LlmRequest} from './llm_request.js';
import {createLlmResponse, LlmResponse} from './llm_response.js';

const VERTEX_PROJECT_PATTERN = `(?:${GCP_DOMAIN_PREFIX_PATTERN}:)?[a-zA-Z0-9][a-zA-Z0-9_-]*(?:\\.[a-zA-Z0-9_-]+)*`;

/**
 * The parameters for creating a Gemini instance.
 */
export interface GeminiParams {
  /**
   * The name of the model to use. Defaults to 'gemini-2.5-flash'.
   */
  model?: string;
  /**
   * The API key to use for the Gemini API. If not provided, it will look for
   * the GOOGLE_GENAI_API_KEY, GOOGLE_API_KEY or GEMINI_API_KEY environment
   * variable, in that order.
   */
  apiKey?: string;
  /**
   * Whether to use Vertex AI. If true, `project`, `location`
   * should be provided.
   */
  vertexai?: boolean;
  /**
   * The Vertex AI project ID. Required if `vertexai` is true.
   */
  project?: string;
  /**
   * The Vertex AI location. Required if `vertexai` is true.
   */
  location?: string;
  /**
   * Headers to merge with internally crafted headers.
   */
  headers?: Record<string, string>;
  /**
   * Whether to use the Interactions API for stateful conversations.
   */
  useInteractionsApi?: boolean;
  /**
   * Allow Gemini to retry failed responses.
   */
  retryOptions?: HttpRetryOptions;
  /**
   * Speech configuration for live connections, overriding any request-level
   * `SpeechConfig`.
   */
  speechConfig?: SpeechConfig;
}

const GEMINI_MODEL_SYMBOL = Symbol.for('google.adk.geminiModel');

/**
 * Guidance prepended to HTTP 429 (`RESOURCE_EXHAUSTED`) error messages.
 *
 * @internal
 */
export const RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE =
  '\nOn how to mitigate this issue, please refer to:\n\nhttps://google.github.io/adk-docs/agents/models/google-gemini/#error-code-429-resource_exhausted\n';

class ResourceExhaustedError extends ApiError {
  constructor(apiError: Error) {
    const message = apiError.message
      ? `${RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE}\n\n${apiError.message}`
      : RESOURCE_EXHAUSTED_POSSIBLE_FIX_MESSAGE;
    super({message, status: 429});
    this.name = 'ResourceExhaustedError';
    this.cause = apiError;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function rethrowWithResourceExhaustedGuidance(error: unknown): never {
  if (error instanceof ResourceExhaustedError) {
    throw error;
  }
  if (
    (error instanceof ApiError && error.status === 429) ||
    (error instanceof Error && error.name === 'RateLimitError')
  ) {
    throw new ResourceExhaustedError(error);
  }
  throw error;
}

/**
 * Type guard to check if an object is an instance of Gemini.
 * @param obj The object to check.
 * @returns True if the object is an instance of Gemini, false otherwise.
 */
export function isGemini(obj: unknown): obj is Gemini {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GEMINI_MODEL_SYMBOL in obj &&
    obj[GEMINI_MODEL_SYMBOL] === true
  );
}

/**
 * Integration for Gemini models.
 */
export class Gemini extends BaseLlm {
  readonly [GEMINI_MODEL_SYMBOL] = true;
  private readonly apiKey?: string;
  protected readonly vertexai: boolean;
  private readonly project?: string;
  private readonly location?: string;
  private readonly headers?: Record<string, string>;
  readonly useInteractionsApi: boolean;
  readonly retryOptions?: HttpRetryOptions;
  readonly speechConfig?: SpeechConfig;

  /**
   * @param params The parameters for creating a Gemini instance.
   */
  constructor({
    model,
    apiKey,
    vertexai,
    project,
    location,
    headers,
    useInteractionsApi,
    retryOptions,
    speechConfig,
  }: GeminiParams) {
    if (!model) {
      model = 'gemini-2.5-flash';
    }

    super({model});

    const params = geminiInitParams({
      model,
      vertexai,
      project,
      location,
      apiKey,
    });
    if (!params.vertexai && !params.apiKey) {
      throw new Error(
        'API key must be provided via constructor or the GOOGLE_GENAI_API_KEY, GOOGLE_API_KEY or GEMINI_API_KEY environment variable.',
      );
    }
    this.project = params.project;
    this.location = params.location;
    this.apiKey = params.apiKey;
    this.headers = headers;
    this.vertexai = !!params.vertexai;
    this.useInteractionsApi = !!useInteractionsApi;
    this.retryOptions = retryOptions;
    this.speechConfig = speechConfig;
  }

  /**
   * A list of model name patterns that are supported by this LLM.
   *
   * @returns A list of supported models.
   */
  static override readonly supportedModels: Array<string | RegExp> = [
    /^gemini-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
    // Gemma 4 works natively with Gemini without prompt-based workarounds.
    /^gemma-4[a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)*$/,
    // model optimizer pattern
    /^model-optimizer-[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/,
    // fine-tuned vertex endpoint pattern
    new RegExp(
      `^projects/${VERTEX_PROJECT_PATTERN}/locations/[a-zA-Z0-9_-]+/endpoints/[a-zA-Z0-9_-]+$`,
    ),
    // vertex gemini long name
    new RegExp(
      `^projects/${VERTEX_PROJECT_PATTERN}/locations/[a-zA-Z0-9_-]+/publishers/google/models/gemini[a-zA-Z0-9_-]+(?:\\.[a-zA-Z0-9_-]+)*(?:@[a-zA-Z0-9_-]+(?:\\.[a-zA-Z0-9_-]+)*)?$`,
    ),
  ];

  private _apiClient?: GoogleGenAI;
  private _apiBackend?: GoogleLLMVariant;
  private _trackingHeaders?: Record<string, string>;
  private _liveApiVersion?: string;
  private _liveApiClient?: GoogleGenAI;

  /**
   * Sends a request to the Gemini model.
   *
   * @param llmRequest The request to send to the Gemini model.
   * @param stream Whether to make a streaming call. Defaults to `false`.
   * @yields Each {@link LlmResponse} produced by the model. A non-streaming
   *     call yields exactly one; a streaming call yields the partial responses
   *     as they arrive, then a final aggregated response whenever the stream
   *     carried either content or usage/grounding/citation/logprobs/cache
   *     metadata. A metadata-only stream therefore still ends with one, holding
   *     the metadata and no `content`; only a stream with neither ends
   *     silently.
   */
  override async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal,
  ): AsyncGenerator<LlmResponse, void> {
    await adaptComputerUseRequest(llmRequest);
    if (this.useInteractionsApi) {
      try {
        yield* generateContentViaInteractions(
          this.apiClient,
          llmRequest,
          stream,
        );
      } catch (error: unknown) {
        rethrowWithResourceExhaustedGuidance(error);
      }
      return;
    }
    this.preprocessRequest(llmRequest);
    this.maybeAppendUserContent(llmRequest);

    let requestToSend = llmRequest;
    const resolvedModel = requestToSend.model ?? this.model;
    if (
      this.apiBackend === GoogleLLMVariant.GEMINI_API &&
      requestToSend.config &&
      requestToSend.config.toolConfig?.includeServerSideToolInvocations ==
        null &&
      mixesServerSideAndFunctionTools(requestToSend.config) &&
      (!isGeminiModel(resolvedModel) || isGemini3OrNewer(resolvedModel))
    ) {
      // Apply the flag to a shallow copy rather than mutating llmRequest.config
      // in place: Vertex AI rejects includeServerSideToolInvocations, and
      // RoutedLlm may retry the same request on a Vertex AI fallback model.
      requestToSend = {
        ...requestToSend,
        config: enableServerSideToolInvocations(requestToSend.config),
      };
    }
    let cacheMetadata: CacheMetadata | undefined;
    let cacheManager: GeminiContextCacheManager | undefined;
    if (llmRequest.cacheConfig) {
      // Apply explicit caching onto a shallow copy so failover wrappers such as
      // RoutedLlm still see the unstripped model, systemInstruction, tools, and
      // contents if this model call fails before yielding.
      requestToSend = {
        ...requestToSend,
        model: requestToSend.model ?? this.model,
        contents: [...requestToSend.contents],
        config: requestToSend.config ? {...requestToSend.config} : undefined,
      };
      const activeCacheManager = new GeminiContextCacheManager({
        genaiClient: this.apiClient,
      });
      cacheManager = activeCacheManager;
      cacheMetadata = await recordContextCaching(() =>
        activeCacheManager.handleContextCaching(requestToSend, abortSignal),
      );
    } else if (requestToSend.config?.cachedContent !== undefined) {
      validateCachedContentName(
        requestToSend.config.cachedContent,
        'cachedContent',
      );
    }

    const createdCacheName =
      cacheMetadata?.createdAt !== undefined &&
      cacheMetadata.cacheName &&
      cacheMetadata.cacheName !== llmRequest.cacheMetadata?.cacheName
        ? cacheMetadata.cacheName
        : undefined;
    let cacheMetadataYielded = false;

    try {
      if (llmRequest.cacheConfig && abortSignal?.aborted) {
        return;
      }

      logger.info(
        `Sending out request, model: ${requestToSend.model ?? this.model}, backend: ${this.apiBackend}, stream: ${stream}`,
      );

      if (!requestToSend.config) {
        requestToSend.config = {};
      }

      if (requestToSend === llmRequest) {
        requestToSend.config.httpOptions ??= {};
        requestToSend.config.httpOptions.headers = mergeTrackingHeaders(
          requestToSend.config.httpOptions.headers,
          this.getInstanceTrackingHeaders(),
        );
      } else {
        requestToSend.config.httpOptions = {
          ...requestToSend.config.httpOptions,
          headers: mergeTrackingHeaders(
            requestToSend.config.httpOptions?.headers,
            this.getInstanceTrackingHeaders(),
          ),
        };
      }

      if (abortSignal) {
        requestToSend.config.abortSignal = abortSignal;
      }

      try {
        if (isLevelEnabled(LogLevel.DEBUG)) {
          logger.debug(buildRequestLog(requestToSend));
        }
      } catch (error: unknown) {
        try {
          logger.debug(`Failed to build request log: ${formatError(error)}`);
        } catch {
          // Ignore debug-logging failures so model calls are not blocked.
        }
      }

      // The SDK resumes generations that the model pauses with a continuation
      // token, so a paused generation still arrives as one response or stream.
      const params = {
        model: requestToSend.model ?? this.model,
        contents: requestToSend.contents,
        config: requestToSend.config,
      };

      if (stream) {
        const streamResult =
          await this.apiClient.models.generateContentStream(params);
        const aggregator = new GeminiStreamingResponseAggregator();
        let receivedAnyChunk = false;
        for await (const response of toClosableAsyncIterable(streamResult)) {
          receivedAnyChunk = true;
          yield* aggregator.processResponse(response);
        }
        const finalResponse =
          aggregator.close() ??
          (receivedAnyChunk && cacheMetadata && cacheManager
            ? {partial: false}
            : undefined);
        if (finalResponse) {
          if (cacheMetadata && cacheManager) {
            cacheManager.populateCacheMetadataInResponse(
              finalResponse,
              cacheMetadata,
            );
            cacheMetadataYielded = true;
          }
          yield finalResponse;
        }
      } else {
        const response = await this.apiClient.models.generateContent(params);
        const llmResponse = createLlmResponse(response);
        if (cacheMetadata && cacheManager) {
          cacheManager.populateCacheMetadataInResponse(
            llmResponse,
            cacheMetadata,
          );
          cacheMetadataYielded = true;
        }
        yield llmResponse;
      }
    } catch (error: unknown) {
      rethrowWithResourceExhaustedGuidance(error);
    } finally {
      if (!cacheMetadataYielded && createdCacheName && cacheManager) {
        await cacheManager.cleanupCache(createdCacheName);
      }
    }
  }

  protected getHttpOptions(): HttpOptions {
    return {
      headers: mergeTrackingHeaders(this.headers, this.trackingHeaders),
      ...(this.retryOptions ? {retryOptions: this.retryOptions} : {}),
    };
  }

  private getInstanceTrackingHeaders(): Record<string, string> {
    const baseTrackingHeaders = this.trackingHeaders;
    const trackingHeaderKeys = new Set(
      Object.keys(baseTrackingHeaders).map((key) => key.toLowerCase()),
    );
    const mergedHeaders = mergeTrackingHeaders(
      this.headers,
      baseTrackingHeaders,
    );
    return Object.fromEntries(
      Object.entries(mergedHeaders).filter(([key]) =>
        trackingHeaderKeys.has(key.toLowerCase()),
      ),
    );
  }

  get apiClient(): GoogleGenAI {
    if (this._apiClient) {
      return this._apiClient;
    }

    if (this.vertexai) {
      this._apiClient = new GoogleGenAI({
        vertexai: this.vertexai,
        project: this.project,
        location: this.location,
        httpOptions: this.getHttpOptions(),
      });
    } else {
      this._apiClient = new GoogleGenAI({
        vertexai: false,
        apiKey: this.apiKey,
        httpOptions: this.getHttpOptions(),
      });
    }
    return this._apiClient;
  }

  get apiBackend(): GoogleLLMVariant {
    if (!this._apiBackend) {
      this._apiBackend = this.apiClient.vertexai
        ? GoogleLLMVariant.VERTEX_AI
        : GoogleLLMVariant.GEMINI_API;
    }
    return this._apiBackend;
  }

  get liveApiVersion(): string {
    if (!this._liveApiVersion) {
      // Vertex uses the beta API; the AI Studio backend uses v1alpha.
      this._liveApiVersion =
        this.apiBackend === GoogleLLMVariant.VERTEX_AI ? 'v1beta1' : 'v1alpha';
    }
    return this._liveApiVersion;
  }

  protected getLiveHttpOptions(): HttpOptions {
    return {
      headers: this.trackingHeaders,
      apiVersion: this.liveApiVersion,
    };
  }

  get liveApiClient(): GoogleGenAI {
    if (!this._liveApiClient) {
      if (this.vertexai) {
        this._liveApiClient = new GoogleGenAI({
          vertexai: this.vertexai,
          project: this.project,
          location: this.location || 'global',
          httpOptions: this.getLiveHttpOptions(),
        });
      } else {
        this._liveApiClient = new GoogleGenAI({
          vertexai: false,
          apiKey: this.apiKey,
          httpOptions: this.getLiveHttpOptions(),
        });
      }
    }
    return this._liveApiClient;
  }

  /**
   * Connects to the Gemini model and returns an llm connection.
   *
   * @param llmRequest LlmRequest, the request to send to the Gemini model.
   * @returns BaseLlmConnection, the connection to the Gemini model.
   */
  override async connect(llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    const liveConnectConfig = {...llmRequest.liveConnectConfig};

    // add tracking headers to custom headers and set api_version given
    // the customized http options will override the one set in the api client
    // constructor
    if (liveConnectConfig.httpOptions) {
      liveConnectConfig.httpOptions = {
        ...liveConnectConfig.httpOptions,
        headers: {
          ...liveConnectConfig.httpOptions.headers,
          ...this.trackingHeaders,
        },
        apiVersion: this.liveApiVersion,
      };
    }

    if (this.speechConfig != null) {
      liveConnectConfig.speechConfig = this.speechConfig;
    }

    if (llmRequest.config?.systemInstruction) {
      liveConnectConfig.systemInstruction = {
        role: 'system',
        // TODO - b/425992518: validate type casting works well.
        parts: [
          createPartFromText(llmRequest.config.systemInstruction as string),
        ],
      };
    }

    liveConnectConfig.tools = llmRequest.config?.tools;

    // Gemini API (AI Studio) rejects `sessionResumption.transparent`; it is a
    // Vertex-only flag. Strip it so callers can set a uniform resumption config
    // regardless of backend.
    if (
      this.apiBackend === GoogleLLMVariant.GEMINI_API &&
      liveConnectConfig.sessionResumption
    ) {
      const {transparent: _transparent, ...resumption} =
        liveConnectConfig.sessionResumption;
      liveConnectConfig.sessionResumption = resumption;
    }

    const modelVersion = llmRequest.model ?? this.model;
    logger.info(
      `Connecting to live model: ${modelVersion}, backend: ${this.apiBackend}`,
    );
    if (isLevelEnabled(LogLevel.DEBUG)) {
      const responseModalities =
        liveConnectConfig.responseModalities ??
        liveConnectConfig.generationConfig?.responseModalities;
      logger.debug(
        `Connecting to live with model: ${modelVersion}, contents: ${llmRequest.contents.length}, response modalities: ${safeLogStringify(responseModalities ?? [])}`,
      );
      logger.debug(
        `Live connect config: ${buildLiveConnectConfigLog(liveConnectConfig)}`,
      );
    }

    const messageQueue = new AsyncQueue<LiveServerMessage>();

    const liveSession = await this.liveApiClient.live.connect({
      model: modelVersion,
      config: liveConnectConfig,
      callbacks: {
        onmessage: (message) => {
          messageQueue.push(message);
        },
        onerror: (error) => {
          messageQueue.error(error);
        },
        onclose: () => {
          messageQueue.close();
        },
      },
    });
    return new GeminiLlmConnection(liveSession, modelVersion, messageQueue);
  }

  protected preprocessRequest(llmRequest: LlmRequest): void {
    if (this.apiBackend === GoogleLLMVariant.GEMINI_API) {
      if (llmRequest.config) {
        // Using API key from Google AI Studio to call model doesn't support
        // labels.
        (llmRequest.config as {labels?: unknown}).labels = undefined;
      }
      if (llmRequest.contents) {
        for (const content of llmRequest.contents) {
          if (!content.parts) continue;
          for (const part of content.parts) {
            if (part.inlineData) {
              part.inlineData = {...part.inlineData};
              removeDisplayNameIfPresent(part.inlineData);
            }
            if (part.fileData) {
              part.fileData = {...part.fileData};
              removeDisplayNameIfPresent(part.fileData);
            }
          }
        }
      }
    }
  }
}

/**
 * Adapts a request that carries a computer use configuration to the computer
 * use model.
 *
 * The model does not accept a system instruction alongside computer use, so it
 * is dropped. The model can call `wait_5_seconds`, so a `wait_5_seconds` tool
 * that waits 5 seconds is registered next to `wait`, which Gemini 3.x calls.
 */
async function adaptComputerUseRequest(llmRequest: LlmRequest): Promise<void> {
  if (
    !llmRequest.config?.tools?.some(
      (tool) => 'computerUse' in tool && (tool as Tool).computerUse,
    )
  ) {
    return;
  }
  llmRequest.config.systemInstruction = undefined;

  const waitTool = Object.hasOwn(llmRequest.toolsDict, 'wait')
    ? llmRequest.toolsDict['wait']
    : undefined;
  await adaptComputerUseTool({
    methodName: 'wait',
    adapter: (waitFunc) => ({
      name: 'wait_5_seconds',
      description: 'Waits for 5 seconds.',
      execute: (_args, toolContext) => waitFunc({seconds: 5}, toolContext),
    }),
    llmRequest,
  });
  if (waitTool && Object.hasOwn(llmRequest.toolsDict, 'wait_5_seconds')) {
    llmRequest.toolsDict['wait'] = waitTool;
  }
}

function removeDisplayNameIfPresent(
  dataObj: Blob | FileData | undefined,
): void {
  // display_name is not supported for Gemini API (non-vertex)
  if (dataObj && (dataObj as FileData).displayName) {
    (dataObj as FileData).displayName = undefined;
  }
}

/**
 * Returns whether `config.tools` declares both a built-in server-side tool and
 * at least one function declaration.
 */
function mixesServerSideAndFunctionTools(
  config: GenerateContentConfig,
): boolean {
  if (!config.tools?.length) {
    return false;
  }
  let hasFunctionDeclarations = false;
  let hasServerSideTool = false;
  for (const tool of config.tools) {
    if (isCallableTool(tool)) {
      continue;
    }
    if (tool.functionDeclarations?.length) {
      hasFunctionDeclarations = true;
    }
    if (
      tool.googleSearch != null ||
      tool.googleMaps != null ||
      tool.urlContext != null ||
      tool.fileSearch != null ||
      tool.codeExecution != null
    ) {
      hasServerSideTool = true;
    }
    if (hasFunctionDeclarations && hasServerSideTool) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a shallow copy of `config` with
 * `toolConfig.includeServerSideToolInvocations` set to `true`.
 */
function enableServerSideToolInvocations(
  config: GenerateContentConfig,
): GenerateContentConfig {
  return {
    ...config,
    toolConfig: {
      ...(config.toolConfig ?? {}),
      includeServerSideToolInvocations: true,
    },
  };
}

export function geminiInitParams({
  model,
  vertexai,
  project,
  location,
  apiKey,
}: GeminiParams) {
  const params: GeminiParams = {model, vertexai, project, location, apiKey};

  params.vertexai = !!vertexai;
  if (vertexai === undefined && !isBrowser()) {
    params.vertexai = isEnterpriseModeEnabled();
  }

  if (params.vertexai) {
    if (!isBrowser() && !params.project) {
      params.project = process.env['GOOGLE_CLOUD_PROJECT'];
    }
    if (!isBrowser() && !params.location) {
      params.location = process.env['GOOGLE_CLOUD_LOCATION'];
    }
    if (!params.project) {
      throw new Error(
        'VertexAI project must be provided via constructor or GOOGLE_CLOUD_PROJECT environment variable.',
      );
    }
    if (!params.location) {
      throw new Error(
        'VertexAI location must be provided via constructor or GOOGLE_CLOUD_LOCATION environment variable.',
      );
    }
  } else {
    if (!params.apiKey && !isBrowser()) {
      // `GOOGLE_API_KEY` before `GEMINI_API_KEY`, matching @google/genai's own
      // `getApiKeyFromEnv()` and adk-python, which leaves the choice to the SDK
      // entirely. Resolving the key here shadows the SDK, so an order that
      // disagrees with it makes its "Both GOOGLE_API_KEY and GEMINI_API_KEY are
      // set. Using GOOGLE_API_KEY." warning describe a key adk-js did not use.
      //
      // `GOOGLE_GENAI_API_KEY` stays first: no SDK understands that name, and
      // `adk create` writes it into every scaffolded .env, so it is the
      // adk-js-specific override.
      params.apiKey =
        process.env['GOOGLE_GENAI_API_KEY'] ||
        process.env['GOOGLE_API_KEY'] ||
        process.env['GEMINI_API_KEY'];
    }
  }
  return params;
}

const CONFIG_LOG_ERROR = '<error building config log>';

/**
 * Options configuring {@link sanitizeForJson}.
 *
 * @internal
 */
export interface SanitizeForJsonOptions {
  /** Serialization target: `'log'` (default) or `'functionResponse'`. */
  readonly mode?: 'log' | 'functionResponse';
  /** When `true`, rethrows property getter errors instead of replacing them with `'[Unreadable]'`. */
  readonly rethrowGetterErrors?: boolean;
}

function isCallableTool(tool: unknown): tool is CallableTool {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    'tool' in tool &&
    typeof tool.tool === 'function'
  );
}

function toUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) {
    return value;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  return undefined;
}

function sanitizeForJsonWithAncestors(
  value: unknown,
  ancestors: Set<object>,
  options: SanitizeForJsonOptions,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (
    typeof value === 'bigint' ||
    typeof value === 'symbol' ||
    typeof value === 'function'
  ) {
    return String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  }
  if (value instanceof RegExp) {
    return value.toString();
  }
  const isFunctionResponse = options.mode === 'functionResponse';
  if (value instanceof Error) {
    return isFunctionResponse
      ? formatError(value)
      : value.message || value.name;
  }
  const binary = toUint8Array(value);
  if (binary !== undefined) {
    return isFunctionResponse ? base64Encode(binary) : '[Binary]';
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (!isFunctionResponse) {
    if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) {
      return '[AbortSignal]';
    }
    if (isCallableTool(value)) {
      return '[CallableTool]';
    }
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        item === undefined
          ? null
          : sanitizeForJsonWithAncestors(item, ancestors, options),
      );
    }
    if (value instanceof Set) {
      return Array.from(value, (item) =>
        item === undefined
          ? null
          : sanitizeForJsonWithAncestors(item, ancestors, options),
      );
    }
    if (value instanceof Map) {
      if (isFunctionResponse) {
        return Object.fromEntries(
          Array.from(value.entries())
            .filter(([, v]) => v !== undefined)
            .map(([k, v]): [string, unknown] => [
              String(k),
              sanitizeForJsonWithAncestors(v, ancestors, options),
            ]),
        );
      }
      return Array.from(value.entries(), ([k, v]) => [
        sanitizeForJsonWithAncestors(k, ancestors, options),
        sanitizeForJsonWithAncestors(v, ancestors, options),
      ]);
    }

    if (isFunctionResponse) {
      const toJson: unknown = Reflect.get(value, 'toJSON');
      if (typeof toJson === 'function') {
        const jsonValue: unknown = Reflect.apply(toJson, value, []);
        if (jsonValue !== value) {
          return jsonValue === undefined
            ? null
            : sanitizeForJsonWithAncestors(jsonValue, ancestors, options);
        }
      }
    }

    const keys = Object.keys(value);
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype && keys.length === 0) {
      return String(value);
    }

    const sanitized: Record<string, unknown> = {};
    for (const key of keys) {
      let propValue: unknown;
      try {
        propValue = Reflect.get(value, key);
      } catch (err: unknown) {
        if (options.rethrowGetterErrors) {
          throw err;
        }
        propValue = '[Unreadable]';
      }
      if (propValue === undefined) {
        continue;
      }
      Object.defineProperty(sanitized, key, {
        value: sanitizeForJsonWithAncestors(propValue, ancestors, options),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return sanitized;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Recursively converts an arbitrary runtime value into a cycle-safe,
 * JSON-friendly representation.
 *
 * @internal
 */
export function sanitizeForJson(
  value: unknown,
  options: SanitizeForJsonOptions = {},
): unknown {
  return sanitizeForJsonWithAncestors(value, new Set<object>(), options);
}

function safeLogStringify(value: unknown): string {
  try {
    return JSON.stringify(sanitizeForJson(value)) ?? '';
  } catch {
    return String(value);
  }
}

interface FoundFunctionDeclarations {
  readonly declarations: FunctionDeclaration[];
  readonly toolIndex?: number;
}

function findFunctionDeclarations(
  tools: ToolListUnion | undefined,
): FoundFunctionDeclarations {
  if (!tools) {
    return {declarations: []};
  }
  for (let idx = 0; idx < tools.length; idx++) {
    const tool = tools[idx];
    if (!tool || isCallableTool(tool)) {
      continue;
    }
    if (
      'functionDeclarations' in tool &&
      Array.isArray(tool.functionDeclarations) &&
      tool.functionDeclarations.length > 0
    ) {
      return {
        declarations: tool.functionDeclarations,
        toolIndex: idx,
      };
    }
  }
  return {declarations: []};
}

function buildFunctionDeclarationLog(funcDecl: FunctionDeclaration): string {
  if (!funcDecl || typeof funcDecl !== 'object') {
    return '';
  }
  try {
    let paramStr = '{}';
    if (
      funcDecl.parameters?.properties &&
      Object.keys(funcDecl.parameters.properties).length > 0
    ) {
      paramStr = safeLogStringify(funcDecl.parameters.properties);
    } else if (funcDecl.parametersJsonSchema != null) {
      paramStr = safeLogStringify(funcDecl.parametersJsonSchema);
    }

    let returnStr = '';
    if (funcDecl.response) {
      returnStr = `-> ${safeLogStringify(funcDecl.response)}`;
    } else if (funcDecl.responseJsonSchema != null) {
      returnStr = `-> ${safeLogStringify(funcDecl.responseJsonSchema)}`;
    }

    return `${funcDecl.name ?? ''}: ${paramStr} ${returnStr}`;
  } catch {
    return '<error building function declaration log>';
  }
}

function redactPartForLog(part: Part): Part {
  if (
    !part ||
    typeof part !== 'object' ||
    !part.inlineData ||
    typeof part.inlineData !== 'object'
  ) {
    return part;
  }
  const {data: _data, ...inlineDataWithoutBytes} = part.inlineData;
  return {
    ...part,
    inlineData: inlineDataWithoutBytes,
  };
}

function redactPartUnionForLog(part: PartUnion): PartUnion {
  return typeof part === 'string' ? part : redactPartForLog(part);
}

function buildContentLog(content: Content): string {
  if (!content || typeof content !== 'object') {
    return safeLogStringify(content);
  }
  try {
    const redactedContent: Content = Array.isArray(content.parts)
      ? {...content, parts: content.parts.map(redactPartForLog)}
      : content;
    return safeLogStringify(redactedContent);
  } catch {
    return '<error building content log>';
  }
}

function redactContentUnionForLog(contentUnion: ContentUnion): unknown {
  if (typeof contentUnion === 'string') {
    return contentUnion;
  }
  if (Array.isArray(contentUnion)) {
    return contentUnion.map(redactPartUnionForLog);
  }
  if (isContentObject(contentUnion)) {
    return Array.isArray(contentUnion.parts)
      ? {
          ...contentUnion,
          parts: contentUnion.parts.map(redactPartForLog),
        }
      : contentUnion;
  }
  return redactPartForLog(contentUnion);
}

function buildSystemInstructionLog(
  systemInstruction: ContentUnion | undefined,
): string {
  if (systemInstruction === undefined || systemInstruction === null) {
    return '';
  }
  if (typeof systemInstruction === 'string') {
    return systemInstruction;
  }
  try {
    return safeLogStringify(redactContentUnionForLog(systemInstruction));
  } catch {
    return '<error building system instruction log>';
  }
}

type ConfigLogEntryResult =
  {action: 'skip'} | {action: 'replace'; value: unknown} | {action: 'copy'};

function serializeConfigForLog(
  config: object | undefined,
  handleKey?: (key: string) => ConfigLogEntryResult,
): string {
  if (!config) {
    return '{}';
  }
  try {
    const configToLog: Record<string, unknown> = {};
    for (const key of Object.keys(config)) {
      if (key === 'httpOptions' || key === 'abortSignal') {
        continue;
      }
      const handled = handleKey?.(key);
      if (handled?.action === 'skip') {
        continue;
      }
      const value: unknown =
        handled?.action === 'replace'
          ? handled.value
          : Reflect.get(config, key);
      if (value !== undefined) {
        Object.defineProperty(configToLog, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
    }
    const sanitized = sanitizeForJson(configToLog, {rethrowGetterErrors: true});
    return JSON.stringify(sanitized) ?? '{}';
  } catch {
    return CONFIG_LOG_ERROR;
  }
}

function buildLiveConnectConfigLog(
  liveConnectConfig: LiveConnectConfig,
): string {
  return serializeConfigForLog(liveConnectConfig, (key) => {
    if (key !== 'systemInstruction') {
      return {action: 'copy'};
    }
    const systemInstruction = liveConnectConfig.systemInstruction;
    return {
      action: 'replace',
      value:
        systemInstruction === undefined || systemInstruction === null
          ? systemInstruction
          : redactContentUnionForLog(systemInstruction),
    };
  });
}

function stripFunctionDeclarationsFromTool(tool: ToolUnion): unknown {
  if (isCallableTool(tool)) {
    return '[CallableTool]';
  }
  const {functionDeclarations: _omitted, ...rest} = tool;
  return rest;
}

function buildConfigLog(
  config: GenerateContentConfig | undefined,
  functionDeclToolIndex: number | undefined,
): string {
  return serializeConfigForLog(config, (key) => {
    if (key === 'systemInstruction') {
      return {action: 'skip'};
    }
    if (key !== 'tools') {
      return {action: 'copy'};
    }
    const tools = config?.tools;
    if (functionDeclToolIndex === undefined || !tools || tools.length === 0) {
      return {action: 'skip'};
    }
    return {
      action: 'replace',
      value: tools.map((tool, idx) =>
        idx === functionDeclToolIndex
          ? stripFunctionDeclarationsFromTool(tool)
          : isCallableTool(tool)
            ? '[CallableTool]'
            : tool,
      ),
    };
  });
}

/**
 * Builds a sanitized debug log representation of an {@link LlmRequest}.
 *
 * Excludes `httpOptions`, `abortSignal`, and inline binary payloads so request
 * credentials and raw file bytes are never written to logs.
 *
 * @internal
 */
export function buildRequestLog(req: LlmRequest): string {
  let config: GenerateContentConfig | undefined;
  let configAccessFailed = false;
  try {
    config = req.config;
  } catch {
    configAccessFailed = true;
  }

  let systemInstruction: ContentUnion | undefined;
  try {
    systemInstruction = config?.systemInstruction;
  } catch {
    systemInstruction = undefined;
  }

  let foundDecls: FoundFunctionDeclarations = {declarations: []};
  try {
    foundDecls = findFunctionDeclarations(config?.tools);
  } catch {
    foundDecls = {declarations: []};
  }

  const functionLogs = foundDecls.declarations.map(buildFunctionDeclarationLog);
  let contentsLogs: string[];
  try {
    contentsLogs = Array.isArray(req.contents)
      ? req.contents.map(buildContentLog)
      : [];
  } catch {
    contentsLogs = ['<error building contents log>'];
  }
  const configLog = configAccessFailed
    ? CONFIG_LOG_ERROR
    : buildConfigLog(config, foundDecls.toolIndex);

  return `
LLM Request:
-----------------------------------------------------------
System Instruction:
${buildSystemInstructionLog(systemInstruction)}
-----------------------------------------------------------
Config:
${configLog}
-----------------------------------------------------------
Contents:
${contentsLogs.join('\n')}
-----------------------------------------------------------
Functions:
${functionLogs.join('\n')}
-----------------------------------------------------------
`;
}
