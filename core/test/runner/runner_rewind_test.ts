/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  BaseEventsSummarizer,
  BaseLlm,
  type BaseLlmConnection,
  type CompactedEvent,
  createEvent,
  createEventActions,
  createEventsCompactionConfig,
  createResumabilityConfig,
  determineAgentForResumption,
  type Event,
  getFunctionCalls,
  InMemoryArtifactService,
  InMemoryRunner,
  InMemorySessionService,
  type InvocationContext,
  InvocationNotFoundError,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  LongRunningFunctionTool,
  ParallelAgent,
  REQUEST_INPUT_FUNCTION_CALL_NAME,
  type RewindAsyncParams,
  Runner,
  type SaveArtifactRequest,
  type Session,
  SessionNotFoundError,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {logger} from '../../src/utils/logger.js';

const APP = 'rewindTestApp';
const USER = 'testUser';
const SESS = 'testSession';

class ScriptedLlm extends BaseLlm {
  callCount = 0;
  readonly seenRequests: LlmRequest[] = [];
  constructor(private readonly responses: Array<Part | string>) {
    super({model: 'scripted-llm'});
  }
  override async *generateContentAsync(
    request: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.seenRequests.push(request);
    const item = this.responses[this.callCount++];
    if (item !== undefined) {
      yield {
        content: {
          role: 'model',
          parts: [typeof item === 'string' ? {text: item} : item],
        },
      };
    }
  }
  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used.');
  }
}

class NoFileDataArtifactService extends InMemoryArtifactService {
  override async saveArtifact(request: SaveArtifactRequest): Promise<number> {
    if (request.artifact.fileData) {
      throw new Error('Saving artifact with fileData is not supported.');
    }
    return super.saveArtifact(request);
  }
}

class BranchRecordingLlmAgent extends LlmAgent {
  readonly recordedBranches: Array<string | undefined> = [];
  protected override async *runAsyncImpl(
    context: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    this.recordedBranches.push(context.branch);
    yield* super.runAsyncImpl(context);
  }
}

class RecordingEventsSummarizer extends BaseEventsSummarizer {
  readonly batches: Array<readonly Event[]> = [];
  override async maybeSummarizeEvents(
    events: readonly Event[],
  ): Promise<CompactedEvent | undefined> {
    this.batches.push(events);
    if (events.length === 0) {
      return undefined;
    }
    const startTime = events[0].timestamp;
    const endTime = events[events.length - 1].timestamp;
    const summaryText = `Summary: ${events
      .flatMap((e) => e.content?.parts ?? [])
      .map((p) => p.text ?? '')
      .filter(Boolean)
      .join(' | ')}`;
    return {
      ...createEvent({
        author: 'user',
        invocationId: `compacted-${this.batches.length}`,
        actions: createEventActions({
          compaction: {
            startTimestamp: startTime,
            endTimestamp: endTime,
            compactedContent: {role: 'model', parts: [{text: summaryText}]},
          },
        }),
      }),
      isCompacted: true,
      startTime,
      endTime,
      compactedContent: summaryText,
    };
  }
}

interface EventInput {
  invocationId: string;
  author?: string;
  branch?: string;
  content?: Content;
  longRunningToolIds?: string[];
  actions?: Parameters<typeof createEventActions>[0];
}

const textMsg = (text: string): Content => ({role: 'user', parts: [{text}]});
const modelText = (text: string): Content => ({role: 'model', parts: [{text}]});
const frMsg = (
  id: string | undefined,
  name: string,
  response: Record<string, unknown>,
): Content => ({
  role: 'user',
  parts: [{functionResponse: {id, name, response}}],
});
const fcPart = (id: string, name: string): Part => ({
  functionCall: {id, name, args: {}},
});
const testAgent = (name = 'testAgent') =>
  new LlmAgent({name, model: new ScriptedLlm([])});
const lroTool = (name = 'longRunningTask') =>
  new LongRunningFunctionTool({
    name,
    description: 'Pauses until resumed.',
    execute: () => undefined,
  });
const requestTexts = (request: LlmRequest | undefined): string[] =>
  (request?.contents ?? []).flatMap(
    (c) =>
      c.parts?.map((p) => p.text).filter((t): t is string => Boolean(t)) ?? [],
  );
