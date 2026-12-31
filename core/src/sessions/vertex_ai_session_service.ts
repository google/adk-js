/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {Sessions} from '@google-cloud/vertexai/build/src/genai/sessions.js';
import {
  EventActions as ApiEventActions,
  AppendAgentEngineSessionEventConfig,
  AppendAgentEngineSessionEventRequestParameters,
  EventMetadata,
  Session as VertexAiSession,
  SessionEvent as VertexAiSessionEvent,
} from '@google-cloud/vertexai/build/src/genai/types.js';
import {
  Content,
  GenerateContentResponseUsageMetadata,
  GroundingMetadata,
} from '@google/genai';
import {isEventCompaction} from '../context/compaction_utils.js';
import {isCompactedEvent} from '../events/compacted_event.js';
import {experimental} from '../utils/experimental.js';

import {AuthConfig} from '../auth/auth_tool.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import {Event, NodeInfo, Route} from '../events/event.js';
import {EventActions, type EventCompaction} from '../events/event_actions.js';
import {
  createCacheMetadata,
  type CacheMetadata,
} from '../models/cache_metadata.js';
import {ToolConfirmation} from '../tools/tool_confirmation.js';
import {
  formatError,
  formatOperationError,
  formatUntrustedValueForError,
} from '../utils/error_utils.js';
import {logger} from '../utils/logger.js';
import {toCamelCase} from '../utils/object_notation_utils.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
  matchesConfiguredProject,
  parseReasoningEngineResourceName,
  validateGcpResourcePath,
  validateScopedOperationName,
  VERTEX_SESSION_ID_RE,
  type ReasoningEngineResourceName,
} from '../utils/resource_name_validation.js';
import {
  EXPRESS_MODE_UNSUPPORTED_MESSAGE,
  getExpressModeApiKey,
} from '../utils/vertex_ai_utils.js';

import {partialCopy} from '../utils/partial_copy.js';
import {
  AppendEventRequest,
  BaseSessionService,
  CreateSessionRequest,
  DeleteSessionRequest,
  GetSessionRequest,
  ListSessionsRequest,
  ListSessionsResponse,
  trimTempDeltaState,
  trimTempState,
} from './base_session_service.js';
import {withoutInternalState} from './internal_state.js';
import {createSession, Session} from './session.js';

const DEFAULT_MAX_ATTEMPTS = 30;
const MAX_NUMERIC_REASONING_ENGINE_ID_LENGTH = 128;
const NUMERIC_ID_RE = /^\d+$/;
const GRPC_NOT_FOUND = 5;
const HTTP_NOT_FOUND = 404;
const HTTP_BAD_REQUEST = 400;

/**
 * `eventMetadata.customMetadata` key carrying the workflow fields of an
 * {@link Event} that the Agent Engine sessions API does not model: a node's
 * `output`, `route`, `nodeInfo` and `isolationScope`, plus the
 * `agentState`/`endOfAgent` actions. It is the same escape hatch this service
 * already uses for `_compaction` and `_usage_metadata`.
 *
 * Workflow resume is driven entirely by these fields — `reconstructNodeStates`
 * groups prior events by `nodeInfo.path` and replays their `output`/`route`,
 * and a paused node recovers its input from `actions.agentState` — so an event
 * rebuilt without them makes a resumed run re-execute completed nodes.
 */
const WORKFLOW_CUSTOM_METADATA_KEY = '_workflow';
const CACHE_METADATA_CUSTOM_METADATA_KEY = '_cache_metadata';
const CACHE_CREATION_TOKEN_COUNT_CUSTOM_METADATA_KEY =
  '_cache_creation_token_count';
const MS_PER_SECOND = 1000;
const MICROSECONDS_PER_SECOND = 1_000_000;
const COMPACTED_CONTENT_SNAKE_PRESERVE_KEYS = [
  'parts.function_call.args',
  'parts.function_response.response',
  'parts.tool_call.args',
  'parts.tool_response.response',
  'parts.part_metadata',
];

/**
 * Checks if the given URI is a Vertex AI session service URI.
 */
export function isVertexAiConnectionString(uri?: string): boolean {
  return uri?.startsWith('vertexai://') || false;
}

/**
 * Quotes a value for safe use as a Google AIP-160 filter string literal.
 *
 * Backslashes are escaped first, then double quotes, so that caller-controlled
 * input stays inside the quoted value and cannot break out to inject additional
 * filter predicates. See https://google.aip.dev/160.
 */
export function quoteFilterLiteral(value: string): string {
  const escaped = value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
}

/**
 * Copies an API-returned state map into a null-prototype map.
 *
 * Copying onto a null-prototype target also keeps an own `__proto__` key as an
 * own data property instead of invoking the inherited `__proto__` setter.
 *
 * Shallow, like `trimTempState`.
 */
function toStateMap(
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return Object.assign(Object.create(null), state);
}

const SESSION_RESOURCE_NAME_RE =
  /^(?:projects\/([^/]+)\/locations\/([^/]+)(?:\/reasoningEngines\/([^/]+))?|reasoningEngines\/([^/]+))\/sessions\/([^/]+)$/;

function validateShortSessionId(sessionId: unknown): string {
  if (typeof sessionId !== 'string' || !VERTEX_SESSION_ID_RE.test(sessionId)) {
    throw new InputValidationError(
      `Invalid sessionId: must match ${VERTEX_SESSION_ID_RE.source}.`,
    );
  }
  return sessionId;
}

function validateServerSessionName(rawName: string): string {
  const slashIdx = rawName.lastIndexOf('/');
  if (slashIdx !== -1) {
    validateGcpResourcePath(rawName.slice(0, slashIdx));
    return validateShortSessionId(rawName.slice(slashIdx + 1));
  }
  return validateShortSessionId(rawName);
}

