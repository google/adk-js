/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseLlm,
  type BaseLlmConnection,
  Context,
  ContextFilterPlugin,
  FunctionTool,
  InMemoryArtifactService,
  InMemoryRunner,
  InMemorySessionService,
  InvocationContext,
  LOAD_ARTIFACTS,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  PlanReActPlanner,
  PluginManager,
  ScopedArtifactService,
} from '@google/adk';
import type {Content} from '@google/genai';
import {afterEach, describe, expect, it} from 'vitest';
import {addInstructionsToUserContent} from '../../src/agents/processors/content_request_processor.js';
import {appendInstructions} from '../../src/models/llm_request.js';
import {resetLogger, setLogger} from '../../src/utils/logger.js';

function userText(text: string): Content {
  return {role: 'user', parts: [{text}]};
}

function modelText(text: string): Content {
  return {role: 'model', parts: [{text}]};
}

function modelCall(id: string, name: string): Content {
  return {role: 'model', parts: [{functionCall: {id, name, args: {}}}]};
}

function userToolResponse(id: string, name: string): Content {
  return {
    role: 'user',
    parts: [{functionResponse: {id, name, response: {ok: true}}}],
  };
}

function makeLlmRequest(contents: Content[]): LlmRequest {
  return {contents, toolsDict: {}, liveConnectConfig: {}};
}

async function makeCallbackContext(
  agentName = 'filterAgent',
): Promise<Context> {
  const sessionService = new InMemorySessionService();
  const session = await sessionService.createSession({
    appName: 'filterApp',
    userId: 'user-1',
    sessionId: 'session-1',
  });
  const agent = new LlmAgent({
    name: agentName,
    model: 'gemini-flash-latest',
  });
  const invocationContext = new InvocationContext({
    invocationId: 'inv-1',
    session,
    agent,
    sessionService,
    pluginManager: new PluginManager(),
  });
  return new Context({invocationContext});
}

class CapturingLlm extends BaseLlm {
  readonly requests: LlmRequest[] = [];

  constructor() {
    super({model: 'capturing-llm'});
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    this.requests.push({
      ...llmRequest,
      contents: [...llmRequest.contents],
    });
    yield {
      content: {
        role: 'model',
        parts: [{text: `reply-${this.requests.length}`}],
      },
    };
  }

