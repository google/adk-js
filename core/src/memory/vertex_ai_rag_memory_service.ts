/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '../errors/input_validation_error.js';
import {Session} from '../sessions/session.js';
import {formatError} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
} from '../utils/resource_name_validation.js';
import {
  BaseMemoryService,
  SearchMemoryRequest,
  SearchMemoryResponse,
} from './base_memory_service.js';
import {MemoryEntry} from './memory_entry.js';
import {
  buildSourceDisplayName,
  parseSourceDisplayName,
  parseTranscriptEvents,
  serializeSessionTranscript,
  SourceIdentity,
  TranscriptEvent,
} from './rag_memory_transcript.js';
import {
  parseRagCorpusResourceName,
  RagApiClient,
  RagContext,
  VertexRagApiClient,
} from './vertex_ai_rag_api.js';

/** Files requested per corpus listing page. The API caps this at 100. */
const RAG_FILE_PAGE_SIZE = 100;

/**
 * Listing pages a search may walk. The cap keeps the cost of a search
 * independent of how large a shared corpus grows.
 */
const MAX_RAG_FILE_PAGES = 10;

/** Vector distance above which a context is dropped. */
const DEFAULT_VECTOR_DISTANCE_THRESHOLD = 10;

/** Options for {@link VertexAiRagMemoryService}. */
export interface VertexAiRagMemoryServiceOptions {
  /**
   * `projects/{project}/locations/{location}/ragCorpora/{ragCorpusId}`, or a
   * bare `{ragCorpusId}` when the project and the location are resolvable.
   */
  ragCorpus: string;
  /** Number of contexts to retrieve. Sent as `ragRetrievalConfig.topK`. */
  similarityTopK?: number;
  /** Only return contexts below this vector distance. Defaults to 10. */
  vectorDistanceThreshold?: number;
  /** Defaults to `process.env.GOOGLE_CLOUD_PROJECT`. */
  projectId?: string;
  /** Defaults to `process.env.GOOGLE_CLOUD_LOCATION`. */
  location?: string;
}

interface ResolvedRagCorpus {
  ragCorpus: string;
  projectId: string;
  location: string;
}

function resolveRagCorpus(
  options: VertexAiRagMemoryServiceOptions,
): ResolvedRagCorpus {
  if (
    options.ragCorpus !== undefined &&
    typeof options.ragCorpus !== 'string'
  ) {
    throw new InputValidationError('ragCorpus must be a non-empty string.');
  }
  const ragCorpus = options.ragCorpus?.trim();
  if (!ragCorpus) {
    throw new Error('ragCorpus is required for VertexAiRagMemoryService.');
  }

  const explicitProjectId =
    options.projectId !== undefined
      ? assertSafeGcpProjectId(options.projectId, 'projectId')
      : undefined;
  const explicitLocation =
    options.location !== undefined
      ? assertSafeGcpLocation(options.location, 'location')
      : undefined;

  if (ragCorpus.includes('/')) {
    const parsed = parseRagCorpusResourceName(ragCorpus);
    if (
      explicitProjectId !== undefined &&
      explicitProjectId !== parsed.projectId
    ) {
      throw new InputValidationError(
        `ragCorpus project '${parsed.projectId}' does not match configured projectId '${explicitProjectId}'.`,
      );
    }
    if (
      explicitLocation !== undefined &&
      explicitLocation !== parsed.location
    ) {
      throw new InputValidationError(
        `ragCorpus location '${parsed.location}' does not match configured location '${explicitLocation}'.`,
      );
    }
    return {
      projectId: parsed.projectId,
      location: parsed.location,
      ragCorpus: `projects/${parsed.projectId}/locations/${parsed.location}/ragCorpora/${parsed.ragCorpusId}`,
    };
  }

  const ragCorpusId = assertSafeGcpResourceId(ragCorpus, 'ragCorpus');
  const rawProjectId = explicitProjectId ?? process.env['GOOGLE_CLOUD_PROJECT'];
  const rawLocation = explicitLocation ?? process.env['GOOGLE_CLOUD_LOCATION'];

  if (!rawProjectId) {
    throw new Error(
      'projectId is required for VertexAiRagMemoryService: pass projectId, ' +
        'set GOOGLE_CLOUD_PROJECT, or give ragCorpus as a full resource name.',
    );
  }
  if (!rawLocation) {
    throw new Error(
      'location is required for VertexAiRagMemoryService: pass location, ' +
        'set GOOGLE_CLOUD_LOCATION, or give ragCorpus as a full resource name.',
    );
  }

  const projectId = assertSafeGcpProjectId(rawProjectId, 'projectId');
  const location = assertSafeGcpLocation(rawLocation, 'location');

  return {
    projectId,
    location,
    ragCorpus: `projects/${projectId}/locations/${location}/ragCorpora/${ragCorpusId}`,
  };
}

