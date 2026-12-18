/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AlreadyExistsError,
  BaseLlm,
  type BaseLlmConnection,
  createEvent,
  type Event,
  InMemoryRunner,
  LlmAgent,
  type LlmResponse,
  type RunDebugOptions,
  Runner,
} from '@google/adk';
import type {Part} from '@google/genai';
import {afterEach, describe, expect, it, type MockInstance, vi} from 'vitest';

class ScriptedLlm extends BaseLlm {
  calls = 0;
  constructor(private readonly replies: string[] = []) {
    super({model: 'gemini-flash-latest'});
  }
  override async *generateContentAsync(): AsyncGenerator<LlmResponse> {
    const text = this.replies[this.calls++] ?? 'ok';
    yield {content: {role: 'model', parts: [{text}]}};
  }
  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Live connection not used.');
  }
}

const makeRunner = (replies: string[] = []) => {
  const llm = new ScriptedLlm(replies);
  const agent = new LlmAgent({name: 'bot', model: llm, instruction: 'Short.'});
  return {llm, agent, runner: new InMemoryRunner({agent})};
};
const ev = (parts: Part[]): Event =>
  createEvent({author: 'bot', content: {role: 'model', parts}});
const texts = (events: Event[]) =>
  events.map((e) => e.content?.parts?.[0]?.text);
const lines = (spy: MockInstance<typeof console.log>) =>
  spy.mock.calls.map(([m]) => m);
const spyLog = () => vi.spyOn(console, 'log').mockImplementation(() => {});
const sess = (
  r: Runner,
  userId = 'debug_user_id',
  sessionId = 'debug_session_id',
) => r.sessionService.getSession({appName: r.appName, userId, sessionId});
const stubRun = (runner: Runner, replies: string[]) => {
  let i = 0;
  return vi.spyOn(runner, 'runAsync').mockImplementation(async function* () {
    yield ev([{text: replies[i++] ?? 'ok'}]);
  });
};