const hasAuthorText = (
  events: readonly Event[],
  author: string,
  text: string,
) =>
  events.some(
    (e) =>
      e.author === author && e.content?.parts?.some((p) => p.text === text),
  );
const hasAuthorEnd = (events: readonly Event[], author: string) =>
  events.some((e) => e.author === author && e.actions.endOfAgent === true);
const firstCallId = (events: readonly Event[], author?: string) =>
  events
    .filter((e) => author === undefined || e.author === author)
    .flatMap((e) => getFunctionCalls(e))[0]?.id;

const createResumableRunner = (rootAgent: LlmAgent | ParallelAgent) =>
  new InMemoryRunner({
    app: new App({
      name: APP,
      rootAgent,
      resumabilityConfig: createResumabilityConfig({isResumable: true}),
    }),
  });

const createTestSession = (
  runner: Runner,
  sessionId = SESS,
  state?: Record<string, unknown>,
) =>
  runner.sessionService.createSession({
    appName: runner.appName,
    userId: USER,
    sessionId,
    state,
  });

async function runTurn(
  runner: Runner,
  sessionId: string,
  options: {newMessage?: Content; invocationId?: string},
): Promise<Event[]> {
  const events: Event[] = [];
  for await (const event of runner.runAsync({
    userId: USER,
    sessionId,
    ...options,
  })) {
    events.push(event);
  }
  return events;
}

const saveText = (r: Runner, sid: string, filename: string, text: string) =>
  r.artifactService?.saveArtifact({
    appName: r.appName,
    userId: USER,
    sessionId: sid,
    filename,
    artifact: {text},
  });

const loadText = (r: Runner, sid: string, filename: string) =>
  r.artifactService?.loadArtifact({
    appName: r.appName,
    userId: USER,
    sessionId: sid,
    filename,
  });

const getSess = (r: Runner, sessionId = SESS) =>
  r.sessionService.getSession({appName: r.appName, userId: USER, sessionId});

async function requireSess(r: Runner, sessionId = SESS): Promise<Session> {
  const session = await getSess(r, sessionId);
  if (session === undefined) {
    throw new Error(`Expected session ${sessionId} to exist.`);
  }
  return session;
}

const rewindTo = (
  r: Runner,
  rewindBeforeInvocationId: string,
  sessionId = SESS,
) => {
  const params: RewindAsyncParams = {
    userId: USER,
    sessionId,
    rewindBeforeInvocationId,
  };
  return r.rewindAsync(params);
};

async function appendEvents(
  runner: Runner,
  session: Session,
  items: readonly EventInput[],
): Promise<void> {
  for (const item of items) {
    await runner.sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: item.invocationId,
        author: item.author ?? 'agent',
        branch: item.branch,
        content: item.content,
        longRunningToolIds: item.longRunningToolIds,
        actions: item.actions ? createEventActions(item.actions) : undefined,
      }),
    });
  }
}

async function seedAndRewind(
  runner: Runner,
  items: readonly EventInput[],
  targetId: string,
  sessionId = SESS,
  state?: Record<string, unknown>,
): Promise<void> {
  const session = await createTestSession(runner, sessionId, state);
  await appendEvents(runner, session, items);
  await rewindTo(runner, targetId, sessionId);
}
async function seedThreeInvocationSession(
  runner: InMemoryRunner,
  initialText: string,
): Promise<void> {
  const session = await createTestSession(runner);
  await saveText(runner, SESS, 'f1', initialText);
  await appendEvents(runner, session, [
    {
      invocationId: 'invocation1',
      content: modelText('event1'),
      actions: {stateDelta: {k1: 'v1'}, artifactDelta: {f1: 0}},
    },
  ]);
  await saveText(runner, SESS, 'f1', 'f1v1');
  await saveText(runner, SESS, 'f2', 'f2v0');
  await appendEvents(runner, session, [
    {
      invocationId: 'invocation2',
      content: modelText('event2'),
      actions: {
        stateDelta: {k1: 'v2', k2: 'v2'},
        artifactDelta: {f1: 1, f2: 0},
      },
    },
    {
      invocationId: 'invocation3',
      content: modelText('event3'),
      actions: {stateDelta: {k2: 'v3'}},
    },
  ]);
}

