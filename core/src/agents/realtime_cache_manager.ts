/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Blob} from '@google/genai';

import {createEvent, type Event} from '../events/event.js';
import type {LlmResponse} from '../models/llm_response.js';
import {LIVE_ARTIFACT_PATH_SEGMENT} from '../utils/content_utils.js';
import {base64DecodeToBytes, base64Encode} from '../utils/env_aware_utils.js';
import {logger} from '../utils/logger.js';

import {
  requireAgent,
  type InvocationContext,
  type RealtimeCacheEntry,
} from './invocation_context.js';

/**
 * The most audio, in decoded bytes, that one live audio cache holds. A chunk
 * that takes a cache over this limit evicts the oldest chunks.
 */
export const MAX_REALTIME_CACHE_BYTES = 10 * 1024 * 1024;

/** Selects the user (`'input'`) or the model (`'output'`) live audio cache. */
export type RealtimeCacheType = 'input' | 'output';

/** The parameters of {@link cacheRealtimeAudio}. */
export interface CacheRealtimeAudioParams {
  /** The invocation whose cache receives the chunk. */
  invocationContext: InvocationContext;
  /** The blob to cache. Only a blob with data and an `audio/*` MIME type is cached. */
  blob: Blob;
  /** The cache that receives the chunk. */
  cacheType: RealtimeCacheType;
}

/** Selects the caches that {@link flushRealtimeCaches} saves. Both default to true. */
export interface FlushRealtimeCachesOptions {
  /** Whether to save and empty the user audio cache. */
  flushUserAudio?: boolean;
  /** Whether to save and empty the model audio cache. */
  flushModelAudio?: boolean;
}

/**
 * A MIME subtype that is safe as a file extension: it starts and ends with a
 * letter or a digit, has no two dots in sequence, and has at most 64
 * characters. The MIME type comes from the client or the model and goes into
 * an artifact file name. Windows removes a dot at the end of a file name, and
 * a file system limits the length of a name.
 */
const SAFE_EXTENSION_PATTERN =
  /^(?!.*\.\.)[A-Za-z0-9](?:[A-Za-z0-9.+-]{0,62}[A-Za-z0-9])?$/;

/** The size of one cache array when the last chunk was cached in it. */
interface TrackedCacheSize {
  /** The number of chunks that the array held. */
  chunks: number;
  /** The estimated decoded size of those chunks, in bytes. */
  bytes: number;
}

/**
 * The tracked size of each cache array, so that caching a chunk does not sum
 * the whole cache. The key is the array and not the invocation context,
 * because a child context shares the cache arrays of its parent.
 */
const trackedCacheSizes = new WeakMap<RealtimeCacheEntry[], TrackedCacheSize>();

/**
 * Caches one live audio chunk on the invocation context until the next flush.
 *
 * A blob without data, or with a MIME type other than `audio/*`, is not
 * cached. Neither is a blob whose data or MIME type is not a string: a live
 * request can come from JSON that no one validated. When the cache exceeds
 * {@link MAX_REALTIME_CACHE_BYTES}, the oldest chunks are evicted and the
 * newest chunk is always kept.
 */
export function cacheRealtimeAudio({
  invocationContext,
  blob,
  cacheType,
}: CacheRealtimeAudioParams): void {
  if (
    typeof blob.data !== 'string' ||
    typeof blob.mimeType !== 'string' ||
    !blob.data ||
    !blob.mimeType.toLowerCase().startsWith('audio/')
  ) {
    return;
  }

  const cache =
    cacheType === 'input'
      ? (invocationContext.inputRealtimeCache ??= [])
      : (invocationContext.outputRealtimeCache ??= []);
  const entry: RealtimeCacheEntry = {
    role: cacheType === 'input' ? 'user' : 'model',
    data: {data: blob.data, mimeType: blob.mimeType},
    timestamp: Date.now(),
  };
  let cachedBytes = estimateCacheSize(cache) + estimateDecodedSize(entry);
  cache.push(entry);

  let evictedChunks = 0;
  while (
    cache.length - evictedChunks > 1 &&
    cachedBytes > MAX_REALTIME_CACHE_BYTES
  ) {
    cachedBytes -= estimateDecodedSize(cache[evictedChunks]);
    evictedChunks += 1;
  }
  if (evictedChunks > 0) {
    cache.splice(0, evictedChunks);
    logger.debug(
      `Evicted the ${evictedChunks} oldest ${cacheType} audio chunks to keep the live audio cache within ${MAX_REALTIME_CACHE_BYTES} bytes.`,
    );
  }
  trackedCacheSizes.set(cache, {chunks: cache.length, bytes: cachedBytes});
}

/**
 * Saves each selected, non-empty audio cache as one artifact and empties it.
 *
 * A flushed cache is emptied whether or not its artifact was written: audio
 * is dropped when the invocation has no artifact service or the save fails.
 *
 * @returns One event for each saved file, the user audio first. The caller
 *     yields the events; this function does not append them to the session.
 */
