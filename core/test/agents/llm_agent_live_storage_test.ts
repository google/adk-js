/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Drives `Runner.runLive` with a scripted live connection, and asserts the
 * events and artifacts that `runConfig.saveLiveBlob` adds to a live session.
 */

import {
  AsyncQueue,
  BaseLlm,
  BasePlugin,
  InMemoryArtifactService,
  InMemorySessionService,
  LiveRequestQueue,
  LlmAgent,
  Runner,
  type BaseLlmConnection,
  type Context,
  type Event,
  type InvocationContext,
  type LiveRequest,
  type LlmRequest,
  type LlmResponse,
  type RunConfig,
} from '@google/adk';
import type {Blob, Content} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {logger} from '../../src/utils/logger.js';

const APP_NAME = 'live-app';
const USER_ID = 'user-1';
const SESSION_ID = 'session-1';
const AGENT_NAME = 'liveAgent';
const USER_AUDIO_MIME_TYPE = 'audio/pcm;rate=16000';
const MODEL_AUDIO_MIME_TYPE = 'audio/pcm;rate=24000';
const ARTIFACT_URI_PATTERN = new RegExp(
  `^artifact://${APP_NAME}/${USER_ID}/${SESSION_ID}/_adk_live/(.+)#(\\d+)$`,
);

interface ScriptedLiveLlmOptions {
  initialResponses?: readonly LlmResponse[];
  responsesPerBlob?: ReadonlyArray<readonly LlmResponse[]>;
  /**
   * The index of the `sendRealtime` call that stays in flight until the
   * connection is closed.
   */
  heldRealtimeCall?: number;
  /** Runs each time the flow opens a connection. */
  onConnect?: () => void;
  /** The error that each `close` call rejects with, after it ends the responses. */
  closeError?: Error;
}

/**
 * A live connection that releases its scripted responses when the flow sends
 * a realtime blob, so the user audio always reaches the flow before the
 * responses that follow it.
 */
class ScriptedLiveConnection implements BaseLlmConnection {
  readonly sentBlobs: Blob[] = [];
  /** The number of `sendRealtime` calls that have not returned. */
  sendsInFlight = 0;
  /** The number of `close` calls. */
  closeCalls = 0;
  private readonly queue = new AsyncQueue<LlmResponse>();
  private releaseHeldSend: () => void = () => {};
  private readonly heldSendReleased = new Promise<void>((resolve) => {
    this.releaseHeldSend = resolve;
  });

  constructor(private readonly options: ScriptedLiveLlmOptions) {
    for (const response of options.initialResponses ?? []) {
      this.queue.push(response);
    }
  }

  async sendHistory(_history: Content[]): Promise<void> {}
  async sendContent(_content: Content): Promise<void> {}
  async sendRealtime(blob: Blob): Promise<void> {
    const call = this.sentBlobs.length;
    this.sentBlobs.push(blob);
    for (const response of this.options.responsesPerBlob?.[call] ?? []) {
      this.queue.push(response);
    }
    if (call === this.options.heldRealtimeCall) {
      this.sendsInFlight += 1;
      await this.heldSendReleased;
      this.sendsInFlight -= 1;
    }
  }
  async *receive(): AsyncGenerator<LlmResponse, void, void> {
    yield* this.queue;
  }
  /**
   * Ends the responses at once, and lets a held send return in a later
   * macrotask, the way a socket reports a pending write after it closes.
   */
  async close(): Promise<void> {
    this.closeCalls += 1;
    this.queue.close();
    setImmediate(this.releaseHeldSend);
    if (this.options.closeError) {
      throw this.options.closeError;
    }
  }
}

class ScriptedLiveLlm extends BaseLlm {
  readonly connections: ScriptedLiveConnection[] = [];

