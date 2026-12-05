/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {Memories} from '@google-cloud/vertexai/build/src/genai/memories.js';
import {
  AgentEngineMemoryConfig,
  GenerateAgentEngineMemoriesConfig,
  GenerateMemoriesRequestDirectContentsSourceEvent,
  MemoryMetadataValue,
  MemoryProfile,
} from '@google-cloud/vertexai/build/src/genai/types.js';
import {Content, createUserContent} from '@google/genai';
import {REQUEST_CREDENTIAL_FUNCTION_CALL_NAME} from '../agents/framework_function_calls.js';
import {Event} from '../events/event.js';
import {Session} from '../sessions/session.js';
import {logger} from '../utils/logger.js';
import {
  assertSafeGcpLocation,
  assertSafeGcpProjectId,
  assertSafeGcpResourceId,
} from '../utils/resource_name_validation.js';
import {
  EXPRESS_MODE_UNSUPPORTED_MESSAGE,
  getExpressModeApiKey,
} from '../utils/vertex_ai_utils.js';
import {
  BaseMemoryService,
  SearchMemoryRequest,
  SearchMemoryResponse,
} from './base_memory_service.js';
import {MemoryEntry} from './memory_entry.js';

export type {MemoryProfile};

/**
 * Request parameters for retrieving user profiles from Vertex AI Memory Bank.
 */
export interface RetrieveProfilesRequest {
  appName: string;
  userId: string;
}

const GENERATE_MEMORIES_KNOWN_FIELDS = [
  'disableConsolidation',
  'waitForCompletion',
  'revisionLabels',
  'revisionExpireTime',
  'revisionTtl',
  'disableMemoryRevisions',
  'metadataMergeStrategy',
  'allowedTopics',
];

const CREATE_MEMORY_KNOWN_FIELDS = [
  'displayName',
  'description',
  'waitForCompletion',
  'ttl',
  'expireTime',
  'revisionExpireTime',
  'revisionTtl',
  'disableMemoryRevisions',
  'topics',
  'memoryId',
];

const ENABLE_CONSOLIDATION_KEY = 'enableConsolidation';
const LEGACY_ENABLE_CONSOLIDATION_KEY = 'enable_consolidation';
const MAX_DIRECT_MEMORIES_PER_GENERATE_CALL = 5;

/**
 * Defines `key` as an own enumerable data property on `target` so keys such as
 * `'__proto__'` never invoke the inherited `Object.prototype.__proto__` setter.
 */