function extractAndValidateSessionId(
  sessionId: unknown,
  {
    expectedEngineId,
    configuredProjectId,
    configuredLocation,
  }: {
    expectedEngineId?: string;
    configuredProjectId?: string;
    configuredLocation?: string;
  },
): string {
  if (typeof sessionId !== 'string' || !sessionId.includes('/')) {
    return validateShortSessionId(sessionId);
  }

  const match = SESSION_RESOURCE_NAME_RE.exec(sessionId);
  if (!match) {
    throw new InputValidationError(
      "Invalid sessionId resource name: expected a short session ID or a resource name ending in 'sessions/{sessionId}'.",
    );
  }

  const [, rawProject, rawLocation, projectEngineId, bareEngineId, shortId] =
    match;
  if (rawProject !== undefined && rawLocation !== undefined) {
    const projectId = assertSafeGcpProjectId(rawProject, 'projectId');
    const location = assertSafeGcpLocation(rawLocation, 'location');
    if (
      configuredProjectId &&
      !matchesConfiguredProject(projectId, configuredProjectId)
    ) {
      throw new InputValidationError(
        `Session project '${projectId}' does not match configured project '${configuredProjectId}'.`,
      );
    }
    if (configuredLocation && location !== configuredLocation) {
      throw new InputValidationError(
        `Session location '${location}' does not match configured location '${configuredLocation}'.`,
      );
    }
  }

  const rawEngineId = projectEngineId ?? bareEngineId;
  if (rawEngineId !== undefined) {
    const engineId = assertSafeGcpResourceId(rawEngineId, 'reasoningEngineId');
    if (expectedEngineId && engineId !== expectedEngineId) {
      throw new InputValidationError(
        `Session resource name mismatch: session belongs to reasoningEngine '${engineId}', but service is configured for '${expectedEngineId}'.`,
      );
    }
  }

  return validateShortSessionId(shortId);
}

export interface VertexAiSessionServiceOptions {
  /**
   * Google Cloud project ID. Defaults to `process.env.GOOGLE_CLOUD_PROJECT`
   * unless `expressModeApiKey` is passed.
   */
  projectId?: string;
  /**
   * Google Cloud location. Defaults to `process.env.GOOGLE_CLOUD_LOCATION`
   * unless `expressModeApiKey` is passed.
   */
  location?: string;
  agentEngineId?: string;
  expressModeApiKey?: string;
  sessions?: Sessions;
}

/**
 * The parameters for `VertexAiSessionService.createSession`.
 *
 * Extends the common {@link CreateSessionRequest} with the session
 * configuration options supported by Vertex AI Agent Engine Sessions. See
 * https://cloud.google.com/vertex-ai/generative-ai/docs/reference/rest/v1beta1/projects.locations.reasoningEngines.sessions
 */
export interface VertexAiCreateSessionRequest extends CreateSessionRequest {
  /** Human-readable display name for the session. */
  displayName?: string;
  /** User-defined labels to organize the session. */
  labels?: Record<string, string>;
  /** Lifetime relative to creation, in seconds, e.g. `'7200s'`. */
  ttl?: string;
  /** Absolute RFC 3339 UTC expiration, e.g. `'2025-10-01T00:00:00Z'`. */
  expireTime?: string;
}

type EventsPage = {
  sessionEvents?: VertexAiSessionEvent[];
  nextPageToken?: string;
};

const VERTEX_AI_SESSION_SERVICE_SIGNATURE_SYMBOL = Symbol.for(
  'google.adk.vertexAiSessionService',
);

/**
 * A session service implementation that integrates with Vertex AI Agent Engine Sessions.
 */
@experimental
export class VertexAiSessionService extends BaseSessionService {
  readonly [VERTEX_AI_SESSION_SERVICE_SIGNATURE_SYMBOL] = true;
  private sessions: Sessions;
  private agentEngineId?: string;
  private expressModeApiKey?: string;
  private projectId?: string;
  private location?: string;

  constructor(options: VertexAiSessionServiceOptions) {
    super();
    if (options.agentEngineId !== undefined) {
      this.agentEngineId = assertSafeGcpResourceId(
        options.agentEngineId,
        'agentEngineId',
      );
    }
    if (options.projectId !== undefined) {
      this.projectId = assertSafeGcpProjectId(options.projectId, 'projectId');
    }
    if (options.location !== undefined) {
      this.location = assertSafeGcpLocation(options.location, 'location');
    }
    // Only the options the caller passed decide express mode. Resolving the
    // environment first would make an explicit `expressModeApiKey` clash with
    // an ambient GOOGLE_CLOUD_PROJECT.
    this.expressModeApiKey = getExpressModeApiKey(
      this.projectId,
      this.location,
      options.expressModeApiKey,
    );
    // A key the caller passed must never be dropped in favor of the
    // environment, so the fallback only applies when no key was passed.
    const useEnvironment = !options.expressModeApiKey;
    if (
      this.projectId === undefined &&
      useEnvironment &&
      process.env['GOOGLE_CLOUD_PROJECT']
    ) {
      this.projectId = assertSafeGcpProjectId(
        process.env['GOOGLE_CLOUD_PROJECT'],
        'projectId',
      );
    }
    if (
      this.location === undefined &&
      useEnvironment &&
      process.env['GOOGLE_CLOUD_LOCATION']
    ) {
      this.location = assertSafeGcpLocation(
        process.env['GOOGLE_CLOUD_LOCATION'],
        'location',
      );
    }

    // sessions is primarily for testing to inject a mock client.
    if (options.sessions) {
      this.sessions = options.sessions;
    } else {
      if (!this.projectId || !this.location) {
        throw new Error(
          this.expressModeApiKey
            ? EXPRESS_MODE_UNSUPPORTED_MESSAGE
            : 'Project ID and Location are required.',
        );
      }
      const client = new Client({
        project: this.projectId,
        location: this.location,
      });
      this.sessions = client.agentEnginesInternal.sessions;
    }
  }