  async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

describe('ContextFilterPlugin', () => {
  afterEach(() => {
    resetLogger();
  });

  describe('constructor options', () => {
    it('uses default plugin name when omitted', () => {
      const plugin = new ContextFilterPlugin();
      expect(plugin.name).toBe('context_filter_plugin');
    });

    it('accepts custom plugin name', () => {
      const plugin = new ContextFilterPlugin({name: 'customFilterPlugin'});
      expect(plugin.name).toBe('customFilterPlugin');
    });

    it('throws RangeError when removeAmount is less than 1 or non-integer', () => {
      expect(() => new ContextFilterPlugin({removeAmount: 0})).toThrow(
        RangeError,
      );
      expect(() => new ContextFilterPlugin({removeAmount: -2})).toThrow(
        RangeError,
      );
      expect(() => new ContextFilterPlugin({removeAmount: 1.5})).toThrow(
        RangeError,
      );
      expect(() => new ContextFilterPlugin({removeAmount: Number.NaN})).toThrow(
        RangeError,
      );
    });

    it('throws RangeError when numInvocationsToKeep is negative or non-integer', () => {
      expect(() => new ContextFilterPlugin({numInvocationsToKeep: -1})).toThrow(
        RangeError,
      );
      expect(
        () => new ContextFilterPlugin({numInvocationsToKeep: 1.2}),
      ).toThrow(RangeError);
    });
  });

  describe('beforeModelCallback', () => {
    it('retains all contents when below the trim threshold', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 3});
      const callbackContext = await makeCallbackContext();
      const contents = [userText('u1'), modelText('m1'), userText('u2')];
      const llmRequest = makeLlmRequest(contents);

      const result = await plugin.beforeModelCallback({
        callbackContext,
        llmRequest,
      });

      expect(result).toBeUndefined();
      expect(llmRequest.contents).toEqual(contents);
    });

    it('trims oldest invocations once threshold is reached', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 2});
      const callbackContext = await makeCallbackContext();
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2'),
        modelText('m2'),
        userText('u3'),
        modelText('m3'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([
        userText('u2'),
        modelText('m2'),
        userText('u3'),
        modelText('m3'),
      ]);
    });

    it('evicts in batches configured by removeAmount', async () => {
      const plugin = new ContextFilterPlugin({
        numInvocationsToKeep: 2,
        removeAmount: 2,
      });
      const callbackContext = await makeCallbackContext();

      // 3 invocations < 2 + 2: should not trim yet.
      const threeTurns = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2'),
        modelText('m2'),
        userText('u3'),
      ]);
      await plugin.beforeModelCallback({
        callbackContext,
        llmRequest: threeTurns,
      });
      expect(threeTurns.contents).toHaveLength(5);

      // 4 invocations === 2 + 2: trims oldest 2, keeps last 2.
      const fourTurns = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2'),
        modelText('m2'),
        userText('u3'),
        modelText('m3'),
        userText('u4'),
      ]);
      await plugin.beforeModelCallback({
        callbackContext,
        llmRequest: fourTurns,
      });
      expect(fourTurns.contents).toEqual([
        userText('u3'),
        modelText('m3'),
        userText('u4'),
      ]);
    });

    it('groups consecutive user messages into a single invocation', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2-part-1'),
        userText('u2-part-2'),
        modelText('m2'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([
        userText('u2-part-1'),
        userText('u2-part-2'),
        modelText('m2'),
      ]);
    });

    it('ignores functionResponse user messages when counting invocations', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelCall('c1', 'lookup'),
        userToolResponse('c1', 'lookup'),
        modelText('m1'),
        userText('u2'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([userText('u2')]);
    });

    it('counts JSON-deserialized user content with functionResponse: null as a human user turn', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const deserializedUserTurn: Content = JSON.parse(
        '{"role":"user","parts":[{"text":"u2","functionResponse":null}]}',
      );
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        deserializedUserTurn,
        modelText('m2'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([
        deserializedUserTurn,
        modelText('m2'),
      ]);
    });

    it('pulls split index back when a kept functionResponse pairs with an earlier functionCall', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      // Synthetic sequence where a user message sits between a functionCall
      // and its matching functionResponse in the final turn.
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelCall('c1', 'lookup'),
        userText('u2'),
        userToolResponse('c1', 'lookup'),
        modelText('m2'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([
        modelCall('c1', 'lookup'),
        userText('u2'),
        userToolResponse('c1', 'lookup'),
        modelText('m2'),
      ]);
    });

    it('skips transient user instruction contents when counting turns and preserves them with the kept turn', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2'),
      ]);
      const dynamicInstruction = userText('Follow formatting rules.');
      addInstructionsToUserContent(llmRequest, [dynamicInstruction]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([dynamicInstruction, userText('u2')]);
    });

    it('preserves static instruction prefix contents inserted at index 0', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const staticPart: Content = {
        role: 'user',
        parts: [
          {inlineData: {data: 'AQID', mimeType: 'application/octet-stream'}},
        ],
      };
      // InstructionsLlmRequestProcessor runs first on empty contents, then
      // ContentRequestProcessor replaces contents with history and inserts
      // the collected instruction contents at index 0.
      const llmRequest = makeLlmRequest([]);
      const staticContents = appendInstructions(llmRequest, staticPart);
      llmRequest.contents = [userText('u1'), modelText('m1'), userText('u2')];
      addInstructionsToUserContent(llmRequest, staticContents);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([...staticContents, userText('u2')]);
    });

    it('does not retain stale conversation turns when an earlier filter drops the static instruction prefix', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const staticPart: Content = {
        role: 'user',
        parts: [
          {inlineData: {data: 'AQID', mimeType: 'application/octet-stream'}},
        ],
      };
      const llmRequest = makeLlmRequest([]);
      const staticContents = appendInstructions(llmRequest, staticPart);
      llmRequest.contents = [userText('u1'), modelText('m1'), userText('u2')];
      addInstructionsToUserContent(llmRequest, staticContents);

      // Simulate an earlier plugin removing the static prefix at index 0.
      llmRequest.contents = llmRequest.contents.slice(staticContents.length);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([userText('u2')]);
    });

    it('counts JSON-deserialized user content with functionResponse: null as a human user turn', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      const callbackContext = await makeCallbackContext();
      const deserializedUserTurn: Content = JSON.parse(
        '{"role":"user","parts":[{"text":"u2","functionResponse":null}]}',
      );
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        deserializedUserTurn,
        modelText('m2'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual([
        deserializedUserTurn,
        modelText('m2'),
      ]);
    });

    it('preserves active turn and tool call/response when LoadArtifactsTool appends user artifact content', async () => {
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'filterApp',
        userId: 'user-1',
        sessionId: 'session-load-art',
      });
      const artifactService = new ScopedArtifactService(
        new InMemoryArtifactService(),
        'filterApp',
        'user-1',
        'session-load-art',
      );
      await artifactService.saveArtifact({
        filename: 'report.txt',
        artifact: {text: 'Quarterly summary'},
      });
      const agent = new LlmAgent({
        name: 'filterAgent',
        model: 'gemini-flash-latest',
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-load-art',
        session,
        agent,
        sessionService,
        artifactService,
        pluginManager: new PluginManager(),
      });
      const callbackContext = new Context({invocationContext});

      const activeUserTurn = userText('Summarize report.txt');
      const loadCall = modelCall('call-load-1', 'load_artifacts');
      const loadResponse: Content = {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'call-load-1',
              name: 'load_artifacts',
              response: {artifact_names: ['report.txt']},
            },
          },
        ],
      };
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        activeUserTurn,
        loadCall,
        loadResponse,
      ]);

      await LOAD_ARTIFACTS.processLlmRequest({
        toolContext: callbackContext,
        llmRequest,
      });

      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 1});
      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toHaveLength(4);
      expect(llmRequest.contents.slice(0, 3)).toEqual([
        activeUserTurn,
        loadCall,
        loadResponse,
      ]);
      expect(llmRequest.contents[3]?.parts?.[0]?.text).toBe(
        'Artifact report.txt is:',
      );
    });

    it('skips invocation trimming when numInvocationsToKeep is 0', async () => {
      const plugin = new ContextFilterPlugin({numInvocationsToKeep: 0});
      const callbackContext = await makeCallbackContext();
      const original = [userText('u1'), modelText('m1'), userText('u2')];
      const llmRequest = makeLlmRequest([...original]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(llmRequest.contents).toEqual(original);
    });

    it('applies customFilter after numInvocationsToKeep trimming', async () => {
      const seenBeforeCustomFilter: string[] = [];
      const plugin = new ContextFilterPlugin({
        numInvocationsToKeep: 2,
        customFilter: (contents) => {
          seenBeforeCustomFilter.push(
            ...contents.map((c) => c.parts?.[0]?.text ?? ''),
          );
          return contents.filter((c) => c.role === 'user');
        },
      });
      const callbackContext = await makeCallbackContext();
      const llmRequest = makeLlmRequest([
        userText('u1'),
        modelText('m1'),
        userText('u2'),
        modelText('m2'),
        userText('u3'),
        modelText('m3'),
      ]);

      await plugin.beforeModelCallback({callbackContext, llmRequest});

      expect(seenBeforeCustomFilter).toEqual(['u2', 'm2', 'u3', 'm3']);
      expect(llmRequest.contents).toEqual([userText('u2'), userText('u3')]);
    });

    it('logs error and leaves request unchanged when customFilter throws', async () => {
      const errors: string[] = [];
      setLogger({
        setLogLevel: () => {},
        log: () => {},
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: (...args: unknown[]) => {
          errors.push(args.map((arg) => String(arg)).join(' '));
        },
      });
      const plugin = new ContextFilterPlugin({
        customFilter: () => {
          throw new Error('filter failed');
        },
      });
      const callbackContext = await makeCallbackContext();
      const original = [userText('u1'), modelText('m1')];
      const llmRequest = makeLlmRequest([...original]);

      const result = await plugin.beforeModelCallback({
        callbackContext,
        llmRequest,
      });

      expect(result).toBeUndefined();
      expect(llmRequest.contents).toEqual(original);
      expect(errors.some((line) => line.includes('filter failed'))).toBe(true);
    });
  });

  describe('runner integration', () => {
    it('filters session history across runner turns before calling the model', async () => {
      const llm = new CapturingLlm();
      const agent = new LlmAgent({
        name: 'filteredAgent',
        model: llm,
      });
      const runner = new InMemoryRunner({
        agent,
        appName: 'contextFilterApp',
        plugins: [new ContextFilterPlugin({numInvocationsToKeep: 1})],
      });
      const session = await runner.sessionService.createSession({
        appName: 'contextFilterApp',
        userId: 'user-1',
      });

      for (const message of ['first prompt', 'second prompt', 'third prompt']) {
        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: userText(message),
        })) {
          // Consume turn events.
        }
      }

      expect(llm.requests).toHaveLength(3);
      expect(llm.requests[2].contents).toEqual([userText('third prompt')]);
    });

    it('preserves active turn and fenced instruction when combining PlanReActPlanner, staticInstruction, instruction, and ContextFilterPlugin', async () => {
      class ToolCallingPlanLlm extends BaseLlm {
        readonly requests: LlmRequest[] = [];

        constructor() {
          super({model: 'tool-plan-llm'});
        }

        async *generateContentAsync(
          llmRequest: LlmRequest,
        ): AsyncGenerator<LlmResponse, void, void> {
          this.requests.push({
            ...llmRequest,
            contents: [...llmRequest.contents],
          });
          if (this.requests.length === 1) {
            yield {
              content: {
                role: 'model',
                parts: [
                  {text: '/*PLANNING*/Call lookup/*ACTION*/'},
                  {
                    functionCall: {
                      id: 'call-1',
                      name: 'lookupStatus',
                      args: {},
                    },
                  },
                ],
              },
            };
            return;
          }
          yield {
            content: {
              role: 'model',
              parts: [{text: '/*REASONING*/Done/*FINAL_ANSWER*/All good.'}],
            },
          };
        }

        async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
          throw new Error('Live connections are not used in this test.');
        }
      }

      const llm = new ToolCallingPlanLlm();
      const lookupStatus = new FunctionTool({
        name: 'lookupStatus',
        description: 'Looks up status.',
        execute: async () => ({status: 'ok'}),
      });
      const agent = new LlmAgent({
        name: 'plannedToolAgent',
        model: llm,
        planner: new PlanReActPlanner(),
        staticInstruction: 'Static system rules.',
        instruction: 'Follow dynamic rules.',
        tools: [lookupStatus],
      });
      const runner = new InMemoryRunner({
        agent,
        appName: 'planToolFilterApp',
        plugins: [new ContextFilterPlugin({numInvocationsToKeep: 1})],
      });
      const session = await runner.sessionService.createSession({
        appName: 'planToolFilterApp',
        userId: 'user-1',
      });

      for await (const _ of runner.runAsync({
        userId: 'user-1',
        sessionId: session.id,
        newMessage: userText('Check status.'),
      })) {
        // Consume turn events.
      }

      expect(llm.requests).toHaveLength(2);
      const secondContents = llm.requests[1].contents;
      expect(secondContents).toHaveLength(4);
      expect(secondContents[0]).toEqual(userText('Check status.'));
      expect(secondContents[1]?.parts?.[1]?.functionCall?.name).toBe(
        'lookupStatus',
      );
      expect(secondContents[2]?.parts?.[0]?.functionResponse?.name).toBe(
        'lookupStatus',
      );
      expect(secondContents[3]?.parts?.[0]?.text).toContain(
        'Follow dynamic rules.',
      );
    });

    it('preserves multimodal staticInstruction prefix and fenced instruction across turns with PlanReActPlanner and ContextFilterPlugin', async () => {
      const llm = new CapturingLlm();
      const agent = new LlmAgent({
        name: 'plannedStaticAgent',
        model: llm,
        planner: new PlanReActPlanner(),
        staticInstruction: {
          parts: [
            {inlineData: {data: 'AQID', mimeType: 'application/octet-stream'}},
          ],
        },
        instruction: 'Follow dynamic rules.',
      });
      const runner = new InMemoryRunner({
        agent,
        appName: 'planStaticFilterApp',
        plugins: [new ContextFilterPlugin({numInvocationsToKeep: 1})],
      });
      const session = await runner.sessionService.createSession({
        appName: 'planStaticFilterApp',
        userId: 'user-1',
      });

      for (const message of ['first prompt', 'second prompt']) {
        for await (const _ of runner.runAsync({
          userId: 'user-1',
          sessionId: session.id,
          newMessage: userText(message),
        })) {
          // Consume turn events.
        }
      }

      expect(llm.requests).toHaveLength(2);
      const secondContents = llm.requests[1].contents;
      expect(secondContents).toHaveLength(3);
      expect(secondContents[0]?.parts?.[0]?.text).toBe(
        'Referenced inline data: inline_data_0',
      );
      expect(secondContents[1]?.parts?.[0]?.text).toContain(
        'Follow dynamic rules.',
      );
      expect(secondContents[2]).toEqual(userText('second prompt'));
    });
  });
});