function defineOwnProperty(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function mergeOwnProperties<T>(
  ...sources: Array<Record<string, T> | undefined>
): Record<string, T> {
  const merged: Record<string, T> = {};
  for (const source of sources) {
    if (!source) {
      continue;
    }
    for (const [key, value] of Object.entries(source)) {
      defineOwnProperty(merged, key, value);
    }
  }
  return merged;
}

/**
 * Reports whether an event is a credential-exchange control-plane event whose
 * payload must not be sent to Memory Bank.
 */
function isCredentialEvent(event: Event): boolean {
  return Boolean(
    event.content?.parts?.some(
      (p) =>
        p.functionCall?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME ||
        p.functionResponse?.name === REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
    ),
  );
}

/**
 * Returns a copy of `content` with `thought` parts removed, without mutating
 * the input `Content` or its `parts` array.
 */
function withoutThoughts(content?: Content): Content | undefined {
  if (!content?.parts?.some((part) => part.thought)) {
    return content;
  }
  return {
    ...content,
    parts: content.parts.filter((part) => !part.thought),
  };
}

/**
 * Reports whether `content` carries nothing worth writing to memory.
 */
function shouldFilterOutEvent(content?: Content): boolean {
  return !(content?.parts ?? []).some(
    (p) =>
      p.text ||
      p.inlineData ||
      p.fileData ||
      p.functionCall ||
      p.functionResponse ||
      p.executableCode ||
      p.codeExecutionResult ||
      p.toolCall ||
      p.toolResponse,
  );
}

function toVertexMetadataValue(
  key: string,
  value: unknown,
): MemoryMetadataValue | undefined {
  if (typeof value === 'boolean') {
    return {boolValue: value};
  }
  if (typeof value === 'number') {
    return {doubleValue: value};
  }
  if (typeof value === 'string') {
    return {stringValue: value};
  }
  if (value instanceof Date) {
    return {timestampValue: value.toISOString()};
  }
  if (typeof value === 'object' && value !== null) {
    const v = value as Partial<MemoryMetadataValue>;
    if (
      (Object.hasOwn(value, 'boolValue') && v.boolValue !== undefined) ||
      (Object.hasOwn(value, 'doubleValue') && v.doubleValue !== undefined) ||
      (Object.hasOwn(value, 'stringValue') && v.stringValue !== undefined) ||
      (Object.hasOwn(value, 'timestampValue') && v.timestampValue !== undefined)
    ) {
      return v as MemoryMetadataValue;
    }
    return {stringValue: JSON.stringify(value)};
  }
  if (value === null || value === undefined) {
    logger.warn(
      `Ignoring custom metadata key ${key} because its value is null or undefined.`,
    );
    return undefined;
  }
  return {stringValue: String(value)};
}

export interface VertexAiMemoryBankServiceOptions {
  projectId?: string;
  location?: string;
  agentEngineId: string;
  expressModeApiKey?: string;
  client?: Client;
}

/**
 * Implementation of the BaseMemoryService using Vertex AI Memory Bank.
 */
export class VertexAiMemoryBankService implements BaseMemoryService {
  private readonly projectId?: string;
  private readonly location?: string;
  private readonly agentEngineId: string;
  private readonly expressModeApiKey?: string;
  private readonly memories: Memories;

  constructor(options: VertexAiMemoryBankServiceOptions) {
    if (!options.agentEngineId) {
      throw new Error(
        'agentEngineId is required for VertexAiMemoryBankService.',
      );
    }
    this.agentEngineId = assertSafeGcpResourceId(
      options.agentEngineId,
      'agentEngineId',
    );
    const explicitProjectId =
      options.projectId !== undefined
        ? assertSafeGcpProjectId(options.projectId, 'projectId')
        : undefined;
    const explicitLocation =
      options.location !== undefined
        ? assertSafeGcpLocation(options.location, 'location')
        : undefined;
    this.expressModeApiKey = getExpressModeApiKey(
      explicitProjectId,
      explicitLocation,
      options.expressModeApiKey,
    );

    if (options.client) {
      this.projectId = explicitProjectId;
      this.location = explicitLocation;
      this.memories = options.client.agentEnginesInternal.memories;
    } else {
      if (this.expressModeApiKey && (!explicitProjectId || !explicitLocation)) {
        throw new Error(EXPRESS_MODE_UNSUPPORTED_MESSAGE);
      }
      const envProject = process.env['GOOGLE_CLOUD_PROJECT'];
      const envLocation = process.env['GOOGLE_CLOUD_LOCATION'];
      this.projectId =
        explicitProjectId ??
        (envProject
          ? assertSafeGcpProjectId(envProject, 'projectId')
          : undefined);
      this.location =
        explicitLocation ??
        (envLocation
          ? assertSafeGcpLocation(envLocation, 'location')
          : undefined);
      const client = new Client({
        project: this.projectId,
        location: this.location,
      });
      this.memories = client.agentEnginesInternal.memories;
    }
  }

  async addSessionToMemory(session: Session): Promise<void> {
    await this.addEventsToMemoryFromEvents({
      appName: session.appName,
      userId: session.userId,
      eventsToProcess: session.events,
    });
  }

  /**
   * Adds events to Vertex AI Memory Bank via memories.generate.
   *
   * Control keys in `customMetadata` (`enableConsolidation` and its
   * backwards-compatible alias `enable_consolidation`) are extracted rather
   * than forwarded to Vertex AI as user metadata.
   */
  async addEventsToMemory(request: {
    appName: string;
    userId: string;
    events: Event[];
    sessionId?: string;
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    await this.addEventsToMemoryFromEvents({
      appName: request.appName,
      userId: request.userId,
      eventsToProcess: request.events,
      customMetadata: request.customMetadata,
    });
  }

  /**
   * Adds explicit memory items using Vertex Memory Bank.
   *
   * When `customMetadata['enableConsolidation']` (or the backwards-compatible
   * alias `customMetadata['enable_consolidation']`) is `true`, memories are
   * routed through `memories.generateInternal` for consolidation instead of
   * `memories.createInternal`. Both keys are extracted as the consolidation flag
   * rather than forwarded to Vertex AI as user metadata, with
   * `enableConsolidation` taking precedence if both are present.
   *
   * When a `MemoryEntry.id` is set, it is forwarded as the `memoryId` of the
   * created memory, so the caller picks the last component of the memory
   * resource name instead of letting the service generate one. An explicit
   * `customMetadata['memoryId']` takes precedence over `MemoryEntry.id`.
   *
   * The id is forwarded unvalidated, so an id the API rejects fails the create
   * call. Vertex accepts up to 63 characters from `[a-z0-9-]`, starting with a
   * letter and ending with a letter or number.
   */
  async addMemory(request: {
    appName: string;
    userId: string;
    memories: MemoryEntry[];
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    if (isConsolidationEnabled(request.customMetadata)) {
      return this.addMemoriesViaGenerateDirectMemoriesSource(request);
    }

    await this.addMemoriesViaCreate(request);
  }

  async searchMemory(
    request: SearchMemoryRequest,
  ): Promise<SearchMemoryResponse> {
    const params = {
      name: `reasoningEngines/${this.agentEngineId}`,
      scope: {
        app_name: request.appName,
        user_id: request.userId,
      },
      similaritySearchParams: {
        searchQuery: request.query,
      },
    };
    const retrievedMemoriesResponse =
      await this.memories.retrieveInternal(params);

    logger.debug('Search memory response received.');

    const memoryEvents: MemoryEntry[] = [];
    const retrievedMemories = retrievedMemoriesResponse.retrievedMemories || [];

    for (const retrievedMemory of retrievedMemories) {
      logger.debug(`Retrieved memory: ${JSON.stringify(retrievedMemory)}`);
      if (retrievedMemory.memory && retrievedMemory.memory.fact) {
        const content = createUserContent(retrievedMemory.memory.fact);
        memoryEvents.push({
          author: 'user',
          content: content,
          timestamp: retrievedMemory.memory.updateTime,
        });
      }
    }

    return {memories: memoryEvents};
  }

  /**
   * Retrieves user profiles for a given scope.
   *
   * @param request The request containing `appName` and `userId`.
   * @returns A list of `MemoryProfile` instances retrieved from Vertex AI
   *   Memory Bank.
   */
  async retrieveProfiles(
    request: RetrieveProfilesRequest,
  ): Promise<MemoryProfile[]> {
    const response = await this.memories.retrieveProfiles({
      name: `reasoningEngines/${this.agentEngineId}`,
      scope: {
        app_name: request.appName,
        user_id: request.userId,
      },
    });
    const profiles = Object.values(response.profiles ?? {});
    if (profiles.length > 0) {
      logger.debug(`Retrieved ${profiles.length} memory profiles.`);
    } else {
      logger.debug('Retrieved no memory profiles.');
    }
    return profiles;
  }

  private async addEventsToMemoryFromEvents(request: {
    appName: string;
    userId: string;
    eventsToProcess: Event[];
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const directEvents: GenerateMemoriesRequestDirectContentsSourceEvent[] = [];
    for (const event of request.eventsToProcess) {
      if (isCredentialEvent(event)) {
        continue;
      }
      const content = withoutThoughts(event.content);
      if (!content || shouldFilterOutEvent(content)) {
        continue;
      }
      // Deep-clone into a plain JSON object so nothing non-serializable
      // reaches the request body.
      directEvents.push({
        content: JSON.parse(JSON.stringify(content)),
      });
    }

    if (directEvents.length > 0) {
      const config = buildGenerateMemoriesConfig(request.customMetadata);
      const params = {
        name: `reasoningEngines/${this.agentEngineId}`,
        directContentsSource: {events: directEvents},
        scope: {
          app_name: request.appName,
          user_id: request.userId,
        },
        config: config,
      };
      const operation = await this.memories.generateInternal(params);
      logger.debug('Generate memory response received.');
      logger.debug(`Generate memory response: ${JSON.stringify(operation)}`);
    } else {
      logger.info('No events to add to memory.');
    }
  }

  private async addMemoriesViaCreate(request: {
    appName: string;
    userId: string;
    memories: MemoryEntry[];
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const validatedMemories = normalizeMemoriesForCreate(request.memories);

    for (let index = 0; index < validatedMemories.length; index++) {
      const memory = validatedMemories[index];
      const memoryFact = memoryEntryToFact(memory, index);

      const memoryMetadata = mergeCustomMetadataForMemory({
        customMetadata: request.customMetadata,
        memory: memory,
      });

      const memoryRevisionLabels = revisionLabelsForMemory(memory);
      const config = buildCreateMemoryConfig({
        customMetadata: memoryMetadata,
        memoryRevisionLabels,
        memoryId: memory.id,
      });

      const params = {
        name: `reasoningEngines/${this.agentEngineId}`,
        fact: memoryFact,
        scope: {
          app_name: request.appName,
          user_id: request.userId,
        },
        config: config,
      };
      const operation = await this.memories.createInternal(params);
      logger.debug('Create memory response received.');
      logger.debug(`Create memory response: ${JSON.stringify(operation)}`);
    }
  }

  private async addMemoriesViaGenerateDirectMemoriesSource(request: {
    appName: string;
    userId: string;
    memories: MemoryEntry[];
    customMetadata?: Record<string, unknown>;
  }): Promise<void> {
    const validatedMemories = normalizeMemoriesForCreate(request.memories);
    const memoryTexts = validatedMemories.map((m, i) =>
      memoryEntryToFact(m, i),
    );

    const config = buildGenerateMemoriesConfig(request.customMetadata);
    const memoryBatches = iterMemoryBatches(memoryTexts);

    for (const memoryBatch of memoryBatches) {
      const params = {
        name: `reasoningEngines/${this.agentEngineId}`,
        directMemoriesSource: {
          directMemories: memoryBatch.map((fact) => ({fact})),
        },
        scope: {
          app_name: request.appName,
          user_id: request.userId,
        },
        config: config,
      };
      const operation = await this.memories.generateInternal(params);
      logger.debug('Generate direct memory response received.');
      logger.debug(
        `Generate direct memory response: ${JSON.stringify(operation)}`,
      );
    }
  }
}

// Standalone utility functions

function buildCreateMemoryConfig(params: {
  customMetadata?: Record<string, unknown>;
  memoryRevisionLabels?: Record<string, string>;
  memoryId?: string;
}): AgentEngineMemoryConfig {
  const config: Record<string, unknown> = {waitForCompletion: false};

  if (params.customMetadata) {
    logger.debug(
      `Memory creation metadata: ${JSON.stringify(params.customMetadata)}`,
    );
  }

  const metadataByKey: Record<string, unknown> = Object.create(null);
  const customRevisionLabels: Record<string, string> = Object.create(null);
  let explicitMetadata: Record<string, MemoryMetadataValue> | undefined;

  for (const [key, value] of Object.entries(params.customMetadata || {})) {
    if (
      key === ENABLE_CONSOLIDATION_KEY ||
      key === LEGACY_ENABLE_CONSOLIDATION_KEY
    ) {
      continue;
    }
    if (key === 'metadata') {
      if (value === null || value === undefined) continue;
      if (typeof value === 'object' && !Array.isArray(value)) {
        explicitMetadata = buildVertexMetadata(
          value as Record<string, unknown>,
        );
        config['metadata'] = explicitMetadata;
      } else {
        logger.warn(
          'Ignoring metadata because customMetadata["metadata"] is not an object.',
        );
      }
      continue;
    }
    if (key === 'revisionLabels') {
      if (value === null || value === undefined) continue;
      const extractedLabels = extractRevisionLabels(
        value,
        'customMetadata["revisionLabels"]',
      );
      if (extractedLabels) {
        Object.assign(customRevisionLabels, extractedLabels);
      }
      continue;
    }

    if (CREATE_MEMORY_KNOWN_FIELDS.includes(key)) {
      if (value !== null && value !== undefined) {
        defineOwnProperty(config, key, value);
      }
    } else {
      metadataByKey[key] = value;
    }
  }

  if (Object.keys(metadataByKey).length > 0) {
    const convertedMetadata = buildVertexMetadata(metadataByKey);
    config['metadata'] = explicitMetadata
      ? mergeOwnProperties(explicitMetadata, convertedMetadata)
      : convertedMetadata;
  }

  // A memoryId supplied through customMetadata was copied into config above and
  // takes precedence over the entry's id.
  if (params.memoryId !== undefined && !Object.hasOwn(config, 'memoryId')) {
    config['memoryId'] = params.memoryId;
  }

  const revisionLabels = mergeOwnProperties(
    customRevisionLabels,
    params.memoryRevisionLabels,
  );
  if (Object.keys(revisionLabels).length > 0) {
    config['revisionLabels'] = revisionLabels;
  }

  return config as AgentEngineMemoryConfig;
}

function extractRevisionLabels(
  value: unknown,
  source: string,
): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    logger.warn(`Ignoring ${source} because it is not an object.`);
    return undefined;
  }

  const revisionLabels: Record<string, string> = {};
  for (const [key, labelValue] of Object.entries(value)) {
    if (typeof labelValue !== 'string') {
      logger.warn(
        `Ignoring revision label ${key} from ${source} because its value is not a string.`,
      );
      continue;
    }
    defineOwnProperty(revisionLabels, key, labelValue);
  }

  if (Object.keys(revisionLabels).length === 0) {
    return undefined;
  }
  return revisionLabels;
}

function buildVertexMetadata(
  metadataByKey: Record<string, unknown>,
): Record<string, MemoryMetadataValue> {
  const vertexMetadata: Record<string, MemoryMetadataValue> = {};
  for (const [key, value] of Object.entries(metadataByKey)) {
    const convertedValue = toVertexMetadataValue(key, value);
    if (convertedValue !== undefined) {
      defineOwnProperty(vertexMetadata, key, convertedValue);
    }
  }
  return vertexMetadata;
}

function buildGenerateMemoriesConfig(
  customMetadata?: Record<string, unknown>,
): GenerateAgentEngineMemoriesConfig {
  const config: Record<string, unknown> = {waitForCompletion: false};
  if (!customMetadata) {
    return config;
  }

  logger.debug(`Memory generation metadata: ${JSON.stringify(customMetadata)}`);

  const metadataByKey: Record<string, unknown> = Object.create(null);
  let explicitMetadata: Record<string, MemoryMetadataValue> | undefined;

  for (const [key, value] of Object.entries(customMetadata)) {
    if (
      key === ENABLE_CONSOLIDATION_KEY ||
      key === LEGACY_ENABLE_CONSOLIDATION_KEY
    ) {
      continue;
    }
    if (key === 'ttl') {
      if (value === null || value === undefined) continue;
      if (
        !Object.hasOwn(customMetadata, 'revisionTtl') ||
        customMetadata['revisionTtl'] === undefined
      ) {
        config['revisionTtl'] = value as string;
      }
      continue;
    }
    if (key === 'metadata') {
      if (value === null || value === undefined) continue;
      if (typeof value === 'object' && !Array.isArray(value)) {
        explicitMetadata = buildVertexMetadata(
          value as Record<string, unknown>,
        );
        config['metadata'] = explicitMetadata;
      } else {
        logger.warn(
          'Ignoring metadata because customMetadata["metadata"] is not an object.',
        );
      }
      continue;
    }

    // In JS we assume the fields are supported if they are in the type.
    // We just map them if they are known fields.
    if (GENERATE_MEMORIES_KNOWN_FIELDS.includes(key)) {
      if (value !== null && value !== undefined) {
        defineOwnProperty(config, key, value);
      }
    } else {
      metadataByKey[key] = value;
    }
  }

  if (Object.keys(metadataByKey).length > 0) {
    const convertedMetadata = buildVertexMetadata(metadataByKey);
    config['metadata'] = explicitMetadata
      ? mergeOwnProperties(explicitMetadata, convertedMetadata)
      : convertedMetadata;
  }

  return config as GenerateAgentEngineMemoriesConfig;
}

function normalizeMemoriesForCreate(memories: MemoryEntry[]): MemoryEntry[] {
  if (!Array.isArray(memories)) {
    throw new TypeError('memories must be a sequence of memory items.');
  }
  if (memories.length === 0) {
    throw new Error('memories must contain at least one entry.');
  }
  return memories;
}

function memoryEntryToFact(memory: MemoryEntry, index: number): string {
  const textParts: string[] = [];
  if (memory.content && memory.content.parts) {
    for (const part of memory.content.parts) {
      if (part.inlineData || part.fileData) {
        throw new Error(
          `memories[${index}] must include text only; inlineData and fileData are not supported.`,
        );
      }
      if (part.text) {
        const strippedText = part.text.trim();
        if (strippedText) {
          textParts.push(strippedText);
        }
      }
    }
  }

  if (textParts.length === 0) {
    throw new Error(`memories[${index}] must include non-whitespace text.`);
  }
  return textParts.join('\n');
}

function mergeCustomMetadataForMemory(params: {
  customMetadata?: Record<string, unknown>;
  memory: MemoryEntry;
}): Record<string, unknown> | undefined {
  const mergedMetadata: Record<string, unknown> = Object.create(null);

  if (params.customMetadata) {
    Object.assign(mergedMetadata, params.customMetadata);
  }

  if (params.memory.customMetadata) {
    Object.assign(mergedMetadata, params.memory.customMetadata);
  }

  if (Object.keys(mergedMetadata).length === 0) {
    return undefined;
  }
  return mergedMetadata;
}

function revisionLabelsForMemory(
  memory: MemoryEntry,
): Record<string, string> | undefined {
  const revisionLabels: Record<string, string> = {};
  if (memory.author) {
    revisionLabels['author'] = memory.author;
  }
  if (memory.timestamp) {
    revisionLabels['timestamp'] = memory.timestamp;
  }

  if (Object.keys(revisionLabels).length === 0) {
    return undefined;
  }
  return revisionLabels;
}

function isConsolidationEnabled(
  customMetadata?: Record<string, unknown>,
): boolean {
  if (!customMetadata) {
    return false;
  }
  const hasCamel =
    Object.hasOwn(customMetadata, ENABLE_CONSOLIDATION_KEY) &&
    customMetadata[ENABLE_CONSOLIDATION_KEY] !== undefined;
  const hasLegacy =
    Object.hasOwn(customMetadata, LEGACY_ENABLE_CONSOLIDATION_KEY) &&
    customMetadata[LEGACY_ENABLE_CONSOLIDATION_KEY] !== undefined;
  if (!hasCamel && !hasLegacy) {
    return false;
  }
  const key = hasCamel
    ? ENABLE_CONSOLIDATION_KEY
    : LEGACY_ENABLE_CONSOLIDATION_KEY;
  const enableConsolidation = customMetadata[key];
  if (typeof enableConsolidation !== 'boolean') {
    throw new TypeError(`customMetadata["${key}"] must be a boolean.`);
  }
  return enableConsolidation;
}

function iterMemoryBatches(memories: string[]): string[][] {
  const memoryBatches: string[][] = [];
  for (
    let index = 0;
    index < memories.length;
    index += MAX_DIRECT_MEMORIES_PER_GENERATE_CALL
  ) {
    memoryBatches.push(
      memories.slice(index, index + MAX_DIRECT_MEMORIES_PER_GENERATE_CALL),
    );
  }
  return memoryBatches;
}
