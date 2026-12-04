/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createSession,
  InMemoryArtifactService,
  InvocationContext,
  LlmAgent,
  PluginManager,
  ScopedArtifactService,
  type LlmResponse,
  type SessionSaveArtifactRequest,
} from '@google/adk';
import type {Blob} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  cacheRealtimeAudio,
  flushRealtimeCaches,
  flushRealtimeCachesOnControlEvent,
  MAX_REALTIME_CACHE_BYTES,
} from '../../src/agents/realtime_cache_manager.js';
import {logger} from '../../src/utils/logger.js';

const APP_NAME = 'live-app';
const USER_ID = 'user-1';
const SESSION_ID = 'session-1';
const INVOCATION_ID = 'inv-live-audio';
const BRANCH = 'rootAgent.liveAgent';
const AGENT_NAME = 'liveAgent';
const START_TIME_MS = 1_700_000_000_000;

/**
 * A session-scoped in-memory artifact service that records each save request,
 * and can fail a save or hold it open until the test releases it.
 */
class RecordingArtifactService extends ScopedArtifactService {
  readonly saveRequests: SessionSaveArtifactRequest[] = [];
  saveError?: Error;
  saveGate?: Promise<void>;

  constructor() {
    super(new InMemoryArtifactService(), APP_NAME, USER_ID, SESSION_ID);
  }

  override async saveArtifact(
    request: SessionSaveArtifactRequest,
  ): Promise<number> {
    this.saveRequests.push(request);
    await this.saveGate;
    if (this.saveError) {
      throw this.saveError;
    }
    return super.saveArtifact(request);
  }
}

function createContext(
  artifactService?: RecordingArtifactService,
): InvocationContext {
  return new InvocationContext({
    artifactService,
    invocationId: INVOCATION_ID,
    branch: BRANCH,
    agent: new LlmAgent({name: AGENT_NAME, model: 'gemini-flash-latest'}),
    session: createSession({
      id: SESSION_ID,
      appName: APP_NAME,
      userId: USER_ID,
    }),
    pluginManager: new PluginManager(),
  });
}

/**
 * Creates the context of a sub-agent the way an agent derives it: a shallow
 * copy of the parent context, which shares the cache arrays of the parent.
 */
function createChildContext(
  parentContext: InvocationContext,
): InvocationContext {
  return new InvocationContext({
    ...parentContext,
    agent: new LlmAgent({name: 'childAgent', model: 'gemini-flash-latest'}),
  });
}

function audioBlob(bytes: number[], mimeType = 'audio/pcm'): Blob {
  return {data: Buffer.from(bytes).toString('base64'), mimeType};
}

function savedBytes(request: SessionSaveArtifactRequest): number[] {
  return [...Buffer.from(request.artifact.inlineData?.data ?? '', 'base64')];
}

