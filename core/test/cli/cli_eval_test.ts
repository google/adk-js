/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  type BaseLlmConnection,
  BaseTool,
  Context,
  type ConversationScenario,
  type ConversationScenarios,
  convertEvalSetToSchema,
  type CreateEvalSetRequest,
  createEvent,
  DatabaseSessionService,
  type DatabaseSessionServiceOptions,
  DEFAULT_CRITERIA,
  EVAL_CLIENT_LABEL,
  EVAL_SESSION_ID_PREFIX,
  EvalCase,
  EvalCaseResult,
  EvalEntry,
  EvalResult,
  EvalSet,
  EvalStatus,
  Event,
  getClientLabels,
  getEvaluationCriteriaOrDefault,
  getRegisteredEvalMetrics,
  getRootAgent,
  getSessionServiceFromUri,
  InMemorySessionService,
  InputValidationError,
  INTERNAL_METADATA_PREFIX,
  InvocationContext,
  type ListEvalResultsResponse,
  type ListEvalSetsResponse,
  type ListMetricsInfoResponse,
  LlmAgent,
  type LlmRequest,
  type LlmResponse,
  loadEvalSetFromFile,
  LocalEvalSetResultsManager,
  LocalEvalSetsManager,
  type MetricInfo,
  type MetricInterval,
  type MetricValueInfo,
  MISSING_EVAL_DEPENDENCIES_MESSAGE,
  normalizeEvalCase,
  NotFoundError,
  parseAndGetEvalsToRun,
  prettyPrintEvalResult,
  RESPONSE_EVALUATION_SCORE_KEY,
  RESPONSE_MATCH_SCORE_KEY,
  type RunEvalRequest,
  type RunEvalResponse,
  runEvals,
  Runner,
  runWithClientLabel,
  TOOL_TRAJECTORY_SCORE_KEY,
  tryGetResetFunc,
} from '@google/adk';
import {
  parseConversationScenariosJson,
  parseSessionInputJson,
} from '@google/adk/internal';
import {MikroORM} from '@mikro-orm/core';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  createEvalSetResult,
  parseEvalSetResultJson,
} from '../../src/cli/cli_eval.js';
import {validatePathSegment} from '../../src/cli/utils/path_validation.js';

class DeterministicEvalAgent extends BaseAgent {
  constructor() {
    super({name: 'deterministic_eval_agent'});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const query =
      ctx.userContent?.parts?.map((p) => p.text ?? '').join('') ?? '';

    if (query.includes('use_tool')) {
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'lookup_item', args: {id: 42}}}],
        },
      });
      yield createEvent({
        invocationId: ctx.invocationId,
        author: this.name,
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'lookup_item',
                response: {status: 'ok'},
              },
            },
          ],
        },
      });
    }

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {
        role: 'model',
        parts: [{text: `Echo: ${query}`}],
      },
      customMetadata: {
        publicKey: 'kept',
        [`${INTERNAL_METADATA_PREFIX}secret`]: 'stripped',
      },
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}

