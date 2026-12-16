/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CallableTool,
  Content,
  ContentUnion,
  CreateCachedContentConfig,
  GoogleGenAI,
  HttpOptions,
  Tool,
  ToolListUnion,
  ToolUnion,
} from '@google/genai';

import {
  type ResolvedContextCacheConfig,
  createContextCacheConfig,
  formatCacheTtlString,
} from '../agents/context_cache_config.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {recordCacheCreation} from '../telemetry/api/instrumentation.js';
import {formatError, isInvocationCancellation} from '../utils/error_utils.js';
import {sha256Hex, stableStringify} from '../utils/hash_utils.js';
import {logger} from '../utils/logger.js';
import {matchesConfiguredProject} from '../utils/resource_name_validation.js';
import {
  type CacheMetadata,
  type ParsedCachedContentName,
  createCacheMetadata,
  formatCacheMetadata,
  validateCachedContentName,
} from './cache_metadata.js';
import type {LlmRequest} from './llm_request.js';
import type {LlmResponse} from './llm_response.js';

// Named Gemini model families have documented explicit-cache floors. For
// opaque tuned-model and endpoint IDs, the server remains authoritative.
const GEMINI_2_5_MIN_CACHE_TOKENS = 2048;
const GEMINI_3_MIN_CACHE_TOKENS = 4096;

const EXPLICIT_CACHING_UNSUPPORTED_SUBSTRINGS = [
  'does not support explicit context caching',
  'explicit caching is not supported for ',
  'is not supported for context caching',
] as const;

const GEMINI_CONTEXT_CACHE_MANAGER_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.geminiContextCacheManager',
);

const modelsWithoutExplicitCaching = new WeakMap<GoogleGenAI, Set<string>>();

/**
 * Backend namespace that owns explicit context cache resources for a
 * `GoogleGenAI` client.
 */
export interface CacheScope {
  readonly backend: 'vertex' | 'gemini';
  readonly project?: string;
  readonly location?: string;
  readonly baseUrl?: string;
}

/**
 * Options for constructing a {@link GeminiContextCacheManager}.
 */
export interface GeminiContextCacheManagerOptions {
  /** The `GoogleGenAI` client used for cache operations. */
  readonly genaiClient: GoogleGenAI;

  /**
   * Clock function returning the current Unix epoch time in milliseconds.
   * Defaults to `Date.now`.
   */
  readonly now?: () => number;
}

/**
 * `@google/genai` declares `apiClient` as `protected readonly`, so reading its
 * initialized `clientOptions` for cache scope isolation uses a narrow
 * structural view.
 */
interface InternalApiClient {
  readonly clientOptions?: {
    readonly project?: string;
    readonly location?: string;
    readonly httpOptions?: HttpOptions;
  };
  readonly getProject?: () => string | undefined;
  readonly getLocation?: () => string | undefined;
  readonly getCustomBaseUrl?: () => string | undefined;
}

function readInternalApiClient(
  genaiClient: GoogleGenAI,
): InternalApiClient | undefined {
  const client: unknown = Reflect.get(genaiClient, 'apiClient');
  if (typeof client !== 'object' || client === null) {
    return undefined;
  }
  return client as InternalApiClient;
}

function getUnsupportedModelsSet(genaiClient: GoogleGenAI): Set<string> {
  let unsupported = modelsWithoutExplicitCaching.get(genaiClient);
  if (!unsupported) {
    unsupported = new Set<string>();
    modelsWithoutExplicitCaching.set(genaiClient, unsupported);
  }
  return unsupported;
}

function isCallableTool(tool: ToolUnion): tool is CallableTool {
  return (
    typeof tool === 'object' &&
    tool !== null &&
    'tool' in tool &&
    typeof tool.tool === 'function'
  );
}

