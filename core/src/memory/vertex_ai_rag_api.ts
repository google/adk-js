/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {RagRetrievalConfig, VertexRagStore} from '@google/genai';
import {GoogleAuth} from 'google-auth-library';
import {InputValidationError} from '../errors/input_validation_error.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
} from '../utils/resource_name_validation.js';

/** OAuth scope every Vertex AI RAG Engine call needs. */
const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

const MAX_RAG_RESOURCE_NAME_LENGTH = 256;

/** Parsed components of a Vertex AI RAG corpus resource name. */
export interface ParsedRagCorpusResourceName {
  projectId: string;
  location: string;
  ragCorpusId: string;
}

interface ParsedLocationParent {
  projectId: string;
  location: string;
}

/**
 * Parses and validates a Vertex AI RAG corpus resource name of the form
 * `projects/{projectId}/locations/{location}/ragCorpora/{ragCorpusId}`.
 *
 * @throws {InputValidationError} If `name` is malformed or exceeds 256 characters.
 */
export function parseRagCorpusResourceName(
  name: unknown,
): ParsedRagCorpusResourceName {
  if (typeof name !== 'string' || name.length === 0) {
    throw new InputValidationError('ragCorpus must be a non-empty string.');
  }
  if (name.length > MAX_RAG_RESOURCE_NAME_LENGTH) {
    throw new InputValidationError(
      `ragCorpus must not exceed ${MAX_RAG_RESOURCE_NAME_LENGTH} characters.`,
    );
  }
  const parts = name.split('/');
  if (
    parts.length !== 6 ||
    parts[0] !== 'projects' ||
    parts[2] !== 'locations' ||
    parts[4] !== 'ragCorpora'
  ) {
    throw new InputValidationError(
      "ragCorpus must match 'projects/{project}/locations/{location}/ragCorpora/{ragCorpusId}'.",
    );
  }
  return {
    projectId: assertSafeGcpProjectId(parts[1], 'projectId'),
    location: assertSafeGcpLocation(parts[3], 'location'),
    ragCorpusId: assertSafeGcpResourceId(parts[5], 'ragCorpusId'),
  };
}

function parseLocationParent(name: unknown): ParsedLocationParent {
  if (typeof name !== 'string' || name.length === 0) {
    throw new InputValidationError('parent must be a non-empty string.');
  }
  if (name.length > MAX_RAG_RESOURCE_NAME_LENGTH) {
    throw new InputValidationError(
      `parent must not exceed ${MAX_RAG_RESOURCE_NAME_LENGTH} characters.`,
    );
  }
  const parts = name.split('/');
  if (
    parts.length !== 4 ||
    parts[0] !== 'projects' ||
    parts[2] !== 'locations'
  ) {
    throw new InputValidationError(
      "parent must match 'projects/{project}/locations/{location}'.",
    );
  }
  return {
    projectId: assertSafeGcpProjectId(parts[1], 'projectId'),
    location: assertSafeGcpLocation(parts[3], 'location'),
  };
}

function assertScopedRagCorpus(ragCorpus: unknown, location: string): string {
  const parsed = parseRagCorpusResourceName(ragCorpus);
  if (parsed.location !== location) {
    throw new InputValidationError(
      `ragCorpus location '${parsed.location}' does not match client location '${location}'.`,
    );
  }
  return `projects/${parsed.projectId}/locations/${parsed.location}/ragCorpora/${parsed.ragCorpusId}`;
}

function assertScopedLocationParent(parent: unknown, location: string): string {
  const parsed = parseLocationParent(parent);
  if (parsed.location !== location) {
    throw new InputValidationError(
      `parent location '${parsed.location}' does not match client location '${location}'.`,
    );
  }
  return `projects/${parsed.projectId}/locations/${parsed.location}`;
}

/** One file in a RAG corpus. */
export interface RagFile {
  /**
   * Full resource name,
   * `projects/{project}/locations/{location}/ragCorpora/{corpus}/ragFiles/{file}`.
   */
  name?: string;
  /** Caller-supplied label for the file. */
  displayName?: string;
}

/** One page of a `ragFiles` listing. */
export interface ListRagFilesResponse {
  ragFiles?: RagFile[];
  nextPageToken?: string;
}

/** One chunk returned by a retrieval query. */
export interface RagContext {
  /** The `displayName` of the RAG file this chunk came from. */
  sourceDisplayName?: string;
  text?: string;
}

/** The response of a retrieval query. */
export interface RetrieveContextsResponse {
  contexts?: {contexts?: RagContext[]};
}

/** The response of a `ragFiles:upload` request. */
interface UploadRagFileResponse {
  /** The upload endpoint reports a rejected file here, with HTTP 200. */
  error?: unknown;
}

