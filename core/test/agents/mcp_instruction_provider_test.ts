/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Context,
  GlobalInstructionPlugin,
  InMemorySessionService,
  InvocationContext,
  LlmAgent,
  McpInstructionProvider,
  PluginManager,
  ReadonlyContext,
  createSession,
  isInstructionProviderObject,
  isMcpInstructionProvider,
  type LlmRequest,
  type McpPromptArgumentsProvider,
} from '@google/adk';
import type {
  GetPromptResult,
  PromptMessage,
} from '@modelcontextprotocol/sdk/types.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {INSTRUCTIONS_LLM_REQUEST_PROCESSOR} from '../../src/agents/processors/instructions_llm_request_processor.js';
import * as commonExports from '../../src/common.js';
import * as webExports from '../../src/index_web.js';

const ClientMock = vi.hoisted(() => vi.fn());
vi.mock('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: ClientMock,
}));
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: vi.fn(),
}));

const msg = (text: string): PromptMessage => ({
  role: 'user',
  content: {type: 'text', text},
});
const makeProvider = (
  promptName: string,
  args?: Record<string, string> | McpPromptArgumentsProvider,
  timeout?: number,
) =>
  new McpInstructionProvider({
    connectionParams: {
      type: 'StdioConnectionParams',
      serverParams: {command: 'npx', args: ['mcp']},
      timeout,
    },
    promptName,
    arguments: args,
  });

function mockClient(
  getPrompt: () => Promise<Partial<GetPromptResult>> = async () => ({
    messages: [],
  }),
  connect: () => Promise<void> = async () => {},
  close: () => Promise<void> = async () => {},
) {
  const client = {
    connect: vi.fn(connect),
    close: vi.fn(close),
    getPrompt:
      vi.fn<(...a: unknown[]) => Promise<Partial<GetPromptResult>>>(getPrompt),
    listPrompts: vi.fn().mockResolvedValue({prompts: []}),
  };
  ClientMock.mockImplementationOnce(function () {
    return client;
  });
  return client;
}
const mockText = (t: string) => mockClient(async () => ({messages: [msg(t)]}));
const makeCtx = (
  state: Record<string, unknown> = {},
  abortSignal?: AbortSignal,
  agent = new LlmAgent({name: 'a'}),
) =>
  new ReadonlyContext(
    new InvocationContext({
      invocationId: 'i1',
      agent,
      session: createSession({id: 's1', appName: 'app', userId: 'u1', state}),
      sessionService: new InMemorySessionService(),
      pluginManager: new PluginManager(),
      abortSignal,
    }),
  );

