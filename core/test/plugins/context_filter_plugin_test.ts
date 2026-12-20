/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  appendInstructions,
  Context,
  ContextFilterPlugin,
  createSession,
  InMemoryArtifactService,
  InvocationContext,
  LOAD_ARTIFACTS,
  PluginManager,
  ScopedArtifactService,
  type LlmRequest,
} from '@google/adk';
import type {Content} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {addInstructionsToUserContent} from '../../src/agents/processors/content_request_processor.js';
import {
  isTransientUserContent,
  markTransientUserContents,
} from '../../src/models/llm_request.js';
import {logger} from '../../src/utils/logger.js';

function createTextContent(role: 'user' | 'model', text: string): Content {
  return {role, parts: [{text}]};
}

function createFunctionCallContent(name: string, id?: string): Content {
  return {
    role: 'model',
    parts: [{functionCall: {id, name, args: {}}}],
  };
}

function createFunctionResponseContent(name: string, id?: string): Content {
  return {
    role: 'user',
    parts: [{functionResponse: {id, name, response: {result: 'ok'}}}],
  };
}

function createCallbackContext(
  artifactService?: ScopedArtifactService,
): Context {
  const session = createSession({
    id: 'sess-context-filter',
    appName: 'context-filter-app',
    userId: 'user-1',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-context-filter',
    session,
    artifactService,
    pluginManager: new PluginManager(),
  });
  return new Context({invocationContext});
}

function createLlmRequest(contents: Content[]): LlmRequest {
  return {
    contents,
    toolsDict: {},
    liveConnectConfig: {},
  };
}

function extractTexts(contents: readonly Content[]): string[] {
  const texts: string[] = [];
  for (const content of contents) {
    for (const part of content.parts ?? []) {
      if (part.text) {
        texts.push(part.text);
      }
    }
  }
  return texts;
}