/** Parameters of {@link RagApiClient.listRagFiles}. */
export interface ListRagFilesParams {
  ragCorpus: string;
  pageSize: number;
  pageToken?: string;
}

/** Parameters of {@link RagApiClient.uploadRagFile}. */
export interface UploadRagFileParams {
  ragCorpus: string;
  displayName: string;
  content: string;
}

/** Parameters of {@link RagApiClient.retrieveContexts}. */
export interface RetrieveContextsParams {
  /** `projects/{project}/locations/{location}`. */
  parent: string;
  vertexRagStore: VertexRagStore;
  /** `@google/genai` models the store and the config, but not the query. */
  query: {text: string; ragRetrievalConfig?: RagRetrievalConfig};
}

/**
 * The file and retrieval calls of the Vertex AI RAG Engine.
 *
 * `VertexRagApiClient` is the implementation; the interface is the seam
 * a test substitutes.
 */
export interface RagApiClient {
  listRagFiles(params: ListRagFilesParams): Promise<ListRagFilesResponse>;
  uploadRagFile(params: UploadRagFileParams): Promise<void>;
  retrieveContexts(
    params: RetrieveContextsParams,
  ): Promise<RetrieveContextsResponse>;
}

/**
 * A {@link RagApiClient} over the Vertex AI RAG Engine REST API.
 *
 * The calls go to the REST API directly because neither
 * `@google-cloud/agentplatform` nor `@google/genai` ships a RAG client. Requests
 * carry Application Default Credentials.
 */
export class VertexRagApiClient implements RagApiClient {
  private readonly location: string;
  private readonly host: string;
  private readonly auth: GoogleAuth;

  constructor(options: {location: string}) {
    this.location = assertSafeGcpLocation(options.location, 'location');
    this.host = `https://${this.location}-aiplatform.googleapis.com`;
    this.auth = new GoogleAuth({scopes: [CLOUD_PLATFORM_SCOPE]});
  }

  /** Lists one page of the files in a corpus. */
  async listRagFiles(
    params: ListRagFilesParams,
  ): Promise<ListRagFilesResponse> {
    const ragCorpus = assertScopedRagCorpus(params.ragCorpus, this.location);
    const query = new URLSearchParams({pageSize: String(params.pageSize)});
    if (params.pageToken) {
      query.set('pageToken', params.pageToken);
    }
    const url = `${this.host}/v1/${ragCorpus}/ragFiles?${query.toString()}`;
    return this.send<ListRagFilesResponse>(url, {
      method: 'GET',
      headers: await this.authHeaders(url),
    });
  }

  /** Uploads `content` into a corpus as one RAG file. */
  async uploadRagFile(params: UploadRagFileParams): Promise<void> {
    const ragCorpus = assertScopedRagCorpus(params.ragCorpus, this.location);
    const url = `${this.host}/upload/v1/${ragCorpus}/ragFiles:upload`;
    const metadata = JSON.stringify({
      ragFile: {displayName: params.displayName},
      // Empty message: the corpus default chunking applies. The reference SDK
      // omits this key unless chunking is configured, so it is optional here.
      uploadRagFileConfig: {},
    });
    const body = new FormData();
    body.append(
      'metadata',
      new Blob([metadata], {type: 'application/json; charset=UTF-8'}),
    );
    body.append(
      'file',
      new Blob([params.content], {type: 'text/plain; charset=UTF-8'}),
      'content.txt',
    );

    const headers = await this.authHeaders(url);
    headers.set('X-Goog-Upload-Protocol', 'multipart');
    const response = await this.send<UploadRagFileResponse>(url, {
      method: 'POST',
      headers,
      body,
    });
    if (response.error) {
      throw new Error(
        `Vertex AI RAG file upload was rejected: ${JSON.stringify(response.error)}`,
      );
    }
  }

  /** Runs a retrieval query over a corpus. */
  async retrieveContexts(
    params: RetrieveContextsParams,
  ): Promise<RetrieveContextsResponse> {
    const parent = assertScopedLocationParent(params.parent, this.location);
    const url = `${this.host}/v1/${parent}:retrieveContexts`;
    const headers = await this.authHeaders(url);
    headers.set('Content-Type', 'application/json');
    return this.send<RetrieveContextsResponse>(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        vertexRagStore: params.vertexRagStore,
        query: params.query,
      }),
    });
  }

  private async authHeaders(url: string): Promise<Headers> {
    const client = await this.auth.getClient();
    return client.getRequestHeaders(url);
  }

  private async send<T>(
    url: string,
    init: {method: string; headers: Headers; body?: FormData | string},
  ): Promise<T> {
    const response = await fetch(url, init);
    if (!response.ok) {
      throw new Error(
        `Vertex AI RAG request failed with status ${response.status}: ${await response.text()}`,
      );
    }
    return (await response.json()) as T;
  }
}
