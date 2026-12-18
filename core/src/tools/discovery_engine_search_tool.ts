/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {GoogleAuth} from 'google-auth-library';
import {z as z4} from 'zod/v4';

import {Context} from '../agents/context.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {isPlainObject} from '../utils/content_utils.js';
import {formatError, isInvocationCancellation} from '../utils/error_utils.js';
import {validateGcpResourcePath} from '../utils/resource_name_validation.js';
import {FunctionTool} from './function_tool.js';
import {
  registerDiscoveryEngineSearchTool,
  type VertexAISearchDataStoreSpec,
} from './vertex_ai_search_tool.js';

const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';
const DISCOVERY_ENGINE_ENDPOINT = 'discoveryengine.googleapis.com';
const GLOBAL_LOCATION = 'global';
const LOCATION_PATH_RE = /\/locations\/([^/]+)(?:\/|$)/i;
const VALID_LOCATION_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;
const MAX_ERROR_BODY_LENGTH = 1000;

const DISCOVERY_ENGINE_SEARCH_TOOL_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.discoveryEngineSearchTool',
);

const DISCOVERY_ENGINE_SEARCH_PARAMETERS = z4.object({
  query: z4.string().describe('The search query.'),
});

/** Metadata attached to a Discovery Engine search chunk document. */
export interface DiscoveryEngineSearchDocumentMetadata {
  /** Document title. */
  title?: string;
  /** Document URI. */
  uri?: string;
  /** Structured metadata fields attached to the document. */
  structData?: Record<string, unknown>;
}

/** A chunk item returned inside a Discovery Engine search result. */
export interface DiscoveryEngineSearchChunkItem {
  /** Metadata describing the source document. */
  documentMetadata?: DiscoveryEngineSearchDocumentMetadata;
  /** Text content of the matching chunk. */
  content?: string;
}

/** A single search result entry returned by the Discovery Engine search API. */
export interface DiscoveryEngineSearchResultItem {
  /** Matching chunk payload when searching in `CHUNKS` mode. */
  chunk?: DiscoveryEngineSearchChunkItem;
}

/** Response returned by the Discovery Engine search API. */
export interface DiscoveryEngineSearchResponse {
  /** Matching search results ordered by relevance. */
  results?: DiscoveryEngineSearchResultItem[];
}

/** Request payload passed to {@link DiscoveryEngineSearchClient.search}. */
export interface DiscoveryEngineSearchRequest {
  /** Full serving config resource path (`<resourceId>/servingConfigs/default_config`). */
  servingConfig: string;
  /** Query text to search for. */
  query: string;
  /** Base endpoint origin (`https://[location-]discoveryengine.googleapis.com`). */
  endpoint: string;
  /** Optional per-data-store filters when searching an engine. */
  dataStoreSpecs?: readonly VertexAISearchDataStoreSpec[];
  /** Optional AIP-160 filter expression applied to the search request. */
  filter?: string;
  /** Optional maximum number of results to request (`pageSize`). */
  pageSize?: number;
  /** Optional signal to cancel the underlying request. */
  abortSignal?: AbortSignal;
}

/** Client interface for executing Discovery Engine search requests. */
export interface DiscoveryEngineSearchClient {
  /** Executes a search request and returns matching chunks. */
  search(
    request: DiscoveryEngineSearchRequest,
  ): Promise<DiscoveryEngineSearchResponse>;
}

/** A single formatted search result entry returned by {@link DiscoveryEngineSearchTool}. */
export interface DiscoveryEngineSearchResultEntry {
  /** Document title, or an empty string if absent. */
  title: string;
  /** Document URL (`structData.uri` or `documentMetadata.uri`), or an empty string if absent. */
  url: string;
  /** Chunk text content, or an empty string if absent. */
  content: string;
}

/** Model-facing result returned by {@link DiscoveryEngineSearchTool}. */
export type DiscoveryEngineToolResult =
  | {
      status: 'success';
      results: DiscoveryEngineSearchResultEntry[];
    }
  | {
      status: 'error';
      error_message: string;
    };

/** Configuration options for {@link DiscoveryEngineSearchTool}. */
export interface DiscoveryEngineSearchToolOptions {
  /**
   * Vertex AI Search data store resource ID in the form
   * `projects/{project}/locations/{location}/collections/{collection}/dataStores/{dataStore}`.
   */
  dataStoreId?: string;
  /**
   * Vertex AI Search engine resource ID in the form
   * `projects/{project}/locations/{location}/collections/{collection}/engines/{engine}`.
   */
  searchEngineId?: string;
  /**
   * Specifications defining specific data stores to search. Only valid when
   * `searchEngineId` is specified.
   */
  dataStoreSpecs?: readonly VertexAISearchDataStoreSpec[];
  /** Optional AIP-160 filter expression applied to search requests. */
  filter?: string;
  /** Maximum number of results to return (`pageSize`). Must be a positive integer. */
  maxResults?: number;
  /** Optional search client used instead of the default REST implementation. */
  searchClient?: DiscoveryEngineSearchClient;
  /** Optional override for the tool name advertised to the model. */
  name?: string;
  /** Optional override for the tool description advertised to the model. */
  description?: string;
}