function hasCallableTool(tools: ToolListUnion | undefined): boolean {
  return Boolean(tools?.some((tool) => isCallableTool(tool)));
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function normalizeForFingerprint(
  value: unknown,
  ancestors: Set<object>,
): unknown {
  if (value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'boolean' || typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return String(value);
    }
    return Object.is(value, -0) ? 0 : value;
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
  if (ArrayBuffer.isView(value)) {
    return {
      bytesHex: bytesToHex(
        new Uint8Array(value.buffer, value.byteOffset, value.byteLength),
      ),
    };
  }
  if (value instanceof ArrayBuffer) {
    return {bytesHex: bytesToHex(new Uint8Array(value))};
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) =>
        item === undefined ? null : normalizeForFingerprint(item, ancestors),
      );
    }
    if (value instanceof Set) {
      return Array.from(value, (item) =>
        normalizeForFingerprint(item, ancestors),
      );
    }
    if (value instanceof Map) {
      return Array.from(value.entries(), ([k, v]) => [
        normalizeForFingerprint(k, ancestors),
        normalizeForFingerprint(v, ancestors),
      ]);
    }

    const keys = Object.keys(value);
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype && keys.length === 0) {
      return String(value);
    }

    const normalized: Record<string, unknown> = {};
    for (const key of keys) {
      let propValue: unknown;
      try {
        propValue = Reflect.get(value, key);
      } catch {
        propValue = '[Unreadable]';
      }
      if (propValue === undefined) {
        continue;
      }
      Object.defineProperty(normalized, key, {
        value: normalizeForFingerprint(propValue, ancestors),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return normalized;
  } finally {
    ancestors.delete(value);
  }
}

function canonicalizeTools(
  tools: ToolListUnion,
  ancestors: Set<object>,
): unknown[] {
  const canonicalTools: unknown[] = [];
  for (const tool of tools) {
    if (isCallableTool(tool)) {
      continue;
    }
    const normalized = normalizeForFingerprint(tool, ancestors);
    if (
      typeof normalized === 'object' &&
      normalized !== null &&
      !Array.isArray(normalized) &&
      'functionDeclarations' in normalized &&
      Array.isArray(normalized.functionDeclarations)
    ) {
      const sortedDeclarations = [...normalized.functionDeclarations].sort(
        (a, b) => {
          const nameA =
            typeof a === 'object' &&
            a !== null &&
            'name' in a &&
            typeof a.name === 'string'
              ? a.name
              : '';
          const nameB =
            typeof b === 'object' &&
            b !== null &&
            'name' in b &&
            typeof b.name === 'string'
              ? b.name
              : '';
          return nameA < nameB ? -1 : nameA > nameB ? 1 : 0;
        },
      );
      canonicalTools.push({
        ...normalized,
        functionDeclarations: sortedDeclarations,
      });
    } else {
      canonicalTools.push(normalized);
    }
  }
  return canonicalTools.sort((a, b) => {
    const strA = stableStringify(a);
    const strB = stableStringify(b);
    return strA < strB ? -1 : strA > strB ? 1 : 0;
  });
}

function safeCanonicalString(value: unknown): string {
  try {
    return stableStringify(normalizeForFingerprint(value, new Set<object>()));
  } catch {
    return String(value);
  }
}

function contentUnionCharacterCount(value: ContentUnion): number {
  if (typeof value === 'string') {
    return value.length;
  }
  if (Array.isArray(value)) {
    return value.reduce(
      (sum, item) =>
        sum +
        (typeof item === 'string'
          ? item.length
          : safeCanonicalString(item).length),
      0,
    );
  }
  return safeCanonicalString(value).length;
}

function requireCacheConfig(
  llmRequest: LlmRequest,
): ResolvedContextCacheConfig {
  const cacheConfig = llmRequest.cacheConfig;
  if (!cacheConfig) {
    throw new InputValidationError(
      'Context caching requires a cache configuration.',
    );
  }
  return createContextCacheConfig(cacheConfig);
}

function requireModel(llmRequest: LlmRequest): string {
  const model = llmRequest.model;
  if (!model) {
    throw new InputValidationError('Context caching requires a model name.');
  }
  return model;
}

function parseServerExpireTimeSeconds(
  serverExpireTime: string | Date | undefined,
): number | undefined {
  if (serverExpireTime instanceof Date) {
    const ms = serverExpireTime.getTime();
    return Number.isFinite(ms) ? ms / 1000 : undefined;
  }
  if (typeof serverExpireTime === 'string') {
    const ms = Date.parse(serverExpireTime);
    return Number.isFinite(ms) ? ms / 1000 : undefined;
  }
  return undefined;
}

/**
 * Type guard to check whether an object is a {@link GeminiContextCacheManager}.
 *
 * @param obj The value to inspect.
 * @returns `true` if `obj` is a {@link GeminiContextCacheManager} instance.
 */
export function isGeminiContextCacheManager(
  obj: unknown,
): obj is GeminiContextCacheManager {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    GEMINI_CONTEXT_CACHE_MANAGER_SIGNATURE_SYMBOL in obj &&
    obj[GEMINI_CONTEXT_CACHE_MANAGER_SIGNATURE_SYMBOL] === true
  );
}