  private getReasoningEngineId(appName: string): string {
    if (this.agentEngineId) {
      return this.agentEngineId;
    }
    if (
      typeof appName === 'string' &&
      appName.length <= MAX_NUMERIC_REASONING_ENGINE_ID_LENGTH &&
      NUMERIC_ID_RE.test(appName)
    ) {
      return appName;
    }
    let parsed: ReasoningEngineResourceName;
    try {
      parsed = parseReasoningEngineResourceName(appName);
    } catch (err: unknown) {
      throw new InputValidationError(
        `App name ${formatUntrustedValueForError(appName, {quoted: false})} is not valid. It should either be the full ReasoningEngine resource name, or the reasoning engine id.`,
        {cause: err},
      );
    }
    if (this.location && parsed.location !== this.location) {
      throw new InputValidationError(
        `App name location '${parsed.location}' does not match configured location '${this.location}'.`,
      );
    }
    if (
      this.projectId &&
      !matchesConfiguredProject(parsed.projectId, this.projectId)
    ) {
      throw new InputValidationError(
        `App name project '${parsed.projectId}' does not match configured project '${this.projectId}'.`,
      );
    }
    return parsed.reasoningEngineId;
  }

  /**
   * Creates a session on Vertex AI Agent Engine.
   *
   * @throws if both `ttl` and `expireTime` are specified.
   */
  async createSession({
    appName,
    userId,
    state,
    sessionId,
    displayName,
    labels,
    ttl,
    expireTime,
  }: VertexAiCreateSessionRequest): Promise<Session> {
    // The API rejects both together; fail before the RPC.
    if (ttl != null && expireTime != null) {
      throw new Error(
        "Cannot specify both 'ttl' and 'expireTime' simultaneously.",
      );
    }

    const reasoningEngineId = this.getReasoningEngineId(appName);
    const safeSessionId =
      sessionId !== undefined
        ? extractAndValidateSessionId(sessionId, {
            expectedEngineId: reasoningEngineId,
            configuredProjectId: this.projectId,
            configuredLocation: this.location,
          })
        : undefined;
    const cleanedState = withoutInternalState(state);
    const filteredState = cleanedState
      ? trimTempState(cleanedState)
      : undefined;
    let apiResponse = await this.sessions.createInternal({
      name: `reasoningEngines/${reasoningEngineId}`,
      userId: userId,
      config: {
        ...(filteredState && Object.keys(filteredState).length > 0
          ? {sessionState: filteredState}
          : {}),
        ...(safeSessionId ? {sessionId: safeSessionId} : {}),
        ...(displayName != null ? {displayName} : {}),
        ...(labels != null ? {labels} : {}),
        ...(ttl != null ? {ttl} : {}),
        ...(expireTime != null ? {expireTime} : {}),
      },
    });

    if (!apiResponse.done) {
      const operationName = validateScopedOperationName({
        rawName: apiResponse.name,
        configuredProjectId: this.projectId,
        configuredLocation: this.location,
        configuredReasoningEngineId: reasoningEngineId,
      });
      let attempts = 0;
      while (!apiResponse.done && attempts < DEFAULT_MAX_ATTEMPTS) {
        const [nextResponse] = await Promise.all([
          this.sessions.getSessionOperationInternal({
            operationName,
          }),
          new Promise((resolve) => setTimeout(resolve, 1000)),
        ]);
        apiResponse = nextResponse;
        attempts++;
      }

      if (!apiResponse.done) {
        throw new Error(
          `Session creation operation ${operationName} did not complete in time.`,
        );
      }
    }

    if (apiResponse.error) {
      throw new Error(
        `Session creation failed: ${formatOperationError(apiResponse.error)}`,
      );
    }

    const getSessionResponse = apiResponse.response as
      VertexAiSession | undefined;
    if (
      !getSessionResponse ||
      typeof getSessionResponse.name !== 'string' ||
      getSessionResponse.name.length === 0
    ) {
      throw new InputValidationError(
        'Session creation response is missing a valid resource name.',
      );
    }
    const id = validateServerSessionName(getSessionResponse.name);

    return createSession({
      id,
      appName,
      userId,
      state: toStateMap(getSessionResponse.sessionState),
      events: [],
      lastUpdateTime: getSessionResponse.updateTime
        ? Date.parse(getSessionResponse.updateTime)
        : Date.now(),
    });
  }

