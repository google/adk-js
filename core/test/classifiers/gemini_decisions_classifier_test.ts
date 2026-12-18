/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createBinary,
  createBinaryAnswer,
  createChoice,
  createChoiceAnswer,
  createRefusalAnswer,
  createScore,
  createScoreAnswer,
  GeminiDecisionsClassifier,
  isGeminiDecisionsClassifier,
  Question,
} from '@google/adk/labs/classifiers';
import {PartMediaResolutionLevel} from '@google/genai';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {DEFAULT_GEMINI_DECISIONS_MODEL} from '../../src/classifiers/gemini_decisions_classifier.js';
import {classifierClientLabel} from '../../src/utils/client_labels.js';

const {googleAuthCtor} = vi.hoisted(() => ({
  googleAuthCtor: vi.fn(),
}));

vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  return {
    ...actual,
    GoogleAuth: vi.fn(function (
      ...args: ConstructorParameters<typeof actual.GoogleAuth>
    ) {
      if (googleAuthCtor.getMockImplementation()) {
        return googleAuthCtor(...args);
      }
      googleAuthCtor(...args);
      return new actual.GoogleAuth(...args);
    }),
  };
});

const ROUTE = createChoice({
  instructions: 'Which team should handle this?',
  criteria: {billing: 'Invoices and refunds', technical: null},
});
const URGENT = createBinary({
  instructions: 'Is this urgent?',
  criteria: 'Time-sensitive',
});
const FRUSTRATION = createScore({
  instructions: 'How frustrated is the customer?',
  criteria: ['Calm', 'Frustrated', 'Very angry'],
});

const CHOICE_ANSWER_PAYLOAD = {
  type: 'choice',
  choice: 'billing',
  probabilities: {billing: 0.9, technical: 0.1},
  confidence: 0.9,
};

interface RecordedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
  readonly redirect?: NonNullable<Parameters<typeof fetch>[1]>['redirect'];
}

class FakeFetchServer {
  readonly requests: RecordedRequest[] = [];
  private readonly responses: Response[];

  constructor(...responses: Response[]) {
    this.responses = [...responses];
  }

  readonly fetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const url =
      typeof input === 'string' || input instanceof URL
        ? String(input)
        : input.url;
    const method = init?.method ?? 'GET';
    const headers = new Headers(init?.headers);
    const bodyText = typeof init?.body === 'string' ? init.body : '{}';
    this.requests.push({
      url,
      method,
      headers,
      body: JSON.parse(bodyText) as Record<string, unknown>,
      redirect: init?.redirect,
    });
    const next = this.responses.shift();
    if (!next) {
      throw new Error('No queued response in FakeFetchServer.');
    }
    return next;
  };
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'content-type': 'application/json'},
  });
}

function badRequest(code: string): Response {
  return jsonResponse({error: {code, message: 'Request blocked.'}}, 400);
}

function createClassifierWithServer(
  server: FakeFetchServer,
): GeminiDecisionsClassifier {
  return new GeminiDecisionsClassifier({
    apiKey: 'test-key',
    httpOptions: {
      apiVersion: 'v1beta',
      fetch: server.fetch,
    },
  });
}

const VERTEX_GLOBAL_URL =
  'https://aiplatform.googleapis.com/v1beta1/projects/my-project/locations/global/decisions';
const GEMINI_DECISIONS_URL =
  'https://generativelanguage.googleapis.com/v1beta/decisions';
const NOUL_ANSWER_PAYLOAD = {type: 'noul', noul: 0.95, confidence: 0.95};

function clearClassifierEnv(): void {
  vi.stubEnv('GOOGLE_GENAI_API_KEY', undefined);
  vi.stubEnv('GOOGLE_API_KEY', undefined);
  vi.stubEnv('GEMINI_API_KEY', undefined);
  vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
  vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
  vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
  vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);
  vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', undefined);
}

function createFakeCredentials(options?: {
  quotaProjectId?: string;
  headerQuotaProject?: boolean;
}) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    ...(options?.quotaProjectId && !options.headerQuotaProject
      ? {quotaProjectId: options.quotaProjectId}
      : {}),
    getRequestHeaders: async () => {
      calls += 1;
      const headers = new Headers({
        authorization: `Bearer token-${calls}`,
      });
      if (options?.headerQuotaProject && options.quotaProjectId) {
        headers.set('x-goog-user-project', options.quotaProjectId);
      }
      return headers;
    },
  };
}

function createVertexClassifier(
  server: FakeFetchServer,
  overrides: {
    model?: string;
    project?: string;
    location?: string;
    apiVersion?: string;
    baseUrl?: string;
    credentials?: NonNullable<
      ConstructorParameters<typeof GeminiDecisionsClassifier>[0]
    >['credentials'];
    httpOptions?: NonNullable<
      ConstructorParameters<typeof GeminiDecisionsClassifier>[0]
    >['httpOptions'];
  } = {},
): GeminiDecisionsClassifier {
  const {httpOptions, ...rest} = overrides;
  return new GeminiDecisionsClassifier({
    vertexai: true,
    project: 'my-project',
    credentials: createFakeCredentials(),
    ...rest,
    httpOptions: {
      ...httpOptions,
      fetch: httpOptions?.fetch ?? server.fetch,
    },
  });
}