/**
 * Returns the backend namespace that owns explicit context caches for
 * `genaiClient`.
 */
export function getCacheScope(genaiClient: GoogleGenAI): CacheScope {
  const isVertex = Boolean(genaiClient.vertexai);
  const apiClient = readInternalApiClient(genaiClient);
  const clientOptions = apiClient?.clientOptions;
  const project = isVertex
    ? (clientOptions?.project ?? apiClient?.getProject?.())
    : undefined;
  const location = isVertex
    ? (clientOptions?.location ?? apiClient?.getLocation?.())
    : undefined;
  const hasCustomBaseUrlGetter =
    typeof apiClient?.getCustomBaseUrl === 'function';
  const baseUrl = hasCustomBaseUrlGetter
    ? apiClient.getCustomBaseUrl?.()
    : clientOptions?.httpOptions?.baseUrl;

  return {
    backend: isVertex ? 'vertex' : 'gemini',
    ...(project !== undefined ? {project} : {}),
    ...(location !== undefined ? {location} : {}),
    ...(baseUrl ? {baseUrl} : {}),
  };
}

/**
 * Returns the explicit-cache minimum token floor for a named Gemini model, or
 * `undefined` when the server should enforce the floor.
 */
export function minimumCacheTokens(
  model: string | undefined,
): number | undefined {
  const modelName = (model ?? '').split('/').pop() ?? '';
  if (modelName.startsWith('gemini-2.5-')) {
    return GEMINI_2_5_MIN_CACHE_TOKENS;
  }
  if (modelName.startsWith('gemini-3')) {
    return GEMINI_3_MIN_CACHE_TOKENS;
  }
  return undefined;
}

/**
 * Returns whether an API error indicates that explicit context caching is
 * unsupported for the target model.
 */
export function isExplicitCachingUnsupported(error: unknown): boolean {
  const message = formatError(error).toLowerCase();
  return EXPLICIT_CACHING_UNSUPPORTED_SUBSTRINGS.some((phrase) =>
    message.includes(phrase),
  );
}

/**
 * Finds the number of leading contents to cache (everything before the final
 * contiguous batch of user contents).
 */
export function findCountOfContentsToCache(
  contents: readonly Content[],
): number {
  if (contents.length === 0) {
    return 0;
  }
  let lastUserBatchStart = contents.length;
  for (let i = contents.length - 1; i >= 0; i--) {
    if (contents[i]?.role === 'user') {
      lastUserBatchStart = i;
    } else {
      break;
    }
  }
  return lastUserBatchStart;
}

/**
 * Generates a 16-character hexadecimal fingerprint representing the cacheable
 * request prefix (model, backend scope, system instruction, canonicalized
 * tools, tool config, and first `cacheContentsCount` contents).
 */