  async getSession({
    appName,
    userId,
    sessionId,
    config,
  }: GetSessionRequest): Promise<Session | undefined> {
    const reasoningEngineId = this.getReasoningEngineId(appName);
    const safeSessionId = extractAndValidateSessionId(sessionId, {
      expectedEngineId: reasoningEngineId,
      configuredProjectId: this.projectId,
      configuredLocation: this.location,
    });
    const sessionResourceName = `reasoningEngines/${reasoningEngineId}/sessions/${safeSessionId}`;

    try {
      let getSessionResponse: VertexAiSession | undefined;
      const eventsIterator: VertexAiSessionEvent[] = [];
      const listConfig: Record<string, string> = {};
      let pageToken: string | undefined;

      if (config && config.numRecentEvents === 0) {
        getSessionResponse = (await this.sessions.get({
          name: sessionResourceName,
        })) as VertexAiSession;
      } else {
        if (config && config.afterTimestamp !== undefined) {
          listConfig.filter = `timestamp>="${new Date(
            config.afterTimestamp,
          ).toISOString()}"`;
        }

        const [sessionRes, eventsRes] = await Promise.all([
          this.sessions.get({name: sessionResourceName}),
          this.sessions.events.listInternal({
            name: sessionResourceName,
            config: listConfig,
          }),
        ]);
        getSessionResponse = sessionRes as VertexAiSession;
        const firstPage = eventsRes as EventsPage;
        eventsIterator.push(...(firstPage.sessionEvents || []));
        pageToken = firstPage.nextPageToken;
      }

      const sessionObj = getSessionResponse!;

      if (sessionObj.userId !== userId) {
        throw new Error(
          `Session ${safeSessionId} does not belong to user ${userId}.`,
        );
      }

      // The Agent Engine events.list API returns events oldest-first and does
      // not support reverse ordering, so all pages must be fetched to reach the
      // newest events at the end of the stream.
      while (pageToken) {
        const eventsRes = (await this.sessions.events.listInternal({
          name: sessionResourceName,
          config: {
            ...listConfig,
            pageToken,
          },
        })) as EventsPage;
        eventsIterator.push(...(eventsRes.sessionEvents || []));
        pageToken = eventsRes.nextPageToken;
      }

      const session = createSession({
        id: safeSessionId,
        appName,
        userId,
        state: toStateMap(sessionObj.sessionState),
        events: [],
        lastUpdateTime: sessionObj.updateTime
          ? Date.parse(sessionObj.updateTime)
          : Date.now(),
      });

      const recentEvents =
        config && config.numRecentEvents
          ? eventsIterator.slice(-config.numRecentEvents)
          : eventsIterator;

      for (const event of recentEvents) {
        session.events.push(fromApiEvent(event));
      }

      return session;
    } catch (error: unknown) {
      const err = error as {code?: number; status?: number; message?: string};
      // gRPC transports report NOT_FOUND as a numeric `code`; the
      // `@google/genai` `ApiClient` behind the Sessions client throws an
      // `ApiError` carrying a numeric `status` instead. Matched structurally,
      // not with `instanceof`: `@google-cloud/vertexai` resolves its own copy
      // of `@google/genai`, so its `ApiError` is a different class object.
      if (
        err.code === GRPC_NOT_FOUND ||
        err.code === HTTP_NOT_FOUND ||
        err.status === HTTP_NOT_FOUND
      ) {
        return undefined;
      }
      logger.error(`Error getting session from Vertex AI: ${err.message}`);
      throw error;
    }
  }

  async listSessions({
    appName,
    userId,
    limit,
    offset,
    page,
    order,
  }: ListSessionsRequest): Promise<ListSessionsResponse> {
    const reasoningEngineId = this.getReasoningEngineId(appName);
    const adkSessions: Session[] = [];
    let pageToken: string | undefined = undefined;

    do {
      const response = await this.sessions.listInternal({
        name: `reasoningEngines/${reasoningEngineId}`,
        config: {
          ...(userId !== undefined
            ? {filter: `user_id=${quoteFilterLiteral(userId)}`}
            : {}),
          ...(pageToken ? {pageToken} : {}),
        },
      });

      const sessions =
        (response as {sessions?: VertexAiSession[]}).sessions || [];
      for (const sessionObj of sessions) {
        const id = sessionObj.name?.split('/').pop() || '';
        adkSessions.push(
          createSession({
            id,
            appName,
            userId: sessionObj.userId,
            state: toStateMap(sessionObj.sessionState),
            events: [],
            lastUpdateTime: sessionObj.updateTime
              ? new Date(sessionObj.updateTime).getTime()
              : Date.now(),
          }),
        );
      }
      pageToken = (response as {nextPageToken?: string}).nextPageToken;
    } while (pageToken);

    if (order === 'asc') {
      adkSessions.sort(
        (a, b) =>
          a.lastUpdateTime - b.lastUpdateTime || a.id.localeCompare(b.id),
      );
    } else if (order === 'desc') {
      adkSessions.sort(
        (a, b) =>
          b.lastUpdateTime - a.lastUpdateTime || a.id.localeCompare(b.id),
      );
    }

    if (limit === undefined) {
      const totalItems = adkSessions.length;
      const sliced = offset ? adkSessions.slice(offset) : adkSessions;
      return {
        sessions: sliced,
        page: 1,
        limit: totalItems,
        totalItems,
        totalPages: totalItems === 0 ? 0 : 1,
      };
    }

    const totalItems = adkSessions.length;
    const totalPages = limit === 0 ? 0 : Math.ceil(totalItems / limit);

    let effectiveOffset: number;
    let effectivePage: number;
    if (page !== undefined) {
      effectiveOffset = (page - 1) * limit;
      effectivePage = page;
    } else {
      effectiveOffset = offset ?? 0;
      effectivePage = limit === 0 ? 1 : Math.floor(effectiveOffset / limit) + 1;
    }

    return {
      sessions: adkSessions.slice(effectiveOffset, effectiveOffset + limit),
      page: effectivePage,
      limit,
      totalItems,
      totalPages,
    };
  }

  async deleteSession({
    appName,
    userId,
    sessionId,
  }: DeleteSessionRequest): Promise<void> {
    const reasoningEngineId = this.getReasoningEngineId(appName);
    const safeSessionId = extractAndValidateSessionId(sessionId, {
      expectedEngineId: reasoningEngineId,
      configuredProjectId: this.projectId,
      configuredLocation: this.location,
    });

    // A session may only be deleted by the user it belongs to. getSession
    // already enforces this and throws when the stored session's userId does
    // not match, so load the session first and stop if it is missing or not
    // owned by this user. This keeps deleteSession consistent with getSession
    // and with InMemorySessionService.deleteSession.
    const session = await this.getSession({
      appName,
      userId,
      sessionId: safeSessionId,
      config: {numRecentEvents: 0},
    });
    if (!session) {
      return;
    }

    try {
      await this.sessions.delete({
        name: `reasoningEngines/${reasoningEngineId}/sessions/${safeSessionId}`,
      });
    } catch (error: unknown) {
      logger.error(
        `Error deleting session ${safeSessionId}: ${formatError(error)}`,
      );
      throw error;
    }
  }

