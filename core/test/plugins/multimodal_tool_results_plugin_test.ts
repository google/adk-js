/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  Context,
  FunctionTool,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  MultimodalToolResultsPlugin,
  type MultimodalToolResultsRetention,
  PluginManager,
  createSession,
  trimTempState,
} from '@google/adk';
import type {Content, Part} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {markTransientUserContents} from '../../src/models/llm_request.js';
import {
  PARTS_RETURNED_BY_TOOLS_ID as PARTS_KEY,
  SESSION_PARTS_RETURNED_BY_TOOLS_ID as SESSION_KEY,
} from '../../src/plugins/multimodal_tool_results_plugin.js';

const sampleTool = new FunctionTool({
  name: 'sampleTool',
  description: 'Returns sample data.',
  execute: () => ({ok: true}),
});
const filePart: Part = {
  fileData: {fileUri: 'gs://b/doc1.pdf', mimeType: 'application/pdf'},
};
const inlinePart: Part = {
  inlineData: {data: 'ZmFrZQ==', mimeType: 'image/png'},
};
const createCtx = (state: Record<string, unknown> = {}, invocationId = 'i1') =>
  new Context({
    invocationContext: new InvocationContext({
      invocationId,
      session: createSession({id: 's1', appName: 'app', userId: 'u1', state}),
      pluginManager: new PluginManager(),
    }),
  });
const runAfterTool = (
  plugin: MultimodalToolResultsPlugin,
  ctx: Context,
  result: Record<string, unknown> | Part | readonly Part[],
) =>
  plugin.afterToolCallback({
    tool: sampleTool,
    toolArgs: {},
    toolContext: ctx,
    result,
  });

async function runBeforeModel(
  plugin: MultimodalToolResultsPlugin,
  callbackContext: Context,
  contents: Content[] = [{role: 'user', parts: []}],
  transient?: Content[],
): Promise<Content[]> {
  const req: LlmRequest = {contents, toolsDict: {}, liveConnectConfig: {}};
  if (transient) markTransientUserContents(req, transient);
  await plugin.beforeModelCallback({callbackContext, llmRequest: req});
  return contents;
}

const firstParts = async (
  plugin: MultimodalToolResultsPlugin,
  ctx: Context,
  contents?: Content[],
) => (await runBeforeModel(plugin, ctx, contents))[0]?.parts;

class ScriptedLlm extends BaseLlm {
  readonly captured: Content[][] = [];
  private index = 0;
  constructor(private readonly responses: LlmResponse[]) {
    super({model: 'gemini-flash-latest'});
  }
  override async *generateContentAsync(req: LlmRequest) {
    this.captured.push(structuredClone(req.contents));
    yield this.responses[this.index++] ?? {
      content: {role: 'model', parts: [{text: 'done'}]},
    };
  }
  override async connect(): Promise<BaseLlmConnection> {
    throw new Error('Not used');
  }
}