export function generateCacheFingerprint(
  llmRequest: LlmRequest,
  cacheContentsCount: number,
  genaiClient: GoogleGenAI,
): string {
  const ancestors = new Set<object>();
  const fingerprintData: Record<string, unknown> = {
    model: llmRequest.model ?? null,
    cacheScope: getCacheScope(genaiClient),
  };

  if (llmRequest.config?.systemInstruction) {
    fingerprintData['systemInstruction'] = normalizeForFingerprint(
      llmRequest.config.systemInstruction,
      ancestors,
    );
  }

  if (llmRequest.config?.tools?.length) {
    const tools = canonicalizeTools(llmRequest.config.tools, ancestors);
    if (tools.length > 0) {
      fingerprintData['tools'] = tools;
    }
  }

  if (llmRequest.config?.toolConfig) {
    fingerprintData['toolConfig'] = normalizeForFingerprint(
      llmRequest.config.toolConfig,
      ancestors,
    );
  }

  if (cacheContentsCount > 0 && llmRequest.contents.length > 0) {
    const count = Math.min(cacheContentsCount, llmRequest.contents.length);
    fingerprintData['cachedContents'] = llmRequest.contents
      .slice(0, count)
      .map((content) => normalizeForFingerprint(content, ancestors));
  }

  const canonical = stableStringify(fingerprintData);
  return sha256Hex(canonical).slice(0, 16);
}

/**
 * Estimates the token count for the request (or its cacheable prefix) using
 * ~4 characters per token.
 */
export function estimateRequestTokens(
  llmRequest: LlmRequest,
  cacheContentsCount?: number,
): number {
  let totalChars = 0;

  if (llmRequest.config?.systemInstruction) {
    totalChars += contentUnionCharacterCount(
      llmRequest.config.systemInstruction,
    );
  }

  if (llmRequest.config?.tools) {
    for (const tool of llmRequest.config.tools) {
      if (!isCallableTool(tool)) {
        totalChars += safeCanonicalString(tool).length;
      }
    }
  }

  const contents =
    cacheContentsCount !== undefined
      ? llmRequest.contents.slice(
          0,
          Math.max(
            0,
            Number.isNaN(cacheContentsCount) ? 0 : cacheContentsCount,
          ),
        )
      : llmRequest.contents;

  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if (part.text) {
        totalChars += part.text.length;
      }
    }
  }

  return Math.floor(totalChars / 4);
}

/**
 * Estimates the token count of the cacheable prefix by scaling the prior
 * prompt's actual token count by the prefix's estimated character share.
 */
export function estimateCacheablePrefixTokens(
  llmRequest: LlmRequest,
  cacheContentsCount: number,
): number {
  const fullTokens = llmRequest.cacheableContentsTokenCount;
  if (
    typeof fullTokens !== 'number' ||
    !Number.isFinite(fullTokens) ||
    fullTokens <= 0
  ) {
    return 0;
  }

  const fullEstimate = estimateRequestTokens(llmRequest);
  if (fullEstimate <= 0) {
    return fullTokens;
  }

  const prefixEstimate = estimateRequestTokens(llmRequest, cacheContentsCount);
  const ratio = Math.min(1.0, prefixEstimate / fullEstimate);
  return Math.floor(fullTokens * ratio);
}

/**
 * Applies an active context cache to `llmRequest` by setting
 * `config.cachedContent`, clearing cached instruction/tool fields, and trimming
 * cached leading contents while keeping at least the final content.
 */
export function applyCacheToRequest(
  llmRequest: LlmRequest,
  cacheName: string,
  cacheContentsCount: number,
): void {
  const {name: validatedCacheName} = validateCachedContentName(
    cacheName,
    'cacheName',
  );
  llmRequest.config ??= {};
  delete llmRequest.config.systemInstruction;
  delete llmRequest.config.tools;
  delete llmRequest.config.toolConfig;
  llmRequest.config.cachedContent = validatedCacheName;

  // The API rejects a request with no contents, so the final content is
  // always sent, even when the cache already covers it.
  const normalizedCount = Number.isNaN(cacheContentsCount)
    ? 0
    : cacheContentsCount;
  const removableCount = Math.max(
    0,
    Math.min(normalizedCount, Math.max(llmRequest.contents.length - 1, 0)),
  );
  llmRequest.contents = llmRequest.contents.slice(removableCount);
}

/**
 * Manages the explicit context cache lifecycle for Gemini models: validation,
 * creation, reuse, cleanup, and attaching metadata onto responses.
 */
export class GeminiContextCacheManager {
  readonly [GEMINI_CONTEXT_CACHE_MANAGER_SIGNATURE_SYMBOL] = true;
  readonly genaiClient: GoogleGenAI;
  private readonly now: () => number;