  override async appendEvent({
    session,
    event,
  }: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    const reasoningEngineId = this.getReasoningEngineId(session.appName);
    const safeSessionId = validateShortSessionId(session.id);

    this.applyTempState({session, event});
    event = trimTempDeltaState(event);

    const customMetadata: Record<string, unknown> = {...event.customMetadata};
    const wireCompaction = toVertexCompaction(event.actions?.compaction);
    if (wireCompaction !== undefined) {
      customMetadata._compaction = wireCompaction;
    } else if (isCompactedEvent(event)) {
      customMetadata._compaction = {
        startTime: event.startTime,
        endTime: event.endTime,
        compactedContent: event.compactedContent,
      };
    }
    if (event.usageMetadata) {
      customMetadata._usage_metadata = event.usageMetadata;
    }
    const normalizedCacheMetadata = normalizeCacheMetadata(event.cacheMetadata);
    const snakeCaseCacheMetadata =
      normalizedCacheMetadata !== undefined
        ? toSnakeCaseCacheMetadata(normalizedCacheMetadata)
        : undefined;
    if (snakeCaseCacheMetadata !== undefined) {
      customMetadata[CACHE_METADATA_CUSTOM_METADATA_KEY] =
        snakeCaseCacheMetadata;
    }
    const cacheCreationTokenCount = normalizeCacheCreationTokenCount(
      event.cacheCreationTokenCount,
    );
    if (cacheCreationTokenCount !== undefined) {
      customMetadata[CACHE_CREATION_TOKEN_COUNT_CUSTOM_METADATA_KEY] =
        cacheCreationTokenCount;
    }
    const workflowMetadata = toWorkflowMetadata(event);
    if (workflowMetadata) {
      customMetadata[WORKFLOW_CUSTOM_METADATA_KEY] = workflowMetadata;
    }

    const config = partialCopy<AppendAgentEngineSessionEventConfig>(event, [
      'errorCode',
      'errorMessage',
    ]);
    config.actions = toApiActions(event.actions);

    // Strip Part fields the Sessions API rejects (e.g. `partMetadata`) from
    // both the wire content and the `rawEvent` blob it is stored under, so the
    // append is not rejected with 400 INVALID_ARGUMENT.
    const content = dropUnsupportedPartFields(event.content);
    // @google-cloud/vertexai types Content with its own, older @google/genai,
    // whose enums lack newer members such as ToolType.TOOL_TYPE_UNSPECIFIED.
    // The wire format is the same, so only the type needs bridging.
    config.content = content as AppendAgentEngineSessionEventConfig['content'];

    config.eventMetadata = {
      ...partialCopy<EventMetadata>(event, [
        'partial',
        'turnComplete',
        'interrupted',
        'branch',
        'longRunningToolIds',
        'groundingMetadata',
      ]),
      customMetadata:
        Object.keys(customMetadata).length > 0 ? customMetadata : undefined,
    };

    const rawPayload: Record<string, unknown> = {
      ...event,
      content,
    };
    if (
      event.actions !== undefined &&
      Object.hasOwn(event.actions, 'compaction')
    ) {
      const rawActions = {...event.actions};
      if (wireCompaction !== undefined) {
        rawActions.compaction = wireCompaction;
      } else {
        delete rawActions.compaction;
      }
      rawPayload.actions = rawActions;
    }
    if (snakeCaseCacheMetadata !== undefined) {
      rawPayload.cacheMetadata = snakeCaseCacheMetadata;
    } else {
      delete rawPayload.cacheMetadata;
    }
    if (cacheCreationTokenCount !== undefined) {
      rawPayload.cacheCreationTokenCount = cacheCreationTokenCount;
    } else {
      delete rawPayload.cacheCreationTokenCount;
    }
    config.rawEvent = JSON.parse(JSON.stringify(rawPayload)) as Record<
      string,
      unknown
    >;

    const params: AppendAgentEngineSessionEventRequestParameters = {
      name: `reasoningEngines/${reasoningEngineId}/sessions/${safeSessionId}`,
      author: event.author || 'user',
      invocationId: event.invocationId || `inv-${Date.now()}`,
      timestamp: new Date(event.timestamp).toISOString(),
      config,
    };

    try {
      await this.sessions.events.append(params);
    } catch (error) {
      // Only a rejected payload (400) is safe to retry without `rawEvent`. Any
      // other failure may already have persisted the event, so re-appending
      // would duplicate it; let it propagate.
      if (!isInvalidArgumentError(error)) {
        throw error;
      }
      logger.warn(
        'Failed to append event with rawEvent; retrying without it. The event ' +
          'will be reconstructed from its structured fields and ' +
          'customMetadata on read.',
        error,
      );
      delete config.rawEvent;
      await this.sessions.events.append(params);
    }

    session.lastUpdateTime = event.timestamp;
    return this.commitEventToSession({session, event});
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const CACHE_METADATA_KEY_PAIRS = [
  ['cacheName', 'cache_name'],
  ['expireTime', 'expire_time'],
  ['fingerprint', 'fingerprint'],
  ['invocationsUsed', 'invocations_used'],
  ['contentsCount', 'contents_count'],
  ['createdAt', 'created_at'],
] as const satisfies ReadonlyArray<readonly [keyof CacheMetadata, string]>;

/**
 * Serializes {@link CacheMetadata} with `snake_case` field names for wire
 * compatibility without mutating the caller's (possibly frozen) object.
 */
function toSnakeCaseCacheMetadata(
  cacheMetadata: CacheMetadata,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [camelKey, snakeKey] of CACHE_METADATA_KEY_PAIRS) {
    const value = cacheMetadata[camelKey];
    if (value !== undefined) {
      result[snakeKey] = value;
    }
  }
  return result;
}

function readCacheMetadataValue(
  raw: Record<string, unknown>,
  camelKey: keyof CacheMetadata,
  snakeKey: string,
): unknown {
  if (Object.hasOwn(raw, camelKey) && raw[camelKey] != null) {
    return raw[camelKey];
  }
  if (Object.hasOwn(raw, snakeKey) && raw[snakeKey] != null) {
    return raw[snakeKey];
  }
  return undefined;
}

/**
 * Normalizes stored `cacheMetadata` from either `snake_case` or `camelCase`
 * into a validated `camelCase` {@link CacheMetadata}, omitting null/undefined
 * optional fields and returning `undefined` if invariants fail.
 */
function normalizeCacheMetadata(raw: unknown): CacheMetadata | undefined {
  if (!isPlainRecord(raw)) {
    return undefined;
  }
  const fingerprint = readCacheMetadataValue(raw, 'fingerprint', 'fingerprint');
  const contentsCount = readCacheMetadataValue(
    raw,
    'contentsCount',
    'contents_count',
  );
  if (typeof fingerprint !== 'string' || typeof contentsCount !== 'number') {
    return undefined;
  }
  const cacheName = readCacheMetadataValue(raw, 'cacheName', 'cache_name');
  const expireTime = readCacheMetadataValue(raw, 'expireTime', 'expire_time');
  const invocationsUsed = readCacheMetadataValue(
    raw,
    'invocationsUsed',
    'invocations_used',
  );
  const createdAt = readCacheMetadataValue(raw, 'createdAt', 'created_at');
  if (
    (cacheName !== undefined && typeof cacheName !== 'string') ||
    (expireTime !== undefined && typeof expireTime !== 'number') ||
    (invocationsUsed !== undefined && typeof invocationsUsed !== 'number') ||
    (createdAt !== undefined && typeof createdAt !== 'number')
  ) {
    return undefined;
  }
  const normalized: CacheMetadata = {
    fingerprint,
    contentsCount,
    ...(cacheName !== undefined ? {cacheName} : {}),
    ...(expireTime !== undefined ? {expireTime} : {}),
    ...(invocationsUsed !== undefined ? {invocationsUsed} : {}),
    ...(createdAt !== undefined ? {createdAt} : {}),
  };
  try {
    return createCacheMetadata(normalized);
  } catch {
    return undefined;
  }
}

function normalizeCacheCreationTokenCount(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    return undefined;
  }
  return value;
}