describe('McpInstructionProvider', () => {
  afterEach(() => {
    ClientMock.mockReset();
    vi.clearAllMocks();
  });

  it('identifies McpInstructionProvider and excludes it from browser entry points', () => {
    const p = makeProvider('sys');
    const custom = {getInstruction: () => 'x'};
    expect(isMcpInstructionProvider(p)).toBe(true);
    expect(isInstructionProviderObject(p)).toBe(true);
    expect(isInstructionProviderObject(custom)).toBe(true);
    expect(isMcpInstructionProvider(custom)).toBe(false);
    expect(isMcpInstructionProvider(null)).toBe(false);
    expect(isInstructionProviderObject({getInstruction: 'x'})).toBe(false);
    expect('isInstructionProviderObject' in commonExports).toBe(true);
    expect('isInstructionProviderObject' in webExports).toBe(true);
    expect('McpInstructionProvider' in commonExports).toBe(false);
    expect('McpInstructionProvider' in webExports).toBe(false);
  });

  it('rejects a blank promptName on construction', () => {
    expect(() => makeProvider('   ')).toThrow('non-empty promptName');
  });

  it('concatenates text messages, forwards stdio timeout, and never calls listPrompts or leaks state', async () => {
    const img: PromptMessage = {
      role: 'user',
      content: {type: 'image', data: 'b64', mimeType: 'image/png'},
    };
    const client = mockClient(async () => ({
      messages: [msg('p1 '), img, msg('p2')],
    }));
    const ctx = makeCtx({'user:email': 'u@example.com', oauthToken: 'secret'});
    expect(await makeProvider('greet', undefined, 12).getInstruction(ctx)).toBe(
      'p1 p2',
    );
    expect(client.listPrompts).not.toHaveBeenCalled();
    expect(client.getPrompt).toHaveBeenCalledWith(
      {name: 'greet'},
      {timeout: 12000},
    );
    expect(client.getPrompt.mock.calls[0][0]).not.toHaveProperty('arguments');
    expect(client.close).toHaveBeenCalledOnce();
  });

  it('sends defensive static arguments and explicit async or omitted callback arguments', async () => {
    const ctx = makeCtx({locale: 'en-US', secretKey: 'must-not-leak'});
    const args: Record<string, string> = {locale: 'en-US'};
    const p1 = makeProvider('s', args);
    args['locale'] = 'fr-FR';
    const c1 = mockText('s');
    const callArg = (c: ReturnType<typeof mockClient>) =>
      c.getPrompt.mock.calls[0][0];
    expect(await p1.getInstruction(ctx)).toBe('s');
    expect(callArg(c1)).toEqual({name: 's', arguments: {locale: 'en-US'}});

    const c2 = mockText('a');
    const byLoc = async (c: ReadonlyContext) => ({
      locale: String(c.state.get('locale')),
    });
    expect(await makeProvider('a', byLoc).getInstruction(ctx)).toBe('a');
    expect(callArg(c2)).toEqual({name: 'a', arguments: {locale: 'en-US'}});

    const c3 = mockText('o');
    expect(await makeProvider('o', () => undefined).getInstruction(ctx)).toBe(
      'o',
    );
    expect(callArg(c3)).not.toHaveProperty('arguments');
  });

  it('throws on empty messages or getPrompt failure while closing the session', async () => {
    const ctx = makeCtx();
    const emptyClient = mockClient();
    await expect(makeProvider('empty').getInstruction(ctx)).rejects.toThrow(
      "Failed to load MCP prompt 'empty'.",
    );
    expect(emptyClient.close).toHaveBeenCalledOnce();

    const failClient = mockClient(() => Promise.reject(new Error('fail')));
    await expect(makeProvider('fail').getInstruction(ctx)).rejects.toThrow(
      'fail',
    );
    expect(failClient.close).toHaveBeenCalledOnce();
  });

  it('handles AbortSignal lifecycle and closes active sessions on close()', async () => {
    const provider = makeProvider('signalPrompt');
    const run = (s?: AbortSignal) => provider.getInstruction(makeCtx({}, s));
    const pre = new AbortController();
    pre.abort(new Error('already aborted'));
    await expect(run(pre.signal)).rejects.toThrow('already aborted');
    expect(ClientMock).not.toHaveBeenCalled();

    const mid = new AbortController();
    const mc = mockClient(undefined, async () =>
      mid.abort(new Error('aborted on connect')),
    );
    await expect(run(mid.signal)).rejects.toThrow('aborted on connect');
    expect(mc.getPrompt).not.toHaveBeenCalled();
    expect(mc.close).toHaveBeenCalledOnce();

    let release = () => {};
    const pending = new Promise<Partial<GetPromptResult>>(
      (r) => (release = () => r({messages: []})),
    );
    const active = new AbortController();
    const c1 = mockClient(
      () => pending,
      undefined,
      () => Promise.reject(new Error('close error')),
    );
    const p1 = run(active.signal);
    await vi.waitFor(() => expect(c1.getPrompt).toHaveBeenCalledOnce());
    expect(c1.getPrompt.mock.calls[0][1]).toEqual({signal: active.signal});
    await expect(provider.close()).resolves.toBeUndefined();
    expect(c1.close).toHaveBeenCalledOnce();
    release();
    await expect(p1).rejects.toThrow('Failed to load MCP prompt');
  });

  it('integrates with INSTRUCTIONS_LLM_REQUEST_PROCESSOR and GlobalInstructionPlugin without interpolating braces', async () => {
    const line = (s: string) => `${s} {secret} and {missing_var}`;
    ['Root', 'Agent', 'Plugin'].forEach((s) => mockText(line(s)));
    const contexts: ReadonlyContext[] = [];
    const rec = (c: ReadonlyContext) => {
      contexts.push(c);
      return undefined;
    };
    const agent = new LlmAgent({
      name: 'mcpAgent',
      model: 'gemini-flash-latest',
      instruction: makeProvider('agentPrompt', rec),
      globalInstruction: makeProvider('globalPrompt', rec),
    });
    const ctx = makeCtx({secret: 'value'}, undefined, agent);
    const req: LlmRequest = {
      contents: [],
      toolsDict: {},
      liveConnectConfig: {},
    };
    const proc = INSTRUCTIONS_LLM_REQUEST_PROCESSOR;
    for await (const _ of proc.runAsync(ctx.invocationContext, req)) continue;
    expect(req.config?.systemInstruction).toBe(
      `${line('Root')}\n\n${line('Agent')}`,
    );
    const cbCtx = new Context({invocationContext: ctx.invocationContext});
    await new GlobalInstructionPlugin(
      makeProvider('pluginPrompt', rec),
    ).beforeModelCallback({callbackContext: cbCtx, llmRequest: req});
    expect(req.config?.systemInstruction).toBe(
      `${line('Plugin')}\n\n${line('Root')}\n\n${line('Agent')}`,
    );
    expect(contexts).toHaveLength(3);
    contexts.forEach((c) => expect(c).toBeInstanceOf(ReadonlyContext));
    contexts.forEach((c) => expect(c).not.toBeInstanceOf(Context));
  });
});