  /**
   * @param options Configuration for the cache manager.
   * @throws {TypeError} When `genaiClient` is missing.
   */
  constructor({genaiClient, now = Date.now}: GeminiContextCacheManagerOptions) {
    if (!genaiClient) {
      throw new TypeError('GeminiContextCacheManager requires a genaiClient.');
    }
    this.genaiClient = genaiClient;
    this.now = now;
  }

  /**
   * Validates an existing cache or creates a new cache if appropriate, and
   * updates `llmRequest` in place to reference an active cache.
   *
   * @param llmRequest The request carrying `cacheConfig` and optional prior
   *     `cacheMetadata`.
   * @param abortSignal Optional signal used to cancel cache RPCs.
   * @returns Active or fingerprint-only {@link CacheMetadata}, or `undefined`
   *     if cache creation was skipped or failed on a subsequent attempt without
   *     a prior fingerprint.
   */
  async handleContextCaching(
    llmRequest: LlmRequest,
    abortSignal?: AbortSignal,
  ): Promise<CacheMetadata | undefined> {
    requireModel(llmRequest);
    const cacheConfig = requireCacheConfig(llmRequest);
    const existingCache =
      llmRequest.cacheMetadata !== undefined
        ? createCacheMetadata(llmRequest.cacheMetadata)
        : undefined;
    if (llmRequest.config?.cachedContent !== undefined) {
      validateCachedContentName(
        llmRequest.config.cachedContent,
        'cachedContent',
      );
    }

    // `@google/genai` needs `CallableTool` instances on `config.tools` to run
    // client-side tool calls, and Gemini rejects `tools` alongside
    // `cachedContent`, so skip explicit caching whenever a `CallableTool` is
    // present rather than dropping it.
    if (hasCallableTool(llmRequest.config?.tools)) {
      logger.debug(
        'Skipping explicit context caching because request tools include a CallableTool.',
      );
      if (
        existingCache?.cacheName !== undefined &&
        existingCache.createdAt !== undefined
      ) {
        logger.debug(
          `Cleaning up invalidated cache before skipping caching: ${existingCache.cacheName}`,
        );
        await this.cleanupCache(existingCache.cacheName, abortSignal);
        if (abortSignal?.aborted) {
          return undefined;
        }
        if (llmRequest.config) {
          delete llmRequest.config.cachedContent;
        }
        const cacheContentsCount = findCountOfContentsToCache(
          llmRequest.contents,
        );
        const fingerprint = generateCacheFingerprint(
          llmRequest,
          cacheContentsCount,
          this.genaiClient,
        );
        return createCacheMetadata({
          fingerprint,
          contentsCount: cacheContentsCount,
        });
      }
      if (!abortSignal?.aborted && llmRequest.config) {
        delete llmRequest.config.cachedContent;
      }
      return undefined;
    }

    if (existingCache) {
      logger.debug(
        `Found existing cache metadata: ${formatCacheMetadata(existingCache, this.now() / 1000)}`,
      );

      if (
        this.isCacheValid({
          llmRequest,
          cacheMetadata: existingCache,
          cacheConfig,
        })
      ) {
        const cacheName = existingCache.cacheName;
        if (!cacheName) {
          throw new Error('A valid cache must have active metadata.');
        }
        logger.debug(`Cache is valid, reusing cache: ${cacheName}`);
        applyCacheToRequest(llmRequest, cacheName, existingCache.contentsCount);
        return existingCache;
      }

      if (
        existingCache.cacheName !== undefined &&
        existingCache.createdAt !== undefined
      ) {
        logger.debug(
          `Cache is invalid, cleaning up: ${existingCache.cacheName}`,
        );
        await this.cleanupCache(existingCache.cacheName, abortSignal);
        if (abortSignal?.aborted) {
          return undefined;
        }
      }

      const previousContentsCount = existingCache.contentsCount;
      const prefixFingerprint = generateCacheFingerprint(
        llmRequest,
        previousContentsCount,
        this.genaiClient,
      );

      if (prefixFingerprint === existingCache.fingerprint) {
        logger.debug(
          'Fingerprints match after invalidation, creating new cache',
        );
        const currentCacheableCount = findCountOfContentsToCache(
          llmRequest.contents,
        );
        const cacheContentsCount = Math.max(
          previousContentsCount,
          currentCacheableCount,
        );
        const currentFingerprint = generateCacheFingerprint(
          llmRequest,
          cacheContentsCount,
          this.genaiClient,
        );
        const cacheMetadata = await this.createNewCacheWithContents(
          llmRequest,
          cacheContentsCount,
          abortSignal,
        );
        if (abortSignal?.aborted) {
          if (cacheMetadata?.cacheName) {
            await this.cleanupCache(cacheMetadata.cacheName);
          }
          return undefined;
        }
        if (cacheMetadata) {
          if (!cacheMetadata.cacheName) {
            throw new Error('A newly created cache must be active.');
          }
          applyCacheToRequest(
            llmRequest,
            cacheMetadata.cacheName,
            cacheContentsCount,
          );
          return cacheMetadata;
        }

        logger.debug(
          `Cache creation failed, preserving prefix fingerprint (contentsCount=${cacheContentsCount})`,
        );
        if (llmRequest.config) {
          delete llmRequest.config.cachedContent;
        }
        return createCacheMetadata({
          fingerprint: currentFingerprint,
          contentsCount: cacheContentsCount,
        });
      }

      logger.debug(
        "Fingerprints don't match, returning fingerprint-only metadata",
      );
      const cacheContentsCount = findCountOfContentsToCache(
        llmRequest.contents,
      );
      const fingerprint = generateCacheFingerprint(
        llmRequest,
        cacheContentsCount,
        this.genaiClient,
      );
      if (llmRequest.config) {
        delete llmRequest.config.cachedContent;
      }
      return createCacheMetadata({
        fingerprint,
        contentsCount: cacheContentsCount,
      });
    }

    if (llmRequest.config?.cachedContent) {
      const cacheName = llmRequest.config.cachedContent;
      logger.info(
        `Attaching pre-created context cache on initial request: ${cacheName}`,
      );
      const fingerprint = generateCacheFingerprint(
        llmRequest,
        0,
        this.genaiClient,
      );
      const seedMetadata = createCacheMetadata({
        cacheName,
        expireTime: this.now() / 1000 + cacheConfig.ttlSeconds,
        fingerprint,
        invocationsUsed: 1,
        contentsCount: 0,
      });
      applyCacheToRequest(llmRequest, cacheName, 0);
      return seedMetadata;
    }

    logger.debug(
      'No existing cache metadata, creating fingerprint-only metadata',
    );
    const cacheContentsCount = findCountOfContentsToCache(llmRequest.contents);
    const fingerprint = generateCacheFingerprint(
      llmRequest,
      cacheContentsCount,
      this.genaiClient,
    );
    return createCacheMetadata({
      fingerprint,
      contentsCount: cacheContentsCount,
    });
  }