/**
 * Returns the identifiers behind a display name when it belongs to the
 * requesting app and user, and `undefined` otherwise.
 *
 * This is the tenant boundary: it runs on every retrieved context, including
 * the contexts of a retrieval that could not be narrowed beforehand.
 */
function tenantSource(
  displayName: string | undefined,
  appName: string,
  userId: string,
): SourceIdentity | undefined {
  if (!displayName) {
    return undefined;
  }
  const source = parseSourceDisplayName(displayName);
  if (!source || source.appName !== appName || source.userId !== userId) {
    return undefined;
  }
  return source;
}

/**
 * Rebuilds the retrieved chunks into one chronological run of events per
 * session.
 *
 * Chunks of a session overlap, so a turn arrives more than once. Keying on the
 * timestamp, author, and text keeps the first copy of each event while
 * preserving distinct messages that share a timestamp. Sessions stay apart, in
 * the order the corpus returned them.
 */
function eventDedupeKey(event: TranscriptEvent): string {
  return JSON.stringify([event.timestamp, event.author, event.text]);
}

function toMemoryEntries(
  contexts: RagContext[],
  request: SearchMemoryRequest,
): MemoryEntry[] {
  const eventsBySession = new Map<string, Map<string, TranscriptEvent>>();
  for (const context of contexts) {
    const source = tenantSource(
      context.sourceDisplayName,
      request.appName,
      request.userId,
    );
    if (!source) {
      continue;
    }
    let events = eventsBySession.get(source.sessionId);
    if (!events) {
      events = new Map<string, TranscriptEvent>();
      eventsBySession.set(source.sessionId, events);
    }
    for (const event of parseTranscriptEvents(context.text ?? '')) {
      const key = eventDedupeKey(event);
      if (!events.has(key)) {
        events.set(key, event);
      }
    }
  }

  const memories: MemoryEntry[] = [];
  for (const events of eventsBySession.values()) {
    const sorted = [...events.values()].sort(
      (a, b) => a.timestamp - b.timestamp,
    );
    for (const event of sorted) {
      memories.push({
        author: event.author,
        content: {parts: [{text: event.text}]},
        timestamp: new Date(event.timestamp).toISOString(),
      });
    }
  }
  return memories;
}

/**
 * A {@link BaseMemoryService} backed by a Vertex AI RAG Engine corpus.
 *
 * A finished session is uploaded as one RAG file holding its transcript, and a
 * search retrieves the chunks of those transcripts that match the query. Only
 * `addSessionToMemory` and `searchMemory` are supported, matching adk-python.
 *
 * @example
 * ```ts
 * const memoryService = new VertexAiRagMemoryService({
 *   ragCorpus: 'projects/my-project/locations/us-central1/ragCorpora/12345',
 *   similarityTopK: 5,
 * });
 * await memoryService.addSessionToMemory(session);
 * ```
 */
export class VertexAiRagMemoryService implements BaseMemoryService {
  private readonly ragCorpus: string;
  private readonly projectId: string;
  private readonly location: string;
  private readonly similarityTopK?: number;
  private readonly vectorDistanceThreshold: number;
  private readonly ragApiClient: RagApiClient;

