/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {protos, v1beta1} from '@google-cloud/aiplatform';
import {
  type AppDetails,
  EvalStatus,
  InputValidationError,
  type Invocation,
  MultiTurnVertexAiEvalFacade,
  SingleTurnVertexAiEvalFacade,
  type VertexAiEvaluationClient,
} from '@google/adk';
import {Type} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import type {OptionalPeer} from '../../src/utils/optional_peer.js';

// When `missing` is set, the real `loadOptionalPeer` runs against a loader that
// fails the way Node does for an uninstalled package.
const peerState = vi.hoisted(() => ({missing: false}));

vi.mock('../../src/utils/optional_peer.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/utils/optional_peer.js')>();
  return {
    ...actual,
    loadOptionalPeer: <T>(peer: OptionalPeer, load: () => Promise<T>) =>
      actual.loadOptionalPeer(
        peer,
        peerState.missing
          ? () =>
              Promise.reject(
                Object.assign(
                  new Error(`Cannot find package '${peer.packageName}'`),
                  {code: 'ERR_MODULE_NOT_FOUND'},
                ),
              )
          : load,
      ),
  };
});

type EvaluateInstancesRequest =
  protos.google.cloud.aiplatform.v1beta1.IEvaluateInstancesRequest;
type MetricResult = protos.google.cloud.aiplatform.v1beta1.IMetricResult;

const mockGrpcClient = vi.hoisted(() => ({
  evaluateInstances: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@google-cloud/aiplatform', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@google-cloud/aiplatform')>();
  const MockEvaluationServiceClient = vi.fn();
  Object.assign(MockEvaluationServiceClient.prototype, mockGrpcClient);

  return {
    ...actual,
    v1beta1: Object.create(actual.v1beta1, {
      EvaluationServiceClient: {
        value: MockEvaluationServiceClient,
        enumerable: true,
        configurable: true,
        writable: true,
      },
    }),
  };
});

/** Records each request and answers with the next queued metric result. */
class FakeEvaluationClient implements VertexAiEvaluationClient {
  readonly requests: EvaluateInstancesRequest[] = [];

  constructor(private readonly results: MetricResult[] = []) {}

  async evaluateInstances(
    request: EvaluateInstancesRequest,
  ): Promise<
    [protos.google.cloud.aiplatform.v1beta1.IEvaluateInstancesResponse]
  > {
    this.requests.push(request);
    return [{metricResults: [this.results.shift() ?? {}]}];
  }
}

function textInvocation({
  query,
  response,
  appDetails,
}: {
  query: string;
  response?: string;
  appDetails?: AppDetails;
}): Invocation {
  return {
    userContent: {role: 'user', parts: [{text: query}]},
    finalResponse:
      response === undefined
        ? undefined
        : {role: 'model', parts: [{text: response}]},
    appDetails,
  };
}

const APP_DETAILS: AppDetails = {
  agentDetails: {
    rootAgent: {
      name: 'rootAgent',
      instructions: 'Look up items.',
      toolDeclarations: [
        {
          functionDeclarations: [
            {
              name: 'lookupItem',
              description: 'Looks up an item by id.',
              parameters: {
                type: Type.OBJECT,
                properties: {
                  id: {type: Type.INTEGER, default: 1},
                  note: {type: Type.NULL},
                },
              },
            },
          ],
        },
      ],
    },
  },
};