  /**
   * Deletes an explicit cache resource by name, logging and suppressing
   * non-cancellation errors so cleanup never breaks the request turn.
   */
  async cleanupCache(
    cacheName: string,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    let parsed: ParsedCachedContentName;
    try {
      parsed = validateCachedContentName(cacheName, 'cacheName');
    } catch (err: unknown) {
      logger.warn(
        `Skipping cache cleanup for invalid cache name: ${formatError(err)}`,
      );
      return;
    }

    const scope = getCacheScope(this.genaiClient);
    if (scope.backend === 'vertex') {
      // Matches validateScopedOperationName: Vertex AI returns numeric project
      // numbers in resource names with no offline ID-to-number mapping, so
      // matchesConfiguredProject permits numeric project numbers when the
      // client is configured with a non-numeric project ID.
      if (
        parsed.projectId !== undefined &&
        scope.project &&
        !matchesConfiguredProject(parsed.projectId, scope.project)
      ) {
        logger.warn(
          `Skipping cache cleanup because cache project '${parsed.projectId}' does not match configured project '${scope.project}'.`,
        );
        return;
      }
      if (
        parsed.location !== undefined &&
        scope.location &&
        parsed.location !== scope.location
      ) {
        logger.warn(
          `Skipping cache cleanup because cache location '${parsed.location}' does not match configured location '${scope.location}'.`,
        );
        return;
      }
    }

    logger.debug(`Attempting to delete cache: ${parsed.name}`);
    try {
      await this.genaiClient.caches.delete(
        abortSignal
          ? {name: parsed.name, config: {abortSignal}}
          : {name: parsed.name},
      );
      logger.info(`Cache cleaned up: ${parsed.name}`);
    } catch (err: unknown) {
      if (isInvocationCancellation(err, abortSignal)) {
        throw err;
      }
      logger.warn(
        `Failed to cleanup cache ${parsed.name}: ${formatError(err)}`,
      );
    }
  }