  /**
   * @param ragApiClient An internal seam for tests to substitute a fake REST
   *     client. Production callers omit it and get a client for the resolved
   *     location.
   * @internal
   */
  constructor(
    options: VertexAiRagMemoryServiceOptions,
    ragApiClient?: RagApiClient,
  ) {
    const resolved = resolveRagCorpus(options);
    this.ragCorpus = resolved.ragCorpus;
    this.projectId = resolved.projectId;
    this.location = resolved.location;
    this.similarityTopK = options.similarityTopK;
    this.vectorDistanceThreshold =
      options.vectorDistanceThreshold ?? DEFAULT_VECTOR_DISTANCE_THRESHOLD;
    this.ragApiClient =
      ragApiClient ?? new VertexRagApiClient({location: this.location});
  }

  /** Uploads the session's transcript into the corpus as one RAG file. */
  async addSessionToMemory(session: Session): Promise<void> {
    return this.ragApiClient.uploadRagFile({
      ragCorpus: this.ragCorpus,
      displayName: buildSourceDisplayName(
        session.appName,
        session.userId,
        session.id,
      ),
      content: serializeSessionTranscript(session),
    });
  }

  async searchMemory(
    request: SearchMemoryRequest,
  ): Promise<SearchMemoryResponse> {
    const ragFileIds = await this.listTenantRagFileIds(request);
    if (ragFileIds?.length === 0) {
      return {memories: []};
    }

    const response = await this.ragApiClient.retrieveContexts({
      parent: `projects/${this.projectId}/locations/${this.location}`,
      vertexRagStore: {
        ragResources: [{ragCorpus: this.ragCorpus, ragFileIds}],
      },
      query: {
        text: request.query,
        // Top-k belongs on the query: retrieveContexts ignores
        // VertexRagStore.similarityTopK.
        ragRetrievalConfig: {
          topK: this.similarityTopK,
          filter: {vectorDistanceThreshold: this.vectorDistanceThreshold},
        },
      },
    });

    return {
      memories: toMemoryEntries(response.contexts?.contexts ?? [], request),
    };
  }

  /**
   * Returns the ids of the corpus files owned by the requesting app and user,
   * or `undefined` when the corpus could not be listed within the page budget.
   *
   * An `undefined` result retrieves over the whole corpus. Narrowing only
   * improves ranking and transfer size, and every returned context is filtered
   * by tenant anyway. Scoping to a partial listing would instead hide the
   * caller's own memories.
   */
  private async listTenantRagFileIds(
    request: SearchMemoryRequest,
  ): Promise<string[] | undefined> {
    const ragFileIds: string[] = [];
    let pageToken: string | undefined;
    try {
      for (let page = 0; page < MAX_RAG_FILE_PAGES; page++) {
        const response = await this.ragApiClient.listRagFiles({
          ragCorpus: this.ragCorpus,
          pageSize: RAG_FILE_PAGE_SIZE,
          pageToken,
        });
        for (const ragFile of response.ragFiles ?? []) {
          const source = tenantSource(
            ragFile.displayName,
            request.appName,
            request.userId,
          );
          if (source && ragFile.name) {
            ragFileIds.push(
              ragFile.name.slice(ragFile.name.lastIndexOf('/') + 1),
            );
          }
        }
        pageToken = response.nextPageToken;
        if (!pageToken) {
          return ragFileIds;
        }
      }
    } catch (e: unknown) {
      logger.warn(
        'Listing the corpus failed, so retrieval is not scoped to the ' +
          `requesting app and user: ${formatError(e)}`,
      );
      return undefined;
    }

    logger.warn(
      `Listing ${this.ragCorpus} did not finish within ${MAX_RAG_FILE_PAGES} ` +
        'pages, so retrieval is not scoped to the requesting app and user.',
    );
    return undefined;
  }
}