describe('realtime cache manager', () => {
  let artifactService: RecordingArtifactService;
  let invocationContext: InvocationContext;

  beforeEach(() => {
    vi.useFakeTimers({toFake: ['Date']});
    vi.setSystemTime(START_TIME_MS);
    artifactService = new RecordingArtifactService();
    invocationContext = createContext(artifactService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe('cacheRealtimeAudio', () => {
    it('caches user audio in the input cache with role user', () => {
      const blob = audioBlob([1, 2, 3]);

      cacheRealtimeAudio({invocationContext, blob, cacheType: 'input'});

      expect(invocationContext.inputRealtimeCache).toEqual([
        {role: 'user', data: blob, timestamp: START_TIME_MS},
      ]);
      expect(invocationContext.outputRealtimeCache).toBeUndefined();
    });

    it('caches model audio in the output cache with role model', () => {
      const blob = audioBlob([4, 5], 'audio/wav');

      cacheRealtimeAudio({invocationContext, blob, cacheType: 'output'});

      expect(invocationContext.outputRealtimeCache).toEqual([
        {role: 'model', data: blob, timestamp: START_TIME_MS},
      ]);
      expect(invocationContext.inputRealtimeCache).toBeUndefined();
    });

    it('keeps every cached chunk in arrival order', () => {
      const blobs = [audioBlob([1]), audioBlob([2]), audioBlob([3])];

      blobs.forEach((blob, index) => {
        vi.setSystemTime(START_TIME_MS + index * 20);
        cacheRealtimeAudio({invocationContext, blob, cacheType: 'input'});
      });

      expect(invocationContext.inputRealtimeCache).toEqual([
        {role: 'user', data: blobs[0], timestamp: START_TIME_MS},
        {role: 'user', data: blobs[1], timestamp: START_TIME_MS + 20},
        {role: 'user', data: blobs[2], timestamp: START_TIME_MS + 40},
      ]);
    });

    it('caches a copy of the blob', () => {
      const blob = audioBlob([1, 2, 3]);
      cacheRealtimeAudio({invocationContext, blob, cacheType: 'input'});

      blob.mimeType = 'audio/wav';

      expect(invocationContext.inputRealtimeCache?.[0]?.data.mimeType).toBe(
        'audio/pcm',
      );
    });

    it.each([
      {name: 'an image blob', blob: audioBlob([1, 2], 'image/png')},
      {name: 'a video blob', blob: audioBlob([1, 2], 'video/mp4')},
      {name: 'a blob without a MIME type', blob: {data: 'AAA='}},
      {name: 'an audio blob without data', blob: {mimeType: 'audio/pcm'}},
      {name: 'an audio blob with empty data', blob: audioBlob([])},
    ])('does not cache $name', ({blob}) => {
      cacheRealtimeAudio({invocationContext, blob, cacheType: 'input'});
      cacheRealtimeAudio({invocationContext, blob, cacheType: 'output'});

      expect(invocationContext.inputRealtimeCache).toBeUndefined();
      expect(invocationContext.outputRealtimeCache).toBeUndefined();
    });

    it.each([
      {
        name: 'data that is a number',
        payload: '{"data": 42, "mimeType": "audio/pcm"}',
      },
      {
        name: 'data that is an object',
        payload: '{"data": {"length": "long"}, "mimeType": "audio/pcm"}',
      },
      {
        name: 'a MIME type that is a number',
        payload: '{"data": "AAA=", "mimeType": 42}',
      },
      {
        name: 'a MIME type that is an array',
        payload: '{"data": "AAA=", "mimeType": ["audio/pcm"]}',
      },
    ])('does not cache a blob from JSON with $name', ({payload}) => {
      const blob: Blob = JSON.parse(payload);

      cacheRealtimeAudio({invocationContext, blob, cacheType: 'input'});
      cacheRealtimeAudio({invocationContext, blob, cacheType: 'output'});

      expect(invocationContext.inputRealtimeCache).toBeUndefined();
      expect(invocationContext.outputRealtimeCache).toBeUndefined();
    });

    it('caches audio whose MIME type is in upper case', () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1], 'AUDIO/PCM'),
        cacheType: 'input',
      });

      expect(invocationContext.inputRealtimeCache).toHaveLength(1);
    });

    it('evicts the oldest chunks when a cache exceeds MAX_REALTIME_CACHE_BYTES', () => {
      // Each chunk decodes to three tenths of the limit, so the fourth chunk
      // takes the cache over it.
      const base64Length = (MAX_REALTIME_CACHE_BYTES / 5) * 2;
      const mimeTypes = ['audio/a', 'audio/b', 'audio/c', 'audio/d'];

      for (const mimeType of mimeTypes) {
        cacheRealtimeAudio({
          invocationContext,
          blob: {data: 'A'.repeat(base64Length), mimeType},
          cacheType: 'input',
        });
      }

      expect(
        invocationContext.inputRealtimeCache?.map(
          (entry) => entry.data.mimeType,
        ),
      ).toEqual(['audio/b', 'audio/c', 'audio/d']);
    });

    it('keeps the newest chunk when that chunk alone exceeds the limit', () => {
      const oversized = {
        data: 'A'.repeat(MAX_REALTIME_CACHE_BYTES * 2),
        mimeType: 'audio/pcm',
      };
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1]),
        cacheType: 'output',
      });

      cacheRealtimeAudio({
        invocationContext,
        blob: oversized,
        cacheType: 'output',
      });

      expect(
        invocationContext.outputRealtimeCache?.map((entry) => entry.data),
      ).toEqual([oversized]);
    });

    it('does not count flushed audio toward the limit', async () => {
      // Each chunk decodes to three tenths of the limit. The three flushed
      // chunks and the two later chunks together exceed it.
      const base64Length = (MAX_REALTIME_CACHE_BYTES / 5) * 2;
      for (const mimeType of ['audio/a', 'audio/b', 'audio/c']) {
        cacheRealtimeAudio({
          invocationContext,
          blob: {data: 'A'.repeat(base64Length), mimeType},
          cacheType: 'input',
        });
      }
      await flushRealtimeCaches(invocationContext);

      for (const mimeType of ['audio/d', 'audio/e']) {
        cacheRealtimeAudio({
          invocationContext,
          blob: {data: 'A'.repeat(base64Length), mimeType},
          cacheType: 'input',
        });
      }

      expect(
        invocationContext.inputRealtimeCache?.map(
          (entry) => entry.data.mimeType,
        ),
      ).toEqual(['audio/d', 'audio/e']);
    });
  });

  describe('flushRealtimeCaches', () => {
    it('saves both caches and returns the user event before the model event', async () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'output',
      });

      const events = await flushRealtimeCaches(invocationContext);

      expect(events.map((event) => event.content?.role)).toEqual([
        'user',
        'model',
      ]);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual([
        [1, 2],
        [3, 4],
      ]);
      expect(invocationContext.inputRealtimeCache).toEqual([]);
      expect(invocationContext.outputRealtimeCache).toEqual([]);
    });

    it.each([
      {
        name: 'only the user audio when flushModelAudio is false',
        options: {flushModelAudio: false},
        savedBytes: [[1, 2]],
        remainingInput: 0,
        remainingOutput: 1,
      },
      {
        name: 'only the model audio when flushUserAudio is false',
        options: {flushUserAudio: false},
        savedBytes: [[3, 4]],
        remainingInput: 1,
        remainingOutput: 0,
      },
      {
        name: 'nothing when both options are false',
        options: {flushUserAudio: false, flushModelAudio: false},
        savedBytes: [],
        remainingInput: 1,
        remainingOutput: 1,
      },
    ])('saves $name', async (testCase) => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'output',
      });

      const events = await flushRealtimeCaches(
        invocationContext,
        testCase.options,
      );

      expect(events).toHaveLength(testCase.savedBytes.length);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual(
        testCase.savedBytes,
      );
      expect(invocationContext.inputRealtimeCache).toHaveLength(
        testCase.remainingInput,
      );
      expect(invocationContext.outputRealtimeCache).toHaveLength(
        testCase.remainingOutput,
      );
    });

    it('saves nothing when both caches are empty', async () => {
      const events = await flushRealtimeCaches(invocationContext);

      expect(events).toEqual([]);
      expect(artifactService.saveRequests).toEqual([]);
    });

    it('empties a cache that a child context shares with its parent', async () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'output',
      });
      const childContext = createChildContext(invocationContext);

      const childEvents = await flushRealtimeCaches(childContext);

      expect(childEvents).toHaveLength(2);
      expect(childContext.inputRealtimeCache).toEqual([]);
      expect(childContext.outputRealtimeCache).toEqual([]);
      expect(invocationContext.inputRealtimeCache).toEqual([]);
      expect(invocationContext.outputRealtimeCache).toEqual([]);
      expect(await flushRealtimeCaches(invocationContext)).toEqual([]);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual([
        [1, 2],
        [3, 4],
      ]);
    });

    it('saves audio that a sibling context cached, when the parent context has saveLiveBlob', async () => {
      const parentContext = new InvocationContext({
        ...invocationContext,
        runConfig: {saveLiveBlob: true},
      });
      const firstChildContext = createChildContext(parentContext);
      const secondChildContext = createChildContext(parentContext);
      cacheRealtimeAudio({
        invocationContext: firstChildContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });

      const events = await flushRealtimeCaches(secondChildContext);

      expect(events).toHaveLength(1);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual([[1, 2]]);
      expect(firstChildContext.inputRealtimeCache).toEqual([]);
    });

    it('drops cached audio when no artifact service is configured', async () => {
      const contextWithoutArtifacts = createContext();
      cacheRealtimeAudio({
        invocationContext: contextWithoutArtifacts,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });

      const events = await flushRealtimeCaches(contextWithoutArtifacts);

      expect(events).toEqual([]);
      expect(contextWithoutArtifacts.inputRealtimeCache).toEqual([]);
    });

    it('saves the decoded chunks as one artifact', async () => {
      // Chunks of 1 and 2 bytes: their base64 strings end in padding, so
      // joining the strings does not give the bytes of the joined audio.
      const chunks = [[0x00], [0xff, 0x01], [0x02, 0x03, 0x04]];
      for (const chunk of chunks) {
        cacheRealtimeAudio({
          invocationContext,
          blob: audioBlob(chunk, 'audio/pcm;rate=16000'),
          cacheType: 'input',
        });
      }

      await flushRealtimeCaches(invocationContext);

      expect(artifactService.saveRequests).toHaveLength(1);
      const [request] = artifactService.saveRequests;
      expect(savedBytes(request)).toEqual([0x00, 0xff, 0x01, 0x02, 0x03, 0x04]);
      expect(request.artifact.inlineData?.mimeType).toBe(
        'audio/pcm;rate=16000',
      );
      const stored = await artifactService.loadArtifact({
        filename: request.filename,
      });
      expect(stored?.inlineData?.data).toBe(
        Buffer.from([0x00, 0xff, 0x01, 0x02, 0x03, 0x04]).toString('base64'),
      );
    });

    it('logs the error, drops the cache and returns no event when the save fails', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      artifactService.saveError = new Error('artifact store is down');
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });

      const events = await flushRealtimeCaches(invocationContext);

      expect(events).toEqual([]);
      expect(artifactService.saveRequests).toHaveLength(1);
      expect(invocationContext.inputRealtimeCache).toEqual([]);
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
        'Failed to save live input audio:',
        artifactService.saveError,
      );
    });

    it('saves no artifact and logs the error when a cached chunk is not valid base64', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: {data: 'AQI*', mimeType: 'audio/pcm'},
        cacheType: 'input',
      });

      const events = await flushRealtimeCaches(invocationContext);

      expect(events).toEqual([]);
      expect(artifactService.saveRequests).toEqual([]);
      expect(invocationContext.inputRealtimeCache).toEqual([]);
      expect(errorSpy).toHaveBeenCalledExactlyOnceWith(
        'Failed to save live input audio:',
        expect.any(SyntaxError),
      );
    });

    it('still returns the event of the side that saved when the other side fails', async () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'output',
      });
      vi.spyOn(logger, 'error').mockImplementation(() => {});
      vi.spyOn(artifactService, 'saveArtifact').mockRejectedValueOnce(
        new Error('artifact store is down'),
      );

      const events = await flushRealtimeCaches(invocationContext);

      expect(events.map((event) => event.content?.role)).toEqual(['model']);
    });

    it('does not repeat the audio of a failed flush in the next artifact', async () => {
      vi.spyOn(logger, 'error').mockImplementation(() => {});
      artifactService.saveError = new Error('artifact store is down');
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      await flushRealtimeCaches(invocationContext);
      artifactService.saveError = undefined;
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'input',
      });

      const events = await flushRealtimeCaches(invocationContext);

      expect(events).toHaveLength(1);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual([
        [1, 2],
        [3, 4],
      ]);
    });

    it('keeps audio that arrives during a save for the next flush', async () => {
      let releaseSave: () => void = () => {};
      artifactService.saveGate = new Promise<void>((resolve) => {
        releaseSave = resolve;
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });

      const firstFlush = flushRealtimeCaches(invocationContext);
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'input',
      });
      releaseSave();
      const firstEvents = await firstFlush;

      expect(firstEvents).toHaveLength(1);
      expect(invocationContext.inputRealtimeCache).toHaveLength(1);
      artifactService.saveGate = undefined;
      const secondEvents = await flushRealtimeCaches(invocationContext);
      expect(secondEvents).toHaveLength(1);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual([
        [1, 2],
        [3, 4],
      ]);
    });

    it('names the artifact after the timestamp of the first chunk', async () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1]),
        cacheType: 'input',
      });
      vi.setSystemTime(START_TIME_MS + 250);
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([2]),
        cacheType: 'input',
      });
      vi.setSystemTime(START_TIME_MS + 5250);
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3]),
        cacheType: 'output',
      });
      vi.setSystemTime(START_TIME_MS + 10250);

      const events = await flushRealtimeCaches(invocationContext);

      expect(
        artifactService.saveRequests.map((request) => request.filename),
      ).toEqual([
        `adk_live_audio_storage_input_audio_${START_TIME_MS}.pcm`,
        `adk_live_audio_storage_output_audio_${START_TIME_MS + 5250}.pcm`,
      ]);
      expect(events.map((event) => event.timestamp)).toEqual([
        START_TIME_MS,
        START_TIME_MS + 5250,
      ]);
    });

    it.each([
      {mimeType: 'audio/pcm;rate=24000', extension: 'pcm'},
      {mimeType: 'audio/L16; codec=pcm; rate=16000', extension: 'L16'},
      {mimeType: 'audio/vnd.wave', extension: 'vnd.wave'},
      {mimeType: 'audio/x-aac+adts', extension: 'x-aac+adts'},
      {mimeType: 'audio/a', extension: 'a'},
      {mimeType: `audio/${'a'.repeat(64)}`, extension: 'a'.repeat(64)},
      {mimeType: `audio/${'a'.repeat(65)}`, extension: 'bin'},
      {mimeType: 'audio/pcm.', extension: 'bin'},
      {mimeType: 'audio/pcm-', extension: 'bin'},
      {mimeType: 'audio/pcm+', extension: 'bin'},
      {mimeType: 'audio/../../secret', extension: 'bin'},
      {mimeType: 'audio/pcm/wav', extension: 'bin'},
      {mimeType: 'audio/..', extension: 'bin'},
      {mimeType: 'audio/pcm..wav', extension: 'bin'},
      {mimeType: 'audio/a b', extension: 'bin'},
      {mimeType: 'audio/', extension: 'bin'},
      {mimeType: 'audio/.hidden', extension: 'bin'},
    ])(
      'uses the extension $extension for the MIME type $mimeType',
      async ({mimeType, extension}) => {
        cacheRealtimeAudio({
          invocationContext,
          blob: audioBlob([1], mimeType),
          cacheType: 'output',
        });

        await flushRealtimeCaches(invocationContext);

        expect(artifactService.saveRequests[0]?.filename).toBe(
          `adk_live_audio_storage_output_audio_${START_TIME_MS}.${extension}`,
        );
        expect(
          artifactService.saveRequests[0]?.artifact.inlineData?.mimeType,
        ).toBe(mimeType);
      },
    );

    it('attributes saved user audio to the user and saved model audio to the agent', async () => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1], 'audio/pcm;rate=16000'),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([2], 'audio/pcm;rate=24000'),
        cacheType: 'output',
      });

      const events = await flushRealtimeCaches(invocationContext);

      const artifactRoot = `artifact://${APP_NAME}/${USER_ID}/${SESSION_ID}/_adk_live`;
      expect(events).toEqual([
        expect.objectContaining({
          author: 'user',
          invocationId: INVOCATION_ID,
          branch: BRANCH,
          timestamp: START_TIME_MS,
          content: {
            role: 'user',
            parts: [
              {
                fileData: {
                  fileUri: `${artifactRoot}/adk_live_audio_storage_input_audio_${START_TIME_MS}.pcm#0`,
                  mimeType: 'audio/pcm;rate=16000',
                },
              },
            ],
          },
        }),
        expect.objectContaining({
          author: AGENT_NAME,
          invocationId: INVOCATION_ID,
          branch: BRANCH,
          timestamp: START_TIME_MS,
          content: {
            role: 'model',
            parts: [
              {
                fileData: {
                  fileUri: `${artifactRoot}/adk_live_audio_storage_output_audio_${START_TIME_MS}.pcm#0`,
                  mimeType: 'audio/pcm;rate=24000',
                },
              },
            ],
          },
        }),
      ]);
      expect(events[0]?.id).not.toBe(events[1]?.id);
    });

    it('references the revision that the artifact service returns', async () => {
      // Both flushes start at the same millisecond, so they save two
      // revisions of one file name.
      const fileUris: Array<string | undefined> = [];
      for (const bytes of [[1], [2]]) {
        cacheRealtimeAudio({
          invocationContext,
          blob: audioBlob(bytes),
          cacheType: 'output',
        });
        const [event] = await flushRealtimeCaches(invocationContext);
        fileUris.push(event?.content?.parts?.[0]?.fileData?.fileUri);
      }

      const fileUri = `artifact://${APP_NAME}/${USER_ID}/${SESSION_ID}/_adk_live/adk_live_audio_storage_output_audio_${START_TIME_MS}.pcm`;
      expect(fileUris).toEqual([`${fileUri}#0`, `${fileUri}#1`]);
    });
  });

  describe('flushRealtimeCachesOnControlEvent', () => {
    const testCases: Array<{
      name: string;
      llmResponse: LlmResponse;
      savedBytes: number[][];
    }> = [
      {
        name: 'saves only the model audio when the response is interrupted',
        llmResponse: {interrupted: true},
        savedBytes: [[3, 4]],
      },
      {
        name: 'saves the user audio and the model audio when the turn completes',
        llmResponse: {turnComplete: true},
        savedBytes: [
          [1, 2],
          [3, 4],
        ],
      },
      {
        name: 'saves only the model audio when the response is interrupted and completes the turn',
        llmResponse: {interrupted: true, turnComplete: true},
        savedBytes: [[3, 4]],
      },
      {
        name: 'saves nothing when the response carries no control signal',
        llmResponse: {content: {role: 'model', parts: [{text: 'hello'}]}},
        savedBytes: [],
      },
    ];

    it.each(testCases)('$name', async ({llmResponse, savedBytes: expected}) => {
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([1, 2]),
        cacheType: 'input',
      });
      cacheRealtimeAudio({
        invocationContext,
        blob: audioBlob([3, 4]),
        cacheType: 'output',
      });

      const events = await flushRealtimeCachesOnControlEvent(
        invocationContext,
        llmResponse,
      );

      expect(events).toHaveLength(expected.length);
      expect(artifactService.saveRequests.map(savedBytes)).toEqual(expected);
    });
  });
});