  /**
   * Attaches a frozen copy of `cacheMetadata` onto `llmResponse`.
   */
  populateCacheMetadataInResponse(
    llmResponse: LlmResponse,
    cacheMetadata: CacheMetadata,
  ): void {
    llmResponse.cacheMetadata = createCacheMetadata(cacheMetadata);
  }

  private isCacheValid({
    llmRequest,
    cacheMetadata,
    cacheConfig,
  }: {
    llmRequest: LlmRequest;
    cacheMetadata: CacheMetadata;
    cacheConfig: ResolvedContextCacheConfig;
  }): boolean {
    const {cacheName, expireTime, invocationsUsed} = cacheMetadata;
    if (
      cacheName === undefined ||
      expireTime === undefined ||
      invocationsUsed === undefined
    ) {
      return false;
    }

    const currentSeed = llmRequest.config?.cachedContent;
    if (cacheMetadata.createdAt === undefined && currentSeed !== cacheName) {
      logger.debug(
        `Seed cache changed or unset (was ${cacheName}, now ${currentSeed})`,
      );
      return false;
    }

    if (this.now() / 1000 >= expireTime) {
      logger.info(`Cache expired: ${cacheName}`);
      return false;
    }

    if (invocationsUsed > cacheConfig.cacheIntervals) {
      logger.info(
        `Cache exceeded cache intervals: ${cacheName} (${invocationsUsed} > ${cacheConfig.cacheIntervals} intervals)`,
      );
      return false;
    }

    const currentFingerprint = generateCacheFingerprint(
      llmRequest,
      cacheMetadata.contentsCount,
      this.genaiClient,
    );
    if (currentFingerprint !== cacheMetadata.fingerprint) {
      logger.debug('Cache content fingerprint mismatch');
      return false;
    }

    return true;
  }

  private async createNewCacheWithContents(
    llmRequest: LlmRequest,
    cacheContentsCount: number,
    abortSignal?: AbortSignal,
  ): Promise<CacheMetadata | undefined> {
    const cacheConfig = requireCacheConfig(llmRequest);
    const model = requireModel(llmRequest);
    const scope = getCacheScope(this.genaiClient);
    const refusalKey = stableStringify({scope, model});
    const unsupportedModels = getUnsupportedModelsSet(this.genaiClient);

    if (unsupportedModels.has(refusalKey)) {
      return undefined;
    }

    if (
      typeof llmRequest.cacheableContentsTokenCount !== 'number' ||
      !Number.isFinite(llmRequest.cacheableContentsTokenCount)
    ) {
      logger.info(
        'No previous token count available, skipping cache creation for initial request',
      );
      return undefined;
    }

    if (llmRequest.cacheableContentsTokenCount < cacheConfig.minTokens) {
      logger.info(
        `Previous request too small for caching (${llmRequest.cacheableContentsTokenCount} < ${cacheConfig.minTokens} tokens)`,
      );
      return undefined;
    }

    const cacheablePrefixTokens = estimateCacheablePrefixTokens(
      llmRequest,
      cacheContentsCount,
    );
    const modelMinTokens = minimumCacheTokens(model);
    if (
      modelMinTokens !== undefined &&
      cacheablePrefixTokens < modelMinTokens
    ) {
      logger.info(
        `Cacheable prefix below Gemini minimum cache size (${cacheablePrefixTokens} < ${modelMinTokens} tokens)`,
      );
      return undefined;
    }

    try {
      return await this.createGeminiCache(
        llmRequest,
        cacheContentsCount,
        abortSignal,
      );
    } catch (err: unknown) {
      if (isInvocationCancellation(err, abortSignal)) {
        throw err;
      }
      if (isExplicitCachingUnsupported(err)) {
        if (!unsupportedModels.has(refusalKey)) {
          unsupportedModels.add(refusalKey);
          logger.warn(
            `Model ${model} does not support explicit context caching; ContextCacheConfig has no effect for this model and requests will be sent without an explicit cache.`,
          );
        }
        return undefined;
      }
      logger.warn(`Failed to create cache: ${formatError(err)}`);
      return undefined;
    }
  }