describe('cli/cli_eval', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adk-cli-eval-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, {recursive: true, force: true});
  });

  it('exports expected constants and enum values', () => {
    expect(EVAL_SESSION_ID_PREFIX).toBe('___eval___session___');
    expect(TOOL_TRAJECTORY_SCORE_KEY).toBe('tool_trajectory_avg_score');
    expect(RESPONSE_MATCH_SCORE_KEY).toBe('response_match_score');
    expect(MISSING_EVAL_DEPENDENCIES_MESSAGE).toContain('google-adk[eval]');
    expect(DEFAULT_CRITERIA).toEqual({
      tool_trajectory_avg_score: 1.0,
      response_match_score: 0.8,
    });
    expect(EvalStatus.PASSED).toBe(1);
    expect(EvalStatus.FAILED).toBe(2);
    expect(EvalStatus.NOT_EVALUATED).toBe(3);
  });

  describe('getRegisteredEvalMetrics', () => {
    it('returns descriptors for the three registered evaluation metrics', () => {
      const metrics: MetricInfo[] = getRegisteredEvalMetrics();
      const closedUnitInterval: MetricInterval = {
        minValue: 0,
        openAtMin: false,
        maxValue: 1,
        openAtMax: false,
      };
      const expectedValueInfo: MetricValueInfo = {
        interval: closedUnitInterval,
      };
      const responsePayload: ListMetricsInfoResponse = {metricsInfo: metrics};

      expect(responsePayload.metricsInfo).toHaveLength(3);
      expect(metrics.map((m) => m.metricName)).toEqual([
        TOOL_TRAJECTORY_SCORE_KEY,
        RESPONSE_MATCH_SCORE_KEY,
        RESPONSE_EVALUATION_SCORE_KEY,
      ]);

      for (const metric of metrics) {
        expect(metric.description).toEqual(expect.any(String));
        expect((metric.description ?? '').length).toBeGreaterThan(0);
        expect(metric.requiresThreshold).toBe(true);
        expect(metric.metricValueInfo).toEqual(expectedValueInfo);
      }
    });

    it('returns fresh copies so mutating a returned descriptor does not affect subsequent calls', () => {
      const first = getRegisteredEvalMetrics();
      const firstMetric = first[0];
      expect(firstMetric).toBeDefined();
      if (firstMetric) {
        firstMetric.metricName = 'mutated-metric';
        firstMetric.requiresThreshold = false;
        if (firstMetric.metricValueInfo.interval) {
          firstMetric.metricValueInfo.interval.minValue = -10;
          firstMetric.metricValueInfo.interval.maxValue = 999;
        }
      }
      first.pop();

      const second = getRegisteredEvalMetrics();
      expect(second).toHaveLength(3);
      expect(second[0]?.metricName).toBe(TOOL_TRAJECTORY_SCORE_KEY);
      expect(second[0]?.requiresThreshold).toBe(true);
      expect(second[0]?.metricValueInfo.interval).toEqual({
        minValue: 0,
        openAtMin: false,
        maxValue: 1,
        openAtMax: false,
      });
    });
  });

  describe('getEvaluationCriteriaOrDefault', () => {
    it('returns DEFAULT_CRITERIA when no config file is provided', () => {
      expect(getEvaluationCriteriaOrDefault()).toEqual(DEFAULT_CRITERIA);
      expect(getEvaluationCriteriaOrDefault('')).toEqual(DEFAULT_CRITERIA);
    });

    it('loads criteria from a valid JSON config file', () => {
      const configPath = path.join(tempDir, 'test_config.json');
      fs.writeFileSync(
        configPath,
        JSON.stringify({
          criteria: {
            tool_trajectory_avg_score: 0.9,
            response_match_score: 0.5,
          },
        }),
      );

      expect(getEvaluationCriteriaOrDefault(configPath)).toEqual({
        tool_trajectory_avg_score: 0.9,
        response_match_score: 0.5,
      });
    });

    it('throws when the config file does not contain a criteria object', () => {
      const configPath = path.join(tempDir, 'bad_config.json');
      fs.writeFileSync(configPath, JSON.stringify({wrong: 123}));

      expect(() => getEvaluationCriteriaOrDefault(configPath)).toThrow(
        /Expected a 'criteria' object/,
      );
    });
  });

  describe('parseAndGetEvalsToRun', () => {
    it('parses bare file paths and colon-separated eval case lists', () => {
      const parsed = parseAndGetEvalsToRun([
        'set1.evalset.json',
        'set2.evalset.json:case_a,case_b',
        'set2.evalset.json:case_c',
      ]);

      expect(parsed).toEqual({
        'set1.evalset.json': [],
        'set2.evalset.json': ['case_a', 'case_b', 'case_c'],
      });
    });

    it('does not split a Windows drive letter off an absolute path', () => {
      const parsed = parseAndGetEvalsToRun([
        'C:\\evals\\set1.evalset.json',
        'C:\\evals\\set2.evalset.json:case_a,case_b',
        'd:/evals/set3.evalset.json:case_c',
      ]);

      expect(parsed).toEqual({
        'C:\\evals\\set1.evalset.json': [],
        'C:\\evals\\set2.evalset.json': ['case_a', 'case_b'],
        'd:/evals/set3.evalset.json': ['case_c'],
      });
    });

    it('trims eval case IDs and omits empty or whitespace-only entries in comma-separated lists', () => {
      const parsed = parseAndGetEvalsToRun([
        'set1: caseA , , caseB ,   ,',
        'set2: ,  ',
      ]);

      expect(parsed).toEqual({
        set1: ['caseA', 'caseB'],
        set2: [],
      });
    });

    it('handles eval set IDs matching Object.prototype property names safely', () => {
      const parsed = parseAndGetEvalsToRun([
        'constructor:caseA',
        'toString:caseB',
        'constructor:caseC',
      ]);

      expect(parsed).toEqual({
        constructor: ['caseA', 'caseC'],
        toString: ['caseB'],
      });
    });
  });

  describe('getSessionServiceFromUri', () => {
    it('forwards DatabaseSessionServiceOptions to DatabaseSessionService', async () => {
      const initSpy = vi.spyOn(MikroORM, 'init');
      try {
        const dbOptions: DatabaseSessionServiceOptions = {
          debug: false,
          allowGlobalContext: true,
          staleSession: 'reload',
        };
        const service = getSessionServiceFromUri(
          'sqlite:///:memory:',
          dbOptions,
        );

        expect(service).toBeInstanceOf(DatabaseSessionService);

        const key = {
          appName: 'evalApp',
          userId: 'user-1',
          sessionId: 'session-1',
        };
        const session = await service.createSession(key);
        const concurrentSession = await service.getSession(key);
        expect(concurrentSession).toBeDefined();
        if (concurrentSession) {
          await service.appendEvent({
            session: concurrentSession,
            event: createEvent({timestamp: Date.now() + 10}),
          });
        }
        await expect(
          service.appendEvent({
            session,
            event: createEvent({timestamp: Date.now() + 20}),
          }),
        ).resolves.toBeDefined();

        expect(initSpy).toHaveBeenCalledWith(
          expect.objectContaining({
            dbName: ':memory:',
            debug: false,
            allowGlobalContext: true,
          }),
        );
        const orm = await initSpy.mock.results[0]?.value;
        await orm?.close();
      } finally {
        initSpy.mockRestore();
      }
    });
  });

  describe('getRootAgent and tryGetResetFunc', () => {
    it('loads rootAgent and reset_data from a module file or directory', async () => {
      const agentFile = path.join(tempDir, 'agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `const brand = Symbol.for('google.adk.baseAgent');`,
          `export const rootAgent = { [brand]: true, name: 'stub_agent', subAgents: [] };`,
          `export function reset_data() { return 'reset-called'; }`,
        ].join('\n'),
      );

      const loadedAgent = await getRootAgent(tempDir);
      expect(loadedAgent.name).toBe('stub_agent');

      const resetFn = await tryGetResetFunc(tempDir);
      expect(typeof resetFn).toBe('function');
    });

    it('prefers resetData over reset_data when both are exported', async () => {
      const agentFile = path.join(tempDir, 'precedence_agent.js');
      fs.writeFileSync(
        agentFile,
        [
          `export function resetData() { return 'camel-reset'; }`,
          `export function reset_data() { return 'snake-reset'; }`,
        ].join('\n'),
      );

      const resetFn = await tryGetResetFunc(agentFile);
      expect(typeof resetFn).toBe('function');
      expect(await resetFn?.()).toBe('camel-reset');
    });

    it('throws when module does not export a BaseAgent', async () => {
      const badFile = path.join(tempDir, 'empty_agent.js');
      fs.writeFileSync(badFile, 'export const notAnAgent = 123;\n');

      await expect(getRootAgent(badFile)).rejects.toThrow(
        /No rootAgent found in module/,
      );
      expect(await tryGetResetFunc(badFile)).toBeUndefined();
    });
  });

  describe('runEvals', () => {
    it('evaluates tool trajectory and response match scores and records eval sessions', async () => {
      const agent = new DeterministicEvalAgent();
      const sessionService = new InMemorySessionService();
      let resetCalls = 0;

      const evalCases: Record<string, EvalEntry[]> = {
        'sample.evalset.json': [
          {
            name: 'passing_case',
            data: [
              {
                query: 'please use_tool now',
                expected_tool_use: [
                  {tool_name: 'lookup_item', tool_input: {id: 42}},
                ],
                expected_intermediate_agent_responses: [],
                reference: 'Echo: please use_tool now',
              },
            ],
            initial_session: {
              app_name: 'eval_app',
              user_id: 'eval_user',
              state: {},
            },
          },
          {
            name: 'failing_case',
            data: [
              {
                query: 'hello world',
                expected_tool_use: [
                  {tool_name: 'missing_tool', tool_input: {}},
                ],
                expected_intermediate_agent_responses: [],
                reference: 'completely different unrelated text',
              },
            ],
          },
        ],
      };

      const results: EvalResult[] = [];
      for await (const res of runEvals({
        evalCasesByEvalSetId: evalCases,
        rootAgent: agent,
        resetFunc: () => {
          resetCalls += 1;
        },
        sessionService,
      })) {
        results.push(res);
      }

      expect(resetCalls).toBe(2);
      expect(results).toHaveLength(2);

      expect(results[0].eval_id).toBe('passing_case');
      expect(results[0].eval_set_id).toBe('sample.evalset.json');
      expect(results[0].final_eval_status).toBe(EvalStatus.PASSED);
      expect(results[0].session_id.startsWith(EVAL_SESSION_ID_PREFIX)).toBe(
        true,
      );
      expect(results[0].session_details).toBeDefined();
      expect(results[0].session_details?.id).toBe(results[0].session_id);
      expect(results[0].session_details?.appName).toBe('eval_app');
      for (const ev of results[0].session_details?.events ?? []) {
        for (const key of Object.keys(ev.customMetadata ?? {})) {
          expect(key.startsWith(INTERNAL_METADATA_PREFIX)).toBe(false);
        }
      }

      expect(results[1].eval_id).toBe('failing_case');
      expect(results[1].eval_set_id).toBe('sample.evalset.json');
      expect(results[1].final_eval_status).toBe(EvalStatus.FAILED);
      expect(results[1].session_details).toBeDefined();
    });

    it.each([
      // Six matches across seven predicted and eight reference tokens.
      ['a b c d e f', 'Echo: a b c d e g h', 1, 0.8, EvalStatus.PASSED],
      // Averaging six scores of 0.8 must still meet the default threshold.
      ['a b c', 'Echo: a b c d e', 6, 0.8, EvalStatus.PASSED],
      ['a b c d', 'Echo: a b e f', 1, 0.6, EvalStatus.FAILED],
    ] as const)(
      'scores %s against %s over %i turn(s) at the default threshold',
      async (query, reference, turns, score, status) => {
        const results: EvalResult[] = [];
        for await (const result of runEvals({
          rootAgent: new DeterministicEvalAgent(),
          evalCasesByEvalSetId: {
            sample: [
              {
                name: 'response_boundary',
                data: Array.from({length: turns}, () => ({
                  query,
                  reference,
                  expected_tool_use: [],
                  expected_intermediate_agent_responses: [],
                })),
              },
            ],
          },
        })) {
          results.push(result);
        }
        const [result] = results;
        const expected = {
          metric_name: RESPONSE_MATCH_SCORE_KEY,
          score,
          eval_status: status,
        };
        expect(result.eval_metric_result_per_invocation).toHaveLength(turns);
        for (const turn of result.eval_metric_result_per_invocation) {
          expect(turn.eval_metric_results).toContainEqual(
            expect.objectContaining(expected),
          );
        }
        expect(result.overall_eval_metric_results).toContainEqual(
          expect.objectContaining(expected),
        );
        expect(result.final_eval_status).toBe(status);
      },
    );

    it('intercepts mock_tool_output via beforeToolCallback and restores callbacks after run', async () => {
      let interceptedOutput: Record<string, unknown> | undefined;
      const subLlmAgent = new LlmAgent({
        name: 'sub_llm',
        model: 'gemini-2.5-flash',
      });

      class CallbackCheckingAgent extends BaseAgent {
        constructor() {
          super({name: 'callback_checking_agent', subAgents: [subLlmAgent]});
        }

        protected override async *runAsyncImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          const cb = subLlmAgent.beforeToolCallback;
          if (typeof cb === 'function') {
            interceptedOutput = await cb({
              tool: {name: 'lookup_item'} as BaseTool,
              args: {id: 42},
              context: {} as Context,
            });
          }
          yield createEvent({
            invocationId: ctx.invocationId,
            author: this.name,
            content: {
              role: 'model',
              parts: [{text: `Result: ${JSON.stringify(interceptedOutput)}`}],
            },
          });
        }

        protected override async *runLiveImpl(
          ctx: InvocationContext,
        ): AsyncGenerator<Event, void, void> {
          yield* this.runAsyncImpl(ctx);
        }
      }

      const evalSetPath = path.join(tempDir, 'mock_tool.evalset.json');
      const fileEntries: EvalEntry[] = [
        {
          name: 'mocked_case',
          data: [
            {
              query: 'check item',
              expected_tool_use: [
                {
                  tool_name: 'lookup_item',
                  tool_input: {id: 42},
                  mock_tool_output: 'mocked_value_42',
                },
              ],
              expected_intermediate_agent_responses: [],
              reference: 'Result: {"result":"mocked_value_42"}',
            },
          ],
        },
      ];
      fs.writeFileSync(evalSetPath, JSON.stringify(fileEntries), 'utf-8');

      const root = new CallbackCheckingAgent();
      const results: EvalResult[] = [];
      for await (const res of runEvals(
        {[evalSetPath]: ['mocked_case']},
        root,
      )) {
        results.push(res);
      }

      expect(results).toHaveLength(1);
      expect(interceptedOutput).toEqual({result: 'mocked_value_42'});
      expect(subLlmAgent.beforeToolCallback).toBeUndefined();
    });

    it.each([
      ['a result key', {result: 'mocked_value_42'}],
      ['no result key', {status: 'shipped'}],
      ['a result key and extra keys', {result: 'x', extra: 1}],
    ])(
      'stubs a tool call with the declared tool response that has %s',
      async (_label, declaredResponse) => {
        let interceptedOutput: Record<string, unknown> | undefined;
        const subLlmAgent = new LlmAgent({
          name: 'sub_llm',
          model: 'gemini-2.5-flash',
        });

        class CallbackCheckingAgent extends BaseAgent {
          constructor() {
            super({name: 'callback_checking_agent', subAgents: [subLlmAgent]});
          }

          protected override async *runAsyncImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            const cb = subLlmAgent.beforeToolCallback;
            if (typeof cb === 'function') {
              interceptedOutput = await cb({
                tool: {name: 'lookup_item'} as BaseTool,
                args: {id: 42},
                context: {} as Context,
              });
            }
            yield createEvent({
              invocationId: ctx.invocationId,
              author: this.name,
              content: {role: 'model', parts: [{text: 'done'}]},
            });
          }

          protected override async *runLiveImpl(
            ctx: InvocationContext,
          ): AsyncGenerator<Event, void, void> {
            yield* this.runAsyncImpl(ctx);
          }
        }

        const structuredCase: EvalCase = {
          evalId: 'structured_mock_case',
          conversation: [
            {
              userContent: {role: 'user', parts: [{text: 'check item'}]},
              finalResponse: {role: 'model', parts: [{text: 'done'}]},
              intermediateData: {
                toolUses: [{id: 'call_1', name: 'lookup_item', args: {id: 42}}],
                toolResponses: [
                  {
                    id: 'call_1',
                    name: 'lookup_item',
                    response: declaredResponse,
                  },
                ],
                intermediateResponses: [],
              },
            },
          ],
        };

        for await (const _res of runEvals(
          {structured_set: [structuredCase]},
          new CallbackCheckingAgent(),
        )) {
          // Consume results.
        }

        expect(interceptedOutput).toEqual(declaredResponse);
      },
    );

    it('uses the default app name and user ID when sessionInput leaves them empty', async () => {
      const structuredCase: EvalCase = {
        evalId: 'empty_session_ids',
        conversation: [
          {
            userContent: {role: 'user', parts: [{text: 'hello'}]},
            finalResponse: {role: 'model', parts: [{text: 'Echo: hello'}]},
          },
        ],
        sessionInput: {appName: '', userId: '', state: {foo: 'bar'}},
      };

      const results: EvalResult[] = [];
      for await (const res of runEvals(
        {structured_set: [structuredCase]},
        new DeterministicEvalAgent(),
      )) {
        results.push(res);
      }

      expect(results[0].session_details?.appName).toBe('EvaluationGenerator');
      expect(results[0].user_id).toBe('test_user_id');
      expect(results[0].session_details?.state['foo']).toBe('bar');
    });

    it('closes the runner event generator via return when next rejects', async () => {
      const returnSpy = vi.fn(
        async (): Promise<IteratorResult<Event, void>> => ({
          value: undefined,
          done: true,
        }),
      );
      const customGenerator: AsyncGenerator<Event, void, undefined> = {
        next: async () => {
          throw new Error('inference stream failure');
        },
        return: returnSpy,
        throw: async (error: unknown) => {
          throw error;
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      const runAsyncSpy = vi
        .spyOn(Runner.prototype, 'runAsync')
        .mockReturnValue(customGenerator);

      try {
        const evalGenerator = runEvals({
          evalCasesByEvalSetId: {
            failingSet: [
              {
                evalId: 'failingCase',
                conversation: [
                  {
                    userContent: {role: 'user', parts: [{text: 'hello'}]},
                    finalResponse: {role: 'model', parts: [{text: 'world'}]},
                  },
                ],
              },
            ],
          },
          rootAgent: new DeterministicEvalAgent(),
        });

        await expect(evalGenerator.next()).rejects.toThrow(
          'inference stream failure',
        );
        expect(returnSpy).toHaveBeenCalledTimes(1);
        expect(returnSpy).toHaveBeenCalledWith(undefined);
      } finally {
        runAsyncSpy.mockRestore();
      }
    });

    it('rejects scenario-only EvalCase objects lacking a static conversation', async () => {
      const gen = runEvals({
        evalCasesByEvalSetId: {
          scenarioSet: [
            {
              evalId: 'scenarioCase',
              conversationScenario: {
                startingPrompt: 'hello',
                conversationPlan: 'ask about the weather',
              },
            },
          ],
        },
        rootAgent: new DeterministicEvalAgent(),
      });

      await expect(gen.next()).rejects.toThrow(
        new InputValidationError(
          "EvalCase 'scenarioCase' uses conversationScenario without a static conversation, which is not yet supported by runEvals.",
        ),
      );
    });

    it('rejects EvalCase objects lacking both conversation and conversationScenario', async () => {
      const gen = runEvals({
        evalCasesByEvalSetId: {
          emptySet: [{evalId: 'emptyCase'}],
        },
        rootAgent: new DeterministicEvalAgent(),
      });

      await expect(gen.next()).rejects.toThrow(
        new InputValidationError(
          "EvalCase 'emptyCase' must provide a conversation to run with runEvals.",
        ),
      );
    });

    it('applies EVAL_CLIENT_LABEL during evaluation and preserves active outer client labels', async () => {
      const recordedLabels: string[][] = [];
      class LabelRecordingFakeLlm extends BaseLlm {
        constructor() {
          super({model: 'label-recording-fake-model'});
        }

        override async *generateContentAsync(
          _llmRequest: LlmRequest,
        ): AsyncGenerator<LlmResponse, void> {
          recordedLabels.push(getClientLabels());
          yield {
            content: {role: 'model', parts: [{text: 'done'}]},
            turnComplete: true,
          };
        }

        override async connect(): Promise<BaseLlmConnection> {
          throw new Error('Live connection is not supported.');
        }
      }

      const evalAgent = new LlmAgent({
        name: 'labelEvalAgent',
        model: new LabelRecordingFakeLlm(),
      });
      const evalCasesByEvalSetId: Record<string, EvalEntry[]> = {
        'label-eval-set': [
          {
            name: 'labelCase',
            data: [
              {
                query: 'hello',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'done',
              },
            ],
          },
        ],
      };

      for await (const _res of runEvals({
        evalCasesByEvalSetId,
        rootAgent: evalAgent,
      })) {
        // Consume eval results.
      }

      expect(recordedLabels).toHaveLength(1);
      expect(recordedLabels[0]).toContain(EVAL_CLIENT_LABEL);
      expect(getClientLabels()).not.toContain(EVAL_CLIENT_LABEL);

      await runWithClientLabel('custom-outer/1.0', async () => {
        for await (const _res of runEvals({
          evalCasesByEvalSetId,
          rootAgent: evalAgent,
        })) {
          // Consume eval results.
        }
      });

      expect(recordedLabels).toHaveLength(2);
      expect(recordedLabels[1]).toContain('custom-outer/1.0');
      expect(recordedLabels[1]).not.toContain(EVAL_CLIENT_LABEL);
      expect(getClientLabels()).not.toContain('custom-outer/1.0');
      expect(getClientLabels()).not.toContain(EVAL_CLIENT_LABEL);
    });
  });

  describe('LocalEvalSetResultsManager', () => {
    const sampleCaseResult: EvalCaseResult = {
      eval_set_id: 'test_eval_set',
      eval_id: 'case1',
      final_eval_status: EvalStatus.PASSED,
      overall_eval_metric_results: [],
      eval_metric_result_per_invocation: [],
      session_id: 'session1',
      user_id: 'user1',
    };

    it('saves an eval set result to the eval history folder and loads it back', () => {
      const agentsDir = path.join(tempDir, 'agents');
      fs.mkdirSync(agentsDir, {recursive: true});
      const manager = new LocalEvalSetResultsManager(agentsDir);

      const saved = manager.saveEvalSetResult({
        appName: 'test_app',
        evalSetId: 'test_eval_set',
        evalCaseResults: [sampleCaseResult],
      });

      const expectedFile = path.join(
        agentsDir,
        'test_app',
        '.adk',
        'eval_history',
        `${saved.evalSetResultName}.evalset_result.json`,
      );
      expect(fs.existsSync(expectedFile)).toBe(true);

      const retrieved = manager.getEvalSetResult(
        'test_app',
        saved.evalSetResultName,
      );
      expect(retrieved.evalSetResultId).toBe(saved.evalSetResultId);
      expect(retrieved.evalSetId).toBe('test_eval_set');
      expect(retrieved.evalCaseResults).toHaveLength(1);
      expect(retrieved.evalCaseResults[0].evalId).toBe('case1');
      expect(retrieved.evalCaseResults[0].evalSetId).toBe('test_eval_set');
      expect(retrieved.evalCaseResults[0].finalEvalStatus).toBe(
        EvalStatus.PASSED,
      );
      expect(retrieved.evalCaseResults[0].sessionId).toBe('session1');
      expect(retrieved.evalCaseResults[0].userId).toBe('user1');
      expect(Object.keys(retrieved.evalCaseResults[0]).sort()).toEqual([
        'evalId',
        'evalMetricResultPerInvocation',
        'evalSetId',
        'finalEvalStatus',
        'overallEvalMetricResults',
        'sessionId',
        'userId',
      ]);

      const stored = JSON.parse(fs.readFileSync(expectedFile, 'utf-8'));
      expect(Object.keys(stored).sort()).toEqual([
        'creationTimestamp',
        'evalCaseResults',
        'evalSetId',
        'evalSetResultId',
        'evalSetResultName',
      ]);
      expect(Object.keys(stored.evalCaseResults[0]).sort()).toEqual([
        'evalId',
        'evalMetricResultPerInvocation',
        'evalSetId',
        'finalEvalStatus',
        'overallEvalMetricResults',
        'sessionId',
        'userId',
      ]);
    });

    it('saves and loads eval case results with optional deprecated fields populated', () => {
      const agentsDir = path.join(tempDir, 'agents_deprecated');
      fs.mkdirSync(agentsDir, {recursive: true});
      const manager = new LocalEvalSetResultsManager(agentsDir);

      const legacyCaseResult: EvalCaseResult = {
        eval_set_file: 'legacy_file',
        eval_set_id: 'test_eval_set',
        eval_id: 'case_legacy',
        final_eval_status: EvalStatus.PASSED,
        eval_metric_results: [],
        overall_eval_metric_results: [],
        eval_metric_result_per_invocation: [],
        session_id: 'session_legacy',
        user_id: 'user_legacy',
      };

      const saved = manager.saveEvalSetResult({
        appName: 'test_app',
        evalSetId: 'test_eval_set',
        evalCaseResults: [legacyCaseResult],
      });

      const retrieved = manager.getEvalSetResult(
        'test_app',
        saved.evalSetResultName,
      );
      expect(retrieved.evalCaseResults[0].evalSetFile).toBe('legacy_file');
      expect(retrieved.evalCaseResults[0].evalMetricResults).toEqual([]);
      expect(retrieved.evalCaseResults[0].evalSetId).toBe('test_eval_set');
    });

    it('loads a legacy eval set result file that holds double-encoded JSON', () => {
      const agentsDir = path.join(tempDir, 'agents');
      const historyDir = path.join(
        agentsDir,
        'test_app',
        '.adk',
        'eval_history',
      );
      fs.mkdirSync(historyDir, {recursive: true});
      const manager = new LocalEvalSetResultsManager(agentsDir);

      const resultObj = createEvalSetResult({
        appName: 'test_app',
        evalSetId: 'test_eval_set',
        evalCaseResults: [sampleCaseResult],
        creationTimestamp: 123.0,
      });
      const filePath = path.join(
        historyDir,
        `${resultObj.evalSetResultName}.evalset_result.json`,
      );
      const doubleEncoded = JSON.stringify(JSON.stringify(resultObj));
      fs.writeFileSync(filePath, doubleEncoded, 'utf-8');

      const retrieved = manager.getEvalSetResult(
        'test_app',
        resultObj.evalSetResultName,
      );
      expect(retrieved).toEqual(resultObj);
    });

    it('throws NotFoundError when the eval set result does not exist', () => {
      const manager = new LocalEvalSetResultsManager(tempDir);
      expect(() =>
        manager.getEvalSetResult('test_app', 'non_existent_id'),
      ).toThrow(NotFoundError);
    });

    it('lists only the eval set results saved for the requested app', () => {
      const agentsDir = path.join(tempDir, 'agents');
      const manager = new LocalEvalSetResultsManager(agentsDir);

      expect(manager.listEvalSetResults('test_app')).toEqual([]);

      const first = manager.saveEvalSetResult({
        appName: 'test_app',
        evalSetId: 'set_a',
        evalCaseResults: [sampleCaseResult],
      });
      const second = manager.saveEvalSetResult({
        appName: 'test_app',
        evalSetId: 'set_b',
        evalCaseResults: [sampleCaseResult],
      });
      manager.saveEvalSetResult({
        appName: 'other_app',
        evalSetId: 'set_c',
        evalCaseResults: [sampleCaseResult],
      });

      const listed = manager.listEvalSetResults('test_app');
      expect(new Set(listed)).toEqual(
        new Set([first.evalSetResultName, second.evalSetResultName]),
      );
    });

    it.each(['', '.', '..', 'foo/bar', 'foo\\bar', 'C:evil', 'foo\x00bar'])(
      'rejects invalid path segment %j across save, get, and list',
      (invalid) => {
        const manager = new LocalEvalSetResultsManager(tempDir);
        expect(() => validatePathSegment(invalid, 'test_field')).toThrow(
          InputValidationError,
        );
        expect(() =>
          manager.saveEvalSetResult({
            appName: invalid,
            evalSetId: 'valid_set',
            evalCaseResults: [sampleCaseResult],
          }),
        ).toThrow(InputValidationError);
        expect(() =>
          manager.saveEvalSetResult({
            appName: 'valid_app',
            evalSetId: invalid,
            evalCaseResults: [sampleCaseResult],
          }),
        ).toThrow(InputValidationError);
        expect(() => manager.getEvalSetResult(invalid, 'valid_result')).toThrow(
          InputValidationError,
        );
        expect(() => manager.getEvalSetResult('valid_app', invalid)).toThrow(
          InputValidationError,
        );
        expect(() => manager.listEvalSetResults(invalid)).toThrow(
          InputValidationError,
        );
      },
    );

    it('replaces slashes in the eval set result name', () => {
      const created = createEvalSetResult({
        appName: 'my/app',
        evalSetId: 'my_set',
        evalCaseResults: [],
        creationTimestamp: 456,
      });
      expect(created.evalSetResultName).toBe('my_app_my_set_456');
    });

    it('parses snake_case keys and rejects incomplete or invalid JSON', () => {
      const snakePayload = JSON.stringify({
        eval_set_result_id: 'app_set_1',
        eval_set_result_name: 'app_set_1',
        eval_set_id: 'set_1',
        eval_case_results: [sampleCaseResult],
        creation_timestamp: 100,
      });
      const parsed = parseEvalSetResultJson(snakePayload);
      expect(parsed.evalSetResultId).toBe('app_set_1');
      expect(parsed.evalSetId).toBe('set_1');
      expect(parsed.creationTimestamp).toBe(100);

      expect(() =>
        parseEvalSetResultJson('{"unexpected_field": "value"}'),
      ).toThrow(/missing evalSetResultId or evalSetId/);
      expect(() => parseEvalSetResultJson('not valid json {')).toThrow();
    });
  });

  describe('convertEvalSetToSchema', () => {
    it('converts a complete legacy eval set with tool uses, intermediate responses, and initial session', () => {
      const evalSetId = 'test_eval_set';
      const evalSetInJsonFormat = [
        {
          name: 'roll_17_sided_dice_twice',
          data: [
            {
              query: 'What can you do?',
              expected_tool_use: [],
              expected_intermediate_agent_responses: [],
              reference:
                'I can roll dice of different sizes and check if a number is prime. I can also use multiple tools in parallel.\n',
            },
            {
              query: 'Roll a 17 sided dice twice for me',
              expected_tool_use: [
                {tool_name: 'roll_die', tool_input: {sides: 17}},
                {tool_name: 'roll_die', tool_input: {sides: 17}},
              ],
              expected_intermediate_agent_responses: [
                {author: 'agent1', text: 'thought1'},
              ],
              reference:
                'I have rolled a 17 sided die twice. The first roll was 13 and the second roll was 4.\n',
            },
          ],
          initial_session: {
            state: {},
            app_name: 'hello_world',
            user_id: 'user',
          },
        },
      ];

      const evalSet = convertEvalSetToSchema(evalSetId, evalSetInJsonFormat);

      expect(evalSet.evalSetId).toBe(evalSetId);
      expect(evalSet.evalCases).toHaveLength(1);
      expect(evalSet.evalCases[0].evalId).toBe('roll_17_sided_dice_twice');
      expect(evalSet.evalCases[0].conversation).toHaveLength(2);
      expect(evalSet.evalCases[0].sessionInput?.appName).toBe('hello_world');
      expect(
        evalSet.evalCases[0].conversation?.[1]?.intermediateData?.toolUses,
      ).toHaveLength(2);
      expect(
        evalSet.evalCases[0].conversation?.[1]?.intermediateData
          ?.intermediateResponses,
      ).toEqual([['agent1', [{text: 'thought1'}]]]);
    });

    it('converts a minimal legacy eval set with only query and reference', () => {
      const evalSet = convertEvalSetToSchema('test_eval_set', [
        {
          name: 'minimal_case',
          data: [{query: 'Hello', reference: 'World'}],
        },
      ]);

      expect(evalSet.evalSetId).toBe('test_eval_set');
      expect(evalSet.evalCases).toHaveLength(1);
      expect(evalSet.evalCases[0].evalId).toBe('minimal_case');
      expect(evalSet.evalCases[0].conversation).toHaveLength(1);
      expect(
        evalSet.evalCases[0].conversation?.[0]?.userContent.parts?.[0]?.text,
      ).toBe('Hello');
      expect(
        evalSet.evalCases[0].conversation?.[0]?.finalResponse?.parts?.[0]?.text,
      ).toBe('World');
    });

    it('preserves empty toolUses and intermediateResponses arrays', () => {
      const evalSet = convertEvalSetToSchema('test_eval_set', [
        {
          name: 'empty_lists',
          data: [
            {
              query: 'Test',
              reference: 'Test Ref',
              expected_tool_use: [],
              expected_intermediate_agent_responses: [],
            },
          ],
        },
      ]);

      expect(evalSet.evalSetId).toBe('test_eval_set');
      expect(evalSet.evalCases).toHaveLength(1);
      expect(
        evalSet.evalCases[0].conversation?.[0]?.intermediateData?.toolUses,
      ).toEqual([]);
      expect(
        evalSet.evalCases[0].conversation?.[0]?.intermediateData
          ?.intermediateResponses,
      ).toEqual([]);
    });

    it('omits sessionInput when initial_session is an empty object', () => {
      const evalSet = convertEvalSetToSchema('test_eval_set', [
        {
          name: 'empty_session',
          data: [{query: 'Test', reference: 'Test Ref'}],
          initial_session: {},
        },
      ]);

      expect(evalSet.evalSetId).toBe('test_eval_set');
      expect(evalSet.evalCases[0].sessionInput).toBeUndefined();
    });

    it('keeps mock_tool_output as a tool response linked to its tool use by id', () => {
      const evalSet = convertEvalSetToSchema('test_eval_set', [
        {
          name: 'mocked_case',
          data: [
            {
              query: 'check item',
              reference: 'done',
              expected_tool_use: [
                {
                  tool_name: 'lookup_item',
                  tool_input: {id: 42},
                  mock_tool_output: 'mocked_value_42',
                },
                {tool_name: 'other_tool', tool_input: {}},
              ],
            },
          ],
        },
      ]);

      const intermediateData =
        evalSet.evalCases[0].conversation?.[0]?.intermediateData;
      const [mockedToolUse, plainToolUse] = intermediateData?.toolUses ?? [];
      expect(mockedToolUse.id).toEqual(expect.any(String));
      expect(plainToolUse.id).toBeUndefined();
      expect(intermediateData?.toolResponses).toEqual([
        {
          id: mockedToolUse.id,
          name: 'lookup_item',
          response: {result: 'mocked_value_42'},
        },
      ]);
    });

    it('throws InputValidationError when legacy eval set data has invalid field types', () => {
      const invalidFormat = [
        {
          name: 123,
          data: [
            {
              query: 456,
              reference: 789,
              expected_tool_use: [{tool_name: 123, tool_input: 456}],
              expected_intermediate_agent_responses: [{author: 123, text: 456}],
            },
          ],
          initial_session: {
            state: 'invalid',
            app_name: 123,
            user_id: 456,
          },
        },
      ];

      expect(() =>
        convertEvalSetToSchema('test_eval_set', invalidFormat),
      ).toThrow(InputValidationError);
    });
  });

  describe('loadEvalSetFromFile', () => {
    it('loads a structured EvalSet file in the new format', () => {
      const evalSet: EvalSet = {
        evalSetId: 'new_format_eval_set',
        evalCases: [
          {
            evalId: 'new_format_case',
            conversation: [
              {
                invocationId: 'inv-1',
                userContent: {parts: [{text: 'New Format Query'}]},
                finalResponse: {parts: [{text: 'New Format Reference'}]},
                creationTimestamp: 100,
              },
            ],
            creationTimestamp: 100,
          },
        ],
        creationTimestamp: 100,
      };
      const filePath = path.join(tempDir, 'new_format.json');
      fs.writeFileSync(filePath, JSON.stringify(evalSet), 'utf-8');

      const loaded = loadEvalSetFromFile(filePath, 'new_format_eval_set');
      expect(loaded).toEqual(evalSet);
    });

    it('leaves out invocationId and creationTimestamp when the file omits them', () => {
      const filePath = path.join(tempDir, 'no_optional_fields.json');
      fs.writeFileSync(
        filePath,
        JSON.stringify({
          evalSetId: 'sparse_set',
          evalCases: [
            {
              evalId: 'sparse_case',
              conversation: [{userContent: {parts: [{text: 'Query'}]}}],
            },
          ],
        }),
        'utf-8',
      );

      const loaded = loadEvalSetFromFile(filePath, 'sparse_set');
      expect(loaded).not.toHaveProperty('creationTimestamp');
      expect(loaded.evalCases[0]).not.toHaveProperty('creationTimestamp');
      expect(loaded.evalCases[0].conversation).toHaveLength(1);
      expect(loaded.evalCases[0].conversation?.[0]).not.toHaveProperty(
        'invocationId',
      );
      expect(loaded.evalCases[0].conversation?.[0]).not.toHaveProperty(
        'creationTimestamp',
      );
    });

    it('loads and converts an eval set file in the legacy array format', () => {
      const oldFormatJson = [
        {
          name: 'old_format_case',
          data: [
            {query: 'Old Format Query', reference: 'Old Format Reference'},
          ],
        },
      ];
      const filePath = path.join(tempDir, 'old_format.json');
      fs.writeFileSync(filePath, JSON.stringify(oldFormatJson), 'utf-8');

      const loaded = loadEvalSetFromFile(filePath, 'old_format_eval_set');
      expect(loaded.evalSetId).toBe('old_format_eval_set');
      expect(loaded.name).toBe('old_format_eval_set');
      expect(loaded.evalCases).toHaveLength(1);
      expect(loaded.evalCases[0].evalId).toBe('old_format_case');
      expect(
        loaded.evalCases[0].conversation?.[0]?.userContent.parts?.[0]?.text,
      ).toBe('Old Format Query');
      expect(
        loaded.evalCases[0].conversation?.[0]?.finalResponse?.parts?.[0]?.text,
      ).toBe('Old Format Reference');
    });

    it('throws when the eval set file does not exist', () => {
      expect(() =>
        loadEvalSetFromFile(
          path.join(tempDir, 'nonexistent_file.json'),
          'test_eval_set',
        ),
      ).toThrow();
    });

    it('throws SyntaxError when the file contains invalid JSON', () => {
      const filePath = path.join(tempDir, 'invalid.json');
      fs.writeFileSync(filePath, 'invalid json', 'utf-8');

      expect(() => loadEvalSetFromFile(filePath, 'test_eval_set')).toThrow(
        SyntaxError,
      );
    });

    it('throws InputValidationError when JSON matches neither EvalSet nor legacy array', () => {
      const filePath = path.join(tempDir, 'invalid_data.json');
      fs.writeFileSync(filePath, '{"invalid": "data"}', 'utf-8');

      expect(() => loadEvalSetFromFile(filePath, 'test_eval_set')).toThrow(
        InputValidationError,
      );
    });
  });

  describe('LocalEvalSetsManager', () => {
    it('creates an eval set file and loads it back with getEvalSet', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      const created = manager.createEvalSet('test_app', 'test_eval_set');

      expect(created.evalSetId).toBe('test_eval_set');
      expect(created.evalCases).toEqual([]);

      const loaded = manager.getEvalSet('test_app', 'test_eval_set');
      expect(loaded).toEqual(created);
    });

    it('throws InputValidationError when the eval set already exists', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');
      manager.addEvalCase('test_app', 'test_eval_set', {
        evalId: 'kept_case',
        conversation: [],
      });

      expect(() => manager.createEvalSet('test_app', 'test_eval_set')).toThrow(
        new InputValidationError(
          'EvalSet test_eval_set already exists for app test_app.',
        ),
      );
      expect(
        manager.getEvalCase('test_app', 'test_eval_set', 'kept_case'),
      ).toBeDefined();
    });

    it('rewrites a legacy file as a structured EvalSet and keeps its mock tool outputs', () => {
      const appDir = path.join(tempDir, 'test_app');
      fs.mkdirSync(appDir, {recursive: true});
      const legacyEntries: EvalEntry[] = [
        {
          name: 'legacy_case',
          data: [
            {
              query: 'check item',
              expected_tool_use: [
                {
                  tool_name: 'lookup_item',
                  tool_input: {id: 42},
                  mock_tool_output: 'mocked_value_42',
                },
              ],
              expected_intermediate_agent_responses: [],
              reference: 'done',
            },
          ],
        },
      ];
      const filePath = path.join(appDir, 'legacy_set.evalset.json');
      fs.writeFileSync(filePath, JSON.stringify(legacyEntries), 'utf-8');

      const manager = new LocalEvalSetsManager(tempDir);
      manager.addEvalCase('test_app', 'legacy_set', {
        evalId: 'new_case',
        conversation: [],
      });

      const rewritten = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      expect(Array.isArray(rewritten)).toBe(false);
      expect(rewritten.evalSetId).toBe('legacy_set');
      const legacyCase = manager.getEvalCase(
        'test_app',
        'legacy_set',
        'legacy_case',
      );
      const intermediateData = legacyCase?.conversation?.[0]?.intermediateData;
      expect(intermediateData?.toolResponses).toEqual([
        {
          id: intermediateData?.toolUses[0].id,
          name: 'lookup_item',
          response: {result: 'mocked_value_42'},
        },
      ]);
    });

    it('returns undefined when getEvalSet is called for a missing eval set', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      expect(manager.getEvalSet('test_app', 'test_eval_set')).toBeUndefined();
    });

    it('throws InputValidationError when creating an eval set with an invalid ID', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      expect(() => manager.createEvalSet('test_app', 'invalid-id')).toThrow(
        InputValidationError,
      );
    });

    it('lists eval set IDs in sorted order and ignores non-evalset files', () => {
      const appDir = path.join(tempDir, 'test_app');
      fs.mkdirSync(appDir, {recursive: true});
      fs.writeFileSync(path.join(appDir, 'eval_set_2.evalset.json'), '{}');
      fs.writeFileSync(path.join(appDir, 'eval_set_1.evalset.json'), '{}');
      fs.writeFileSync(path.join(appDir, 'not_an_eval_set.txt'), 'hello');

      const manager = new LocalEvalSetsManager(tempDir);
      expect(manager.listEvalSets('test_app')).toEqual([
        'eval_set_1',
        'eval_set_2',
      ]);
    });

    it('adds an eval case and retrieves it with getEvalCase', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');

      const mockEvalCase: EvalCase = {
        evalId: 'test_eval_case',
        conversation: [],
        creationTimestamp: 100,
      };
      manager.addEvalCase('test_app', 'test_eval_set', mockEvalCase);

      const retrieved = manager.getEvalCase(
        'test_app',
        'test_eval_set',
        'test_eval_case',
      );
      expect(retrieved).toEqual(mockEvalCase);
    });

    it('throws NotFoundError when adding a case to a missing eval set', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      expect(() =>
        manager.addEvalCase('test_app', 'test_eval_set', {
          evalId: 'test_eval_case',
          conversation: [],
        }),
      ).toThrow(NotFoundError);
    });

    it('throws InputValidationError when adding a duplicate eval case ID', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');
      const mockEvalCase: EvalCase = {
        evalId: 'test_eval_case',
        conversation: [],
      };
      manager.addEvalCase('test_app', 'test_eval_set', mockEvalCase);

      expect(() =>
        manager.addEvalCase('test_app', 'test_eval_set', mockEvalCase),
      ).toThrow(
        /Eval id `test_eval_case` already exists in `test_eval_set` eval set\./,
      );
    });

    it('returns undefined when getEvalCase cannot find the eval set or eval case', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      expect(
        manager.getEvalCase('test_app', 'missing_set', 'test_eval_case'),
      ).toBeUndefined();

      manager.createEvalSet('test_app', 'test_eval_set');
      expect(
        manager.getEvalCase('test_app', 'test_eval_set', 'missing_case'),
      ).toBeUndefined();
    });

    it('updates an existing eval case in the eval set', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');
      manager.addEvalCase('test_app', 'test_eval_set', {
        evalId: 'test_eval_case',
        conversation: [],
        creationTimestamp: 456,
      });
      manager.addEvalCase('test_app', 'test_eval_set', {
        evalId: 'second_eval_case',
        conversation: [],
        creationTimestamp: 789,
      });

      const updatedEvalCase: EvalCase = {
        evalId: 'test_eval_case',
        conversation: [
          {
            invocationId: 'inv-updated',
            userContent: {role: 'user', parts: [{text: 'Updated query'}]},
            finalResponse: {role: 'model', parts: [{text: 'Updated answer'}]},
            creationTimestamp: 123,
          },
        ],
        creationTimestamp: 123,
      };
      manager.updateEvalCase('test_app', 'test_eval_set', updatedEvalCase);

      expect(
        manager.getEvalCase('test_app', 'test_eval_set', 'test_eval_case'),
      ).toEqual(updatedEvalCase);
      expect(
        manager
          .getEvalSet('test_app', 'test_eval_set')
          ?.evalCases.map((c) => c.evalId),
      ).toEqual(['test_eval_case', 'second_eval_case']);
    });

    it('throws NotFoundError when updating a nonexistent eval case', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');

      expect(() =>
        manager.updateEvalCase('test_app', 'test_eval_set', {
          evalId: 'missing_case',
          conversation: [],
        }),
      ).toThrow(
        /Eval Set `test_eval_set` or Eval id `missing_case` not found\./,
      );
    });

    it('deletes an existing eval case from the eval set', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');
      manager.addEvalCase('test_app', 'test_eval_set', {
        evalId: 'test_eval_case',
        conversation: [],
      });

      manager.deleteEvalCase('test_app', 'test_eval_set', 'test_eval_case');

      expect(
        manager.getEvalCase('test_app', 'test_eval_set', 'test_eval_case'),
      ).toBeUndefined();
      expect(
        manager.getEvalSet('test_app', 'test_eval_set')?.evalCases,
      ).toEqual([]);
    });

    it('throws NotFoundError when deleting a nonexistent eval case', () => {
      const manager = new LocalEvalSetsManager(tempDir);
      manager.createEvalSet('test_app', 'test_eval_set');

      expect(() =>
        manager.deleteEvalCase('test_app', 'test_eval_set', 'missing_case'),
      ).toThrow(
        /Eval Set `test_eval_set` or Eval id `missing_case` not found\./,
      );
    });
  });

  describe('normalizeEvalCase, parseConversationScenariosJson, and parseSessionInputJson', () => {
    it('normalizes camelCase and snake_case conversationScenario eval cases without setting conversation', () => {
      const camelCase = normalizeEvalCase({
        evalId: 'scenarioCamel',
        conversationScenario: {
          startingPrompt: 'Hi',
          conversationPlan: 'Ask for help',
        },
      });
      expect(camelCase).toEqual({
        evalId: 'scenarioCamel',
        conversationScenario: {
          startingPrompt: 'Hi',
          conversationPlan: 'Ask for help',
        },
      });
      expect('conversation' in camelCase).toBe(false);

      const snakeCase = normalizeEvalCase({
        eval_id: 'scenarioSnake',
        conversation_scenario: {
          starting_prompt: 'Hello',
          conversation_plan: 'Book a trip',
        },
      });
      expect(snakeCase).toEqual({
        evalId: 'scenarioSnake',
        conversationScenario: {
          startingPrompt: 'Hello',
          conversationPlan: 'Book a trip',
        },
      });
      expect('conversation' in snakeCase).toBe(false);
    });

    it('enforces the XOR constraint and prefers camelCase keys via nullish coalescing', () => {
      expect(() => normalizeEvalCase({evalId: 'missingBoth'})).toThrow(
        new InputValidationError(
          'Exactly one of conversation and conversationScenario must be provided in an EvalCase.',
        ),
      );

      expect(() =>
        normalizeEvalCase({
          evalId: 'bothProvided',
          conversation: [],
          conversationScenario: {
            startingPrompt: 'Hi',
            conversationPlan: 'Plan',
          },
        }),
      ).toThrow(
        new InputValidationError(
          'Exactly one of conversation and conversationScenario must be provided in an EvalCase.',
        ),
      );

      expect(
        normalizeEvalCase({
          evalId: 'camelWins',
          conversationScenario: {
            startingPrompt: 'Hi',
            conversationPlan: 'Plan A',
          },
          conversation_scenario: {
            starting_prompt: 'Hey',
            conversation_plan: 'Plan B',
          },
        }),
      ).toEqual({
        evalId: 'camelWins',
        conversationScenario: {
          startingPrompt: 'Hi',
          conversationPlan: 'Plan A',
        },
      });

      expect(() =>
        normalizeEvalCase({
          evalId: 'invalidField',
          conversationScenario: {
            startingPrompt: 123,
            conversationPlan: 'Plan',
          },
        }),
      ).toThrow(InputValidationError);
    });

    it('parses ConversationScenarios JSON in camelCase and snake_case and rejects invalid payloads', () => {
      const scenario: ConversationScenario = {
        startingPrompt: 'hello',
        conversationPlan: 'world',
      };
      const expected: ConversationScenarios = {scenarios: [scenario]};

      expect(parseConversationScenariosJson(JSON.stringify(expected))).toEqual(
        expected,
      );
      expect(
        parseConversationScenariosJson(
          JSON.stringify({
            scenarios: [{starting_prompt: 'hello', conversation_plan: 'world'}],
          }),
        ),
      ).toEqual(expected);
      expect(parseConversationScenariosJson('{}')).toEqual({scenarios: []});

      expect(() => parseConversationScenariosJson('not json')).toThrow(
        InputValidationError,
      );
      expect(() => parseConversationScenariosJson('[]')).toThrow(
        InputValidationError,
      );
      expect(() =>
        parseConversationScenariosJson('{"scenarios": "nope"}'),
      ).toThrow(InputValidationError);
      expect(() =>
        parseConversationScenariosJson(
          '{"scenarios": [{"startingPrompt": "a"}]}',
        ),
      ).toThrow(InputValidationError);
    });

    it('parses EvalSessionInput JSON and validates required fields and state', () => {
      expect(
        parseSessionInputJson(
          JSON.stringify({
            appName: 'myApp',
            userId: 'user-1',
            state: {locale: 'en-US'},
          }),
        ),
      ).toEqual({
        appName: 'myApp',
        userId: 'user-1',
        state: {locale: 'en-US'},
      });

      expect(
        parseSessionInputJson(
          JSON.stringify({app_name: 'myApp', user_id: 'user-1'}),
        ),
      ).toEqual({
        appName: 'myApp',
        userId: 'user-1',
        state: {},
      });

      expect(() => parseSessionInputJson('{bad')).toThrow(InputValidationError);
      expect(() => parseSessionInputJson('[]')).toThrow(InputValidationError);
      expect(() =>
        parseSessionInputJson(JSON.stringify({userId: 'user-1'})),
      ).toThrow(InputValidationError);
      expect(() =>
        parseSessionInputJson(JSON.stringify({appName: 'myApp'})),
      ).toThrow(InputValidationError);
      expect(() =>
        parseSessionInputJson(
          JSON.stringify({appName: 'myApp', userId: 'user-1', state: []}),
        ),
      ).toThrow(InputValidationError);
    });
  });

  describe('evaluation API request and response types', () => {
    it('verifies CreateEvalSetRequest, RunEvalRequest, and response type alignment with local eval managers', () => {
      const setsManager = new LocalEvalSetsManager(tempDir);
      const resultsManager = new LocalEvalSetResultsManager(tempDir);
      const createRequest: CreateEvalSetRequest = {
        evalSet: {evalSetId: 'evalSetOne', evalCases: []},
      };
      const createdSet = setsManager.createEvalSet(
        'testApp',
        createRequest.evalSet.evalSetId,
      );
      const listSetsResponse: ListEvalSetsResponse = {
        evalSetIds: setsManager.listEvalSets('testApp'),
      };

      const requestWithCaseIds: RunEvalRequest = {
        evalIds: ['case-1'],
        evalCaseIds: ['case-1'],
        evalMetrics: [{metric_name: TOOL_TRAJECTORY_SCORE_KEY, threshold: 1.0}],
      };
      const requestWithLegacyIds: RunEvalRequest = {
        evalIds: ['case-1'],
        evalMetrics: [{metric_name: RESPONSE_MATCH_SCORE_KEY, threshold: 0.8}],
      };
      const targetEvalId =
        requestWithCaseIds.evalCaseIds?.[0] ?? requestWithLegacyIds.evalIds[0];
      const savedResult = resultsManager.saveEvalSetResult({
        appName: 'testApp',
        evalSetId: createdSet.evalSetId,
        evalCaseResults: [
          {
            evalSetId: createdSet.evalSetId,
            evalId: targetEvalId,
            finalEvalStatus: EvalStatus.PASSED,
            overallEvalMetricResults: [],
            evalMetricResultPerInvocation: [],
            sessionId: 'sess-1',
            userId: 'user-1',
          },
        ],
      });
      const loadedResult = resultsManager.getEvalSetResult(
        'testApp',
        savedResult.evalSetResultName,
      );
      const runResponse: RunEvalResponse = {
        runEvalResults: loadedResult.evalCaseResults,
      };
      const listResultsResponse: ListEvalResultsResponse = {
        evalResultIds: resultsManager.listEvalSetResults('testApp'),
      };

      expect(createdSet.evalSetId).toBe(createRequest.evalSet.evalSetId);
      expect(listSetsResponse.evalSetIds).toEqual(['evalSetOne']);
      expect(runResponse.runEvalResults).toHaveLength(1);
      expect(runResponse.runEvalResults[0]?.evalId).toBe('case-1');
      expect(runResponse.runEvalResults[0]?.finalEvalStatus).toBe(
        EvalStatus.PASSED,
      );
      expect(listResultsResponse.evalResultIds).toEqual([
        savedResult.evalSetResultId,
      ]);
    });
  });

  describe('prettyPrintEvalResult', () => {
    it('prints overall status, metric lines, formatted tool calls, and aligned invocation details', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const evalResult: EvalCaseResult = {
          eval_set_id: 'eval-set-1',
          eval_id: 'case-1',
          final_eval_status: EvalStatus.PASSED,
          overall_eval_metric_results: [
            {
              metric_name: TOOL_TRAJECTORY_SCORE_KEY,
              threshold: 1,
              score: 1,
              eval_status: EvalStatus.PASSED,
            },
            {
              metric_name: RESPONSE_MATCH_SCORE_KEY,
              threshold: 0.8,
              score: undefined,
              eval_status: EvalStatus.NOT_EVALUATED,
            },
          ],
          eval_metric_result_per_invocation: [
            {
              actual_invocation: {
                query: 'Turn off device-2.',
                expected_tool_use: [
                  {
                    tool_name: 'setDeviceInfo',
                    tool_input: {deviceId: 'device-2', status: 'OFF'},
                  },
                ],
                expected_intermediate_agent_responses: [],
                reference: '',
              },
              expected_invocation: {
                query: 'Turn off device-2.',
                expected_tool_use: [
                  {
                    tool_name: 'listDevices',
                    tool_input: {},
                  },
                ],
                expected_intermediate_agent_responses: [],
                reference: 'Done.',
              },
              eval_metric_results: [
                {
                  metric_name: TOOL_TRAJECTORY_SCORE_KEY,
                  threshold: 1,
                  score: 1,
                  eval_status: EvalStatus.PASSED,
                },
                {
                  metric_name: RESPONSE_MATCH_SCORE_KEY,
                  threshold: 0.8,
                  score: undefined,
                  eval_status: EvalStatus.NOT_EVALUATED,
                },
              ],
            },
          ],
          session_id: 'sess-1',
        };

        prettyPrintEvalResult(evalResult);

        const out = stdoutChunks.join('');
        expect(out).toContain('Eval Set Id: eval-set-1\n');
        expect(out).toContain('Eval Id: case-1\n');
        expect(out).toContain('Overall Eval Status: PASSED\n');
        expect(out).toContain(
          'Metric: tool_trajectory_avg_score, Status: PASSED, Score: 1, Threshold: 1\n',
        );
        expect(out).toContain(
          'Metric: response_match_score, Status: NOT_EVALUATED, Score: N/A, Threshold: 0.8\n',
        );
        const details = out.split('Invocation Details:\n')[1];
        expect(details).toBeDefined();
        expect(details).toContain(
          [
            '',
            'Invocation 1 of 1',
            '  prompt:                     Turn off device-2.',
            '  expected_response:          Done.',
            '  actual_response:            (none)',
            '  expected_tool_calls:        listDevices()',
            '  actual_tool_calls:          setDeviceInfo(',
            '                                deviceId="device-2",',
            '                                status="OFF")',
            '  tool_trajectory_avg_score:  PASSED (1)',
            '  response_match_score:       NOT_EVALUATED (N/A)',
          ].join('\n'),
        );
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('wraps long values under the value column at 80 characters', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const evalResult: EvalCaseResult = {
          eval_set_id: 'eval-set-wrap',
          eval_id: 'wrap-case',
          final_eval_status: EvalStatus.PASSED,
          overall_eval_metric_results: [],
          eval_metric_result_per_invocation: [
            {
              actual_invocation: {
                query: 'word '.repeat(30).trim(),
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'reply',
              },
              expected_invocation: {
                query: 'word '.repeat(30).trim(),
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'reply',
              },
              eval_metric_results: [],
            },
          ],
          session_id: 'sess-wrap',
        };

        prettyPrintEvalResult(evalResult);

        const lines = stdoutChunks.join('').split('\n');
        const promptIndex = lines.findIndex((line) =>
          line.startsWith('  prompt:'),
        );
        expect(promptIndex).toBeGreaterThan(-1);
        expect(lines[promptIndex]?.length).toBeLessThanOrEqual(30 + 80);
        expect(
          lines[promptIndex + 1]?.startsWith(`${' '.repeat(30)}word`),
        ).toBe(true);
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('omits Invocation Details when per-invocation results are empty', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const emptyResult: EvalCaseResult = {
          eval_set_id: 'eval-set-empty',
          eval_id: 'empty-case',
          final_eval_status: EvalStatus.FAILED,
          overall_eval_metric_results: [
            {
              metric_name: RESPONSE_MATCH_SCORE_KEY,
              threshold: 0.8,
              score: 0.2,
              eval_status: EvalStatus.FAILED,
            },
          ],
          eval_metric_result_per_invocation: [],
          session_id: 'sess-empty',
        };

        prettyPrintEvalResult(emptyResult);

        const out = stdoutChunks.join('');
        expect(out).toContain('Overall Eval Status: FAILED\n');
        expect(out).toContain(
          'Metric: response_match_score, Status: FAILED, Score: 0.2, Threshold: 0.8\n',
        );
        expect(out).not.toContain('Invocation Details:');
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('preserves tool-call argument indentation and internal whitespace when wrapping long lines', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const longQuery = 'x'.repeat(100);
        const evalResult: EvalCaseResult = {
          eval_set_id: 'eval-set-tool-wrap',
          eval_id: 'tool-wrap-case',
          final_eval_status: EvalStatus.PASSED,
          overall_eval_metric_results: [],
          eval_metric_result_per_invocation: [
            {
              actual_invocation: {
                query: `alpha   beta   ${'gamma '.repeat(15).trim()}`,
                expected_tool_use: [
                  {
                    tool_name: 'searchDocs',
                    tool_input: {q: longQuery, limit: 5},
                  },
                ],
                expected_intermediate_agent_responses: [],
                reference: 'ok',
              },
              expected_invocation: {
                query: 'q',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'ok',
              },
              eval_metric_results: [],
            },
          ],
          session_id: 'sess-tool-wrap',
        };

        prettyPrintEvalResult(evalResult);

        const out = stdoutChunks.join('');
        const lines = out.split('\n');
        const promptLine = lines.find((line) => line.startsWith('  prompt:'));
        expect(promptLine).toContain('alpha   beta   gamma');

        const toolIndex = lines.findIndex((line) =>
          line.startsWith('  actual_tool_calls:'),
        );
        expect(toolIndex).toBeGreaterThan(-1);
        const valueIndent = ' '.repeat(30);
        const argIndent = `${valueIndent}  `;
        expect(lines[toolIndex + 1]).toBe(`${argIndent}q="${'x'.repeat(75)}`);
        expect(lines[toolIndex + 2]).toBe(`${argIndent}${'x'.repeat(25)}",`);
        expect(lines[toolIndex + 3]).toBe(`${argIndent}limit=5)`);
        expect(lines[toolIndex + 1]?.length).toBeLessThanOrEqual(30 + 80);
        expect(out).toContain(`  expected_tool_calls:        (none)\n`);
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('omits expected fields when deserialized expected_invocation is null', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const deserializedResult: EvalCaseResult = JSON.parse(
          JSON.stringify({
            eval_set_id: 'eval-set-null-expected',
            eval_id: 'null-expected-case',
            final_eval_status: EvalStatus.PASSED,
            overall_eval_metric_results: [],
            eval_metric_result_per_invocation: [
              {
                actual_invocation: {
                  query: 'hello',
                  expected_tool_use: [],
                  expected_intermediate_agent_responses: [],
                  reference: 'world',
                },
                expected_invocation: null,
                eval_metric_results: [],
              },
            ],
            session_id: 'sess-null-expected',
          }),
        );

        prettyPrintEvalResult(deserializedResult);

        const out = stdoutChunks.join('');
        expect(out).toContain('  prompt:                     hello\n');
        expect(out).toContain('  actual_response:            world\n');
        expect(out).toContain('  actual_tool_calls:          (none)\n');
        expect(out).not.toContain('expected_response:');
        expect(out).not.toContain('expected_tool_calls:');
      } finally {
        stdoutSpy.mockRestore();
      }
    });

    it('formats numeric score 0 as 0 instead of N/A and numbers multiple invocations', () => {
      const stdoutChunks: string[] = [];
      const stdoutSpy = vi
        .spyOn(process.stdout, 'write')
        .mockImplementation((chunk: string | Uint8Array) => {
          stdoutChunks.push(
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString('utf-8'),
          );
          return true;
        });

      try {
        const evalResult: EvalCaseResult = {
          eval_set_id: 'eval-set-zero',
          eval_id: 'zero-score-case',
          final_eval_status: EvalStatus.FAILED,
          overall_eval_metric_results: [
            {
              metric_name: TOOL_TRAJECTORY_SCORE_KEY,
              threshold: 1,
              score: 0,
              eval_status: EvalStatus.FAILED,
            },
          ],
          eval_metric_result_per_invocation: [
            {
              actual_invocation: {
                query: 'first prompt',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'first reply',
              },
              expected_invocation: {
                query: 'first prompt',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'first reply',
              },
              eval_metric_results: [
                {
                  metric_name: TOOL_TRAJECTORY_SCORE_KEY,
                  threshold: 1,
                  score: 0,
                  eval_status: EvalStatus.FAILED,
                },
              ],
            },
            {
              actual_invocation: {
                query: 'second prompt',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'second reply',
              },
              expected_invocation: {
                query: 'second prompt',
                expected_tool_use: [],
                expected_intermediate_agent_responses: [],
                reference: 'second reply',
              },
              eval_metric_results: [],
            },
          ],
          session_id: 'sess-zero',
        };

        prettyPrintEvalResult(evalResult);

        const out = stdoutChunks.join('');
        expect(out).toContain(
          'Metric: tool_trajectory_avg_score, Status: FAILED, Score: 0, Threshold: 1\n',
        );
        expect(out).toContain('  tool_trajectory_avg_score:  FAILED (0)\n');
        expect(out).toContain('\nInvocation 1 of 2\n');
        expect(out).toContain('\nInvocation 2 of 2\n');
      } finally {
        stdoutSpy.mockRestore();
      }
    });
  });
});