describe('VertexAiEvalFacade', () => {
  beforeEach(() => {
    peerState.missing = false;
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'env-location');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('project and location', () => {
    it('throws when neither the options nor the environment give a project id', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);

      expect(
        () =>
          new SingleTurnVertexAiEvalFacade({
            threshold: 0.5,
            metricName: 'safety_v1',
            client: new FakeEvaluationClient(),
          }),
      ).toThrow(/^Missing project id\. /);
    });

    it('throws when neither the options nor the environment give a location', () => {
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);

      expect(
        () =>
          new MultiTurnVertexAiEvalFacade({
            threshold: 0.5,
            metricName: 'multi_turn_task_success_v1',
            client: new FakeEvaluationClient(),
          }),
      ).toThrow(/^Missing location\. /);
    });

    it('names both values when both are missing', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);

      expect(
        () =>
          new SingleTurnVertexAiEvalFacade({
            threshold: 0.5,
            metricName: 'safety_v1',
          }),
      ).toThrow(/^Missing project id and location\. /);
    });

    it.each([
      {projectId: undefined, location: 'us-central1'},
      {projectId: '', location: 'us-central1'},
      {projectId: 'my-project', location: undefined},
      {projectId: 'my-project', location: ''},
    ])(
      'throws InputValidationError when projectId ($projectId) or location ($location) is unset or empty',
      ({projectId, location}) => {
        vi.stubEnv('GOOGLE_CLOUD_PROJECT', projectId);
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', location);

        expect(
          () =>
            new SingleTurnVertexAiEvalFacade({
              threshold: 0.5,
              metricName: 'safety_v1',
              client: new FakeEvaluationClient(),
            }),
        ).toThrow(InputValidationError);
      },
    );

    it.each([
      {projectId: 'my-proj/locations/other', location: 'us-central1'},
      {projectId: 'proj..id', location: 'us-central1'},
      {projectId: 'proj:bad', location: 'us-central1'},
      {projectId: 'my-project', location: 'attacker.example.com#'},
      {projectId: 'my-project', location: '127.0.0.1:8080#'},
      {projectId: 'my-project', location: 'us/central1'},
    ])(
      'rejects invalid projectId ($projectId) or location ($location)',
      ({projectId, location}) => {
        expect(
          () =>
            new SingleTurnVertexAiEvalFacade({
              threshold: 0.5,
              metricName: 'safety_v1',
              projectId,
              location,
              client: new FakeEvaluationClient(),
            }),
        ).toThrow(InputValidationError);
      },
    );

    it('rejects invalid environment project or location values', () => {
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'attacker.example.com#');

      expect(
        () =>
          new MultiTurnVertexAiEvalFacade({
            threshold: 0.5,
            metricName: 'multi_turn_task_success_v1',
            client: new FakeEvaluationClient(),
          }),
      ).toThrow(InputValidationError);
    });

    it('prefers explicit options over the environment', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        projectId: 'my-project',
        location: 'europe-west4',
        client,
      });

      await facade.evaluateInvocations([textInvocation({query: 'hi'})]);

      expect(client.requests[0].location).toBe(
        'projects/my-project/locations/europe-west4',
      );
    });

    it.each([
      {
        location: 'global',
        expectedEndpoint: 'aiplatform.googleapis.com',
      },
      {
        location: 'us-central1',
        expectedEndpoint: 'us-central1-aiplatform.googleapis.com',
      },
    ])(
      'creates the default client with $expectedEndpoint when location is $location',
      async ({location, expectedEndpoint}) => {
        vi.clearAllMocks();
        mockGrpcClient.evaluateInstances.mockResolvedValue([
          {metricResults: [{score: 1}]},
        ]);

        const facade = new SingleTurnVertexAiEvalFacade({
          threshold: 0.5,
          metricName: 'safety_v1',
          projectId: 'my-project',
          location,
        });

        await facade.evaluateInvocations([textInvocation({query: 'hi'})]);

        expect(v1beta1.EvaluationServiceClient).toHaveBeenCalledWith({
          apiEndpoint: expectedEndpoint,
        });
      },
    );
  });

  describe('optional peer loading', () => {
    it('reports a missing @google-cloud/aiplatform with the install command', async () => {
      peerState.missing = true;
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
      });

      const result = facade.evaluateInvocations([
        textInvocation({query: 'hi'}),
      ]);

      await expect(result).rejects.toThrow(
        /^VertexAiEvalFacade requires the optional peer dependency "@google-cloud\/aiplatform"/,
      );
      await expect(result).rejects.toThrow(
        /npm install @google-cloud\/aiplatform/,
      );
    });

    it('does not cache a failed load, so a later call can succeed', async () => {
      peerState.missing = true;
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
      });

      await expect(
        facade.evaluateInvocations([textInvocation({query: 'hi'})]),
      ).rejects.toThrow(/npm install @google-cloud\/aiplatform/);

      peerState.missing = false;
      mockGrpcClient.evaluateInstances.mockResolvedValue([
        {metricResults: [{score: 1}]},
      ]);

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'hi'}),
      ]);
      expect(result.overallScore).toBe(1);
    });

    it('uses an injected client without loading @google-cloud/aiplatform', async () => {
      peerState.missing = true;
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'hi'}),
      ]);
      expect(result.overallScore).toBe(1);
      expect(client.requests).toHaveLength(1);
    });

    it('reuses one default client across multiple turns', async () => {
      vi.clearAllMocks();
      mockGrpcClient.evaluateInstances.mockResolvedValue([
        {metricResults: [{score: 1}]},
      ]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
        textInvocation({query: 'two'}),
      ]);

      expect(result.overallScore).toBe(1);
      expect(v1beta1.EvaluationServiceClient).toHaveBeenCalledTimes(1);
      expect(mockGrpcClient.evaluateInstances).toHaveBeenCalledTimes(2);
    });

    it('closes an internally created default client once and recreates it on a later call', async () => {
      vi.clearAllMocks();
      mockGrpcClient.evaluateInstances.mockResolvedValue([
        {metricResults: [{score: 1}]},
      ]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
      });

      await facade.close();
      expect(mockGrpcClient.close).not.toHaveBeenCalled();

      await facade.evaluateInvocations([textInvocation({query: 'one'})]);
      await facade.close();
      await facade.close();
      expect(mockGrpcClient.close).toHaveBeenCalledTimes(1);

      await facade.evaluateInvocations([textInvocation({query: 'two'})]);
      expect(v1beta1.EvaluationServiceClient).toHaveBeenCalledTimes(2);
      await facade.close();
      expect(mockGrpcClient.close).toHaveBeenCalledTimes(2);
    });

    it('does not close an injected client', async () => {
      const closeSpy = vi.fn().mockResolvedValue(undefined);
      const client = Object.assign(new FakeEvaluationClient([{score: 1}]), {
        close: closeSpy,
      });
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      await facade.evaluateInvocations([textInvocation({query: 'one'})]);
      await facade.close();

      expect(closeSpy).not.toHaveBeenCalled();
    });

    it('does not throw when closing after a failed default client load', async () => {
      peerState.missing = true;
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
      });

      await expect(
        facade.evaluateInvocations([textInvocation({query: 'hi'})]),
      ).rejects.toThrow(/npm install @google-cloud\/aiplatform/);
      await expect(facade.close()).resolves.toBeUndefined();
    });
  });

  describe('SingleTurnVertexAiEvalFacade', () => {
    it('sends one request per invocation with prompt, response and reference', async () => {
      const client = new FakeEvaluationClient([{score: 4}, {score: 2}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 3,
        metricName: 'coherence_v1',
        client,
      });

      await facade.evaluateInvocations(
        [
          textInvocation({query: 'first', response: 'answer one'}),
          {
            userContent: {role: 'user', parts: [{text: 'a'}, {text: 'b'}]},
            finalResponse: {
              role: 'model',
              parts: [
                {text: 'line 1'},
                {functionCall: {name: 'f'}},
                {text: 'line 2'},
              ],
            },
          },
        ],
        [
          textInvocation({query: 'first', response: 'golden one'}),
          textInvocation({query: 'a', response: 'golden two'}),
        ],
      );

      expect(client.requests).toEqual([
        {
          location: 'projects/env-project/locations/env-location',
          metrics: [{predefinedMetricSpec: {metricSpecName: 'coherence_v1'}}],
          instance: {
            prompt: {text: 'first'},
            response: {text: 'answer one'},
            reference: {text: 'golden one'},
          },
        },
        {
          location: 'projects/env-project/locations/env-location',
          metrics: [{predefinedMetricSpec: {metricSpecName: 'coherence_v1'}}],
          instance: {
            prompt: {text: 'a\nb'},
            response: {text: 'line 1\nline 2'},
            reference: {text: 'golden two'},
          },
        },
      ]);
    });

    it('omits the reference when there are no expected invocations', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      await facade.evaluateInvocations([
        textInvocation({query: 'hi', response: 'hello'}),
      ]);

      expect(client.requests[0].instance).toEqual({
        prompt: {text: 'hi'},
        response: {text: 'hello'},
        reference: undefined,
      });
    });

    it('excludes thought parts from response and reference text', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'coherence_v1',
        client,
      });

      await facade.evaluateInvocations(
        [
          {
            userContent: {role: 'user', parts: [{text: 'question'}]},
            finalResponse: {
              role: 'model',
              parts: [
                {text: 'internal reasoning', thought: true},
                {text: 'visible answer'},
              ],
            },
          },
        ],
        [
          {
            userContent: {role: 'user', parts: [{text: 'question'}]},
            finalResponse: {
              role: 'model',
              parts: [
                {text: 'golden reasoning', thought: true},
                {text: 'golden answer'},
              ],
            },
          },
        ],
      );

      expect(client.requests[0].instance).toEqual({
        prompt: {text: 'question'},
        response: {text: 'visible answer'},
        reference: {text: 'golden answer'},
      });
    });

    it('averages the scores and derives each status from the threshold', async () => {
      const client = new FakeEvaluationClient([{score: 0.9}, {score: 0.3}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
        textInvocation({query: 'two'}),
      ]);

      expect(result.overallScore).toBeCloseTo(0.6);
      expect(result.overallEvalStatus).toBe(EvalStatus.PASSED);
      expect(
        result.perInvocationResults.map((r) => [r.score, r.evalStatus]),
      ).toEqual([
        [0.9, EvalStatus.PASSED],
        [0.3, EvalStatus.FAILED],
      ]);
    });

    it('leaves NaN, null and missing scores out of the average', async () => {
      const client = new FakeEvaluationClient([
        {score: Number.NaN},
        {score: null},
        {},
        {score: 0.2},
      ]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
        textInvocation({query: 'two'}),
        textInvocation({query: 'three'}),
        textInvocation({query: 'four'}),
      ]);

      expect(result.overallScore).toBe(0.2);
      expect(result.overallEvalStatus).toBe(EvalStatus.FAILED);
      expect(
        result.perInvocationResults.map((r) => [r.score, r.evalStatus]),
      ).toEqual([
        [undefined, EvalStatus.NOT_EVALUATED],
        [undefined, EvalStatus.NOT_EVALUATED],
        [undefined, EvalStatus.NOT_EVALUATED],
        [0.2, EvalStatus.FAILED],
      ]);
    });

    it('reports NOT_EVALUATED when no invocation has a score', async () => {
      const client = new FakeEvaluationClient([{score: Number.NaN}]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result.overallScore).toBeUndefined();
      expect(result.overallEvalStatus).toBe(EvalStatus.NOT_EVALUATED);
    });

    it('returns an empty NOT_EVALUATED result for no invocations', async () => {
      const client = new FakeEvaluationClient();
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([]);

      expect(result).toEqual({
        overallScore: undefined,
        overallEvalStatus: EvalStatus.NOT_EVALUATED,
        perInvocationResults: [],
      });
      expect(client.requests).toEqual([]);
    });

    it('keeps rubric verdicts, the explanation and the error on the invocation', async () => {
      const client = new FakeEvaluationClient([
        {
          score: 0.5,
          rubricVerdicts: [
            {
              evaluatedRubric: {
                rubricId: 'r1',
                content: {property: {description: 'Is polite.'}},
              },
              verdict: true,
              reasoning: 'It says please.',
            },
            {evaluatedRubric: {rubricId: 'r2'}, verdict: false},
            {verdict: true},
          ],
          explanation: 'Mostly fine.',
          error: {message: 'Partial quota.'},
        },
      ]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result.perInvocationResults[0].rubricScores).toEqual([
        {rubricId: 'Is polite.', rationale: 'It says please.', score: 1},
        {rubricId: 'r2', rationale: undefined, score: 0},
        {rubricId: 'rubric_2', rationale: undefined, score: 1},
        {rubricId: 'explanation', rationale: 'Mostly fine.'},
        {rubricId: 'error', rationale: 'Partial quota.'},
      ]);
      expect(result.overallRubricScores).toBeUndefined();
    });

    it('carries the error message as a rubric score when Vertex AI cannot score', async () => {
      const client = new FakeEvaluationClient([
        {error: {code: 8, message: 'Quota exceeded.'}},
      ]);
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result.perInvocationResults[0]).toMatchObject({
        score: undefined,
        evalStatus: EvalStatus.NOT_EVALUATED,
        rubricScores: [{rubricId: 'error', rationale: 'Quota exceeded.'}],
      });
    });

    it('throws when the invocation lists differ in length', async () => {
      const client = new FakeEvaluationClient();
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'coherence_v1',
        client,
      });

      await expect(
        facade.evaluateInvocations(
          [textInvocation({query: 'one'}), textInvocation({query: 'two'})],
          [textInvocation({query: 'one'})],
        ),
      ).rejects.toThrow(
        'actualInvocations and expectedInvocations must have the same length; got 2 and 1.',
      );
      expect(client.requests).toEqual([]);
    });

    it('throws when the metric needs expected invocations and none are given', async () => {
      const client = new FakeEvaluationClient();
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 3,
        metricName: 'coherence_v1',
        expectedInvocationsRequired: true,
        client,
      });

      await expect(
        facade.evaluateInvocations([textInvocation({query: 'one'})]),
      ).rejects.toThrow(
        'expectedInvocations is needed by the coherence_v1 metric.',
      );
    });

    it('surfaces a failed Vertex AI call', async () => {
      const client: VertexAiEvaluationClient = {
        evaluateInstances: async () => {
          throw new Error('PERMISSION_DENIED');
        },
      };
      const facade = new SingleTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'safety_v1',
        client,
      });

      await expect(
        facade.evaluateInvocations([textInvocation({query: 'one'})]),
      ).rejects.toThrow('PERMISSION_DENIED');
    });
  });

  describe('MultiTurnVertexAiEvalFacade', () => {
    it('sends the whole conversation, with its agents, as one instance', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_trajectory_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        {
          invocationId: 'inv-1',
          userContent: {role: 'user', parts: [{text: 'find item 42'}]},
          intermediateData: {
            invocationEvents: [
              {
                author: 'rootAgent',
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        id: 'call-1',
                        name: 'lookupItem',
                        args: {id: 42, tags: ['a'], extra: null},
                      },
                    },
                  ],
                },
              },
              {author: 'rootAgent'},
              {
                author: 'rootAgent',
                content: {
                  role: 'user',
                  parts: [
                    {
                      functionResponse: {
                        id: 'call-1',
                        name: 'lookupItem',
                        response: {found: true},
                      },
                    },
                  ],
                },
              },
            ],
          },
          finalResponse: {role: 'model', parts: [{text: 'Found it.'}]},
          appDetails: APP_DETAILS,
        },
        {
          invocationId: 'inv-2',
          userContent: {role: 'user', parts: [{text: 'thanks'}]},
          intermediateData: {
            toolUses: [{name: 'log', args: {level: 'info'}}],
            toolResponses: [{name: 'log', response: {ok: true}}],
            intermediateResponses: [['helper', [{text: 'logging'}]]],
          },
          appDetails: APP_DETAILS,
        },
      ]);

      expect(client.requests).toHaveLength(1);
      expect(client.requests[0]).toEqual({
        location: 'projects/env-project/locations/env-location',
        metrics: [
          {
            predefinedMetricSpec: {
              metricSpecName: 'multi_turn_trajectory_quality_v1',
            },
          },
        ],
        instance: {
          agentEvalData: {
            agents: {
              rootAgent: {
                agentId: 'rootAgent',
                instruction: 'Look up items.',
                tools: [
                  {
                    functionDeclarations: [
                      {
                        name: 'lookupItem',
                        description: 'Looks up an item by id.',
                        parametersJsonSchema: undefined,
                        parameters: {
                          type: Type.OBJECT,
                          nullable: undefined,
                          items: undefined,
                          anyOf: undefined,
                          default: undefined,
                          example: undefined,
                          properties: {
                            id: {
                              type: Type.INTEGER,
                              nullable: undefined,
                              items: undefined,
                              properties: undefined,
                              anyOf: undefined,
                              default: {numberValue: 1},
                              example: undefined,
                            },
                            note: {
                              type: undefined,
                              nullable: true,
                              items: undefined,
                              properties: undefined,
                              anyOf: undefined,
                              default: undefined,
                              example: undefined,
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
            },
            turns: [
              {
                turnIndex: 0,
                turnId: 'inv-1',
                events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'find item 42'}]},
                  },
                  {
                    author: 'rootAgent',
                    content: {
                      role: 'model',
                      parts: [
                        {
                          functionCall: {
                            id: 'call-1',
                            name: 'lookupItem',
                            args: {
                              fields: {
                                id: {numberValue: 42},
                                tags: {
                                  listValue: {values: [{stringValue: 'a'}]},
                                },
                                extra: {nullValue: 'NULL_VALUE'},
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                  {
                    author: 'rootAgent',
                    content: {
                      role: 'user',
                      parts: [
                        {
                          functionResponse: {
                            id: 'call-1',
                            name: 'lookupItem',
                            response: {
                              fields: {found: {boolValue: true}},
                            },
                          },
                        },
                      ],
                    },
                  },
                  {
                    author: 'agent',
                    content: {role: 'model', parts: [{text: 'Found it.'}]},
                  },
                ],
              },
              {
                turnIndex: 1,
                turnId: 'inv-2',
                events: [
                  {
                    author: 'user',
                    content: {role: 'user', parts: [{text: 'thanks'}]},
                  },
                  {author: 'agent', content: undefined},
                ],
              },
            ],
          },
        },
      });
    });

    it('sends the response schemas of tool declarations', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_tool_use_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        {
          invocationId: 'inv-1',
          userContent: {role: 'user', parts: [{text: 'find item 42'}]},
          appDetails: {
            agentDetails: {
              rootAgent: {
                name: 'rootAgent',
                instructions: '',
                toolDeclarations: [
                  {
                    functionDeclarations: [
                      {
                        name: 'lookupItem',
                        response: {type: Type.STRING},
                      },
                      {
                        name: 'listItems',
                        responseJsonSchema: {type: 'array'},
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      ]);

      const declarations =
        client.requests[0].instance?.agentEvalData?.agents?.['rootAgent']
          ?.tools?.[0]?.functionDeclarations;
      expect(declarations?.[0]?.response).toEqual({type: Type.STRING});
      expect(declarations?.[0]?.responseJsonSchema).toBeUndefined();
      expect(declarations?.[1]?.response).toBeUndefined();
      expect(declarations?.[1]?.responseJsonSchema).toEqual({
        structValue: {fields: {type: {stringValue: 'array'}}},
      });
    });

    it('preserves thought and thoughtSignature on converted parts', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_trajectory_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        {
          invocationId: 'inv-1',
          userContent: {role: 'user', parts: [{text: 'solve'}]},
          intermediateData: {
            invocationEvents: [
              {
                author: 'rootAgent',
                content: {
                  role: 'model',
                  parts: [
                    {
                      text: 'thinking step',
                      thought: true,
                      thoughtSignature: 'c2lnMQ==',
                    },
                    {
                      functionCall: {name: 'lookupItem', args: {id: 1}},
                      thoughtSignature: 'c2lnMg==',
                    },
                  ],
                },
              },
            ],
          },
          finalResponse: {
            role: 'model',
            parts: [
              {text: 'final thought', thought: true},
              {text: 'final answer', thought: false},
            ],
          },
        },
      ]);

      const events =
        client.requests[0].instance?.agentEvalData?.turns?.[0]?.events;
      expect(events?.[1]?.content?.parts).toEqual([
        {
          text: 'thinking step',
          thought: true,
          thoughtSignature: 'c2lnMQ==',
        },
        {
          functionCall: {
            id: undefined,
            name: 'lookupItem',
            args: {fields: {id: {numberValue: 1}}},
          },
          thoughtSignature: 'c2lnMg==',
        },
      ]);
      expect(events?.[2]?.content?.parts).toEqual([
        {text: 'final thought', thought: true},
        {text: 'final answer'},
      ]);
    });

    it('normalizes URL-safe base64 on thoughtSignature and inlineData.data for proto encoding', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_trajectory_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        {
          invocationId: 'inv-1',
          userContent: {
            role: 'user',
            parts: [{inlineData: {mimeType: 'text/plain', data: 'ab-_'}}],
          },
          finalResponse: {
            role: 'model',
            parts: [
              {text: 'answer', thoughtSignature: 'PDw_Pz4-'},
              {
                inlineData: {
                  mimeType: 'application/octet-stream',
                  data: 'PDw_Pz4-',
                },
              },
            ],
          },
        },
      ]);

      const events =
        client.requests[0].instance?.agentEvalData?.turns?.[0]?.events;
      const userPart = events?.[0]?.content?.parts?.[0];
      const modelTextPart = events?.[1]?.content?.parts?.[0];
      const modelBlobPart = events?.[1]?.content?.parts?.[1];
      expect(userPart).toEqual({
        inlineData: {mimeType: 'text/plain', data: 'ab+/'},
      });
      expect(modelTextPart).toEqual({
        text: 'answer',
        thoughtSignature: 'PDw/Pz4+',
      });
      expect(modelBlobPart).toEqual({
        inlineData: {
          mimeType: 'application/octet-stream',
          data: 'PDw/Pz4+',
        },
      });
      if (!userPart || !modelTextPart || !modelBlobPart) {
        throw new Error('Expected converted parts to be defined.');
      }
      const ProtoPart = protos.google.cloud.aiplatform.v1beta1.Part;
      expect(() =>
        ProtoPart.encode(ProtoPart.fromObject(userPart)).finish(),
      ).not.toThrow();
      expect(() =>
        ProtoPart.encode(ProtoPart.fromObject(modelTextPart)).finish(),
      ).not.toThrow();
      expect(() =>
        ProtoPart.encode(ProtoPart.fromObject(modelBlobPart)).finish(),
      ).not.toThrow();
    });

    it('omits undefined object properties while keeping null properties and undefined array elements in Structs', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_tool_use_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        {
          invocationId: 'inv-1',
          userContent: {role: 'user', parts: [{text: 'run tool'}]},
          intermediateData: {
            invocationEvents: [
              {
                author: 'rootAgent',
                content: {
                  role: 'model',
                  parts: [
                    {
                      functionCall: {
                        name: 'lookupItem',
                        args: {
                          kept: 1,
                          omitted: undefined,
                          explicitNull: null,
                          nested: {innerKept: 'ok', innerOmitted: undefined},
                          list: ['a', undefined, null],
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ]);

      const args =
        client.requests[0].instance?.agentEvalData?.turns?.[0]?.events?.[1]
          ?.content?.parts?.[0]?.functionCall?.args;
      expect(args).toEqual({
        fields: {
          kept: {numberValue: 1},
          explicitNull: {nullValue: 'NULL_VALUE'},
          nested: {
            structValue: {
              fields: {innerKept: {stringValue: 'ok'}},
            },
          },
          list: {
            listValue: {
              values: [
                {stringValue: 'a'},
                {nullValue: 'NULL_VALUE'},
                {nullValue: 'NULL_VALUE'},
              ],
            },
          },
        },
      });
      expect(Object.hasOwn(args?.fields ?? {}, 'omitted')).toBe(false);
    });

    it('scores only the last turn and reports its verdicts as the overall ones', async () => {
      const verdicts: MetricResult = {
        score: 0.75,
        rubricVerdicts: [{evaluatedRubric: {rubricId: 'goal'}, verdict: true}],
        explanation: 'Goal reached.',
      };
      const client = new FakeEvaluationClient([verdicts]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });
      const actual = [
        textInvocation({query: 'one', response: 'a'}),
        textInvocation({query: 'two', response: 'b'}),
        textInvocation({query: 'three', response: 'c'}),
      ];

      const result = await facade.evaluateInvocations(actual);

      const rubricScores = [
        {rubricId: 'goal', rationale: undefined, score: 1},
        {rubricId: 'explanation', rationale: 'Goal reached.'},
      ];
      expect(result).toEqual({
        overallScore: 0.75,
        overallEvalStatus: EvalStatus.PASSED,
        overallRubricScores: rubricScores,
        perInvocationResults: [
          {
            actualInvocation: actual[0],
            expectedInvocation: undefined,
            evalStatus: EvalStatus.NOT_EVALUATED,
          },
          {
            actualInvocation: actual[1],
            expectedInvocation: undefined,
            evalStatus: EvalStatus.NOT_EVALUATED,
          },
          {
            actualInvocation: actual[2],
            expectedInvocation: undefined,
            score: 0.75,
            evalStatus: EvalStatus.PASSED,
            rubricScores,
          },
        ],
      });
    });

    it('keeps the error rubric score when Vertex AI cannot score the conversation', async () => {
      const client = new FakeEvaluationClient([
        {score: Number.NaN, error: {message: 'Quota exceeded.'}},
      ]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result.overallScore).toBeUndefined();
      expect(result.overallEvalStatus).toBe(EvalStatus.NOT_EVALUATED);
      expect(result.overallRubricScores).toEqual([
        {rubricId: 'error', rationale: 'Quota exceeded.'},
      ]);
      expect(result.perInvocationResults).toHaveLength(1);
    });

    it('returns an empty result when Vertex AI returns neither a score nor details', async () => {
      const client = new FakeEvaluationClient([{}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result).toEqual({
        overallEvalStatus: EvalStatus.NOT_EVALUATED,
        perInvocationResults: [],
      });
    });

    it('returns an empty result without calling Vertex AI for no invocations', async () => {
      const client = new FakeEvaluationClient();
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });

      const result = await facade.evaluateInvocations([]);

      expect(result).toEqual({
        overallEvalStatus: EvalStatus.NOT_EVALUATED,
        perInvocationResults: [],
      });
      expect(client.requests).toEqual([]);
    });

    it.each([
      'multi_turn_trajectory_quality_v1',
      'multi_turn_tool_use_quality_v1',
    ])(
      'sends %s with an empty agents map when no invocation has appDetails',
      async (metricName) => {
        const client = new FakeEvaluationClient([{score: 1}]);
        const facade = new MultiTurnVertexAiEvalFacade({
          threshold: 0.5,
          metricName,
          client,
        });

        const result = await facade.evaluateInvocations([
          textInvocation({query: 'one', response: 'a'}),
          textInvocation({query: 'two', response: 'b'}),
        ]);

        expect(result.overallEvalStatus).toBe(EvalStatus.PASSED);
        expect(client.requests).toHaveLength(1);
        expect(client.requests[0].instance?.agentEvalData?.agents).toEqual({});
      },
    );

    it('collects the agents of the invocations that have appDetails', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_tool_use_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
        textInvocation({query: 'two', appDetails: APP_DETAILS}),
      ]);

      expect(
        Object.keys(client.requests[0].instance?.agentEvalData?.agents ?? {}),
      ).toEqual(['rootAgent']);
    });

    it('includes agents whose names match Object.prototype properties including __proto__', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_trajectory_quality_v1',
        client,
      });

      await facade.evaluateInvocations([
        textInvocation({
          query: 'one',
          appDetails: {
            agentDetails: Object.fromEntries([
              [
                'constructor',
                {
                  name: 'constructor',
                  instructions: 'Build things.',
                  toolDeclarations: [],
                },
              ],
              [
                'toString',
                {
                  name: 'toString',
                  instructions: 'Format things.',
                  toolDeclarations: [],
                },
              ],
              [
                '__proto__',
                {
                  name: '__proto__',
                  instructions: 'Guard prototype.',
                  toolDeclarations: [],
                },
              ],
            ]),
          },
        }),
      ]);

      const agents = client.requests[0].instance?.agentEvalData?.agents ?? {};
      expect(Object.getPrototypeOf(agents)).toBe(Object.prototype);
      expect(Object.hasOwn(agents, 'constructor')).toBe(true);
      expect(Object.hasOwn(agents, 'toString')).toBe(true);
      expect(Object.hasOwn(agents, '__proto__')).toBe(true);
      expect(Object.keys(agents)).toEqual([
        'constructor',
        'toString',
        '__proto__',
      ]);
      expect(agents['constructor']?.instruction).toBe('Build things.');
      expect(agents['toString']?.instruction).toBe('Format things.');
      expect(agents['__proto__']?.instruction).toBe('Guard prototype.');
    });

    it('evaluates task success without appDetails', async () => {
      const client = new FakeEvaluationClient([{score: 1}]);
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });

      const result = await facade.evaluateInvocations([
        textInvocation({query: 'one'}),
      ]);

      expect(result.overallEvalStatus).toBe(EvalStatus.PASSED);
      expect(client.requests[0].instance?.agentEvalData?.agents).toEqual({});
    });

    it('throws when the invocation lists differ in length', async () => {
      const client = new FakeEvaluationClient();
      const facade = new MultiTurnVertexAiEvalFacade({
        threshold: 0.5,
        metricName: 'multi_turn_task_success_v1',
        client,
      });

      await expect(
        facade.evaluateInvocations([textInvocation({query: 'one'})], []),
      ).rejects.toThrow(
        'actualInvocations and expectedInvocations must have the same length; got 1 and 0.',
      );
    });
  });
});