  private async createGeminiCache(
    llmRequest: LlmRequest,
    cacheContentsCount: number,
    abortSignal?: AbortSignal,
  ): Promise<CacheMetadata | undefined> {
    const cacheConfig = requireCacheConfig(llmRequest);
    const model = requireModel(llmRequest);
    return recordCacheCreation(
      {
        cacheContentsCount,
        model,
        ttlSeconds: cacheConfig.ttlSeconds,
      },
      async () => {
        const cacheContents = llmRequest.contents.slice(0, cacheContentsCount);

        const createConfig: CreateCachedContentConfig = {
          contents: cacheContents.length > 0 ? cacheContents : undefined,
          ttl: formatCacheTtlString(cacheConfig),
          displayName: `adk-cache-${Math.floor(this.now() / 1000)}-${cacheContentsCount}contents`,
        };

        if (llmRequest.config?.systemInstruction) {
          createConfig.systemInstruction = llmRequest.config.systemInstruction;
          logger.debug(
            `Added system instruction to cache config (length=${contentUnionCharacterCount(llmRequest.config.systemInstruction)})`,
          );
        }

        if (llmRequest.config?.tools) {
          const tools = llmRequest.config.tools.filter(
            (tool): tool is Tool => !isCallableTool(tool),
          );
          if (tools.length > 0) {
            createConfig.tools = tools;
          }
        }

        if (llmRequest.config?.toolConfig) {
          createConfig.toolConfig = llmRequest.config.toolConfig;
        }

        if (cacheConfig.createHttpOptions) {
          createConfig.httpOptions = cacheConfig.createHttpOptions;
        }

        if (abortSignal) {
          createConfig.abortSignal = abortSignal;
        }

        // Credentials can live in per-request headers, so httpOptions stay out of logs.
        const {
          httpOptions: _omittedHttpOptions,
          abortSignal: _omittedAbortSignal,
          ...loggableConfig
        } = createConfig;
        logger.debug(
          `Creating cache with model ${model} and config: ${safeCanonicalString(loggableConfig)}`,
        );

        const cachedContent = await this.genaiClient.caches.create({
          model,
          config: createConfig,
        });
        const createdAt = this.now() / 1000;
        const expireTime =
          parseServerExpireTimeSeconds(cachedContent.expireTime) ??
          createdAt + cacheConfig.ttlSeconds;
        const cacheName = cachedContent.name;
        if (!cacheName) {
          throw new Error('The cache service returned no cache name.');
        }
        let cacheMetadata: CacheMetadata;
        try {
          cacheMetadata = createCacheMetadata({
            cacheName,
            expireTime,
            fingerprint: generateCacheFingerprint(
              llmRequest,
              cacheContentsCount,
              this.genaiClient,
            ),
            invocationsUsed: 1,
            contentsCount: cacheContentsCount,
            createdAt,
          });
        } catch (err: unknown) {
          logger.warn(
            `Cache service returned an invalid cache name; leaving the unvalidated remote cache to expire after its TTL (${cacheConfig.ttlSeconds}s): ${formatError(err)}`,
          );
          return undefined;
        }
        logger.info(`Cache created successfully: ${cacheName}`);

        return cacheMetadata;
      },
    );
  }
}