  constructor(private readonly options: ScriptedLiveLlmOptions) {
    super({model: 'scripted-live-llm'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    yield* [];
    throw new Error('generateContentAsync is not used in live tests');
  }

  override async connect(): Promise<BaseLlmConnection> {
    this.options.onConnect?.();
    const connection = new ScriptedLiveConnection(this.options);
    this.connections.push(connection);
    return connection;
  }
}

/** A scripted live model that also answers, and records, a request of `runAsync`. */
class RecordingLiveLlm extends ScriptedLiveLlm {
  readonly requestContents: Content[][] = [];

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.requestContents.push(llmRequest.contents);
    yield {content: {role: 'model', parts: [{text: 'It rains tomorrow.'}]}};
  }
}

/**
 * A live request queue that runs a callback when the send loop of the flow
 * waits for a request on an empty queue.
 */
class ObservedLiveRequestQueue extends LiveRequestQueue {
  private reads = 0;

  constructor(
    private readonly waitingRead: number,
    private readonly onWaitingRead: () => void,
  ) {
    super();
  }

  override get(abortSignal?: AbortSignal): Promise<LiveRequest> {
    const request = super.get(abortSignal);
    this.reads += 1;
    if (this.reads === this.waitingRead) {
      this.onWaitingRead();
    }
    return request;
  }
}

/**
 * Captures the invocation context that the agent runs with, and can change it
 * before the agent starts.
 */
class ContextCapturePlugin extends BasePlugin {
  invocationContext?: InvocationContext;

  constructor(
    private readonly prepare: (context: InvocationContext) => void = () => {},
  ) {
    super('contextCapturePlugin');
  }