/**
 * Type guard checking whether an object is a {@link DiscoveryEngineSearchTool}
 * instance.
 */
export function isDiscoveryEngineSearchTool(
  obj: unknown,
): obj is DiscoveryEngineSearchTool {
  return (
    typeof obj === 'object' &&
    obj !== null &&
    DISCOVERY_ENGINE_SEARCH_TOOL_SIGNATURE_SYMBOL in obj &&
    obj[DISCOVERY_ENGINE_SEARCH_TOOL_SIGNATURE_SYMBOL] === true
  );
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const message =
    typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'Discovery Engine search was aborted.';
  const error = new Error(message, {cause: signal.reason});
  error.name = 'AbortError';
  return error;
}

function resolveEndpoint(resourceId: string): string {
  const lower = resourceId.toLowerCase();
  if (!lower.includes('/locations/')) {
    return `https://${DISCOVERY_ENGINE_ENDPOINT}`;
  }
  const match = LOCATION_PATH_RE.exec(resourceId);
  if (!match || !VALID_LOCATION_RE.test(match[1])) {
    throw new InputValidationError(
      'Invalid location in dataStoreId or searchEngineId.',
    );
  }
  const location = match[1].toLowerCase();
  if (location === GLOBAL_LOCATION) {
    return `https://${DISCOVERY_ENGINE_ENDPOINT}`;
  }
  return `https://${location}-${DISCOVERY_ENGINE_ENDPOINT}`;
}

function parseChunkResult(
  chunk: DiscoveryEngineSearchChunkItem,
): DiscoveryEngineSearchResultEntry {
  const docMetadata = chunk.documentMetadata;
  const title = typeof docMetadata?.title === 'string' ? docMetadata.title : '';
  const structData = docMetadata?.structData;
  const structUri =
    structData && Object.hasOwn(structData, 'uri')
      ? structData['uri']
      : undefined;
  const url =
    typeof structUri === 'string'
      ? structUri
      : typeof docMetadata?.uri === 'string'
        ? docMetadata.uri
        : '';
  const content = typeof chunk.content === 'string' ? chunk.content : '';
  return {title, url, content};
}

class RestDiscoveryEngineSearchClient implements DiscoveryEngineSearchClient {
  private auth?: GoogleAuth;

  async search(
    request: DiscoveryEngineSearchRequest,
  ): Promise<DiscoveryEngineSearchResponse> {
    if (request.abortSignal?.aborted) {
      throw createAbortError(request.abortSignal);
    }

    const url = `${request.endpoint}/v1beta/${request.servingConfig}:search`;
    this.auth ??= new GoogleAuth({scopes: [CLOUD_PLATFORM_SCOPE]});
    const client = await this.auth.getClient();
    if (request.abortSignal?.aborted) {
      throw createAbortError(request.abortSignal);
    }

    const rawHeaders = await client.getRequestHeaders(url);
    const headers = new Headers(rawHeaders);
    headers.set('Content-Type', 'application/json');

    const body: Record<string, unknown> = {
      query: request.query,
      contentSearchSpec: {
        searchResultMode: 'CHUNKS',
        chunkSpec: {
          numPreviousChunks: 0,
          numNextChunks: 0,
        },
      },
    };
    if (request.dataStoreSpecs && request.dataStoreSpecs.length > 0) {
      body['dataStoreSpecs'] = request.dataStoreSpecs;
    }
    if (request.filter) {
      body['filter'] = request.filter;
    }
    if (request.pageSize !== undefined) {
      body['pageSize'] = request.pageSize;
    }

    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: request.abortSignal,
      redirect: 'error',
    });
    if (!response.ok) {
      const rawBody = await response.text();
      const boundedBody =
        rawBody.length > MAX_ERROR_BODY_LENGTH
          ? `${rawBody.slice(0, MAX_ERROR_BODY_LENGTH)}... [truncated]`
          : rawBody;
      const detail = boundedBody ? `: ${boundedBody}` : '';
      throw new Error(
        `Discovery Engine search request failed with status ${response.status}${detail}`,
      );
    }
    return (await response.json()) as DiscoveryEngineSearchResponse;
  }
}

/**
 * Tool for searching a Vertex AI Search data store or engine through the
 * Discovery Engine v1beta REST search API.
 */
