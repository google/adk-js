/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createRunConfig,
  InvocationContext,
  LlmAgent,
  PluginManager,
  ReadonlyContext,
  type RunConfig,
  Session,
  StreamingMode,
} from '@google/adk';
import {Content} from '@google/genai';
import {describe, expect, it} from 'vitest';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    appName: 'test-app',
    userId: 'user-1',
    state: {},
    events: [],
    lastUpdateTime: Date.now(),
    ...overrides,
  } as Session;
}

function makeInvocationContext(
  overrides: Partial<{
    invocationId: string;
    userContent: Content;
    session: Session;
    agentName: string;
    a2aMetadata: Record<string, unknown>;
    runConfig: RunConfig;
  }> = {},
): InvocationContext {
  const agent = new LlmAgent({name: overrides.agentName ?? 'test-agent'});
  const session = overrides.session ?? makeSession();

  return new InvocationContext({
    invocationId: overrides.invocationId ?? 'inv-123',
    agent,
    session,
    userContent: overrides.userContent,
    a2aMetadata: overrides.a2aMetadata,
    runConfig: overrides.runConfig,
    pluginManager: new PluginManager(),
  });
}

describe('ReadonlyContext', () => {
  it('should construct without errors given a minimal InvocationContext', () => {
    const ic = makeInvocationContext();
    const ctx = new ReadonlyContext(ic);
    expect(ctx).toBeInstanceOf(ReadonlyContext);
  });

  it('invocationId delegates to the underlying InvocationContext', () => {
    const ic = makeInvocationContext({invocationId: 'my-inv-id'});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.invocationId).toBe('my-inv-id');
  });

  it('userId delegates to the underlying session userId', () => {
    const session = makeSession({userId: 'alice'});
    const ic = makeInvocationContext({session});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.userId).toBe('alice');
  });

  it('sessionId delegates to the underlying session id', () => {
    const session = makeSession({id: 'sess-42'});
    const ic = makeInvocationContext({session});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.sessionId).toBe('sess-42');
  });

  it('agentName delegates to the underlying agent name', () => {
    const ic = makeInvocationContext({agentName: 'my-agent'});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.agentName).toBe('my-agent');
  });

  it('userContent delegates to the underlying InvocationContext userContent', () => {
    const content: Content = {
      role: 'user',
      parts: [{text: 'hello'}],
    };
    const ic = makeInvocationContext({userContent: content});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.userContent).toEqual(content);
  });

  it('userContent is undefined when not set on InvocationContext', () => {
    const ic = makeInvocationContext();
    const ctx = new ReadonlyContext(ic);
    expect(ctx.userContent).toBeUndefined();
  });

  it('a2aMetadata delegates to the underlying InvocationContext', () => {
    const a2aMetadata = {requestId: 'req-7'};
    const ic = makeInvocationContext({a2aMetadata});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.a2aMetadata).toEqual(a2aMetadata);
  });

  it('a2aMetadata is undefined when not set on InvocationContext', () => {
    const ic = makeInvocationContext();
    const ctx = new ReadonlyContext(ic);
    expect(ctx.a2aMetadata).toBeUndefined();
  });

  it('state returns a State wrapping the session state values', () => {
    const session = makeSession({state: {foo: 'bar', count: 42}});
    const ic = makeInvocationContext({session});
    const ctx = new ReadonlyContext(ic);
    const state = ctx.state;
    expect(state.get('foo')).toBe('bar');
    expect(state.get('count')).toBe(42);
  });

  it('state returns a new State instance on each access', () => {
    const session = makeSession({state: {x: 1}});
    const ic = makeInvocationContext({session});
    const ctx = new ReadonlyContext(ic);
    const state1 = ctx.state;
    const state2 = ctx.state;
    // Each call returns a new wrapper around the same underlying data
    expect(state1).not.toBe(state2);
    expect(state1.get('x')).toBe(state2.get('x'));
  });

  it('session delegates to the underlying InvocationContext session', () => {
    const session = makeSession({id: 'sess-obj', appName: 'app-obj'});
    const ic = makeInvocationContext({session});
    const ctx = new ReadonlyContext(ic);
    expect(ctx.session).toBe(session);
    expect(ctx.session.id).toBe('sess-obj');
    expect(ctx.session.appName).toBe('app-obj');
  });

  it('runConfig delegates to the underlying InvocationContext runConfig', () => {
    const runConfig = createRunConfig({
      streamingMode: StreamingMode.SSE,
      maxLlmCalls: 12,
    });
    const ic = makeInvocationContext({runConfig});
    const ctx = new ReadonlyContext(ic);

    expect(ctx.runConfig).toBe(runConfig);
    expect(ctx.runConfig?.streamingMode).toBe(StreamingMode.SSE);
    expect(ctx.runConfig?.maxLlmCalls).toBe(12);
  });

  it('runConfig is undefined when not set on InvocationContext', () => {
    const ic = makeInvocationContext();
    const ctx = new ReadonlyContext(ic);

    expect(ctx.runConfig).toBeUndefined();
  });
});