describe('MultimodalToolResultsPlugin', () => {
  it('uses the default name and accepts a custom name', () => {
    expect(new MultimodalToolResultsPlugin().name).toBe(
      'multimodal_tool_results_plugin',
    );
    expect(new MultimodalToolResultsPlugin({name: 'custom'}).name).toBe(
      'custom',
    );
  });

  it('throws RangeError for unsupported retention values', () => {
    // Intentional cast to verify runtime option validation for untyped JS callers.
    const invalidRetention =
      'Session' as unknown as MultimodalToolResultsRetention;
    expect(
      () => new MultimodalToolResultsPlugin({retention: invalidRetention}),
    ).toThrow(
      new RangeError(
        `MultimodalToolResultsPluginOptions.retention must be 'next_model_call' or 'session', got "Session".`,
      ),
    );
  });

  it.each([
    {label: 'a direct Part array', wrap: (p: Part) => [p]},
    {label: 'a single Part', wrap: (p: Part) => p},
    {label: 'a results wrapper', wrap: (p: Part) => ({results: [p]})},
  ])(
    'saves cloned parts for $label, attaches once, and clears temp state',
    async ({wrap}) => {
      const plugin = new MultimodalToolResultsPlugin();
      const ctx = createCtx();
      const part: Part = {text: 'part1'};
      expect(await runAfterTool(plugin, ctx, wrap(part))).toBeUndefined();
      part.text = 'mutated';
      expect(ctx.state.get(PARTS_KEY)).toEqual([{text: 'part1'}]);
      expect(await firstParts(plugin, ctx)).toEqual([{text: 'part1'}]);
      expect(ctx.state.get(PARTS_KEY)).toEqual([]);
      expect(await firstParts(plugin, ctx)).toEqual([]);
    },
  );

  it('ignores non-part tool results and returns undefined', async () => {
    const plugin = new MultimodalToolResultsPlugin();
    for (const bad of [
      {some: 'data'},
      [],
      [{text: 'ok'}, {some: 'data'}],
      {results: []},
      {results: [{some: 'data'}]},
      {results: [{text: 'a'}], count: 1},
    ]) {
      const ctx = createCtx();
      expect(await runAfterTool(plugin, ctx, bad)).toBeUndefined();
      expect(ctx.state.has(PARTS_KEY)).toBe(false);
    }
  });

  it('accumulates parts across calls, preserves media parts, and keeps parts on empty contents', async () => {
    const plugin = new MultimodalToolResultsPlugin();
    const ctx = createCtx();
    const expected = [inlinePart, filePart];
    await runAfterTool(plugin, ctx, [inlinePart]);
    await runAfterTool(plugin, ctx, [filePart]);
    expect(ctx.state.get(PARTS_KEY)).toEqual(expected);

    await runBeforeModel(plugin, ctx, []);
    expect(ctx.state.get(PARTS_KEY)).toEqual(expected);
    expect(await firstParts(plugin, ctx)).toEqual(expected);
  });

  it.each<MultimodalToolResultsRetention>(['next_model_call', 'session'])(
    'attaches to last non-transient content and initializes missing parts (%s)',
    async (retention) => {
      const plugin = new MultimodalToolResultsPlugin({retention});
      const out: Part[] = [{text: 'out'}];
      const ctx1 = createCtx();
      await runAfterTool(plugin, ctx1, out);
      expect(await firstParts(plugin, ctx1, [{role: 'user'}])).toEqual(out);

      const ctx2 = createCtx();
      await runAfterTool(plugin, ctx2, out);
      const base: Content = {role: 'user', parts: [{text: 'base'}]};
      const transient: Content = {role: 'user', parts: [{text: 'dyn'}]};
      const contents = await runBeforeModel(
        plugin,
        ctx2,
        [base, transient],
        [transient],
      );
      expect(contents[0]?.parts).toEqual([{text: 'base'}, ...out]);
      expect(contents[1]?.parts).toEqual([{text: 'dyn'}]);
    },
  );

  it('persists fileData and array Part results across turns and replaces on a new invocation', async () => {
    const nextFile: Part = {
      fileData: {fileUri: 'gs://b/doc2.pdf', mimeType: 'application/pdf'},
    };
    const note: Part = {text: 'caption'};
    const reply = (parts: Part[]): LlmResponse => ({
      content: {role: 'model', parts},
    });
    const fnTool = (name: string, execute: () => Part | Part[]) =>
      new FunctionTool({name, description: name, execute});
    const llm = new ScriptedLlm([
      reply([{functionCall: {name: 'getDoc', args: {}}}]),
      reply([{text: 'Summary one'}]),
      reply([{functionCall: {name: 'getMany', args: {}}}]),
      reply([{text: 'Summary two'}]),
    ]);
    const appName = 'session-app';
    const tools = [
      fnTool('getDoc', () => filePart),
      fnTool('getMany', () => [nextFile, note]),
    ];
    const runner = new InMemoryRunner({
      appName,
      agent: new LlmAgent({name: 'rootAgent', model: llm, tools}),
      plugins: [new MultimodalToolResultsPlugin({retention: 'session'})],
    });
    const session = await runner.sessionService.createSession({
      appName,
      userId: 'u1',
    });
    const run = (text: string) =>
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text}]},
      });
    for (const text of ['First', 'Second']) {
      for await (const _ of run(text)) {
        // Drain turn.
      }
    }
    const lastParts = (i: number) => llm.captured[i]?.at(-1)?.parts;
    expect(lastParts(1)).toContainEqual(filePart);
    expect(lastParts(2)).toContainEqual(filePart);
    expect(lastParts(3)).toEqual(expect.arrayContaining([nextFile, note]));
    expect(lastParts(3)).not.toContainEqual(filePart);
  });

  it('accumulates within an invocation, keeps inlineData one-shot, and deduplicates session parts', async () => {
    const plugin = new MultimodalToolResultsPlugin({retention: 'session'});
    const notePart: Part = {text: 'note'};
    const retained = [filePart, notePart];
    const nextTurn = (c: Context, id: string) =>
      createCtx(trimTempState(c.invocationContext.session.state), id);
    const turn1 = createCtx({}, 'inv-1');
    await runAfterTool(plugin, turn1, [filePart]);
    await runAfterTool(plugin, turn1, [notePart, inlinePart]);
    turn1.state.set(SESSION_KEY, structuredClone(turn1.state.get(SESSION_KEY)));
    expect(await firstParts(plugin, turn1)).toEqual([...retained, inlinePart]);
    await runAfterTool(plugin, turn1, {status: 'ok'});
    expect(await firstParts(plugin, turn1)).toEqual(retained);

    const turn2 = nextTurn(turn1, 'inv-2');
    await runAfterTool(plugin, turn2, [inlinePart]);
    expect(turn2.state.get(SESSION_KEY)).toEqual(retained);
    expect(await firstParts(plugin, turn2)).toEqual([...retained, inlinePart]);
    expect(await firstParts(plugin, nextTurn(turn2, 'inv-3'))).toEqual(
      retained,
    );
  });

  it('clones attached parts so request mutations do not corrupt session state or break deduplication', async () => {
    const plugin = new MultimodalToolResultsPlugin({retention: 'session'});
    const reportPart = (): Part => ({
      fileData: {
        fileUri: 'gs://b/doc1.pdf',
        mimeType: 'application/pdf',
        displayName: 'Q1 Report',
      },
    });
    const ctx = createCtx({}, 'inv-mutate');
    await runAfterTool(plugin, ctx, reportPart());

    const req1Contents: Content[] = [{role: 'user', parts: []}];
    await runBeforeModel(plugin, ctx, req1Contents);
    const attached = req1Contents[0]?.parts;
    expect(attached).toEqual([reportPart()]);
    if (attached?.[0]?.fileData) {
      attached[0].fileData = {
        ...attached[0].fileData,
        displayName: undefined,
      };
    }
    expect(ctx.state.get(SESSION_KEY)).toEqual([reportPart()]);

    await runAfterTool(plugin, ctx, reportPart());
    const req2Parts = await firstParts(plugin, ctx);
    expect(req2Parts).toEqual([reportPart()]);
  });
});