describe('ContextFilterPlugin', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses the default plugin name and supports a custom name', () => {
    expect(new ContextFilterPlugin().name).toBe('context_filter_plugin');
    expect(new ContextFilterPlugin({name: 'customContextFilter'}).name).toBe(
      'customContextFilter',
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws RangeError when removeAmount is invalid (%s)',
    (removeAmount) => {
      expect(
        () => new ContextFilterPlugin({numInvocationsToKeep: 1, removeAmount}),
      ).toThrow(RangeError);
    },
  );

  it.each([-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws RangeError when numInvocationsToKeep is invalid (%s)',
    (numInvocationsToKeep) => {
      expect(() => new ContextFilterPlugin({numInvocationsToKeep})).toThrow(
        RangeError,
      );
    },
  );

  it('truncates contents to the last N invocations', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    const llmRequest = createLlmRequest([
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2'),
      createTextContent('model', 'modelResponse2'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(llmRequest.contents).toHaveLength(2);
    expect(extractTexts(llmRequest.contents)).toEqual([
      'userPrompt2',
      'modelResponse2',
    ]);
  });

  it('applies a custom filter function', async () => {
    const plugin = new ContextFilterPlugin({
      customFilter: (contents) =>
        contents.filter((content) => content.role !== 'model'),
    });
    const llmRequest = createLlmRequest([
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2'),
      createTextContent('model', 'modelResponse2'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(llmRequest.contents).toHaveLength(2);
    expect(llmRequest.contents.every((c) => c.role === 'user')).toBe(true);
  });

  it('applies numInvocationsToKeep before customFilter', async () => {
    const plugin = new ContextFilterPlugin({
      numInvocationsToKeep: 1,
      customFilter: (contents) => contents.slice(2),
    });
    const llmRequest = createLlmRequest([
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2'),
      createTextContent('model', 'modelResponse2'),
      createTextContent('user', 'userPrompt3'),
      createTextContent('model', 'modelResponse3'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(llmRequest.contents).toHaveLength(0);
  });

  it('leaves contents unchanged when no options are provided or numInvocationsToKeep is 0', async () => {
    const original = [
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2'),
      createTextContent('model', 'modelResponse2'),
    ];

    const noOptionsRequest = createLlmRequest([...original]);
    await new ContextFilterPlugin().beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: noOptionsRequest,
    });
    expect(noOptionsRequest.contents).toEqual(original);

    const zeroKeepRequest = createLlmRequest([...original]);
    await new ContextFilterPlugin({
      numInvocationsToKeep: 0,
    }).beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: zeroKeepRequest,
    });
    expect(zeroKeepRequest.contents).toEqual(original);
  });

  it('keeps consecutive user messages belonging to the same invocation', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    const llmRequest = createLlmRequest([
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2a'),
      createTextContent('user', 'userPrompt2b'),
      createTextContent('model', 'modelResponse2'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(extractTexts(llmRequest.contents)).toEqual([
      'userPrompt2a',
      'userPrompt2b',
      'modelResponse2',
    ]);
  });

  it('leaves contents unchanged when numInvocationsToKeep exceeds existing invocations', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 3});
    const original = [
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
      createTextContent('user', 'userPrompt2'),
      createTextContent('model', 'modelResponse2'),
    ];
    const llmRequest = createLlmRequest([...original]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(llmRequest.contents).toEqual(original);
  });

  it('logs errors from customFilter and preserves original contents without throwing', async () => {
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const plugin = new ContextFilterPlugin({
      customFilter: () => {
        throw new Error('Filter error');
      },
    });
    const original = [
      createTextContent('user', 'userPrompt1'),
      createTextContent('model', 'modelResponse1'),
    ];
    const llmRequest = createLlmRequest([...original]);

    const result = await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(result).toBeUndefined();
    expect(llmRequest.contents).toEqual(original);
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('Filter error'),
    );
  });

  it('preserves functionCall and functionResponse pairs across tool turns', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 2});
    const llmRequest = createLlmRequest([
      createTextContent('user', 'Hello'),
      createTextContent('model', 'Hi there!'),
      createTextContent('user', 'Explain topic X'),
      createFunctionCallContent('knowledgeBase', 'call-1'),
      createFunctionResponseContent('knowledgeBase', 'call-1'),
      createTextContent('model', 'Found info on X'),
      createTextContent('user', 'Explain topic Y'),
      createFunctionCallContent('knowledgeBase', 'call-2'),
      createFunctionResponseContent('knowledgeBase', 'call-2'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    const callIds = new Set<string>();
    const responseIds = new Set<string>();
    for (const content of llmRequest.contents) {
      for (const part of content.parts ?? []) {
        if (part.functionCall?.id) {
          callIds.add(part.functionCall.id);
        }
        if (part.functionResponse?.id) {
          responseIds.add(part.functionResponse.id);
        }
      }
    }

    for (const responseId of responseIds) {
      expect(callIds.has(responseId)).toBe(true);
    }
    expect(extractTexts(llmRequest.contents)).not.toContain('Hello');
    expect(extractTexts(llmRequest.contents)).toContain('Explain topic X');
    expect(extractTexts(llmRequest.contents)).toContain('Explain topic Y');
  });

  it('keeps initial user prompt and nested tool pairs within the retained invocation', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    const llmRequest = createLlmRequest([
      createTextContent('user', 'Hello'),
      createTextContent('model', 'Hi!'),
      createTextContent('user', 'Run tasks'),
      createFunctionCallContent('toolA', 'call-a'),
      createFunctionResponseContent('toolA', 'call-a'),
      createFunctionCallContent('toolB', 'call-b'),
      createFunctionResponseContent('toolB', 'call-b'),
      createTextContent('model', 'Done with tasks'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(extractTexts(llmRequest.contents)).toEqual([
      'Run tasks',
      'Done with tasks',
    ]);
    expect(llmRequest.contents).toHaveLength(6);
  });

  it('supports batch eviction via removeAmount and bypasses when under threshold', async () => {
    const plugin = new ContextFilterPlugin({
      numInvocationsToKeep: 2,
      removeAmount: 2,
    });

    // 3 invocations < 2 + 2 = 4 -> bypassed.
    const underThreshold = createLlmRequest([
      createTextContent('user', 'p1'),
      createTextContent('model', 'r1'),
      createTextContent('user', 'p2'),
      createTextContent('model', 'r2'),
      createTextContent('user', 'p3'),
      createTextContent('model', 'r3'),
    ]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: underThreshold,
    });
    expect(extractTexts(underThreshold.contents)).toEqual([
      'p1',
      'r1',
      'p2',
      'r2',
      'p3',
      'r3',
    ]);

    // 4 invocations >= 2 + 2 -> evicts oldest 2, keeps last 2.
    const atThreshold = createLlmRequest([
      createTextContent('user', 'p1'),
      createTextContent('model', 'r1'),
      createTextContent('user', 'p2'),
      createTextContent('model', 'r2'),
      createTextContent('user', 'p3'),
      createTextContent('model', 'r3'),
      createTextContent('user', 'p4'),
      createTextContent('model', 'r4'),
    ]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: atThreshold,
    });
    expect(extractTexts(atThreshold.contents)).toEqual([
      'p3',
      'r3',
      'p4',
      'r4',
    ]);
  });

  it('treats a user part with functionResponse set to null as a human user turn', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    const nullResponseUserTurn: Content = JSON.parse(
      '{"role":"user","parts":[{"text":"secondTurnPrompt","functionResponse":null}]}',
    );
    const llmRequest = createLlmRequest([
      createTextContent('user', 'firstTurnPrompt'),
      createTextContent('model', 'firstTurnReply'),
      nullResponseUserTurn,
      createTextContent('model', 'secondTurnReply'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest,
    });

    expect(extractTexts(llmRequest.contents)).toEqual([
      'secondTurnPrompt',
      'secondTurnReply',
    ]);
  });

  it('tolerates missing parts, id-less tool calls, and keeps all contents when a response has no matching call', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});

    const missingPartsRequest = createLlmRequest([
      {role: 'user'},
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
      createTextContent('model', 'latestAnswer'),
    ]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: missingPartsRequest,
    });
    expect(extractTexts(missingPartsRequest.contents)).toEqual([
      'latestPrompt',
      'latestAnswer',
    ]);

    const idLessToolRequest = createLlmRequest([
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
      createFunctionCallContent('noIdTool', undefined),
      createFunctionResponseContent('noIdTool', undefined),
      createTextContent('model', 'finalAnswer'),
    ]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: idLessToolRequest,
    });
    expect(idLessToolRequest.contents).toHaveLength(4);
    expect(extractTexts(idLessToolRequest.contents)).toEqual([
      'latestPrompt',
      'finalAnswer',
    ]);

    const unmatchedResponseContents = [
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
      createFunctionResponseContent('orphanTool', 'missing-call-id'),
    ];
    const unmatchedRequest = createLlmRequest([...unmatchedResponseContents]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: unmatchedRequest,
    });
    expect(unmatchedRequest.contents).toEqual(unmatchedResponseContents);
  });

  it('skips transient instruction contents when counting invocations and keeps adjacent transient and static prefix contents', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});

    // Dynamic instruction injected before the latest user turn.
    const dynamicRequest = createLlmRequest([
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
    ]);
    const dynamicInstruction = createTextContent('user', 'dynamic instruction');
    addInstructionsToUserContent(dynamicRequest, [dynamicInstruction]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: dynamicRequest,
    });
    expect(extractTexts(dynamicRequest.contents)).toEqual([
      'dynamic instruction',
      'latestPrompt',
    ]);

    // Static multimodal instruction prefix preserved at index 0 alongside dynamic instruction.
    const staticAndDynamicRequest = createLlmRequest([]);
    const staticContents = appendInstructions(staticAndDynamicRequest, {
      role: 'user',
      parts: [
        {text: 'System guidance'},
        {
          inlineData: {
            mimeType: 'text/plain',
            data: 'c3RhdGlj',
            displayName: 'guide.txt',
          },
        },
      ],
    });
    staticAndDynamicRequest.contents = [
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
    ];
    addInstructionsToUserContent(staticAndDynamicRequest, staticContents);
    addInstructionsToUserContent(staticAndDynamicRequest, [
      createTextContent('user', 'dynamic turn instruction'),
    ]);

    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: staticAndDynamicRequest,
    });
    expect(staticAndDynamicRequest.contents).toHaveLength(3);
    expect(staticAndDynamicRequest.contents[0]).toBe(staticContents[0]);
    expect(extractTexts(staticAndDynamicRequest.contents.slice(1))).toEqual([
      'dynamic turn instruction',
      'latestPrompt',
    ]);

    // Transient content after a functionResponse is not miscounted as a second invocation.
    const postToolTransient = createTextContent('user', 'transient note');
    const postToolRequest = createLlmRequest([
      createTextContent('user', 'question'),
      createFunctionCallContent('getWeather', 'call-weather'),
      createFunctionResponseContent('getWeather', 'call-weather'),
      postToolTransient,
    ]);
    markTransientUserContents(postToolRequest, [postToolTransient]);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: postToolRequest,
    });
    expect(postToolRequest.contents).toHaveLength(4);
    expect(postToolRequest.contents[3]).toBe(postToolTransient);
  });

  it('skips transient artifact contents pushed by LoadArtifactsTool when counting invocations', async () => {
    const baseArtifactService = new InMemoryArtifactService();
    const scopedArtifacts = new ScopedArtifactService(
      baseArtifactService,
      'context-filter-app',
      'user-1',
      'sess-context-filter',
    );
    await scopedArtifacts.saveArtifact({
      filename: 'notes.txt',
      artifact: {text: 'artifact body'},
    });

    const toolContext = createCallbackContext(scopedArtifacts);
    const llmRequest = createLlmRequest([
      createTextContent('user', 'read notes'),
      createFunctionCallContent('load_artifacts', 'call-load-1'),
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-load-1',
              name: 'load_artifacts',
              response: {artifact_names: ['notes.txt']},
            },
          },
        ],
      },
    ]);

    await LOAD_ARTIFACTS.processLlmRequest({toolContext, llmRequest});

    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    await plugin.beforeModelCallback({
      callbackContext: toolContext,
      llmRequest,
    });

    // Only one human user invocation exists, so the loaded artifact content and
    // tool call/response pair must all remain intact.
    expect(llmRequest.contents).toHaveLength(4);
    expect(extractTexts(llmRequest.contents)).toContain('read notes');
    expect(extractTexts(llmRequest.contents)).toContain(
      'Artifact notes.txt is:',
    );
  });

  it('preserves non-transient static prefix ahead of evicted turns and excludes it from invocation counts', async () => {
    const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
    const staticPart = {inlineData: {data: 'c3RhdGlj', mimeType: 'image/png'}};

    const countRequest = createLlmRequest([]);
    const staticA = appendInstructions(countRequest, {
      role: 'user',
      parts: [staticPart],
    });
    countRequest.contents = [
      createTextContent('model', 'modelPrelude'),
      createTextContent('user', 'onlyUserTurn'),
    ];
    addInstructionsToUserContent(countRequest, staticA);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: countRequest,
    });
    expect(isTransientUserContent(countRequest, staticA[0])).toBe(false);
    expect(countRequest.contents).toHaveLength(3);
    expect(countRequest.contents[0]).toBe(staticA[0]);

    const evictRequest = createLlmRequest([]);
    const staticB = appendInstructions(evictRequest, {
      role: 'user',
      parts: [staticPart],
    });
    evictRequest.contents = [
      createTextContent('user', 'oldPrompt'),
      createTextContent('model', 'oldAnswer'),
      createTextContent('user', 'latestPrompt'),
    ];
    addInstructionsToUserContent(evictRequest, staticB);
    await plugin.beforeModelCallback({
      callbackContext: createCallbackContext(),
      llmRequest: evictRequest,
    });
    expect(isTransientUserContent(evictRequest, staticB[0])).toBe(false);
    expect(evictRequest.contents).toHaveLength(2);
    expect(evictRequest.contents[0]).toBe(staticB[0]);
    expect(extractTexts(evictRequest.contents.slice(1))).toEqual([
      'latestPrompt',
    ]);
  });
});