describe('Runner.runDebug', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([false, true])(
    'creates default session, returns events, and respects quiet=%s',
    async (quiet) => {
      const {runner} = makeRunner();
      const log = spyLog();
      stubRun(runner, ['hi!']);
      const events = await runner.runDebug(
        'hello',
        quiet ? {quiet} : undefined,
      );
      expect(texts(events)).toEqual(['hi!']);
      expect(await sess(runner)).toBeDefined();
      const expected = quiet
        ? []
        : [
            'Created new session: debug_session_id',
            'User > hello',
            'bot > hi!',
          ];
      expect(lines(log)).toEqual(expected);
    },
  );

  it('runs queries sequentially and ignores caller array mutations', async () => {
    const {runner} = makeRunner();
    const seen: string[] = [];
    const prompts = ['q1', 'q2'];
    vi.spyOn(runner, 'runAsync').mockImplementation(async function* (p) {
      seen.push(p.newMessage?.parts?.[0]?.text ?? '');
      if (seen.length === 1) prompts.push('q3');
      yield ev([{text: `r${seen.length}`}]);
    });
    const events = await runner.runDebug(prompts, {quiet: true});
    expect(seen).toEqual(['q1', 'q2']);
    expect(texts(events)).toEqual(['r1', 'r2']);
  });

  it('forwards userId, sessionId, runConfig, and verbose', async () => {
    const {runner} = makeRunner();
    const log = spyLog();
    const spy = vi
      .spyOn(runner, 'runAsync')
      .mockImplementation(async function* () {
        yield ev([{functionCall: {name: 'ping', args: {}}}, {text: 'pong'}]);
      });
    const opts = {userId: 'u1', sessionId: 's1', runConfig: {maxLlmCalls: 7}};

    await runner.runDebug('q1', {...opts, verbose: true});
    expect((await sess(runner, 'u1', 's1'))?.id).toBe('s1');
    expect(spy).toHaveBeenCalledWith(expect.objectContaining(opts));
    expect(lines(log)).toContain('bot > [Calling tool: ping({})]');

    log.mockClear();
    await runner.runDebug('q2', {...opts, verbose: false});
    expect(lines(log)).not.toContain('bot > [Calling tool: ping({})]');
  });

  it('reuses session and recovers from concurrent AlreadyExistsError', async () => {
    const {runner} = makeRunner();
    const log = spyLog();
    stubRun(runner, ['r1', 'r2', 'r3']);

    await runner.runDebug('q1');
    log.mockClear();
    const createSpy = vi.spyOn(runner.sessionService, 'createSession');
    await runner.runDebug('q2');
    expect(createSpy).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('Continue session: debug_session_id');

    const existing = await sess(runner);
    const getSpy = vi
      .spyOn(runner.sessionService, 'getSession')
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(existing);
    createSpy.mockRejectedValueOnce(new AlreadyExistsError('dup'));
    log.mockClear();
    expect(await runner.runDebug('q3')).toHaveLength(1);
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith('Continue session: debug_session_id');
  });

  it('propagates missing appName and unrecoverable session errors', async () => {
    const {agent, runner} = makeRunner();
    const noApp = new Runner({agent, sessionService: runner.sessionService});
    await expect(noApp.runDebug('hi', {quiet: true})).rejects.toThrow(
      'appName must be provided',
    );

    vi.spyOn(runner.sessionService, 'getSession').mockResolvedValue(undefined);
    vi.spyOn(runner.sessionService, 'createSession')
      .mockRejectedValueOnce(new Error('backend down'))
      .mockRejectedValueOnce(new AlreadyExistsError('phantom'));
    const runQ = () => runner.runDebug('q', {quiet: true});
    await expect(runQ()).rejects.toThrow('backend down');
    await expect(runQ()).rejects.toThrow('phantom');
  });

  it('honors abortSignal before and between turns and forwards it', async () => {
    const {runner} = makeRunner();
    const ac = new AbortController();
    const seen: string[] = [];
    const spy = vi
      .spyOn(runner, 'runAsync')
      .mockImplementation(async function* (p) {
        seen.push(p.newMessage?.parts?.[0]?.text ?? '');
        yield ev([{text: 'r1'}]);
        ac.abort();
      });
    const opts = {abortSignal: ac.signal, quiet: true};

    expect(await runner.runDebug(['q1', 'q2'], opts)).toHaveLength(1);
    expect(seen).toEqual(['q1']);
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({abortSignal: ac.signal}),
    );

    spy.mockClear();
    expect(await runner.runDebug('q3', opts)).toEqual([]);
    expect(spy).not.toHaveBeenCalled();
  });

  it('propagates output and stream errors while finalizing the runAsync generator', async () => {
    const {runner} = makeRunner();
    let closed = 0;
    vi.spyOn(runner, 'runAsync').mockImplementation(async function* (p) {
      try {
        const text = p.newMessage?.parts?.[0]?.text === 'q1' ? 'boom' : 'ok';
        yield ev([{text}]);
        if (text === 'ok') throw new Error('stream failed');
      } finally {
        closed++;
      }
    });
    vi.spyOn(console, 'log').mockImplementation((msg) => {
      if (msg === 'bot > boom') throw new Error('stdout failed');
    });

    await expect(runner.runDebug('q1')).rejects.toThrow('stdout failed');
    const q2 = runner.runDebug('q2', {quiet: true});
    await expect(q2).rejects.toThrow('stream failed');
    expect(closed).toBe(2);
  });

  it('executes multi-turn prompts end to end with InMemoryRunner and LlmAgent', async () => {
    const {llm, agent} = makeRunner(['Hello!', 'Two turns.']);
    await using runner = new InMemoryRunner({agent, appName: 'debugApp'});
    const log = spyLog();
    const opts: RunDebugOptions = {
      userId: 'e2e-user',
      sessionId: 'e2e-session',
    };

    const events = await runner.runDebug(['Hi', 'Count?'], opts);
    expect(llm.calls).toBe(2);
    expect(events).toHaveLength(2);
    const s = await sess(runner, opts.userId, opts.sessionId);
    expect(s?.events).toHaveLength(4);
    expect(lines(log)).toEqual([
      'Created new session: e2e-session',
      'User > Hi',
      'bot > Hello!',
      'User > Count?',
      'bot > Two turns.',
    ]);
  });
});