export class DiscoveryEngineSearchTool extends FunctionTool<
  z4.ZodObject<{query: z4.ZodString}>
> {
  /** A unique symbol identifying {@link DiscoveryEngineSearchTool} instances. */
  readonly [DISCOVERY_ENGINE_SEARCH_TOOL_SIGNATURE_SYMBOL] = true;

  /** Full serving configuration resource path (`<resourceId>/servingConfigs/default_config`). */
  readonly servingConfig: string;
  /** Configured data store resource ID, if any. */
  readonly dataStoreId?: string;
  /** Configured search engine resource ID, if any. */
  readonly searchEngineId?: string;
  /** Configured per-data-store search specifications, if any. */
  readonly dataStoreSpecs?: readonly VertexAISearchDataStoreSpec[];
  /** Configured AIP-160 filter expression, if any. */
  readonly filter?: string;
  /** Configured maximum number of search results, if any. */
  readonly maxResults?: number;

  private readonly endpoint: string;
  private readonly searchClient: DiscoveryEngineSearchClient;

  constructor(options: DiscoveryEngineSearchToolOptions) {
    super({
      name: options?.name || 'discovery_engine_search',
      description:
        options?.description ||
        "Search through Vertex AI Search's discovery engine search API.",
      parameters: DISCOVERY_ENGINE_SEARCH_PARAMETERS,
      execute: ({query}, toolContext) =>
        this.discoveryEngineSearch(query, toolContext),
    });

    const rawDataStoreId = options?.dataStoreId;
    const rawSearchEngineId = options?.searchEngineId;
    if (
      (rawDataStoreId === undefined && rawSearchEngineId === undefined) ||
      (rawDataStoreId !== undefined && rawSearchEngineId !== undefined)
    ) {
      throw new Error(
        'Either dataStoreId or searchEngineId must be specified.',
      );
    }

    if (
      options.dataStoreSpecs !== undefined &&
      rawSearchEngineId === undefined
    ) {
      throw new Error(
        'searchEngineId must be specified if dataStoreSpecs is specified.',
      );
    }

    const rawResourceId = rawDataStoreId ?? rawSearchEngineId;
    if (
      typeof rawResourceId !== 'string' ||
      rawResourceId.trim().length === 0
    ) {
      throw new Error(
        'Either dataStoreId or searchEngineId must be specified.',
      );
    }

    if (
      options.maxResults !== undefined &&
      (!Number.isInteger(options.maxResults) || options.maxResults <= 0)
    ) {
      throw new RangeError('maxResults must be a positive integer.');
    }

    const validatedResourceId = validateGcpResourcePath(rawResourceId);
    this.endpoint = resolveEndpoint(validatedResourceId);
    this.servingConfig = `${validatedResourceId}/servingConfigs/default_config`;
    this.dataStoreId =
      rawDataStoreId !== undefined ? validatedResourceId : undefined;
    this.searchEngineId =
      rawSearchEngineId !== undefined ? validatedResourceId : undefined;
    this.dataStoreSpecs = options.dataStoreSpecs?.map((spec) => ({...spec}));
    this.filter = options.filter;
    this.maxResults = options.maxResults;
    this.searchClient =
      options.searchClient ?? new RestDiscoveryEngineSearchClient();
  }

  /**
   * Searches the configured Discovery Engine serving config for `query` and
   * returns matching document chunks or an error payload.
   */
  async discoveryEngineSearch(
    query: string,
    toolContext?: Context,
  ): Promise<DiscoveryEngineToolResult> {
    const abortSignal = toolContext?.abortSignal;
    if (abortSignal?.aborted) {
      throw createAbortError(abortSignal);
    }

    try {
      const response = await this.searchClient.search({
        servingConfig: this.servingConfig,
        query,
        endpoint: this.endpoint,
        dataStoreSpecs: this.dataStoreSpecs,
        filter: this.filter,
        pageSize: this.maxResults,
        abortSignal,
      });
      if (abortSignal?.aborted) {
        throw createAbortError(abortSignal);
      }

      const results: DiscoveryEngineSearchResultEntry[] = [];
      for (const item of response.results ?? []) {
        if (!item?.chunk) {
          continue;
        }
        results.push(parseChunkResult(item.chunk));
      }
      return {status: 'success', results};
    } catch (error: unknown) {
      if (isInvocationCancellation(error, abortSignal)) {
        throw error;
      }
      return {status: 'error', error_message: formatError(error)};
    }
  }

  /** @internal */
  override detectErrorInResponse(response: unknown): string | undefined {
    return isPlainObject(response) &&
      Object.hasOwn(response, 'status') &&
      response['status'] === 'error'
      ? 'TOOL_ERROR'
      : undefined;
  }
}

registerDiscoveryEngineSearchTool(DiscoveryEngineSearchTool);