  override async beforeAgentCallback({
    callbackContext,
  }: {
    callbackContext: Context;
  }): Promise<undefined> {
    this.invocationContext = callbackContext.invocationContext;
    this.prepare(callbackContext.invocationContext);
    return undefined;
  }
}

function audioBlob(bytes: number[], mimeType: string): Blob {
  return {data: Buffer.from(bytes).toString('base64'), mimeType};
}

function modelAudio(bytes: number[]): LlmResponse {
  return {
    content: {
      role: 'model',
      parts: [{inlineData: audioBlob(bytes, MODEL_AUDIO_MIME_TYPE)}],
    },
  };
}

function fileUriOf(event: Event): string | undefined {
  return event.content?.parts?.[0]?.fileData?.fileUri;
}

/** Labels an event by what it carries, so a test can assert the event order. */
function describeEvent(event: Event): string {
  const part = event.content?.parts?.[0];
  if (part?.fileData) {
    return `saved ${event.content?.role} audio by ${event.author}`;
  }
  if (part?.inlineData) {
    return 'model audio';
  }
  if (event.interrupted) {
    return 'interrupted';
  }
  if (event.turnComplete) {
    return 'turnComplete';
  }
  return 'other';
}

describe('LlmAgent live audio storage', () => {
  let sessionService: InMemorySessionService;
  let artifactService: InMemoryArtifactService;

  beforeEach(async () => {
    sessionService = new InMemorySessionService();
    artifactService = new InMemoryArtifactService();
    await sessionService.createSession({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function runLive(params: {
    llm: ScriptedLiveLlm;
    blobs?: readonly Blob[];
    runConfig?: RunConfig;
    plugin?: ContextCapturePlugin;
    subAgents?: LlmAgent[];
    /** A queue that the test feeds and closes. The blobs are not used. */
    liveRequestQueue?: LiveRequestQueue;
    abortSignal?: AbortSignal;
  }): Promise<Event[]> {
    const runner = new Runner({
      appName: APP_NAME,
      agent: new LlmAgent({
        name: AGENT_NAME,
        model: params.llm,
        subAgents: params.subAgents,
      }),
      sessionService,
      artifactService,
      plugins: params.plugin ? [params.plugin] : [],
    });
    let liveRequestQueue = params.liveRequestQueue;
    if (!liveRequestQueue) {
      liveRequestQueue = new LiveRequestQueue();
      for (const blob of params.blobs ?? []) {
        liveRequestQueue.sendRealtime(blob);
      }
      liveRequestQueue.close();
    }

    const events: Event[] = [];
    for await (const event of runner.runLive({
      userId: USER_ID,
      sessionId: SESSION_ID,
      liveRequestQueue,
      runConfig: params.runConfig,
      abortSignal: params.abortSignal,
    })) {
      events.push(event);
    }
    return events;
  }

  async function persistedEvents(): Promise<Event[]> {
    const session = await sessionService.getSession({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
    return session?.events ?? [];
  }

  async function listArtifactKeys(): Promise<string[]> {
    return artifactService.listArtifactKeys({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
  }

  /** Loads the bytes of the artifact revision that a saved-audio event references. */
  async function loadSavedAudio(event: Event): Promise<number[]> {
    const match = ARTIFACT_URI_PATTERN.exec(fileUriOf(event) ?? '');
    if (!match) {
      expect.fail(`Not a live audio artifact URI: ${fileUriOf(event)}`);
    }
    const artifact = await artifactService.loadArtifact({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
      filename: match[1],
      version: Number(match[2]),
    });
    return [...Buffer.from(artifact?.inlineData?.data ?? '', 'base64')];
  }

  it('saves user and model audio as artifacts when the turn completes', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [],
        [modelAudio([0x10]), modelAudio([0x11, 0x12]), {turnComplete: true}],
      ],
    });

    const events = await runLive({
      llm,
      blobs: [
        audioBlob([0x00], USER_AUDIO_MIME_TYPE),
        audioBlob([0xff, 0x01], USER_AUDIO_MIME_TYPE),
      ],
      runConfig: {saveLiveBlob: true},
    });

    expect(events.map(describeEvent)).toEqual([
      'model audio',
      'model audio',
      'saved user audio by user',
      `saved model audio by ${AGENT_NAME}`,
      'turnComplete',
    ]);
    const [, , userAudioEvent, modelAudioEvent, turnCompleteEvent] = events;
    expect(userAudioEvent.content?.parts).toEqual([
      {
        fileData: {
          fileUri: expect.stringMatching(
            /\/_adk_live\/adk_live_audio_storage_input_audio_\d+\.pcm#0$/,
          ),
          mimeType: USER_AUDIO_MIME_TYPE,
        },
      },
    ]);
    expect(modelAudioEvent.content?.parts).toEqual([
      {
        fileData: {
          fileUri: expect.stringMatching(
            /\/_adk_live\/adk_live_audio_storage_output_audio_\d+\.pcm#0$/,
          ),
          mimeType: MODEL_AUDIO_MIME_TYPE,
        },
      },
    ]);
    expect(userAudioEvent.invocationId).toBe(turnCompleteEvent.invocationId);
    expect(modelAudioEvent.invocationId).toBe(turnCompleteEvent.invocationId);
    expect(await loadSavedAudio(userAudioEvent)).toEqual([0x00, 0xff, 0x01]);
    expect(await loadSavedAudio(modelAudioEvent)).toEqual([0x10, 0x11, 0x12]);
    expect((await persistedEvents()).map(describeEvent)).toEqual([
      'saved user audio by user',
      `saved model audio by ${AGENT_NAME}`,
      'turnComplete',
    ]);
  });

  it('yields the interrupted event before the saved model audio on a barge-in, and keeps the user audio until the turn completes', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [modelAudio([0x10, 0x11]), {interrupted: true}],
        [modelAudio([0x20]), {turnComplete: true}],
      ],
    });

    const events = await runLive({
      llm,
      blobs: [
        audioBlob([0x01], USER_AUDIO_MIME_TYPE),
        audioBlob([0x02, 0x03], USER_AUDIO_MIME_TYPE),
      ],
      runConfig: {saveLiveBlob: true},
    });

    expect(events.map(describeEvent)).toEqual([
      'model audio',
      'interrupted',
      `saved model audio by ${AGENT_NAME}`,
      'model audio',
      'saved user audio by user',
      `saved model audio by ${AGENT_NAME}`,
      'turnComplete',
    ]);
    expect(await loadSavedAudio(events[2])).toEqual([0x10, 0x11]);
    expect(await loadSavedAudio(events[4])).toEqual([0x01, 0x02, 0x03]);
    expect(await loadSavedAudio(events[5])).toEqual([0x20]);
  });

  it('saves only the model audio before the control event when a response is interrupted and completes the turn', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [modelAudio([0x10]), {interrupted: true, turnComplete: true}],
      ],
    });
    const plugin = new ContextCapturePlugin();

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], USER_AUDIO_MIME_TYPE)],
      runConfig: {saveLiveBlob: true},
      plugin,
    });

    expect(events.map(describeEvent)).toEqual([
      'model audio',
      `saved model audio by ${AGENT_NAME}`,
      'interrupted',
    ]);
    expect(plugin.invocationContext?.inputRealtimeCache).toHaveLength(1);
  });

  it('saves model audio that arrives in the response that completes the turn with that turn', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [modelAudio([0x10]), {...modelAudio([0x11, 0x12]), turnComplete: true}],
      ],
    });
    const plugin = new ContextCapturePlugin();

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], USER_AUDIO_MIME_TYPE)],
      runConfig: {saveLiveBlob: true},
      plugin,
    });

    expect(events.map(describeEvent)).toEqual([
      'model audio',
      'saved user audio by user',
      `saved model audio by ${AGENT_NAME}`,
      'model audio',
    ]);
    expect(events[3].turnComplete).toBe(true);
    expect(await loadSavedAudio(events[2])).toEqual([0x10, 0x11, 0x12]);
    expect(plugin.invocationContext?.outputRealtimeCache).toEqual([]);
  });

  it('saves model audio that arrives in the response that reports a barge-in with the interrupted audio', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [modelAudio([0x10]), {...modelAudio([0x11]), interrupted: true}],
      ],
    });
    const plugin = new ContextCapturePlugin();

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], USER_AUDIO_MIME_TYPE)],
      runConfig: {saveLiveBlob: true},
      plugin,
    });

    expect(events.map(describeEvent)).toEqual([
      'model audio',
      'model audio',
      `saved model audio by ${AGENT_NAME}`,
    ]);
    expect(events[1].interrupted).toBe(true);
    expect(await loadSavedAudio(events[2])).toEqual([0x10, 0x11]);
    expect(plugin.invocationContext?.outputRealtimeCache).toEqual([]);
  });

  it('hands audio that is still cached to the agent that receives a transfer', async () => {
    const subAgentName = 'specialistAgent';
    const subAgent = new LlmAgent({
      name: subAgentName,
      model: new ScriptedLiveLlm({
        initialResponses: [modelAudio([0x20]), {turnComplete: true}],
      }),
    });
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [
          modelAudio([0x10]),
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'transfer_to_agent',
                    args: {agent_name: subAgentName},
                  },
                },
              ],
            },
          },
        ],
      ],
    });

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], USER_AUDIO_MIME_TYPE)],
      runConfig: {saveLiveBlob: true},
      subAgents: [subAgent],
    });

    const savedAudioEvents = events.filter((event) => fileUriOf(event));
    expect(savedAudioEvents.map(describeEvent)).toEqual([
      'saved user audio by user',
      `saved model audio by ${subAgentName}`,
    ]);
    expect(await loadSavedAudio(savedAudioEvents[0])).toEqual([0x01]);
    expect(await loadSavedAudio(savedAudioEvents[1])).toEqual([0x10, 0x20]);
    expect(await listArtifactKeys()).toHaveLength(2);
  });

  it('starts the agent that receives a transfer after the send loop of the parent agent ends', async () => {
    const subAgentName = 'specialistAgent';
    const parentSendsInFlightAtConnect: number[] = [];
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [
          {
            content: {
              role: 'model',
              parts: [
                {
                  functionCall: {
                    name: 'transfer_to_agent',
                    args: {agent_name: subAgentName},
                  },
                },
              ],
            },
          },
        ],
      ],
      heldRealtimeCall: 1,
    });
    const subAgent = new LlmAgent({
      name: subAgentName,
      model: new ScriptedLiveLlm({
        initialResponses: [{turnComplete: true}],
        onConnect: () => {
          parentSendsInFlightAtConnect.push(
            ...llm.connections.map((connection) => connection.sendsInFlight),
          );
        },
      }),
    });

    await runLive({
      llm,
      blobs: [
        audioBlob([0x01], USER_AUDIO_MIME_TYPE),
        audioBlob([0x02], USER_AUDIO_MIME_TYPE),
      ],
      runConfig: {saveLiveBlob: true},
      subAgents: [subAgent],
    });

    expect(llm.connections).toHaveLength(1);
    expect(llm.connections[0].sentBlobs).toHaveLength(2);
    expect(parentSendsInFlightAtConnect).toEqual([0]);
  });

  it('does not send or cache a blob that the send loop reads as the run is aborted', async () => {
    const llm = new ScriptedLiveLlm({});
    const plugin = new ContextCapturePlugin();
    const abortController = new AbortController();
    const firstBlob = audioBlob([0x01], USER_AUDIO_MIME_TYPE);
    const liveRequestQueue = new ObservedLiveRequestQueue(2, () => {
      liveRequestQueue.sendRealtime(audioBlob([0x02], USER_AUDIO_MIME_TYPE));
      abortController.abort();
      void llm.connections[0].close();
    });
    liveRequestQueue.sendRealtime(firstBlob);

    await runLive({
      llm,
      runConfig: {saveLiveBlob: true},
      plugin,
      liveRequestQueue,
      abortSignal: abortController.signal,
    });

    expect(llm.connections[0].sentBlobs).toEqual([firstBlob]);
    expect(
      plugin.invocationContext?.inputRealtimeCache?.map(
        (entry) => entry.data.data,
      ),
    ).toEqual([firstBlob.data]);
  });

  it.each([
    {
      name: 'a blob',
      enqueue: (queue: LiveRequestQueue) =>
        queue.sendRealtime(audioBlob([0x02], USER_AUDIO_MIME_TYPE)),
      message: 'Dropped a live request that was read during teardown.',
    },
    {
      name: 'a close request',
      enqueue: (queue: LiveRequestQueue) => queue.close(),
      message: 'Dropped a close request that was read during teardown.',
    },
  ])(
    'logs $name that the send loop drops as the run is aborted',
    async ({enqueue, message}) => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const llm = new ScriptedLiveLlm({});
      const abortController = new AbortController();
      const liveRequestQueue = new ObservedLiveRequestQueue(2, () => {
        enqueue(liveRequestQueue);
        abortController.abort();
        void llm.connections[0].close();
      });
      liveRequestQueue.sendRealtime(audioBlob([0x01], USER_AUDIO_MIME_TYPE));

      await runLive({
        llm,
        runConfig: {saveLiveBlob: true},
        liveRequestQueue,
        abortSignal: abortController.signal,
      });

      expect(llm.connections[0].sentBlobs).toHaveLength(1);
      expect(debugSpy).toHaveBeenCalledWith(message);
    },
  );

  it('ends a run on an idle connection when the queue closes and the run is aborted in the same tick', async () => {
    const llm = new ScriptedLiveLlm({});
    const abortController = new AbortController();
    const firstBlob = audioBlob([0x01], USER_AUDIO_MIME_TYPE);
    const liveRequestQueue = new ObservedLiveRequestQueue(2, () => {
      liveRequestQueue.close();
      abortController.abort();
    });
    liveRequestQueue.sendRealtime(firstBlob);

    const events = await runLive({
      llm,
      runConfig: {saveLiveBlob: true},
      liveRequestQueue,
      abortSignal: abortController.signal,
    });

    expect(events).toEqual([]);
    expect(llm.connections).toHaveLength(1);
    expect(llm.connections[0].sentBlobs).toEqual([firstBlob]);
  });

  it('ends a run on an idle connection when the run is aborted while the model connects', async () => {
    const abortController = new AbortController();
    const llm = new ScriptedLiveLlm({
      onConnect: () => abortController.abort(),
    });

    const events = await runLive({
      llm,
      liveRequestQueue: new LiveRequestQueue(),
      abortSignal: abortController.signal,
    });

    expect(events).toEqual([]);
    expect(llm.connections).toHaveLength(1);
    expect(llm.connections[0].closeCalls).toBeGreaterThan(0);
  });

  it('logs the close error and ends the run when the connection does not close after an abort', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const closeError = new Error('socket is already closed');
    const llm = new ScriptedLiveLlm({closeError});
    const abortController = new AbortController();
    const liveRequestQueue = new ObservedLiveRequestQueue(1, () => {
      abortController.abort();
    });

    const events = await runLive({
      llm,
      liveRequestQueue,
      abortSignal: abortController.signal,
    });

    expect(events).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(
      'Error closing live connection after an abort:',
      closeError,
    );
  });

  it('does not close the connection again when the abort signal fires after the run ends', async () => {
    const llm = new ScriptedLiveLlm({});
    const abortController = new AbortController();

    await runLive({llm, abortSignal: abortController.signal});
    const closeCallsAfterRun = llm.connections[0].closeCalls;
    abortController.abort();

    expect(closeCallsAfterRun).toBeGreaterThan(0);
    expect(llm.connections[0].closeCalls).toBe(closeCallsAfterRun);
  });

  it('caches and saves nothing when saveLiveBlob is not set', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [[modelAudio([0x10]), {turnComplete: true}]],
    });
    const plugin = new ContextCapturePlugin();

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], USER_AUDIO_MIME_TYPE)],
      plugin,
    });

    expect(events.map(describeEvent)).toEqual(['model audio', 'turnComplete']);
    expect(await listArtifactKeys()).toEqual([]);
    expect(plugin.invocationContext).toBeDefined();
    expect(plugin.invocationContext?.inputRealtimeCache).toBeUndefined();
    expect(plugin.invocationContext?.outputRealtimeCache).toBeUndefined();
  });

  it('does not save audio that is already cached when saveLiveBlob is not set', async () => {
    const llm = new ScriptedLiveLlm({initialResponses: [{turnComplete: true}]});
    const plugin = new ContextCapturePlugin((context) => {
      context.outputRealtimeCache = [
        {
          role: 'model',
          data: audioBlob([0x10], MODEL_AUDIO_MIME_TYPE),
          timestamp: 1_700_000_000_000,
        },
      ];
    });

    const events = await runLive({llm, plugin});

    expect(events.map(describeEvent)).toEqual(['turnComplete']);
    expect(await listArtifactKeys()).toEqual([]);
    expect(plugin.invocationContext?.outputRealtimeCache).toHaveLength(1);
  });

  it('does not save image or video blobs', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [
        [],
        [
          {
            content: {
              role: 'model',
              parts: [{inlineData: audioBlob([0x10], 'video/mp4')}],
            },
          },
          {turnComplete: true},
        ],
      ],
    });

    const events = await runLive({
      llm,
      blobs: [audioBlob([0x01], 'image/jpeg'), audioBlob([0x02], 'video/mp4')],
      runConfig: {saveLiveBlob: true},
    });

    expect(events.map(describeEvent)).toEqual(['model audio', 'turnComplete']);
    expect(await listArtifactKeys()).toEqual([]);
  });

  it.each([
    {
      name: 'a MIME type that is not a string',
      payload: '{"blob": {"data": "AQ==", "mimeType": 42}}',
    },
    {
      name: 'data that is not a string',
      payload: '{"blob": {"data": 42, "mimeType": "audio/pcm"}}',
    },
  ])(
    'continues the live session and does not save a blob from JSON with $name',
    async ({payload}) => {
      const llm = new ScriptedLiveLlm({
        responsesPerBlob: [[], [{turnComplete: true}]],
      });
      const malformedRequest: LiveRequest = JSON.parse(payload);
      const liveRequestQueue = new LiveRequestQueue();
      liveRequestQueue.send(malformedRequest);
      liveRequestQueue.sendRealtime(audioBlob([0x02], USER_AUDIO_MIME_TYPE));
      liveRequestQueue.close();

      const events = await runLive({
        llm,
        runConfig: {saveLiveBlob: true},
        liveRequestQueue,
      });

      expect(events.map(describeEvent)).toEqual([
        'saved user audio by user',
        'turnComplete',
      ]);
      expect(await loadSavedAudio(events[0])).toEqual([0x02]);
    },
  );

  it('continues the live session without a saved-audio event when no artifact service is configured', async () => {
    const llm = new ScriptedLiveLlm({
      responsesPerBlob: [[modelAudio([0x10]), {turnComplete: true}]],
    });
    const runner = new Runner({
      appName: APP_NAME,
      agent: new LlmAgent({name: AGENT_NAME, model: llm}),
      sessionService,
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime(audioBlob([0x01], USER_AUDIO_MIME_TYPE));
    liveRequestQueue.close();

    const events: Event[] = [];
    for await (const event of runner.runLive({
      userId: USER_ID,
      sessionId: SESSION_ID,
      liveRequestQueue,
      runConfig: {saveLiveBlob: true},
    })) {
      events.push(event);
    }

    expect(events.map(describeEvent)).toEqual(['model audio', 'turnComplete']);
  });
});