interface WorkflowEventMetadata {
  output?: unknown;
  route?: Route;
  nodeInfo?: NodeInfo;
  isolationScope?: string;
  agentState?: Record<string, unknown>;
  endOfAgent?: boolean;
}

function toWorkflowMetadata(event: Event): WorkflowEventMetadata | undefined {
  const metadata: WorkflowEventMetadata = {};
  if (event.output !== undefined) {
    metadata.output = event.output;
  }
  if (event.route !== undefined) {
    metadata.route = event.route;
  }
  if (event.nodeInfo !== undefined) {
    metadata.nodeInfo = event.nodeInfo;
  }
  if (event.isolationScope !== undefined) {
    metadata.isolationScope = event.isolationScope;
  }
  if (event.actions?.agentState !== undefined) {
    metadata.agentState = event.actions.agentState;
  }
  if (event.actions?.endOfAgent !== undefined) {
    metadata.endOfAgent = event.actions.endOfAgent;
  }
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

function applyWorkflowMetadata(
  event: Event,
  metadata: WorkflowEventMetadata,
): void {
  if (metadata.output !== undefined) {
    event.output = metadata.output;
  }
  if (metadata.route !== undefined) {
    event.route = metadata.route;
  }
  if (metadata.nodeInfo !== undefined) {
    event.nodeInfo = metadata.nodeInfo;
  }
  if (metadata.isolationScope !== undefined) {
    event.isolationScope = metadata.isolationScope;
  }
  if (metadata.agentState !== undefined) {
    event.actions.agentState = metadata.agentState;
  }
  if (metadata.endOfAgent !== undefined) {
    event.actions.endOfAgent = metadata.endOfAgent;
  }
}

/**
 * Renames `transferToAgent` to the `transferAgent` the Agent Engine sessions
 * API actually defines, mirroring what `fromApiEvent` reads back and what
 * adk-python writes. Returns a new object: `partialCopy` is shallow, so
 * rewriting the event's own `actions` in place would mutate the caller's event.
 */
function toApiActions(
  actions: EventActions | undefined,
): ApiEventActions | undefined {
  if (!actions) {
    return undefined;
  }
  const {
    transferToAgent,
    requestedAuthConfigs,
    compaction: _compaction,
    ...rest
  } = actions;
  return {
    ...rest,
    ...(transferToAgent !== undefined ? {transferAgent: transferToAgent} : {}),
    ...(requestedAuthConfigs !== undefined
      ? {
          requestedAuthConfigs: JSON.parse(
            JSON.stringify(requestedAuthConfigs),
          ) as Record<string, unknown>,
        }
      : {}),
  } as ApiEventActions;
}

/**
 * Returns a copy of `content` without Part fields the Agent Engine Sessions
 * API rejects, passing `undefined` through unchanged.
 *
 * `partMetadata` is a Gemini Developer API-only field; the Sessions API fails
 * appendEvent with 400 INVALID_ARGUMENT ("Unknown name \"part_metadata\"").
 * The input is never mutated, so the caller's event keeps its metadata.
 */
function dropUnsupportedPartFields(
  content: Content | undefined,
): Content | undefined {
  if (!content?.parts) {
    return content;
  }
  return {
    ...content,
    parts: content.parts.map((part) => {
      const copy = {...part};
      delete copy.partMetadata;
      return copy;
    }),
  };
}

/**
 * True when the service rejected the request payload itself, which is what an
 * API that does not know `rawEvent` returns. Any other failure must propagate:
 * the event may already be persisted, so retrying would append it twice.
 *
 * Matched structurally on the `ApiError`'s `status`, for the reason given in
 * getSession's catch.
 */
function isInvalidArgumentError(error: unknown): boolean {
  return (error as {status?: number} | null)?.status === HTTP_BAD_REQUEST;
}

/**
 * Converts Unix epoch seconds from the Vertex wire format to integer
 * milliseconds, truncating sub-millisecond microseconds identically to
 * `new Date(rfc3339).getTime()`. Returns `undefined` for non-finite inputs.
 */
function vertexSecondsToMs(seconds: number): number | undefined {
  const ms = Math.floor(
    Math.round(seconds * MICROSECONDS_PER_SECOND) / MS_PER_SECOND,
  );
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Converts an {@link EventCompaction} from milliseconds to the Vertex wire
 * representation in Unix epoch seconds without mutating the input, or returns
 * `undefined` when invalid or either bound is non-finite.
 */
function toVertexCompaction(raw: unknown): EventCompaction | undefined {
  if (
    !isEventCompaction(raw) ||
    !Number.isFinite(raw.startTimestamp) ||
    !Number.isFinite(raw.endTimestamp)
  ) {
    return undefined;
  }
  return {
    startTimestamp: raw.startTimestamp / MS_PER_SECOND,
    endTimestamp: raw.endTimestamp / MS_PER_SECOND,
    compactedContent: raw.compactedContent,
  };
}

/**
 * Parses a Vertex wire compaction payload (camelCase or snake_case) whose
 * bounds are in Unix epoch seconds and returns an {@link EventCompaction} in
 * integer milliseconds, or `undefined` when invalid or non-finite.
 */
function fromVertexCompaction(raw: unknown): EventCompaction | undefined {
  let candidate: EventCompaction;
  if (isEventCompaction(raw)) {
    candidate = raw;
  } else if (
    isPlainRecord(raw) &&
    Object.hasOwn(raw, 'start_timestamp') &&
    Object.hasOwn(raw, 'end_timestamp') &&
    Object.hasOwn(raw, 'compacted_content')
  ) {
    const converted = {
      startTimestamp: raw.start_timestamp,
      endTimestamp: raw.end_timestamp,
      compactedContent: toCamelCase(
        raw.compacted_content,
        COMPACTED_CONTENT_SNAKE_PRESERVE_KEYS,
      ),
    };
    if (!isEventCompaction(converted)) {
      return undefined;
    }
    candidate = converted;
  } else {
    return undefined;
  }
  const startTimestamp = vertexSecondsToMs(candidate.startTimestamp);
  const endTimestamp = vertexSecondsToMs(candidate.endTimestamp);
  if (startTimestamp === undefined || endTimestamp === undefined) {
    return undefined;
  }
  return {
    startTimestamp,
    endTimestamp,
    compactedContent: candidate.compactedContent,
  };
}

interface LegacyStoredCompaction {
  startTime: number;
  endTime: number;
  compactedContent: string;
}

function readLegacyStoredCompaction(
  raw: unknown,
): LegacyStoredCompaction | undefined {
  if (
    !isPlainRecord(raw) ||
    typeof raw.startTime !== 'number' ||
    !Number.isFinite(raw.startTime) ||
    typeof raw.endTime !== 'number' ||
    !Number.isFinite(raw.endTime)
  ) {
    return undefined;
  }
  if (typeof raw.compactedContent === 'string') {
    return {
      startTime: raw.startTime,
      endTime: raw.endTime,
      compactedContent: raw.compactedContent,
    };
  }
  const contentCandidate = {
    startTimestamp: raw.startTime,
    endTimestamp: raw.endTime,
    compactedContent: raw.compactedContent,
  };
  if (
    !isEventCompaction(contentCandidate) ||
    !Array.isArray(contentCandidate.compactedContent.parts)
  ) {
    return undefined;
  }
  const compactedContent = contentCandidate.compactedContent.parts
    .filter((part) => !part.thought && typeof part.text === 'string')
    .map((part) => part.text ?? '')
    .join('');
  return {
    startTime: raw.startTime,
    endTime: raw.endTime,
    compactedContent,
  };
}

interface ExtendedEvent extends Event {
  isCompacted?: boolean;
  startTime?: number;
  endTime?: number;
  compactedContent?: string;
}

function fromApiEvent(apiEventObj: VertexAiSessionEvent): Event {
  const rawEvent = apiEventObj.rawEvent;
  if (isPlainRecord(rawEvent) && Object.keys(rawEvent).length > 0) {
    const event = JSON.parse(JSON.stringify(rawEvent)) as Event;
    if (!event.id) {
      event.id = apiEventObj.name?.split('/').pop() || '';
    }
    event.invocationId = apiEventObj.invocationId || '';
    event.author = apiEventObj.author;
    if (apiEventObj.timestamp) {
      event.timestamp = new Date(apiEventObj.timestamp).getTime();
    }
    if (Object.hasOwn(event, 'cacheMetadata')) {
      const normalizedCacheMetadata = normalizeCacheMetadata(
        event.cacheMetadata,
      );
      if (normalizedCacheMetadata !== undefined) {
        event.cacheMetadata = normalizedCacheMetadata;
      } else {
        delete event.cacheMetadata;
      }
    }
    if (Object.hasOwn(event, 'cacheCreationTokenCount')) {
      const normalizedTokenCount = normalizeCacheCreationTokenCount(
        event.cacheCreationTokenCount,
      );
      if (normalizedTokenCount !== undefined) {
        event.cacheCreationTokenCount = normalizedTokenCount;
      } else {
        delete event.cacheCreationTokenCount;
      }
    }
    if (
      isPlainRecord(event.actions) &&
      Object.hasOwn(event.actions, 'compaction')
    ) {
      const normalizedCompaction = fromVertexCompaction(
        event.actions.compaction,
      );
      if (normalizedCompaction !== undefined) {
        event.actions.compaction = normalizedCompaction;
      } else {
        delete event.actions.compaction;
      }
    }
    return event;
  }

  const actions = apiEventObj.actions || {};
  const eventMetadata = apiEventObj.eventMetadata || {};

  let customMetadata = eventMetadata.customMetadata as
    Record<string, unknown> | undefined;
  let actionCompaction: EventCompaction | undefined;
  let legacyCompaction: LegacyStoredCompaction | undefined;
  let usageMetadataData = null;
  let cacheMetadataData: CacheMetadata | undefined;
  let cacheCreationTokenCountData: number | undefined;
  let workflowData: WorkflowEventMetadata | undefined;

  if (customMetadata) {
    customMetadata = {...customMetadata};
    if (Object.hasOwn(customMetadata, '_compaction')) {
      const rawCompaction = customMetadata._compaction;
      actionCompaction = fromVertexCompaction(rawCompaction);
      if (actionCompaction === undefined) {
        legacyCompaction = readLegacyStoredCompaction(rawCompaction);
      }
      delete customMetadata._compaction;
    }
    if (customMetadata._usage_metadata) {
      usageMetadataData = customMetadata._usage_metadata;
      delete customMetadata._usage_metadata;
    }
    if (Object.hasOwn(customMetadata, CACHE_METADATA_CUSTOM_METADATA_KEY)) {
      cacheMetadataData = normalizeCacheMetadata(
        customMetadata[CACHE_METADATA_CUSTOM_METADATA_KEY],
      );
      delete customMetadata[CACHE_METADATA_CUSTOM_METADATA_KEY];
    }
    if (
      Object.hasOwn(
        customMetadata,
        CACHE_CREATION_TOKEN_COUNT_CUSTOM_METADATA_KEY,
      )
    ) {
      cacheCreationTokenCountData = normalizeCacheCreationTokenCount(
        customMetadata[CACHE_CREATION_TOKEN_COUNT_CUSTOM_METADATA_KEY],
      );
      delete customMetadata[CACHE_CREATION_TOKEN_COUNT_CUSTOM_METADATA_KEY];
    }
    if (customMetadata[WORKFLOW_CUSTOM_METADATA_KEY]) {
      workflowData = customMetadata[
        WORKFLOW_CUSTOM_METADATA_KEY
      ] as WorkflowEventMetadata;
      delete customMetadata[WORKFLOW_CUSTOM_METADATA_KEY];
    }
    if (Object.keys(customMetadata).length === 0) {
      customMetadata = undefined;
    }
  }

  const eventActions: EventActions = {
    stateDelta: toStateMap(
      actions['stateDelta'] as Record<string, unknown> | undefined,
    ),
    artifactDelta: (actions['artifactDelta'] as {[key: string]: number}) || {},
    requestedAuthConfigs:
      (actions.requestedAuthConfigs as Record<string, AuthConfig>) || {},
    requestedToolConfirmations:
      ((actions as Record<string, unknown>)[
        'requestedToolConfirmations'
      ] as Record<string, ToolConfirmation>) || {},
    skipSummarization: actions['skipSummarization'] as boolean | undefined,
    // Earlier adk-js versions copied `event.actions` onto the request
    // verbatim, so sessions they wrote store ADK's own `transferToAgent` key.
    transferToAgent: (actions['transferAgent'] ??
      (actions as Record<string, unknown>)['transferToAgent']) as
      string | undefined,
    escalate: actions['escalate'] as boolean | undefined,
    compaction: actionCompaction,
  };

  const event: ExtendedEvent = {
    id: apiEventObj.name?.split('/').pop() || '',
    invocationId: apiEventObj.invocationId || '',
    author: apiEventObj.author,
    actions: eventActions,
    // @google-cloud/vertexai uses an older @google/genai Content type; narrow
    // out corrupted primitive values before bridging to the local SDK type.
    content: isPlainRecord(apiEventObj.content)
      ? (apiEventObj.content as Content)
      : undefined,
    timestamp: apiEventObj.timestamp
      ? new Date(apiEventObj.timestamp).getTime()
      : Date.now(),
    errorCode: apiEventObj.errorCode?.toString(),
    errorMessage: apiEventObj.errorMessage,
    partial: eventMetadata['partial'] as boolean | undefined,
    turnComplete: eventMetadata['turnComplete'] as boolean | undefined,
    interrupted: eventMetadata['interrupted'] as boolean | undefined,
    branch: eventMetadata['branch'] as string | undefined,
    customMetadata,
    longRunningToolIds: eventMetadata['longRunningToolIds'] as
      string[] | undefined,
    groundingMetadata: isPlainRecord(eventMetadata['groundingMetadata'])
      ? (eventMetadata['groundingMetadata'] as GroundingMetadata)
      : undefined,
    usageMetadata:
      usageMetadataData as unknown as GenerateContentResponseUsageMetadata,
  };

  if (cacheMetadataData !== undefined) {
    event.cacheMetadata = cacheMetadataData;
  }
  if (cacheCreationTokenCountData !== undefined) {
    event.cacheCreationTokenCount = cacheCreationTokenCountData;
  }

  if (legacyCompaction) {
    event.isCompacted = true;
    event.startTime = legacyCompaction.startTime;
    event.endTime = legacyCompaction.endTime;
    event.compactedContent = legacyCompaction.compactedContent;
  }

  if (workflowData) {
    applyWorkflowMetadata(event, workflowData);
  }

  return event;
}