describe('GeminiDecisionsClassifier', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    googleAuthCtor.mockReset();
  });

  it('sends Choice, Binary, and Score questions in one Decisions API request', async () => {
    const server = new FakeFetchServer(
      jsonResponse({
        answers: {
          route: CHOICE_ANSWER_PAYLOAD,
          urgent: {type: 'noul', noul: 0.95, confidence: 0.95},
          frustration: {
            type: 'score',
            score: 1.05,
            legend: {'0': 'Calm', '1': 'Frustrated', '2': 'Very angry'},
            probabilities: {'0': 0.0, '1': 0.95, '2': 0.05},
            confidence: 0.95,
          },
        },
      }),
    );
    const classifier = createClassifierWithServer(server);
    expect(isGeminiDecisionsClassifier(classifier)).toBe(true);
    expect(DEFAULT_GEMINI_DECISIONS_MODEL).toBe('gemini-decision-2');
    expect(classifier.name).toBe('gemini-decision-2');

    const response = await classifier.classify({
      input: 'I was charged twice!',
      questions: {
        route: ROUTE,
        urgent: URGENT,
        frustration: FRUSTRATION,
      },
    });

    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/decisions',
    );
    expect(req.redirect).toBe('error');
    expect(req.headers.get('x-goog-api-key')).toBe('test-key');
    expect(req.headers.get('x-goog-api-client')?.split(' ')).toContain(
      classifierClientLabel('gemini'),
    );
    expect(req.body).toEqual({
      model: 'gemini-decision-2',
      input: 'I was charged twice!',
      questions: {
        route: {
          type: 'choice',
          instructions: 'Which team should handle this?',
          criteria: {billing: 'Invoices and refunds', technical: ''},
        },
        urgent: {
          type: 'noul',
          instructions: 'Is this urgent?',
          criteria: {true_description: 'Time-sensitive'},
        },
        frustration: {
          type: 'score',
          instructions: 'How frustrated is the customer?',
          criteria: ['Calm', 'Frustrated', 'Very angry'],
        },
      },
    });
    expect(response.answers).toEqual({
      route: createChoiceAnswer({
        choice: 'billing',
        probabilities: {billing: 0.9, technical: 0.1},
        confidence: 0.9,
      }),
      urgent: createBinaryAnswer({probability: 0.95, confidence: 0.95}),
      frustration: createScoreAnswer({
        score: 1.05,
        probabilities: {0: 0.0, 1: 0.95, 2: 0.05},
        confidence: 0.95,
      }),
    });
  });

  it('sends JSON input and criteria as JSON text', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: {type: 'noul', noul: 0.2}}}),
    );
    const classifier = createClassifierWithServer(server);

    await classifier.classify({
      input: {message: 'Héllo', priority: 2},
      questions: {
        urgent: createBinary({
          instructions: {ask: 'Is this urgent?'},
          criteria: ['p0', 'p1'],
        }),
      },
    });

    const body = server.requests[0].body;
    expect(body['input']).toBe('{"message":"Héllo","priority":2}');
    expect(body['questions']).toEqual({
      urgent: {
        type: 'noul',
        instructions: '{"ask":"Is this urgent?"}',
        criteria: {true_description: '["p0","p1"]'},
      },
    });
  });

  it('sends multimodal Content as typed Decisions API input blocks', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: {type: 'noul', noul: 0.5}}}),
    );
    const classifier = createClassifierWithServer(server);

    await classifier.classify({
      input: {
        role: 'user',
        parts: [
          {text: 'What is in this photo?'},
          {
            inlineData: {data: 'cG5nLWJ5dGVz', mimeType: 'image/png'},
            mediaResolution: {
              level: PartMediaResolutionLevel.MEDIA_RESOLUTION_LOW,
            },
          },
          {
            fileData: {
              fileUri: 'https://example.com/clip.mp4',
              mimeType: 'video/mp4',
            },
          },
          {
            inlineData: {data: 'JVBERg==', mimeType: 'application/pdf'},
          },
          {
            inlineData: {data: 'YSxi', mimeType: 'text/csv'},
          },
          {
            inlineData: {data: 'Ymlu', mimeType: 'application/octet-stream'},
          },
          {
            inlineData: {data: 'cG5n', mimeType: 'IMAGE/PNG'},
            mediaResolution: {
              level: 'toString' as unknown as PartMediaResolutionLevel,
            },
          },
        ],
      },
      questions: {urgent: createBinary({instructions: 'Is this urgent?'})},
    });

    expect(server.requests[0].body['input']).toEqual([
      {type: 'text', text: 'What is in this photo?'},
      {
        type: 'image',
        data: 'cG5nLWJ5dGVz',
        mime_type: 'image/png',
        resolution: 'low',
      },
      {
        type: 'video',
        uri: 'https://example.com/clip.mp4',
        mime_type: 'video/mp4',
      },
      {
        type: 'document',
        data: 'JVBERg==',
        mime_type: 'application/pdf',
      },
      {
        type: 'document',
        data: 'YSxi',
        mime_type: 'text/csv',
      },
      {
        type: 'document',
        data: 'Ymlu',
        mime_type: 'application/octet-stream',
      },
      {
        type: 'image',
        data: 'cG5n',
        mime_type: 'image/png',
      },
    ]);
  });

  it('skips thought parts in Content inputs', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: {type: 'noul', noul: 0.5}}}),
    );
    const classifier = createClassifierWithServer(server);

    await classifier.classify({
      input: {
        role: 'model',
        parts: [{text: 'Let me think.', thought: true}, {text: 'Answer'}],
      },
      questions: {urgent: URGENT},
    });

    expect(server.requests[0].body['input']).toEqual([
      {type: 'text', text: 'Answer'},
    ]);
  });

  it.each([
    {
      name: 'when prompt_feedback reports a block_reason',
      reply: () => jsonResponse({prompt_feedback: {block_reason: 'safety'}}),
    },
    {
      name: 'when prompt_feedback reports block_reason with null answers',
      reply: () =>
        jsonResponse({answers: null, prompt_feedback: {block_reason: 'other'}}),
    },
    {
      name: 'when camelCase promptFeedback reports blockReason',
      reply: () => jsonResponse({promptFeedback: {blockReason: 'SAFETY'}}),
    },
    {
      name: 'when HTTP 400 reports safety block code',
      reply: () => badRequest('safety'),
    },
    {
      name: 'when HTTP 400 reports jailbreak code',
      reply: () => badRequest('jailbreak'),
    },
    {
      name: 'when HTTP 400 reports model_armor code',
      reply: () => badRequest('model_armor'),
    },
    {
      name: 'when HTTP 400 reports content_blocked code',
      reply: () => badRequest('content_blocked'),
    },
  ])('returns RefusalAnswer for every question $name', async ({reply}) => {
    const server = new FakeFetchServer(reply());
    const classifier = createClassifierWithServer(server);

    const response = await classifier.classify({
      input: 'blocked input',
      questions: {route: ROUTE, urgent: URGENT},
    });

    expect(response.answers).toEqual({
      route: createRefusalAnswer(),
      urgent: createRefusalAnswer(),
    });
  });

  it.each<{
    name: string;
    response: () => Response;
    expectedMessage: string | RegExp;
  }>([
    {
      name: 'HTTP 400 non-safety error with JSON body',
      response: () => badRequest('invalid_argument'),
      expectedMessage: /HTTP 400.*invalid_argument/,
    },
    {
      name: 'HTTP 500 error truncated to 500 characters',
      response: () => new Response('x'.repeat(600), {status: 500}),
      expectedMessage: `Gemini Decisions request failed with HTTP 500: ${'x'.repeat(500)}`,
    },
    {
      name: 'HTTP 500 error truncated at 500 code points without splitting surrogate pairs',
      response: () => new Response(`${'a'.repeat(499)}😀z`, {status: 500}),
      expectedMessage: `Gemini Decisions request failed with HTTP 500: ${'a'.repeat(499)}😀`,
    },
  ])(
    'rethrows $name without attaching a body property',
    async ({response, expectedMessage}) => {
      const server = new FakeFetchServer(response());
      const classifier = createClassifierWithServer(server);

      let caught: unknown;
      try {
        await classifier.classify({
          input: 'x',
          questions: {urgent: URGENT},
        });
      } catch (error: unknown) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(Error);
      if (!(caught instanceof Error)) {
        throw new Error('Expected an Error to be thrown.');
      }
      if (expectedMessage instanceof RegExp) {
        expect(caught.message).toMatch(expectedMessage);
      } else {
        expect(caught.message).toBe(expectedMessage);
      }
      expect('body' in caught).toBe(false);
    },
  );

  it('supports a client exposing decisions.create directly and rejects clients without it', async () => {
    expect(
      () =>
        new GeminiDecisionsClassifier({
          client: {} as never,
        }),
    ).toThrow(/decisions\.create/);

    const createSpy = vi.fn().mockResolvedValue({
      model: 'gemini-decision-1-001',
      answers: {urgent: {type: 'noul', noul: 0.75, confidence: 0.75}},
    });
    const classifier = new GeminiDecisionsClassifier({
      client: {decisions: {create: createSpy}},
    });

    const response = await classifier.classify({
      input: 'check this',
      questions: {urgent: URGENT},
    });

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(response.modelVersion).toBe('gemini-decision-1-001');
    expect(response.answers['urgent']).toEqual(
      createBinaryAnswer({probability: 0.75, confidence: 0.75}),
    );
  });

  it('skips Vertex AI backend resolution and compatibility checks when client is configured', async () => {
    clearClassifierEnv();
    const createSpy = vi.fn().mockResolvedValue({
      answers: {urgent: NOUL_ANSWER_PAYLOAD},
    });
    const explicitFalse = new GeminiDecisionsClassifier({
      client: {decisions: {create: createSpy}},
      vertexai: false,
      project: 'my-project',
    });
    const unsetVertex = new GeminiDecisionsClassifier({
      client: {decisions: {create: createSpy}},
      project: 'my-project',
    });

    await explicitFalse.classify({input: 'x', questions: {urgent: URGENT}});
    await unsetVertex.classify({input: 'y', questions: {urgent: URGENT}});

    expect(createSpy).toHaveBeenCalledTimes(2);
  });

  it('skips direct-transport URL and option validation when client is configured', async () => {
    const createSpy = vi.fn().mockResolvedValue({
      answers: {urgent: NOUL_ANSWER_PAYLOAD},
    });
    const classifier = new GeminiDecisionsClassifier({
      client: {decisions: {create: createSpy}},
      project: 'my/project',
      location: 'us/central1',
      baseUrl: 'not-a-url',
      apiVersion: '/v1',
      httpOptions: {baseUrl: 'not-a-url', apiVersion: '/v1'},
    });

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});

    expect(createSpy).toHaveBeenCalledTimes(1);
  });

  it('aborts when reading a stalled response body exceeds timeout', async () => {
    const stalledFetch: typeof fetch = async (_input, init) => {
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          signal?.addEventListener(
            'abort',
            () => {
              controller.error(
                signal.reason ?? new Error('Request was aborted.'),
              );
            },
            {once: true},
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {'content-type': 'application/json'},
      });
    };
    const classifier = new GeminiDecisionsClassifier({
      apiKey: 'test-key',
      timeout: 20,
      httpOptions: {fetch: stalledFetch},
    });

    await expect(
      classifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/timed out/);
  });

  it('calls the Gemini Developer API even when GOOGLE_GENAI_USE_VERTEXAI is set in the environment', async () => {
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
    vi.stubEnv('GOOGLE_API_KEY', 'env-key');
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');

    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: {type: 'noul', noul: 0.5}}}),
      jsonResponse({answers: {urgent: {type: 'noul', noul: 0.6}}}),
    );
    const classifier = new GeminiDecisionsClassifier({
      httpOptions: {
        fetch: server.fetch,
      },
    });

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});
    await classifier.classify({input: 'y', questions: {urgent: URGENT}});

    expect(server.requests).toHaveLength(2);
    expect(server.requests[0].url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/decisions',
    );
    expect(server.requests[0].headers.get('x-goog-api-key')).toBe('env-key');
  });

  it.each<{
    name: string;
    questions: Record<string, Question>;
    pattern: RegExp;
  }>([
    {
      name: 'when questions is empty',
      questions: {},
      pattern: /at least one question/,
    },
    {
      name: 'when a question has no instructions',
      questions: {urgent: createBinary()},
      pattern: /needs instructions/,
    },
  ])(
    'rejects invalid questions before sending a request $name',
    async ({questions, pattern}) => {
      const server = new FakeFetchServer();
      const classifier = createClassifierWithServer(server);

      await expect(
        classifier.classify({input: 'x', questions}),
      ).rejects.toThrow(pattern);
      expect(server.requests).toHaveLength(0);
    },
  );

  it('delegates question name, option key, and size limits to the Decisions API server', async () => {
    const longQuestionName = 'x'.repeat(65);
    const largeCriteria = Object.fromEntries(
      Array.from({length: 256}, (_, i) => [String(i), null]),
    );
    const server = new FakeFetchServer(
      jsonResponse({
        answers: {
          'has space': {type: 'noul', noul: 0.4},
          [longQuestionName]: {type: 'noul', noul: 0.6},
          emptyLevel: {
            type: 'score',
            score: 0,
            probabilities: {'0': 1, '1': 0},
          },
          manyOptions: {
            type: 'choice',
            choice: '0',
            probabilities: Object.fromEntries(
              Array.from({length: 256}, (_, i) => [String(i), i === 0 ? 1 : 0]),
            ),
          },
          optionKeys: {
            type: 'choice',
            choice: ' bad',
            probabilities: {'': 0.2, ' bad': 0.8},
          },
        },
      }),
    );
    const classifier = createClassifierWithServer(server);

    const response = await classifier.classify({
      input: '',
      questions: {
        'has space': URGENT,
        [longQuestionName]: URGENT,
        emptyLevel: createScore({
          instructions: 'Rate it.',
          criteria: ['low', ''],
        }),
        manyOptions: createChoice({
          instructions: 'Pick one.',
          criteria: largeCriteria,
        }),
        optionKeys: createChoice({
          instructions: 'Pick one.',
          criteria: {'': 'Empty label', ' bad': 'Leading space'},
        }),
      },
    });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].body['input']).toBe('');
    expect(server.requests[0].body['questions']).toMatchObject({
      optionKeys: {
        type: 'choice',
        instructions: 'Pick one.',
        criteria: {'': 'Empty label', ' bad': 'Leading space'},
      },
    });
    expect(response.answers['optionKeys']).toEqual(
      createChoiceAnswer({
        choice: ' bad',
        probabilities: {'': 0.2, ' bad': 0.8},
      }),
    );
    expect(Object.keys(response.answers)).toEqual([
      'has space',
      longQuestionName,
      'emptyLevel',
      'manyOptions',
      'optionKeys',
    ]);
  });

  it('rejects unsupported parts, missing MIME types, and empty or thought-only Content before sending a request', async () => {
    const server = new FakeFetchServer();
    const classifier = createClassifierWithServer(server);

    await expect(
      classifier.classify({
        input: {
          role: 'user',
          parts: [{functionCall: {name: 'f', args: {}}}],
        },
        questions: {urgent: URGENT},
      }),
    ).rejects.toThrow(/another kind of part/);

    await expect(
      classifier.classify({
        input: {
          role: 'user',
          parts: [{inlineData: {data: 'YSxi'}}],
        },
        questions: {urgent: URGENT},
      }),
    ).rejects.toThrow(/MIME type/);

    await expect(
      classifier.classify({
        input: {
          role: 'user',
          parts: [
            {fileData: {fileUri: 'https://example.com/a', mimeType: '   '}},
          ],
        },
        questions: {urgent: URGENT},
      }),
    ).rejects.toThrow(/MIME type/);

    await expect(
      classifier.classify({
        input: {role: 'user', parts: []},
        questions: {urgent: URGENT},
      }),
    ).rejects.toThrow(/empty input/);

    await expect(
      classifier.classify({
        input: {role: 'model', parts: [{text: 'thinking', thought: true}]},
        questions: {urgent: URGENT},
      }),
    ).rejects.toThrow(/empty input/);

    expect(server.requests).toHaveLength(0);
  });

  it.each<{
    name: string;
    answers: Record<string, unknown>;
    questionKey?: 'route' | 'frustration';
    pattern: RegExp;
  }>([
    {
      name: 'when an answer is missing',
      answers: {},
      pattern: /no answer to 'route'/,
    },
    {
      name: 'when the answer type does not match the question',
      answers: {route: {type: 'noul', noul: 0.5}},
      pattern: /unexpected answer type/,
    },
    {
      name: 'when probabilities are missing from a choice answer',
      answers: {route: {type: 'choice', choice: 'billing'}},
      pattern: /missing/,
    },
    {
      name: 'when choice is outside declared criteria labels',
      answers: {route: {...CHOICE_ANSWER_PAYLOAD, choice: 'sales'}},
      pattern: /not one of its declared labels/,
    },
    {
      name: 'when choice probabilities omit a declared label',
      answers: {
        route: {...CHOICE_ANSWER_PAYLOAD, probabilities: {billing: 1.0}},
      },
      pattern: /expected/,
    },
    {
      name: 'when a probability is outside [0, 1]',
      answers: {
        route: {
          ...CHOICE_ANSWER_PAYLOAD,
          probabilities: {billing: 1.5, technical: 0.0},
        },
      },
      pattern: /outside \[0, 1\]/,
    },
    {
      name: 'when a score is outside its rubric level range',
      answers: {
        frustration: {
          type: 'score',
          score: 3.0,
          probabilities: {'0': 0.0, '1': 0.0, '2': 1.0},
        },
      },
      questionKey: 'frustration',
      pattern: /outside \[0, 2\]/,
    },
  ])(
    'rejects malformed responses $name',
    async ({answers, questionKey = 'route', pattern}) => {
      const server = new FakeFetchServer(jsonResponse({answers}));
      const classifier = createClassifierWithServer(server);
      const questions: Record<string, Question> =
        questionKey === 'frustration'
          ? {frustration: FRUSTRATION}
          : {route: ROUTE};

      await expect(
        classifier.classify({input: 'x', questions}),
      ).rejects.toThrow(pattern);
    },
  );

  it('clamps small rounding errors within tolerance', async () => {
    const server = new FakeFetchServer(
      jsonResponse({
        answers: {
          urgent: {type: 'noul', noul: 1.0000001, confidence: -1e-9},
        },
      }),
    );
    const classifier = createClassifierWithServer(server);

    const response = await classifier.classify({
      input: 'x',
      questions: {urgent: URGENT},
    });

    expect(response.answers['urgent']).toEqual(
      createBinaryAnswer({probability: 1.0, confidence: 0.0}),
    );
  });

  it('calls the Vertex AI global location with a bearer token and quota project header', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = createVertexClassifier(server, {
      credentials: createFakeCredentials({quotaProjectId: 'quota-project'}),
    });

    const response = await classifier.classify({
      input: 'x',
      questions: {urgent: URGENT},
    });

    const request = server.requests[0];
    expect(request.url).toBe(VERTEX_GLOBAL_URL);
    expect(request.redirect).toBe('error');
    expect(request.headers.get('authorization')).toBe('Bearer token-1');
    expect(request.headers.get('x-goog-user-project')).toBe('quota-project');
    expect(request.headers.has('x-goog-api-key')).toBe(false);
    expect(request.body['model']).toBe('gemini-decision-2');
    expect(response.answers).toEqual({
      urgent: createBinaryAnswer({probability: 0.95, confidence: 0.95}),
    });
  });

  it('reads x-goog-user-project from credential getRequestHeaders and supports getAccessToken-only credentials', async () => {
    const headerServer = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const headerClassifier = createVertexClassifier(headerServer, {
      credentials: createFakeCredentials({
        quotaProjectId: 'header-quota-project',
        headerQuotaProject: true,
      }),
    });

    await headerClassifier.classify({input: 'x', questions: {urgent: URGENT}});
    expect(headerServer.requests[0].headers.get('x-goog-user-project')).toBe(
      'header-quota-project',
    );

    const tokenServer = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const tokenClassifier = createVertexClassifier(tokenServer, {
      credentials: {
        quotaProjectId: 'token-quota-project',
        getAccessToken: async () => ({token: 'access-token-1'}),
      },
    });

    await tokenClassifier.classify({input: 'x', questions: {urgent: URGENT}});
    expect(tokenServer.requests[0].headers.get('authorization')).toBe(
      'Bearer access-token-1',
    );
    expect(tokenServer.requests[0].headers.get('x-goog-user-project')).toBe(
      'token-quota-project',
    );
  });

  it.each(['custom-model', 'gemini-decision-1'])(
    'allows explicit model override %s on Vertex AI',
    async (model) => {
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = createVertexClassifier(server, {model});

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      expect(server.requests[0].body['model']).toBe(model);
    },
  );

  it.each([
    [
      'us',
      'https://aiplatform.us.rep.googleapis.com/v1beta1/projects/my-project/locations/us/decisions',
    ],
    [
      'eu',
      'https://aiplatform.eu.rep.googleapis.com/v1beta1/projects/my-project/locations/eu/decisions',
    ],
    [
      'europe-west1',
      'https://europe-west1-aiplatform.googleapis.com/v1beta1/projects/my-project/locations/europe-west1/decisions',
    ],
  ])(
    'routes Vertex AI location %s to the expected regional host',
    async (location, url) => {
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = createVertexClassifier(server, {location});

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      expect(server.requests[0].url).toBe(url);
    },
  );

  it('ignores GOOGLE_CLOUD_LOCATION and keeps Vertex AI on global', async () => {
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = createVertexClassifier(server);

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});

    expect(server.requests[0].url).toBe(VERTEX_GLOBAL_URL);
  });

  it.each([
    [
      'v1alpha',
      false,
      false,
      'https://generativelanguage.googleapis.com/v1alpha/decisions',
    ],
    [
      'v1',
      true,
      false,
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/decisions',
    ],
    [
      'v1',
      true,
      true,
      'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/decisions',
    ],
  ])(
    'uses explicit apiVersion %s when vertexai is %s (httpOptions: %s)',
    async (apiVersion, vertexai, viaHttpOptions, url) => {
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = vertexai
        ? createVertexClassifier(
            server,
            viaHttpOptions ? {httpOptions: {apiVersion}} : {apiVersion},
          )
        : new GeminiDecisionsClassifier({
            apiKey: 'test-key',
            ...(viaHttpOptions ? {} : {apiVersion}),
            httpOptions: {
              ...(viaHttpOptions ? {apiVersion} : {}),
              fetch: server.fetch,
            },
          });

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      expect(server.requests[0].url).toBe(url);
    },
  );

  it.each(['GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_GENAI_USE_VERTEXAI'])(
    'selects Vertex AI from %s when no API key is configured',
    async (envVar) => {
      clearClassifierEnv();
      vi.stubEnv(envVar, 'true');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my-project');
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = new GeminiDecisionsClassifier({
        credentials: createFakeCredentials(),
        httpOptions: {fetch: server.fetch},
      });

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      expect(server.requests[0].url).toBe(VERTEX_GLOBAL_URL);
      expect(server.requests[0].headers.has('x-goog-api-key')).toBe(false);
    },
  );

  it.each([
    ['GOOGLE_GENAI_API_KEY', 'GOOGLE_GENAI_USE_ENTERPRISE'],
    ['GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_ENTERPRISE'],
    ['GEMINI_API_KEY', 'GOOGLE_GENAI_USE_ENTERPRISE'],
    ['GOOGLE_GENAI_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'],
    ['GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'],
    ['GEMINI_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI'],
  ])(
    'keeps the Gemini Developer API when %s is set alongside %s',
    async (keyEnv, vertexEnv) => {
      clearClassifierEnv();
      vi.stubEnv(keyEnv, 'env-key');
      vi.stubEnv(vertexEnv, 'true');
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = new GeminiDecisionsClassifier({
        httpOptions: {fetch: server.fetch},
      });

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      expect(server.requests[0].url).toBe(GEMINI_DECISIONS_URL);
      expect(server.requests[0].headers.get('x-goog-api-key')).toBe('env-key');
    },
  );

  it('keeps the Gemini Developer API when an explicit apiKey is set in an enterprise env', async () => {
    clearClassifierEnv();
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = createClassifierWithServer(server);

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});

    expect(server.requests[0].url).toBe(GEMINI_DECISIONS_URL);
    expect(server.requests[0].headers.get('x-goog-api-key')).toBe('test-key');
  });

  it('loads Application Default Credentials once across repeated requests and refreshes tokens per call', async () => {
    clearClassifierEnv();
    const client = createFakeCredentials({quotaProjectId: 'adc-quota'});
    const getClient = vi.fn().mockResolvedValue(client);
    const getProjectId = vi.fn().mockResolvedValue('my-project');
    googleAuthCtor.mockImplementation(function () {
      return {getClient, getProjectId};
    });

    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      httpOptions: {fetch: server.fetch},
    });

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});
    await classifier.classify({input: 'y', questions: {urgent: URGENT}});

    expect(googleAuthCtor).toHaveBeenCalledTimes(1);
    expect(googleAuthCtor).toHaveBeenCalledWith({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(getProjectId).toHaveBeenCalledTimes(1);
    expect(client.calls).toBe(2);
    expect(server.requests.map((r) => r.url)).toEqual([
      VERTEX_GLOBAL_URL,
      VERTEX_GLOBAL_URL,
    ]);
    expect(server.requests[0].headers.get('authorization')).toBe(
      'Bearer token-1',
    );
    expect(server.requests[1].headers.get('authorization')).toBe(
      'Bearer token-2',
    );
    expect(server.requests[0].headers.get('x-goog-user-project')).toBe(
      'adc-quota',
    );
  });

  it('deduplicates concurrent credential acquisition across parallel requests', async () => {
    let resolveHeaders: (headers: Headers) => void = () => {};
    const pendingHeaders = new Promise<Headers>((resolve) => {
      resolveHeaders = resolve;
    });
    let markHeadersRequested: () => void = () => {};
    const headersRequested = new Promise<void>((resolve) => {
      markHeadersRequested = resolve;
    });
    const getRequestHeaders = vi.fn(() => {
      markHeadersRequested();
      return pendingHeaders;
    });
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = createVertexClassifier(server, {
      credentials: {getRequestHeaders},
    });

    const requests = Promise.all([
      classifier.classify({input: 'a', questions: {urgent: URGENT}}),
      classifier.classify({input: 'b', questions: {urgent: URGENT}}),
      classifier.classify({input: 'c', questions: {urgent: URGENT}}),
    ]);
    await headersRequested;

    resolveHeaders(new Headers({authorization: 'Bearer shared-token'}));
    await requests;

    expect(getRequestHeaders).toHaveBeenCalledTimes(1);
    expect(server.requests).toHaveLength(3);
    expect(
      server.requests.every(
        (r) => r.headers.get('authorization') === 'Bearer shared-token',
      ),
    ).toBe(true);
  });

  it('falls back to the GCP metadata server when no project is configured', async () => {
    clearClassifierEnv();
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('my-project\n', {
        status: 200,
        headers: {'Metadata-Flavor': 'Google'},
      }),
    );
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      credentials: createFakeCredentials(),
      httpOptions: {fetch: server.fetch},
    });

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy.mock.calls[0][0]).toBe(
      'http://metadata.google.internal/computeMetadata/v1/project/project-id',
    );
    expect(fetchSpy.mock.calls[0][1]?.headers).toEqual({
      'Metadata-Flavor': 'Google',
    });
    expect(fetchSpy.mock.calls[0][1]?.redirect).toBe('error');
    expect(server.requests[0].url).toBe(VERTEX_GLOBAL_URL);
  });

  it.each<[string, () => Promise<Response>]>([
    [
      'when metadata server is unreachable',
      () => Promise.reject(new Error('metadata server unreachable')),
    ],
    [
      'when metadata response omits Metadata-Flavor',
      () => Promise.resolve(new Response('OK', {status: 200})),
    ],
  ])(
    'fails before sending any request when no Vertex AI project can be resolved (%s)',
    async (_label, respond) => {
      clearClassifierEnv();
      vi.spyOn(globalThis, 'fetch').mockImplementation(respond);
      const server = new FakeFetchServer();
      const classifier = new GeminiDecisionsClassifier({
        vertexai: true,
        credentials: createFakeCredentials(),
        httpOptions: {fetch: server.fetch},
      });

      await expect(
        classifier.classify({input: 'x', questions: {urgent: URGENT}}),
      ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
      expect(server.requests).toHaveLength(0);
    },
  );

  it('retries metadata project resolution after a transient failure and caches once resolved', async () => {
    clearClassifierEnv();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('unavailable', {status: 503}))
      .mockResolvedValueOnce(
        new Response('my-project\n', {
          status: 200,
          headers: {'Metadata-Flavor': 'Google'},
        }),
      );
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      credentials: createFakeCredentials(),
      httpOptions: {fetch: server.fetch},
    });

    await expect(
      classifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    expect(server.requests).toHaveLength(0);

    await classifier.classify({input: 'y', questions: {urgent: URGENT}});
    await classifier.classify({input: 'z', questions: {urgent: URGENT}});

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(server.requests.map((r) => r.url)).toEqual([
      VERTEX_GLOBAL_URL,
      VERTEX_GLOBAL_URL,
    ]);
  });

  it('retries ADC project resolution after a transient failure and caches once resolved', async () => {
    clearClassifierEnv();
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('metadata server unreachable'));
    const client = createFakeCredentials();
    const getClient = vi.fn().mockResolvedValue(client);
    const getProjectIdCalls = vi.fn();
    let instanceCount = 0;
    googleAuthCtor.mockImplementation(function () {
      instanceCount += 1;
      const instanceNumber = instanceCount;
      let findProjectIdPromise: Promise<string> | undefined;
      return {
        getClient,
        getProjectId: () => {
          getProjectIdCalls(instanceNumber);
          findProjectIdPromise ??=
            instanceNumber === 1
              ? Promise.reject(new Error('transient ADC failure'))
              : Promise.resolve('my-project');
          return findProjectIdPromise;
        },
      };
    });
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      httpOptions: {fetch: server.fetch},
    });

    await expect(
      classifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    expect(server.requests).toHaveLength(0);

    await classifier.classify({input: 'y', questions: {urgent: URGENT}});
    await classifier.classify({input: 'z', questions: {urgent: URGENT}});

    expect(googleAuthCtor).toHaveBeenCalledTimes(2);
    expect(googleAuthCtor).toHaveBeenNthCalledWith(1, {
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    expect(googleAuthCtor).toHaveBeenNthCalledWith(2, {
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    expect(getClient).toHaveBeenCalledTimes(1);
    expect(getProjectIdCalls.mock.calls).toEqual([[1], [2]]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(server.requests.map((r) => r.url)).toEqual([
      VERTEX_GLOBAL_URL,
      VERTEX_GLOBAL_URL,
    ]);
  });

  it('accepts a domain-scoped Google Cloud project ID in the request URL', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const classifier = createVertexClassifier(server, {
      project: 'example.com:my-project',
    });

    await classifier.classify({input: 'x', questions: {urgent: URGENT}});

    expect(server.requests[0].url).toBe(
      VERTEX_GLOBAL_URL.replace('my-project', 'example.com:my-project'),
    );
  });

  it('rejects an invalid GOOGLE_CLOUD_PROJECT value before sending any request', async () => {
    clearClassifierEnv();
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'my/project');
    const server = new FakeFetchServer();
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      credentials: createFakeCredentials(),
      httpOptions: {fetch: server.fetch},
    });

    await expect(
      classifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/Invalid project/);
    expect(server.requests).toHaveLength(0);
  });

  it('rejects apiKey when vertexai is true', () => {
    expect(
      () =>
        new GeminiDecisionsClassifier({
          vertexai: true,
          apiKey: 'test-key',
        }),
    ).toThrow(/Pass apiKey for the Gemini Developer API or vertexai: true/);
  });

  it.each<
    [
      string,
      Partial<ConstructorParameters<typeof GeminiDecisionsClassifier>[0]>,
    ]
  >([
    ['project', {project: 'my-project'}],
    ['location', {location: 'global'}],
    ['credentials', {credentials: createFakeCredentials()}],
  ])('rejects Vertex AI option %s when vertexai is false', (_name, options) => {
    expect(
      () =>
        new GeminiDecisionsClassifier({
          vertexai: false,
          ...options,
        }),
    ).toThrow(/Set vertexai: true to use Vertex AI, or remove them/);
  });

  it('rejects Vertex AI options before any request when the environment selects the Gemini API', async () => {
    clearClassifierEnv();
    const server = new FakeFetchServer();
    const classifier = new GeminiDecisionsClassifier({
      project: 'my-project',
      httpOptions: {fetch: server.fetch},
    });

    await expect(
      classifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/Set vertexai: true to use Vertex AI, or remove them/);
    expect(server.requests).toHaveLength(0);
  });

  const testCredentialValue = 'redacted-token-value';

  it.each<
    [string, ConstructorParameters<typeof GeminiDecisionsClassifier>[0], RegExp]
  >([
    ['location with fragment', {location: 'attacker.example#'}, /location/],
    ['location with slash', {location: 'us/central1'}, /location/],
    ['empty location', {location: ''}, /location/],
    ['apiVersion with slash', {apiVersion: '/v1'}, /apiVersion/],
    [
      'httpOptions.apiVersion with slash',
      {httpOptions: {apiVersion: '/v1'}},
      /apiVersion/,
    ],
    ['apiVersion with query', {apiVersion: 'v1?x=1'}, /apiVersion/],
    ['empty apiVersion', {apiVersion: ''}, /apiVersion/],
    ['project with slash', {project: 'my/project'}, /project/],
    ['project with double dot', {project: 'a..b'}, /project/],
    ['project with leading hyphen', {project: '-bad'}, /project/],
    ['project with leading colon', {project: ':foo'}, /project/],
    ['project as single dot', {project: '.'}, /project/],
    ['project as double dot', {project: '..'}, /project/],
    ['empty project', {project: ''}, /project/],
    ['overlong project', {project: 'p'.repeat(129)}, /project/],
    [
      'baseUrl with query',
      {baseUrl: 'https://aiplatform.googleapis.com?x=1'},
      /baseUrl/,
    ],
    [
      'baseUrl with fragment',
      {baseUrl: 'https://proxy.example#frag'},
      /baseUrl/,
    ],
    [
      'httpOptions.baseUrl with query',
      {httpOptions: {baseUrl: 'https://proxy.example?x=1'}},
      /baseUrl/,
    ],
    [
      'baseUrl with userinfo',
      {
        baseUrl: `https://user:${testCredentialValue}@aiplatform.googleapis.com`,
      },
      /baseUrl/,
    ],
    [
      'baseUrl with authority backslash and credentials',
      {
        baseUrl: `https://attacker.example\\user:${testCredentialValue}@aiplatform.googleapis.com`,
      },
      /baseUrl/,
    ],
    [
      'baseUrl with trailing tab before slash',
      {baseUrl: 'https://aiplatform.googleapis.com\t/'},
      /baseUrl/,
    ],
    [
      'baseUrl with trailing space before slash',
      {baseUrl: 'https://aiplatform.googleapis.com /'},
      /baseUrl/,
    ],
    [
      'baseUrl with leading whitespace',
      {baseUrl: ' https://proxy.example'},
      /baseUrl/,
    ],
    [
      'baseUrl with trailing whitespace',
      {baseUrl: 'https://proxy.example '},
      /baseUrl/,
    ],
    [
      'baseUrl with space in path',
      {baseUrl: 'https://proxy.example/vertex api'},
      /baseUrl/,
    ],
    [
      'baseUrl with embedded control-char authority smuggling',
      {baseUrl: 'https://\t/@aiplatform.googleapis.com'},
      /baseUrl/,
    ],
    [
      'baseUrl with non-HTTP scheme',
      {baseUrl: 'ftp://proxy.example'},
      /baseUrl/,
    ],
    [
      'baseUrl missing slashes after scheme',
      {baseUrl: 'https:aiplatform.googleapis.com'},
      /baseUrl/,
    ],
    [
      'baseUrl with triple slashes',
      {baseUrl: 'https:///aiplatform.googleapis.com'},
      /baseUrl/,
    ],
    ['unparseable baseUrl', {baseUrl: 'not-a-url'}, /baseUrl/],
    ['empty baseUrl', {baseUrl: ''}, /baseUrl/],
  ])('rejects invalid URL option (%s)', (_name, options, pattern) => {
    let caught: unknown;
    try {
      new GeminiDecisionsClassifier({
        vertexai: true,
        credentials: createFakeCredentials(),
        ...options,
      });
    } catch (error: unknown) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    if (!(caught instanceof Error)) {
      throw new Error('Expected an Error to be thrown.');
    }
    expect(caught.message).toMatch(pattern);
    expect(caught.message).not.toContain(testCredentialValue);
  });

  it('rejects malformed baseUrl in the constructor when apiKey is set', () => {
    expect(
      () =>
        new GeminiDecisionsClassifier({
          apiKey: 'test-key',
          baseUrl: 'https://aiplatform.googleapis.com\t/',
        }),
    ).toThrow(/baseUrl/);
  });

  it.each<[string, {baseUrl?: string; httpBaseUrl?: string}]>([
    ['custom HTTPS host via baseUrl', {baseUrl: 'https://proxy.example'}],
    [
      'custom HTTPS host via httpOptions.baseUrl',
      {httpBaseUrl: 'https://proxy.example/vertex'},
    ],
    [
      'non-TLS googleapis.com URL',
      {baseUrl: 'http://aiplatform.googleapis.com'},
    ],
    ['suffix-spoofed host', {baseUrl: 'https://notgoogleapis.com'}],
    ['bare googleapis.com apex host', {baseUrl: 'https://googleapis.com'}],
    ['leading-dot googleapis.com host', {baseUrl: 'https://.googleapis.com'}],
  ])(
    'refuses to load or send ADC to %s',
    async (_name, {baseUrl, httpBaseUrl}) => {
      const server = new FakeFetchServer();
      const classifier = new GeminiDecisionsClassifier({
        vertexai: true,
        project: 'my-project',
        ...(baseUrl !== undefined ? {baseUrl} : {}),
        httpOptions: {
          ...(httpBaseUrl !== undefined ? {baseUrl: httpBaseUrl} : {}),
          fetch: server.fetch,
        },
      });

      await expect(
        classifier.classify({
          input: 'x',
          questions: {urgent: URGENT},
        }),
      ).rejects.toThrow(/Pass credentials to call another host/);
      expect(googleAuthCtor).not.toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
    },
  );

  it('sends explicit credentials to a custom baseUrl and strips trailing slashes', async () => {
    const server = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const rootClassifier = createVertexClassifier(server, {
      baseUrl: 'https://proxy.example',
    });
    const prefixedClassifier = createVertexClassifier(server, {
      baseUrl: 'https://proxy.example/vertex///',
    });

    await rootClassifier.classify({input: 'x', questions: {urgent: URGENT}});
    await prefixedClassifier.classify({
      input: 'x',
      questions: {urgent: URGENT},
    });

    expect(server.requests[0].url).toBe(
      'https://proxy.example/v1beta1/projects/my-project/locations/global/decisions',
    );
    expect(server.requests[0].headers.get('authorization')).toBe(
      'Bearer token-1',
    );
    expect(server.requests[1].url).toBe(
      'https://proxy.example/vertex/v1beta1/projects/my-project/locations/global/decisions',
    );
  });

  it.each<
    [
      string,
      NonNullable<
        ConstructorParameters<typeof GeminiDecisionsClassifier>[0]
      >['credentials'],
    ]
  >([
    [
      'getAccessToken returning an empty string',
      {getAccessToken: async () => ({token: ''})},
    ],
    [
      'getRequestHeaders returning a bare Bearer prefix',
      {
        getRequestHeaders: async () => new Headers({authorization: 'Bearer '}),
      },
    ],
  ])(
    'rejects credentials without a token (%s) before sending a request',
    async (_name, credentials) => {
      const server = new FakeFetchServer();
      const classifier = createVertexClassifier(server, {credentials});

      await expect(
        classifier.classify({input: 'x', questions: {urgent: URGENT}}),
      ).rejects.toThrow(/no access token/);
      expect(server.requests).toHaveLength(0);
    },
  );

  it.each([
    [undefined, true],
    ['https://proxy.example', false],
  ])(
    'includes runtime tag on Google API hosts only (baseUrl: %s)',
    async (baseUrl, expectRuntimeTag) => {
      vi.stubEnv('GOOGLE_CLOUD_AGENT_ENGINE_ID', 'agent-engine-123');
      const server = new FakeFetchServer(
        jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
      );
      const classifier = new GeminiDecisionsClassifier({
        apiKey: 'test-key',
        ...(baseUrl !== undefined ? {baseUrl} : {}),
        httpOptions: {fetch: server.fetch},
      });

      await classifier.classify({input: 'x', questions: {urgent: URGENT}});

      const apiClient =
        server.requests[0].headers.get('x-goog-api-client') ?? '';
      const userAgent = server.requests[0].headers.get('user-agent') ?? '';
      expect(apiClient.includes('remote_reasoning_engine')).toBe(
        expectRuntimeTag,
      );
      expect(userAgent.includes('remote_reasoning_engine')).toBe(
        expectRuntimeTag,
      );
    },
  );

  it('rejects HTTP redirects and passes redirect error mode to fetch', async () => {
    const server = new FakeFetchServer(
      new Response(null, {
        status: 307,
        headers: {location: 'https://other.example/x'},
      }),
    );
    const classifier = createClassifierWithServer(server);

    const rejection = classifier.classify({
      input: 'x',
      questions: {urgent: URGENT},
    });
    await expect(rejection).rejects.toThrow(/was redirected with HTTP 307/);
    await expect(rejection).rejects.not.toHaveProperty('body');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0].redirect).toBe('error');
  });

  it.each<[string, unknown, unknown, boolean]>([
    ['a Web Worker without window or process', undefined, undefined, false],
    [
      'a non-Node runtime without process.versions.node',
      undefined,
      {env: {}},
      false,
    ],
    ['a browser with window defined', {}, undefined, true],
  ])(
    'refuses to load Application Default Credentials in %s',
    async (_label, windowValue, processValue, keepNodeProcess) => {
      const originalProcess = globalThis.process;
      const server = new FakeFetchServer();
      const classifier = new GeminiDecisionsClassifier({
        vertexai: true,
        project: 'my-project',
        httpOptions: {fetch: server.fetch},
      });

      try {
        vi.stubGlobal('window', windowValue);
        if (!keepNodeProcess) {
          vi.stubGlobal('process', processValue);
        }

        await expect(
          classifier.classify({input: 'x', questions: {urgent: URGENT}}),
        ).rejects.toThrow(
          /cannot load Application Default Credentials outside Node\.js.*Pass credentials explicitly/,
        );
        expect(googleAuthCtor).not.toHaveBeenCalled();
        expect(server.requests).toHaveLength(0);
      } finally {
        vi.stubGlobal('process', originalProcess);
        vi.unstubAllGlobals();
      }
    },
  );

  it('skips the GCP metadata server probe in a non-Node runtime without window', async () => {
    const originalProcess = globalThis.process;
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const server = new FakeFetchServer();
    const classifier = new GeminiDecisionsClassifier({
      vertexai: true,
      credentials: createFakeCredentials(),
      httpOptions: {fetch: server.fetch},
    });

    try {
      vi.stubGlobal('window', undefined);
      vi.stubGlobal('process', {env: {}});

      await expect(
        classifier.classify({input: 'x', questions: {urgent: URGENT}}),
      ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(server.requests).toHaveLength(0);
    } finally {
      vi.stubGlobal('process', originalProcess);
      vi.unstubAllGlobals();
    }
  });

  it('ignores GOOGLE_GENAI_USE_ENTERPRISE and GOOGLE_CLOUD_PROJECT when window is defined alongside process.env', async () => {
    clearClassifierEnv();
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', 'true');
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_API_KEY', 'env-key');
    vi.stubGlobal('window', {navigator: {userAgent: ''}});
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const geminiServer = new FakeFetchServer();
    const geminiClassifier = new GeminiDecisionsClassifier({
      httpOptions: {fetch: geminiServer.fetch},
    });
    await expect(
      geminiClassifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/requires an API key/);
    expect(googleAuthCtor).not.toHaveBeenCalled();
    expect(geminiServer.requests).toHaveLength(0);

    const vertexServer = new FakeFetchServer(
      jsonResponse({answers: {urgent: NOUL_ANSWER_PAYLOAD}}),
    );
    const vertexClassifier = new GeminiDecisionsClassifier({
      vertexai: true,
      credentials: createFakeCredentials(),
      httpOptions: {fetch: vertexServer.fetch},
    });
    await expect(
      vertexClassifier.classify({input: 'x', questions: {urgent: URGENT}}),
    ).rejects.toThrow(/GOOGLE_CLOUD_PROJECT/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(vertexServer.requests).toHaveLength(0);
  });
});