export async function flushRealtimeCaches(
  invocationContext: InvocationContext,
  {
    flushUserAudio = true,
    flushModelAudio = true,
  }: FlushRealtimeCachesOptions = {},
): Promise<Event[]> {
  // Both caches are taken before the first await, so audio that arrives
  // during a save stays cached for the next flush. Each array is emptied in
  // place: a child invocation context shares the arrays of its parent, and a
  // replaced array would leave the saved chunks in the other context.
  const saves: Array<Promise<Event | undefined>> = [];
  if (flushUserAudio && invocationContext.inputRealtimeCache?.length) {
    saves.push(
      saveAudioArtifact(
        invocationContext,
        invocationContext.inputRealtimeCache.splice(0),
        'input',
      ),
    );
  }
  if (flushModelAudio && invocationContext.outputRealtimeCache?.length) {
    saves.push(
      saveAudioArtifact(
        invocationContext,
        invocationContext.outputRealtimeCache.splice(0),
        'output',
      ),
    );
  }

  return (await Promise.all(saves)).filter((event) => event !== undefined);
}

/**
 * Flushes the live audio caches that a control signal of the model closes.
 *
 * `interrupted` saves the model audio only, because the user is still
 * speaking. `turnComplete` saves both sides. `interrupted` wins when a
 * response carries both.
 *
 * @returns The events of {@link flushRealtimeCaches}, or an empty array when
 *     the response carries neither signal.
 */
export async function flushRealtimeCachesOnControlEvent(
  invocationContext: InvocationContext,
  llmResponse: LlmResponse,
): Promise<Event[]> {
  if (llmResponse.interrupted) {
    return flushRealtimeCaches(invocationContext, {flushUserAudio: false});
  }
  if (llmResponse.turnComplete) {
    return flushRealtimeCaches(invocationContext);
  }
  return [];
}

/**
 * Estimates the decoded size of a cache from its tracked size.
 *
 * The tracked size applies only while the array holds as many chunks as it
 * did when the size was tracked. A flush empties the array in place, so the
 * next chunk starts from a new sum over the chunks. So does a chunk that
 * follows any other change to the number of chunks.
 */
function estimateCacheSize(cache: RealtimeCacheEntry[]): number {
  const tracked = trackedCacheSizes.get(cache);
  if (tracked?.chunks === cache.length) {
    return tracked.bytes;
  }
  return cache.reduce((total, entry) => total + estimateDecodedSize(entry), 0);
}

/**
 * Estimates the decoded size of a cached chunk from its base64 length, so
 * that caching a chunk does not decode it. The estimate is an upper bound: it
 * does not subtract the `=` padding, so it can be up to 2 bytes too high.
 */
function estimateDecodedSize(entry: RealtimeCacheEntry): number {
  return Math.floor(((entry.data.data?.length ?? 0) * 3) / 4);
}

/**
 * Joins the cached chunks into one base64 payload. The chunks are decoded
 * first: joined base64 strings are valid only when the length of each chunk
 * is a multiple of 3 bytes.
 */
function joinAudioChunks(entries: readonly RealtimeCacheEntry[]): string {
  const chunks = entries.map((entry) =>
    base64DecodeToBytes(entry.data.data ?? ''),
  );
  const joined = new Uint8Array(
    chunks.reduce((total, chunk) => total + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.length;
  }
  return base64Encode(joined);
}

/**
 * Returns the file extension for a MIME type: its subtype without parameters
 * (`audio/pcm;rate=24000` gives `pcm`), or `bin` when the subtype is not safe
 * in a file name. The subtype is all the text after the first `/`, so a MIME
 * type with more than one `/` gives `bin`.
 */
function audioFileExtension(mimeType: string): string {
  const essence = mimeType.split(';', 1)[0].trim();
  const subtype = essence.slice(essence.indexOf('/') + 1);
  return SAFE_EXTENSION_PATTERN.test(subtype) ? subtype : 'bin';
}

/**
 * Saves the chunks of one cache as one artifact.
 *
 * @returns The event that references the saved file, or `undefined` when no
 *     artifact was written.
 */
async function saveAudioArtifact(
  invocationContext: InvocationContext,
  entries: readonly RealtimeCacheEntry[],
  cacheType: RealtimeCacheType,
): Promise<Event | undefined> {
  const {artifactService} = invocationContext;
  if (!artifactService) {
    logger.debug(
      `Dropped ${entries.length} ${cacheType} audio chunks: no artifact service is configured.`,
    );
    return undefined;
  }

  const [firstEntry] = entries;
  const mimeType = firstEntry.data.mimeType ?? 'audio/pcm';
  const filename = `adk_live_audio_storage_${cacheType}_audio_${firstEntry.timestamp}.${audioFileExtension(mimeType)}`;

  let revision: number;
  try {
    revision = await artifactService.saveArtifact({
      filename,
      artifact: {inlineData: {data: joinAudioChunks(entries), mimeType}},
    });
  } catch (error: unknown) {
    // Not rethrown: a failed save must not end the live session. The audio of
    // this flush is dropped.
    logger.error(`Failed to save live ${cacheType} audio:`, error);
    return undefined;
  }

  return createEvent({
    invocationId: invocationContext.invocationId,
    author:
      firstEntry.role === 'model'
        ? requireAgent(invocationContext).name
        : firstEntry.role,
    branch: invocationContext.branch,
    content: {
      role: firstEntry.role,
      parts: [
        {
          fileData: {
            fileUri: `artifact://${invocationContext.appName}/${invocationContext.userId}/${invocationContext.session.id}${LIVE_ARTIFACT_PATH_SEGMENT}${filename}#${revision}`,
            mimeType,
          },
        },
      ],
    },
    timestamp: firstEntry.timestamp,
  });
}