describe('Runner.rewindAsync', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(['f1v0', ''])(
    'rewinds state and artifacts before an intermediate invocation with initial text %j',
    async (initialText) => {
      await using runner = new InMemoryRunner({
        agent: testAgent(),
        appName: APP,
      });
      await seedThreeInvocationSession(runner, initialText);

      expect((await getSess(runner))?.state).toEqual({k1: 'v2', k2: 'v3'});
      expect(await loadText(runner, SESS, 'f1')).toEqual({text: 'f1v1'});
      expect(await loadText(runner, SESS, 'f2')).toEqual({text: 'f2v0'});

      await rewindTo(runner, 'invocation2');

      const rewound = await getSess(runner);
      expect(rewound?.state['k1']).toBe('v1');
      expect(rewound?.state['k2']).toBeNull();
      expect(await loadText(runner, SESS, 'f1')).toEqual({text: initialText});
      expect(await loadText(runner, SESS, 'f2')).toBeUndefined();

      const rewindEvent = rewound?.events.at(-1);
      expect(rewindEvent?.author).toBe('user');
      expect(rewindEvent?.actions.rewindBeforeInvocationId).toBe('invocation2');
      expect(rewindEvent?.actions.stateDelta).toEqual({k1: 'v1', k2: null});
      expect(rewindEvent?.actions.artifactDelta).toEqual({f1: 2, f2: 1});
    },
  );

  it('rewinds state and artifacts before a later invocation without undoing earlier ones', async () => {
    await using runner = new InMemoryRunner({agent: testAgent(), appName: APP});
    await seedThreeInvocationSession(runner, 'f1v0');

    await rewindTo(runner, 'invocation3');

    expect((await getSess(runner))?.state).toEqual({k1: 'v2', k2: 'v2'});
    expect(await loadText(runner, SESS, 'f1')).toEqual({text: 'f1v1'});
    expect(await loadText(runner, SESS, 'f2')).toEqual({text: 'f2v0'});
  });

  it('rewinds a multi-event invocation to its first event and rewinds to the first invocation while keeping initial state', async () => {
    await using runner = new InMemoryRunner({agent: testAgent(), appName: APP});
    await seedAndRewind(
      runner,
      [
        {invocationId: 'inv-1', actions: {stateDelta: {step: 'one'}}},
        {invocationId: 'inv-2', actions: {stateDelta: {step: 'two-a'}}},
        {
          invocationId: 'inv-2',
          actions: {stateDelta: {step: 'two-b', extra: 'x'}},
        },
      ],
      'inv-2',
      SESS,
      {tenantId: 't1'},
    );
    expect((await getSess(runner))?.state).toEqual({
      tenantId: 't1',
      step: 'one',
      extra: null,
    });

    await rewindTo(runner, 'inv-1');
    expect((await getSess(runner))?.state).toEqual({
      tenantId: 't1',
      step: null,
      extra: null,
    });
  });

  it('restores artifacts via loadArtifact and saveArtifact when fileData parts are rejected', async () => {
    const sessionService = new InMemorySessionService();
    await using runner = new Runner({
      appName: APP,
      agent: testAgent(),
      sessionService,
      artifactService: new NoFileDataArtifactService(),
    });
    const session = await createTestSession(runner);

    await saveText(runner, SESS, 'f1', 'f1v0');
    await appendEvents(runner, session, [
      {invocationId: 'inv-1', actions: {artifactDelta: {f1: 0}}},
    ]);
    await saveText(runner, SESS, 'f1', 'f1v1');
    await appendEvents(runner, session, [
      {invocationId: 'inv-2', actions: {artifactDelta: {f1: 1}}},
    ]);

    await rewindTo(runner, 'inv-2');
    expect(await loadText(runner, SESS, 'f1')).toEqual({text: 'f1v0'});
  });

  it('throws clear errors for missing appName, missing session without auto-creation, and unknown or empty invocation IDs', async () => {
    const sessionService = new InMemorySessionService();
    await using noAppRunner = new Runner({agent: testAgent(), sessionService});
    await expect(rewindTo(noAppRunner, 'inv-1')).rejects.toThrow(
      'Session lookup failed: appName must be provided in runner constructor (or via app.name)',
    );

    await using autoCreateRunner = new Runner({
      appName: APP,
      agent: testAgent(),
      sessionService,
      autoCreateSession: true,
    });
    await expect(
      rewindTo(autoCreateRunner, 'inv-1', 'missing-session'),
    ).rejects.toThrow(SessionNotFoundError);
    expect(await getSess(autoCreateRunner, 'missing-session')).toBeUndefined();

    const session = await createTestSession(autoCreateRunner);
    await appendEvents(autoCreateRunner, session, [
      {invocationId: 'inv-present', author: 'user'},
    ]);

    await expect(rewindTo(autoCreateRunner, 'inv-unknown')).rejects.toThrow(
      new InvocationNotFoundError('Invocation ID not found: inv-unknown'),
    );
    await expect(rewindTo(autoCreateRunner, '')).rejects.toThrow(
      InvocationNotFoundError,
    );
  });

  it('routes subsequent runAsync turns back to rootAgent and excludes rewound messages from model requests', async () => {
    const subModel = new ScriptedLlm(['sub reply']);
    const rootModel = new ScriptedLlm([
      'initial root reply',
      {
        functionCall: {
          name: 'transfer_to_agent',
          args: {agent_name: 'subAgent'},
        },
      },
      'post rewind root reply',
    ]);
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: rootModel,
      subAgents: [new LlmAgent({name: 'subAgent', model: subModel})],
    });
    await using runner = new InMemoryRunner({agent: rootAgent, appName: APP});
    await createTestSession(runner);

    const first = await runTurn(runner, SESS, {
      newMessage: textMsg('turn one'),
    });
    expect(first.at(-1)?.content?.parts?.[0]?.text).toBe('initial root reply');

    const transferId =
      (await runTurn(runner, SESS, {newMessage: textMsg('transfer now')}))[0]
        ?.invocationId ?? '';
    expect(subModel.callCount).toBe(1);

    await rewindTo(runner, transferId);
    const afterRewind = await requireSess(runner);
    expect(determineAgentForResumption(afterRewind, rootAgent)).toBe(rootAgent);

    const third = await runTurn(runner, SESS, {
      newMessage: textMsg('turn after rewind'),
    });
    expect(subModel.callCount).toBe(1);
    expect(rootModel.callCount).toBe(3);
    expect(hasAuthorText(third, 'rootAgent', 'post rewind root reply')).toBe(
      true,
    );

    const thirdTexts = requestTexts(rootModel.seenRequests[2]);
    expect(thirdTexts).toEqual(
      expect.arrayContaining([
        'turn one',
        'initial root reply',
        'turn after rewind',
      ]),
    );
    expect(thirdTexts).not.toContain('transfer now');
    expect(thirdTexts).not.toContain('sub reply');
  });

  it('prevents resuming a rewound invocation by invocationId or functionResponse', async () => {
    const subModel = new ScriptedLlm([
      fcPart('fc-lro', 'longRunningTask'),
      'nope',
    ]);
    const rootAgent = new LlmAgent({
      name: 'rootAgent',
      model: new ScriptedLlm(['root initial']),
      subAgents: [
        new LlmAgent({name: 'subAgent', model: subModel, tools: [lroTool()]}),
      ],
    });
    await using runner = createResumableRunner(rootAgent);
    const session = await createTestSession(runner);
    await runTurn(runner, SESS, {newMessage: textMsg('hello')});

    await appendEvents(runner, session, [
      {
        invocationId: 'inv-paused-sub',
        author: 'user',
        content: textMsg('start paused'),
      },
      {
        invocationId: 'inv-paused-sub',
        author: 'subAgent',
        content: {
          role: 'model',
          parts: [fcPart('fc-rewound-lro', 'longRunningTask')],
        },
        longRunningToolIds: ['fc-rewound-lro'],
      },
    ]);
    await rewindTo(runner, 'inv-paused-sub');

    const latest = await requireSess(runner);
    expect(
      determineAgentForResumption(
        latest,
        rootAgent,
        createResumabilityConfig({isResumable: true}),
      ),
    ).toBe(rootAgent);

    await expect(
      runTurn(runner, SESS, {invocationId: 'inv-paused-sub'}),
    ).rejects.toThrow(
      new InvocationNotFoundError('Invocation ID not found: inv-paused-sub'),
    );
    await expect(
      runTurn(runner, SESS, {
        newMessage: frMsg('fc-rewound-lro', 'longRunningTask', {
          status: 'done',
        }),
      }),
    ).rejects.toThrow(
      'Function call not found for function response IDs: fc-rewound-lro.',
    );
    expect(subModel.callCount).toBe(0);
  });

  it('ignores rewound branch history when restoreBranchFromHistory runs on the next turn', async () => {
    const trackedSub = new BranchRecordingLlmAgent({
      name: 'trackedSub',
      model: new ScriptedLlm(['after rewind']),
    });
    await using runner = new InMemoryRunner({
      agent: new LlmAgent({
        name: 'trackedRoot',
        model: new ScriptedLlm(['root']),
        subAgents: [trackedSub],
      }),
      appName: APP,
    });
    await seedAndRewind(
      runner,
      [
        {
          invocationId: 'inv-branch-1',
          author: 'trackedSub',
          branch: 'trackedRoot.branchOne',
          content: modelText('first branch'),
        },
        {
          invocationId: 'inv-branch-2',
          author: 'trackedSub',
          branch: 'trackedRoot.branchTwo',
          content: modelText('rewound branch'),
        },
      ],
      'inv-branch-2',
    );
    await runTurn(runner, SESS, {newMessage: textMsg('continue')});
    expect(trackedSub.recordedBranches).toEqual(['trackedRoot.branchOne']);
  });

  it('rejects rewinding to an already-rewound invocation ID or a rewind marker invocation ID', async () => {
    await using runner = new InMemoryRunner({agent: testAgent(), appName: APP});
    await seedAndRewind(
      runner,
      [
        {invocationId: 'inv-1', actions: {stateDelta: {k: 'v1'}}},
        {invocationId: 'inv-2', actions: {stateDelta: {k: 'v2'}}},
        {invocationId: 'inv-3', actions: {stateDelta: {k: 'v3'}}},
      ],
      'inv-2',
    );

    const afterRewind = await getSess(runner);
    const markerId = afterRewind?.events.at(-1)?.invocationId ?? '';
    const eventCount = afterRewind?.events.length ?? 0;

    for (const invalidTarget of ['inv-3', 'inv-2', markerId]) {
      await expect(rewindTo(runner, invalidTarget)).rejects.toThrow(
        InvocationNotFoundError,
      );
    }
    const reloaded = await getSess(runner);
    expect(reloaded?.state['k']).toBe('v1');
    expect(reloaded?.events).toHaveLength(eventCount);
  });

  it('rejects resuming a rewound invocation with newMessage on a resumable app without stranding the message', async () => {
    const model = new ScriptedLlm(['turn one', 'turn one again', 'turn two']);
    await using runner = createResumableRunner(
      new LlmAgent({name: 'rootAgent', model}),
    );

    const allId = 'sessionAllRewound';
    await createTestSession(runner, allId);
    const turn1Id =
      (await runTurn(runner, allId, {newMessage: textMsg('first')}))[0]
        ?.invocationId ?? '';
    await rewindTo(runner, turn1Id, allId);
    const allCount = (await getSess(runner, allId))?.events.length ?? 0;

    await expect(
      runTurn(runner, allId, {
        invocationId: turn1Id,
        newMessage: textMsg('stranded'),
      }),
    ).rejects.toThrow(`Session ${allId} has no events to resume.`);
    expect((await getSess(runner, allId))?.events).toHaveLength(allCount);

    const partialId = 'sessionPartialRewound';
    await createTestSession(runner, partialId);
    await runTurn(runner, partialId, {newMessage: textMsg('keep me')});
    const turn2Id =
      (await runTurn(runner, partialId, {newMessage: textMsg('rewind me')}))[0]
        ?.invocationId ?? '';
    await rewindTo(runner, turn2Id, partialId);
    const afterPartial = await getSess(runner, partialId);
    const markerId = afterPartial?.events.at(-1)?.invocationId ?? '';
    const partialCount = afterPartial?.events.length ?? 0;

    for (const targetId of [turn2Id, markerId]) {
      await expect(
        runTurn(runner, partialId, {
          invocationId: targetId,
          newMessage: textMsg('no append'),
        }),
      ).rejects.toThrow(InvocationNotFoundError);
    }
    expect((await getSess(runner, partialId))?.events).toHaveLength(
      partialCount,
    );
    expect(model.callCount).toBe(3);
  });

  it('appends newMessage when reusing a rewound invocationId on a non-resumable runner', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const model = new ScriptedLlm(['first reply', 'reused id reply']);
    await using runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'rootAgent', model}),
      appName: APP,
    });
    await createTestSession(runner);

    await runTurn(runner, SESS, {
      invocationId: 'inv-reusable',
      newMessage: textMsg('first prompt'),
    });
    await rewindTo(runner, 'inv-reusable');
    await runTurn(runner, SESS, {
      invocationId: 'inv-reusable',
      newMessage: textMsg('second prompt'),
    });

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining('already has a user message'),
    );
    expect(requestTexts(model.seenRequests[1])).toEqual(['second prompt']);
  });

  it('ignores rewound events in plain-text resume detection and function-response branch stamping', async () => {
    await using plainRunner = createResumableRunner(
      new LlmAgent({name: 'rootAgent', model: new ScriptedLlm(['resumed'])}),
    );
    const plainSid = 'sessionPlainTextRewind';
    await seedAndRewind(
      plainRunner,
      [
        {invocationId: 'inv-1', author: 'user', content: textMsg('initial')},
        {
          invocationId: 'inv-1',
          author: 'rootAgent',
          content: modelText('wait'),
        },
        {invocationId: 'inv-2', author: 'user', content: textMsg('later')},
        {
          invocationId: 'inv-1',
          author: 'rootAgent',
          content: {
            role: 'model',
            parts: [
              fcPart('fc-rewound-input', REQUEST_INPUT_FUNCTION_CALL_NAME),
            ],
          },
        },
      ],
      'inv-2',
      plainSid,
    );

    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    await runTurn(plainRunner, plainSid, {
      invocationId: 'inv-1',
      newMessage: textMsg('plain reply'),
    });
    expect(warnSpy).toHaveBeenCalledWith(
      'Invocation inv-1 already has a user message; skipping duplicate user message append.',
    );
    expect(
      (await requireSess(plainRunner, plainSid)).events.filter((e) =>
        e.content?.parts?.some((p) => p.text === 'plain reply'),
      ),
    ).toHaveLength(0);

    await using branchRunner = createResumableRunner(
      new LlmAgent({
        name: 'rootAgent',
        model: new ScriptedLlm([]),
        subAgents: [
          new LlmAgent({
            name: 'subAgent',
            model: new ScriptedLlm(['branch reply']),
            tools: [lroTool()],
          }),
        ],
      }),
    );
    const branchSid = 'sessionBranchRewind';
    await seedAndRewind(
      branchRunner,
      [
        {invocationId: 'inv-1', author: 'user', content: textMsg('start')},
        {
          invocationId: 'inv-1',
          author: 'subAgent',
          branch: 'rootAgent.branchA',
          content: {
            role: 'model',
            parts: [fcPart('fc-branch', 'longRunningTask')],
          },
          longRunningToolIds: ['fc-branch'],
        },
        {invocationId: 'inv-2', author: 'user', content: textMsg('later')},
        {
          invocationId: 'inv-1',
          author: 'subAgent',
          branch: 'rootAgent.branchB',
          content: {
            role: 'model',
            parts: [fcPart('fc-branch', 'longRunningTask')],
          },
        },
      ],
      'inv-2',
      branchSid,
    );

    await runTurn(branchRunner, branchSid, {
      newMessage: frMsg('fc-branch', 'longRunningTask', {ok: true}),
    });
    const responseEvent = (await getSess(branchRunner, branchSid))?.events.find(
      (e) =>
        e.author === 'user' &&
        e.content?.parts?.some((p) => p.functionResponse?.id === 'fc-branch'),
    );
    expect(responseEvent?.branch).toBe('rootAgent.branchA');
  });

  it('excludes rewound invocations from post-invocation sliding-window compaction', async () => {
    const summarizer = new RecordingEventsSummarizer();
    const model = new ScriptedLlm(['Noted', 'Hi', 'Done', 'After summary']);
    await using runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'rootAgent', model}),
      appName: APP,
      eventsCompactionConfig: createEventsCompactionConfig({
        compactionInterval: 2,
        overlapSize: 0,
        summarizer,
      }),
    });
    const sid = 'sessionCompactionRewind';
    await createTestSession(runner, sid);

    const turn1Id =
      (
        await runTurn(runner, sid, {newMessage: textMsg('Secret token: 9999')})
      )[0]?.invocationId ?? '';
    expect(summarizer.batches).toHaveLength(0);

    await rewindTo(runner, turn1Id, sid);
    await runTurn(runner, sid, {newMessage: textMsg('Hello')});
    await runTurn(runner, sid, {newMessage: textMsg('Next')});

    expect(summarizer.batches).toHaveLength(1);
    const batch = summarizer.batches[0] ?? [];
    expect(batch.some((e) => e.invocationId === turn1Id)).toBe(false);
    expect(batch.some((e) => Boolean(e.actions.rewindBeforeInvocationId))).toBe(
      false,
    );
    expect(
      batch.flatMap((e) => e.content?.parts ?? []).map((p) => p.text),
    ).not.toContain('Secret token: 9999');

    await runTurn(runner, sid, {newMessage: textMsg('Recap')});
    expect(requestTexts(model.seenRequests[2]).join('\n')).not.toContain(
      'Secret token: 9999',
    );
    const fourthTexts = requestTexts(model.seenRequests[3]).join('\n');
    expect(fourthTexts).not.toContain('Secret token: 9999');
    expect(fourthTexts).toContain('Summary: Hello | Hi | Next | Done');
  });

  it('rolls back from the earliest occurrence when an invocationId is reused after an earlier rewind', async () => {
    const model = new ScriptedLlm(['after second rewind']);
    await using runner = new InMemoryRunner({
      agent: new LlmAgent({name: 'rootAgent', model}),
      appName: APP,
    });
    const sid = 'sessionReusedIdRewind';
    const session = await createTestSession(runner, sid);

    await appendEvents(runner, session, [
      {
        invocationId: 'inv-1',
        author: 'user',
        content: textMsg('inv1 message'),
        actions: {stateDelta: {k: 'v1', kept: 'initial'}},
      },
      {
        invocationId: 'inv-2',
        author: 'user',
        content: textMsg('inv2 first'),
        actions: {stateDelta: {k: 'v2-first'}},
      },
    ]);
    await rewindTo(runner, 'inv-2', sid);
    await appendEvents(runner, session, [
      {
        invocationId: 'inv-3',
        author: 'user',
        content: textMsg('inv3 message'),
        actions: {stateDelta: {k: 'v3', fromInv3: 'present'}},
      },
      {
        invocationId: 'inv-2',
        author: 'user',
        content: textMsg('inv2 reused'),
        actions: {stateDelta: {k: 'v2-reused', fromReused: 'yes'}},
      },
    ]);
    await rewindTo(runner, 'inv-2', sid);

    expect((await getSess(runner, sid))?.state).toEqual({
      k: 'v1',
      kept: 'initial',
      fromInv3: null,
      fromReused: null,
    });

    await runTurn(runner, sid, {newMessage: textMsg('check prompt')});
    const promptTexts = requestTexts(model.seenRequests[0]).join('\n');
    expect(promptTexts).toContain('inv1 message');
    expect(promptTexts).toContain('check prompt');
    for (const removed of ['inv3 message', 'inv2 first', 'inv2 reused']) {
      expect(promptTexts).not.toContain(removed);
    }
  });

  it('keeps a paused invocation paused on empty resume and resumes cleanly after rewinding an interleaved completion', async () => {
    const model = new ScriptedLlm([
      {functionCall: {name: 'longRunningTask', args: {}}},
      'Side answer',
      'Completed wrong',
      'Completed fixed',
    ]);
    await using runner = createResumableRunner(
      new LlmAgent({name: 'rootAgent', model, tools: [lroTool()]}),
    );
    const sid = 'sessionPausedRewindResume';
    await createTestSession(runner, sid);

    const turn1 = await runTurn(runner, sid, {
      newMessage: textMsg('Start task'),
    });
    const inv1Id = turn1[0]?.invocationId ?? '';
    const lroCallId = firstCallId(turn1) ?? '';
    expect(hasAuthorEnd(turn1, 'rootAgent')).toBe(false);

    const inv2Id =
      (await runTurn(runner, sid, {newMessage: textMsg('Side question')}))[0]
        ?.invocationId ?? '';
    const turn3 = await runTurn(runner, sid, {
      newMessage: frMsg(lroCallId, 'longRunningTask', {result: 'wrong'}),
    });
    expect(hasAuthorEnd(turn3, 'rootAgent')).toBe(true);

    await rewindTo(runner, inv2Id, sid);
    expect(await runTurn(runner, sid, {invocationId: inv1Id})).toEqual([]);
    expect(model.callCount).toBe(3);

    const turn5 = await runTurn(runner, sid, {
      newMessage: frMsg(lroCallId, 'longRunningTask', {result: 'fixed'}),
    });
    expect(turn5.every((e) => e.invocationId === inv1Id)).toBe(true);
    expect(hasAuthorText(turn5, 'rootAgent', 'Completed fixed')).toBe(true);
    expect(hasAuthorEnd(turn5, 'rootAgent')).toBe(true);

    const serialized = JSON.stringify(model.seenRequests[3]?.contents ?? []);
    expect(serialized).toContain('fixed');
    for (const removed of ['Side question', 'Side answer', 'Completed wrong']) {
      expect(serialized).not.toContain(removed);
    }
  });

  it('keeps the unanswered branch of a paused ParallelAgent paused after rewinding an earlier completion', async () => {
    const model1 = new ScriptedLlm([
      {functionCall: {name: 'taskOne', args: {}}},
      'side one',
      'agent1 done',
    ]);
    const model2 = new ScriptedLlm([
      {functionCall: {name: 'taskTwo', args: {}}},
      'side two',
      'agent2 wrong',
      'agent2 done',
    ]);
    await using runner = createResumableRunner(
      new ParallelAgent({
        name: 'rootAgent',
        subAgents: [
          new LlmAgent({
            name: 'agent1',
            model: model1,
            tools: [lroTool('taskOne')],
          }),
          new LlmAgent({
            name: 'agent2',
            model: model2,
            tools: [lroTool('taskTwo')],
          }),
        ],
      }),
    );
    const sid = 'sessionParallelRewindPause';
    await createTestSession(runner, sid);

    const turn1 = await runTurn(runner, sid, {
      newMessage: textMsg('Start parallel'),
    });
    const inv1Id = turn1[0]?.invocationId ?? '';
    const fc1Id = firstCallId(turn1, 'agent1');
    const fc2Id = firstCallId(turn1, 'agent2');

    const inv2Id =
      (await runTurn(runner, sid, {newMessage: textMsg('Side question')}))[0]
        ?.invocationId ?? '';
    const turn3 = await runTurn(runner, sid, {
      invocationId: inv1Id,
      newMessage: frMsg(fc2Id, 'taskTwo', {result: 'wrong'}),
    });
    expect(hasAuthorText(turn3, 'agent2', 'agent2 wrong')).toBe(true);

    await rewindTo(runner, inv2Id, sid);

    const turn4 = await runTurn(runner, sid, {
      invocationId: inv1Id,
      newMessage: frMsg(fc1Id, 'taskOne', {result: 'ok1'}),
    });
    expect(hasAuthorText(turn4, 'agent1', 'agent1 done')).toBe(true);
    expect(hasAuthorEnd(turn4, 'agent1')).toBe(true);
    expect(turn4.filter((e) => e.branch === 'rootAgent.agent2')).toHaveLength(
      0,
    );
    expect(turn4.filter((e) => e.author === 'rootAgent')).toHaveLength(0);

    const turn5 = await runTurn(runner, sid, {
      invocationId: inv1Id,
      newMessage: frMsg(fc2Id, 'taskTwo', {result: 'ok2'}),
    });
    expect(hasAuthorText(turn5, 'agent2', 'agent2 done')).toBe(true);
    expect(hasAuthorEnd(turn5, 'rootAgent')).toBe(true);
    const model2LastSerialized = JSON.stringify(
      model2.seenRequests[3]?.contents ?? [],
    );
    expect(model2LastSerialized).toContain('ok2');
    expect(model2LastSerialized).not.toContain('side two');
    expect(model2LastSerialized).not.toContain('agent2 wrong');
  });
});