describe('LlmAgent turn after a live session with saved audio', () => {
  it('sends the transcriptions of the live session to the model, and not the references to the saved audio', async () => {
    const sessionService = new InMemorySessionService();
    await sessionService.createSession({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
    const llm = new RecordingLiveLlm({
      responsesPerBlob: [
        [
          {inputTranscription: {text: 'What is the weather?', finished: true}},
          modelAudio([0x10]),
          {outputTranscription: {text: 'It is sunny.', finished: true}},
          {turnComplete: true},
        ],
      ],
    });
    const runner = new Runner({
      appName: APP_NAME,
      agent: new LlmAgent({name: AGENT_NAME, model: llm}),
      sessionService,
      artifactService: new InMemoryArtifactService(),
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.sendRealtime(audioBlob([0x01], USER_AUDIO_MIME_TYPE));
    liveRequestQueue.close();
    const liveEvents: Event[] = [];
    for await (const event of runner.runLive({
      userId: USER_ID,
      sessionId: SESSION_ID,
      liveRequestQueue,
      runConfig: {saveLiveBlob: true},
    })) {
      liveEvents.push(event);
    }

    for await (const _event of runner.runAsync({
      userId: USER_ID,
      sessionId: SESSION_ID,
      newMessage: {role: 'user', parts: [{text: 'And tomorrow?'}]},
    })) {
      // The request that the model records is the result.
    }

    expect(liveEvents.filter((event) => fileUriOf(event))).toHaveLength(2);
    expect(llm.requestContents).toEqual([
      [
        {role: 'user', parts: [{text: 'What is the weather?'}]},
        {role: 'model', parts: [{text: 'It is sunny.'}]},
        {role: 'user', parts: [{text: 'And tomorrow?'}]},
      ],
    ]);
  });
});

describe('LlmAgent live transcription events', () => {
  it('attributes an input transcription to the user and an output transcription to the agent, and persists both', async () => {
    const sessionService = new InMemorySessionService();
    await sessionService.createSession({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
    const inputTranscription = {text: 'What is the weather?', finished: true};
    const outputTranscription = {text: 'It is sunny.', finished: true};
    const runner = new Runner({
      appName: APP_NAME,
      agent: new LlmAgent({
        name: AGENT_NAME,
        model: new ScriptedLiveLlm({
          initialResponses: [
            {inputTranscription},
            {outputTranscription},
            {turnComplete: true},
          ],
        }),
      }),
      sessionService,
    });
    const liveRequestQueue = new LiveRequestQueue();
    liveRequestQueue.close();

    const events: Event[] = [];
    for await (const event of runner.runLive({
      userId: USER_ID,
      sessionId: SESSION_ID,
      liveRequestQueue,
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(3);
    const [inputEvent, outputEvent, turnCompleteEvent] = events;
    expect(inputEvent).toEqual(
      expect.objectContaining({author: 'user', inputTranscription}),
    );
    expect(inputEvent.outputTranscription).toBeUndefined();
    expect(outputEvent).toEqual(
      expect.objectContaining({author: AGENT_NAME, outputTranscription}),
    );
    expect(outputEvent.inputTranscription).toBeUndefined();
    expect(turnCompleteEvent.turnComplete).toBe(true);
    expect(inputEvent.invocationId).not.toBe('');
    expect(new Set(events.map((event) => event.invocationId)).size).toBe(1);
    expect(new Set(events.map((event) => event.id)).size).toBe(3);
    for (const event of events) {
      expect(event.timestamp).toBeGreaterThan(0);
    }

    const session = await sessionService.getSession({
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    });
    expect(
      session?.events.map((event) => ({
        author: event.author,
        inputTranscription: event.inputTranscription,
        outputTranscription: event.outputTranscription,
      })),
    ).toEqual([
      {author: 'user', inputTranscription, outputTranscription: undefined},
      {
        author: AGENT_NAME,
        inputTranscription: undefined,
        outputTranscription,
      },
      {
        author: AGENT_NAME,
        inputTranscription: undefined,
        outputTranscription: undefined,
      },
    ]);
  });

  it('forwards partial on live transcription events and persists only non-partial events', async () => {
    const sessionService = new InMemorySessionService();
    const sessionKey = {
      appName: APP_NAME,
      userId: USER_ID,
      sessionId: SESSION_ID,
    };
    await sessionService.createSession(sessionKey);
    const initialResponses: LlmResponse[] = [
      {inputTranscription: {text: 'What', finished: false}, partial: true},
      {inputTranscription: {text: 'What now?', finished: true}, partial: false},
      {outputTranscription: {text: 'It is', finished: false}, partial: true},
      {outputTranscription: {text: 'Sunny.', finished: true}, partial: false},
      {turnComplete: true},
    ];
    const runner = new Runner({
      appName: APP_NAME,
      agent: new LlmAgent({
        name: AGENT_NAME,
        model: new ScriptedLiveLlm({initialResponses}),
      }),
      sessionService,
    });
    const queue = new LiveRequestQueue();
    queue.close();

    const events: Event[] = [];
    for await (const e of runner.runLive({
      userId: USER_ID,
      sessionId: SESSION_ID,
      liveRequestQueue: queue,
    })) {
      events.push(e);
    }

    const toTuple = (e: Event) => [
      e.author,
      e.partial,
      e.inputTranscription?.text ?? e.outputTranscription?.text,
    ];
    expect(events.map(toTuple)).toEqual([
      ['user', true, 'What'],
      ['user', false, 'What now?'],
      [AGENT_NAME, true, 'It is'],
      [AGENT_NAME, false, 'Sunny.'],
      [AGENT_NAME, undefined, undefined],
    ]);
    expect(events[4]?.turnComplete).toBe(true);
    const session = await sessionService.getSession(sessionKey);
    expect((session?.events ?? []).map(toTuple)).toEqual([
      ['user', false, 'What now?'],
      [AGENT_NAME, false, 'Sunny.'],
      [AGENT_NAME, undefined, undefined],
    ]);
  });
});
