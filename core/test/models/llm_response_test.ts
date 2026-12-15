/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createLlmResponse as createLlmResponseFromPackage} from '@google/adk';
import {
  BlockedReason,
  FinishReason,
  GenerateContentResponse,
  GenerateContentResponseUsageMetadata,
  type LogprobsResult,
} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {createLlmResponse} from '../../src/models/llm_response.js';

function makeResponse(
  overrides: Partial<GenerateContentResponse>,
): GenerateContentResponse {
  return overrides as GenerateContentResponse;
}

describe('createLlmResponse', () => {
  describe('happy path — candidate with content parts', () => {
    it('returns content from the first candidate', () => {
      const content = {parts: [{text: 'hello'}], role: 'model'};
      const response = makeResponse({
        candidates: [{content, finishReason: FinishReason.STOP}],
      });
      const result = createLlmResponse(response);
      expect(result.content).toBe(content);
    });

    it('includes groundingMetadata when present', () => {
      const groundingMetadata = {groundingChunks: []};
      const response = makeResponse({
        candidates: [
          {
            content: {parts: [{text: 'hi'}], role: 'model'},
            groundingMetadata,
          },
        ],
      });
      const result = createLlmResponse(response);
      expect(result.groundingMetadata).toBe(groundingMetadata);
    });

    it('includes citationMetadata when present', () => {
      const citationMetadata = {citations: []};
      const response = makeResponse({
        candidates: [
          {
            content: {parts: [{text: 'hi'}], role: 'model'},
            citationMetadata,
          },
        ],
      });
      const result = createLlmResponse(response);
      expect(result.citationMetadata).toBe(citationMetadata);
    });

    it('leaves citationMetadata undefined when explicitly undefined with content', () => {
      const response = makeResponse({
        candidates: [
          {
            content: {parts: [{text: 'Response text'}], role: 'model'},
            finishReason: FinishReason.STOP,
            citationMetadata: undefined,
          },
        ],
      });

      const result = createLlmResponse(response);

      expect(result.citationMetadata).toBeUndefined();
      expect(result.content?.parts?.[0]?.text).toBe('Response text');
    });

    it('includes usageMetadata when present', () => {
      const usageMetadata = {totalTokenCount: 42};
      const response = makeResponse({
        candidates: [{content: {parts: [{text: 'hi'}], role: 'model'}}],
        usageMetadata,
      });
      const result = createLlmResponse(response);
      expect(result.usageMetadata).toBe(usageMetadata);
    });

    it('includes finishReason from the first candidate', () => {
      const response = makeResponse({
        candidates: [
          {
            content: {parts: [{text: 'hi'}], role: 'model'},
            finishReason: FinishReason.STOP,
          },
        ],
      });
      const result = createLlmResponse(response);
      expect(result.finishReason).toBe(FinishReason.STOP);
    });

    it('uses only the first candidate when multiple are present', () => {
      const first = {parts: [{text: 'first'}], role: 'model'};
      const second = {parts: [{text: 'second'}], role: 'model'};
      const response = makeResponse({
        candidates: [{content: first}, {content: second}],
      });
      const result = createLlmResponse(response);
      expect(result.content).toBe(first);
    });

    it('does not set errorCode or errorMessage', () => {
      const response = makeResponse({
        candidates: [{content: {parts: [{text: 'ok'}], role: 'model'}}],
      });
      const result = createLlmResponse(response);
      expect(result.errorCode).toBeUndefined();
      expect(result.errorMessage).toBeUndefined();
    });
  });

  describe('candidate present but no content parts', () => {
    it('returns errorCode from finishReason when candidate has no content', () => {
      const response = makeResponse({
        candidates: [{finishReason: FinishReason.SAFETY}],
      });
      const result = createLlmResponse(response);
      expect(result.errorCode).toBe(FinishReason.SAFETY);
    });

    it('returns errorCode when candidate content has empty parts array', () => {
      const response = makeResponse({
        candidates: [
          {
            content: {parts: [], role: 'model'},
            finishReason: FinishReason.MAX_TOKENS,
            finishMessage: 'max tokens reached',
          },
        ],
      });
      const result = createLlmResponse(response);
      expect(result.errorCode).toBe(FinishReason.MAX_TOKENS);
      expect(result.errorMessage).toBe('max tokens reached');
    });

    it('includes usageMetadata in the error response', () => {
      const usageMetadata = {totalTokenCount: 10};
      const response = makeResponse({
        candidates: [{finishReason: FinishReason.SAFETY}],
        usageMetadata,
      });
      const result = createLlmResponse(response);
      expect(result.usageMetadata).toBe(usageMetadata);
    });

    it('does not set content', () => {
      const response = makeResponse({
        candidates: [{finishReason: FinishReason.SAFETY}],
      });
      const result = createLlmResponse(response);
      expect(result.content).toBeUndefined();
    });

    it('preserves finishReason when candidate has no content parts', () => {
      const withoutContent = createLlmResponse(
        makeResponse({
          candidates: [{finishReason: FinishReason.SAFETY}],
        }),
      );
      const withEmptyParts = createLlmResponse(
        makeResponse({
          candidates: [
            {
              content: {parts: [], role: 'model'},
              finishReason: FinishReason.MAX_TOKENS,
            },
          ],
        }),
      );

      expect(withoutContent.finishReason).toBe(FinishReason.SAFETY);
      expect(withEmptyParts.finishReason).toBe(FinishReason.MAX_TOKENS);
    });

    it('preserves citationMetadata on candidate error responses without content', () => {
      const citationMetadata = {
        citations: [
          {
            startIndex: 0,
            endIndex: 10,
            uri: 'https://example.com',
          },
        ],
      };
      const response = makeResponse({
        candidates: [
          {
            content: undefined,
            finishReason: FinishReason.RECITATION,
            finishMessage: 'Response blocked due to recitation triggered',
            citationMetadata,
          },
        ],
      });

      const result = createLlmResponse(response);

      expect(result.citationMetadata).toEqual(citationMetadata);
      expect(result.errorCode).toBe(FinishReason.RECITATION);
      expect(result.errorMessage).toBe(
        'Response blocked due to recitation triggered',
      );
    });
  });

  describe('prompt feedback block', () => {
    it('returns blockReason as errorCode', () => {
      const response = makeResponse({
        promptFeedback: {
          blockReason: BlockedReason.SAFETY,
          blockReasonMessage: 'blocked by safety',
        },
      });
      const result = createLlmResponse(response);
      expect(result.errorCode).toBe('SAFETY');
    });

    it('returns blockReasonMessage as errorMessage', () => {
      const response = makeResponse({
        promptFeedback: {
          blockReason: BlockedReason.OTHER,
          blockReasonMessage: 'other reason',
        },
      });
      const result = createLlmResponse(response);
      expect(result.errorMessage).toBe('other reason');
    });

    it('includes usageMetadata in the prompt feedback response', () => {
      const usageMetadata = {totalTokenCount: 5};
      const response = makeResponse({
        promptFeedback: {
          blockReason: BlockedReason.SAFETY,
          blockReasonMessage: '',
        },
        usageMetadata,
      });
      const result = createLlmResponse(response);
      expect(result.usageMetadata).toBe(usageMetadata);
    });

    it('does not set content', () => {
      const response = makeResponse({
        promptFeedback: {
          blockReason: BlockedReason.SAFETY,
          blockReasonMessage: '',
        },
      });
      const result = createLlmResponse(response);
      expect(result.content).toBeUndefined();
    });
  });

  describe('unknown fallback', () => {
    it('returns UNKNOWN_ERROR code when no candidates or promptFeedback', () => {
      const result = createLlmResponse(makeResponse({}));
      expect(result.errorCode).toBe('UNKNOWN_ERROR');
    });

    it('returns the unknown error message', () => {
      const result = createLlmResponse(makeResponse({}));
      expect(result.errorMessage).toBe('Unknown error.');
    });

    it('includes usageMetadata in the fallback response', () => {
      const usageMetadata = {totalTokenCount: 0};
      const result = createLlmResponse(makeResponse({usageMetadata}));
      expect(result.usageMetadata).toBe(usageMetadata);
    });

    it('does not set content', () => {
      const result = createLlmResponse(makeResponse({}));
      expect(result.content).toBeUndefined();
    });

    it('returns UNKNOWN_ERROR when candidates array is empty', () => {
      const result = createLlmResponse(makeResponse({candidates: []}));
      expect(result.errorCode).toBe('UNKNOWN_ERROR');
    });
  });
});

describe('createLlmResponse with a resumed generation', () => {
  function resumedUsage({
    promptTokenCount,
    initialPromptTokenCount,
  }: {
    promptTokenCount: number;
    initialPromptTokenCount: number;
  }): GenerateContentResponseUsageMetadata {
    const usage: GenerateContentResponseUsageMetadata = {promptTokenCount};
    Object.defineProperty(usage, 'initialPromptTokenCount', {
      get: () => initialPromptTokenCount,
      enumerable: false,
    });
    return usage;
  }

  it('keeps initialPromptTokenCount when the response is serialized', () => {
    const response = makeResponse({
      candidates: [{content: {parts: [{text: 'hi'}], role: 'model'}}],
      usageMetadata: resumedUsage({
        promptTokenCount: 30,
        initialPromptTokenCount: 10,
      }),
    });

    const result = createLlmResponse(response);

    expect(JSON.parse(JSON.stringify(result.usageMetadata))).toEqual({
      promptTokenCount: 30,
      initialPromptTokenCount: 10,
    });
  });

  it('does not change the SDK usage object', () => {
    const usageMetadata = resumedUsage({
      promptTokenCount: 30,
      initialPromptTokenCount: 10,
    });

    createLlmResponse(makeResponse({usageMetadata}));

    expect(Object.keys(usageMetadata)).toEqual(['promptTokenCount']);
  });

  it('keeps the SDK usage object of a generation that was not resumed', () => {
    const usageMetadata = resumedUsage({
      promptTokenCount: 10,
      initialPromptTokenCount: 10,
    });

    const result = createLlmResponse(makeResponse({usageMetadata}));

    expect(result.usageMetadata).toBe(usageMetadata);
  });
});

describe('createLlmResponse from the package entry point', () => {
  it('is the same function as the module export', () => {
    expect(createLlmResponseFromPackage).toBe(createLlmResponse);
  });

  it('builds a response from a GenerateContentResponse', () => {
    const content = {parts: [{text: 'hello'}], role: 'model'};
    expect(
      createLlmResponseFromPackage(
        makeResponse({
          candidates: [{content, finishReason: FinishReason.STOP}],
        }),
      ),
    ).toEqual({
      content,
      groundingMetadata: undefined,
      citationMetadata: undefined,
      usageMetadata: undefined,
      finishReason: FinishReason.STOP,
    });
  });

  it('reports a blocked prompt as an error', () => {
    const result = createLlmResponseFromPackage(
      makeResponse({
        promptFeedback: {
          blockReason: BlockedReason.SAFETY,
          blockReasonMessage: 'Blocked.',
        },
      }),
    );
    expect(result.errorCode).toBe(BlockedReason.SAFETY);
    expect(result.errorMessage).toBe('Blocked.');
  });
});

describe('createLlmResponse logprobs', () => {
  it('extracts avgLogprobs and logprobsResult from the first candidate', () => {
    const avgLogprobs = -0.75;
    const logprobsResult: LogprobsResult = {
      chosenCandidates: [],
      topCandidates: [],
    };
    const response = makeResponse({
      candidates: [
        {
          content: {parts: [{text: 'Response text'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs,
          logprobsResult,
        },
      ],
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBe(avgLogprobs);
    expect(result.logprobsResult).toEqual(logprobsResult);
    expect(result.content?.parts?.[0]?.text).toBe('Response text');
    expect(result.finishReason).toBe(FinishReason.STOP);
  });

  it('leaves avgLogprobs and logprobsResult undefined when absent', () => {
    const response = makeResponse({
      candidates: [
        {
          content: {parts: [{text: 'Response text'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs: undefined,
          logprobsResult: undefined,
        },
      ],
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBeUndefined();
    expect(result.logprobsResult).toBeUndefined();
    expect(result.content?.parts?.[0]?.text).toBe('Response text');
  });

  it('preserves avgLogprobs on candidate error responses without content', () => {
    const avgLogprobs = -2.1;
    const response = makeResponse({
      candidates: [
        {
          content: undefined,
          finishReason: FinishReason.SAFETY,
          finishMessage: 'Safety filter triggered',
          avgLogprobs,
          logprobsResult: undefined,
        },
      ],
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBe(avgLogprobs);
    expect(result.logprobsResult).toBeUndefined();
    expect(result.errorCode).toBe(FinishReason.SAFETY);
    expect(result.errorMessage).toBe('Safety filter triggered');
  });

  it('leaves avgLogprobs and logprobsResult undefined when no candidates exist', () => {
    const response = makeResponse({
      candidates: [],
      promptFeedback: {
        blockReason: BlockedReason.SAFETY,
        blockReasonMessage: 'Prompt blocked for safety',
      },
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBeUndefined();
    expect(result.logprobsResult).toBeUndefined();
    expect(result.errorCode).toBe(BlockedReason.SAFETY);
    expect(result.errorMessage).toBe('Prompt blocked for safety');
  });

  it('preserves detailed chosenCandidates and topCandidates in logprobsResult', () => {
    const avgLogprobs = -0.27;
    const logprobsResult: LogprobsResult = {
      chosenCandidates: [
        {token: 'The', logProbability: -0.1, tokenId: 123},
        {token: ' capital', logProbability: -0.5, tokenId: 456},
        {token: ' of', logProbability: -0.2, tokenId: 789},
      ],
      topCandidates: [
        {
          candidates: [
            {token: 'The', logProbability: -0.1, tokenId: 123},
            {token: 'A', logProbability: -2.3, tokenId: 124},
            {token: 'This', logProbability: -3.1, tokenId: 125},
          ],
        },
        {
          candidates: [
            {token: ' capital', logProbability: -0.5, tokenId: 456},
            {token: ' city', logProbability: -1.2, tokenId: 457},
            {token: ' main', logProbability: -2.8, tokenId: 458},
          ],
        },
      ],
    };
    const response = makeResponse({
      candidates: [
        {
          content: {parts: [{text: 'The capital of France is Paris.'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs,
          logprobsResult,
        },
      ],
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBe(avgLogprobs);
    expect(result.logprobsResult?.chosenCandidates).toHaveLength(3);
    expect(result.logprobsResult?.chosenCandidates?.[0]).toEqual({
      token: 'The',
      logProbability: -0.1,
      tokenId: 123,
    });
    expect(result.logprobsResult?.chosenCandidates?.[1]).toEqual({
      token: ' capital',
      logProbability: -0.5,
      tokenId: 456,
    });
    expect(result.logprobsResult?.topCandidates).toHaveLength(2);
    expect(result.logprobsResult?.topCandidates?.[0]?.candidates).toHaveLength(
      3,
    );
    expect(result.logprobsResult?.topCandidates?.[0]?.candidates?.[2]).toEqual({
      token: 'This',
      logProbability: -3.1,
      tokenId: 125,
    });
  });

  it('preserves logprobsResult when topCandidates is empty', () => {
    const logprobsResult: LogprobsResult = {
      chosenCandidates: [
        {token: 'Hello', logProbability: -0.05, tokenId: 111},
        {token: ' world', logProbability: -0.8, tokenId: 222},
      ],
      topCandidates: [],
    };
    const response = makeResponse({
      candidates: [
        {
          content: {parts: [{text: 'Hello world'}]},
          finishReason: FinishReason.STOP,
          avgLogprobs: -0.425,
          logprobsResult,
        },
      ],
    });

    const result = createLlmResponse(response);

    expect(result.avgLogprobs).toBe(-0.425);
    expect(result.logprobsResult?.chosenCandidates).toHaveLength(2);
    expect(result.logprobsResult?.topCandidates).toEqual([]);
    expect(result.logprobsResult?.chosenCandidates?.[0]?.token).toBe('Hello');
    expect(result.logprobsResult?.chosenCandidates?.[1]?.token).toBe(' world');
  });
});

describe('createLlmResponse empty content with FinishReason.STOP and modelVersion', () => {
  it('treats candidate with empty or omitted content and FinishReason.STOP as non-error response', () => {
    const groundingMetadata = {groundingChunks: []};
    const citationMetadata = {citations: []};
    const emptyPartsResult = createLlmResponse(
      makeResponse({
        modelVersion: 'gemini-flash-latest',
        candidates: [
          {
            content: {parts: []},
            finishReason: FinishReason.STOP,
            groundingMetadata,
            citationMetadata,
          },
        ],
      }),
    );
    const omittedContentResult = createLlmResponse(
      makeResponse({
        candidates: [
          {
            content: undefined,
            finishReason: FinishReason.STOP,
          },
        ],
      }),
    );

    expect(emptyPartsResult.errorCode).toBeUndefined();
    expect(emptyPartsResult.errorMessage).toBeUndefined();
    expect(emptyPartsResult.content).toEqual({parts: []});
    expect(emptyPartsResult.finishReason).toBe(FinishReason.STOP);
    expect(emptyPartsResult.groundingMetadata).toBe(groundingMetadata);
    expect(emptyPartsResult.citationMetadata).toBe(citationMetadata);
    expect(emptyPartsResult.modelVersion).toBe('gemini-flash-latest');

    expect(omittedContentResult.errorCode).toBeUndefined();
    expect(omittedContentResult.errorMessage).toBeUndefined();
    expect(omittedContentResult.content).toBeUndefined();
    expect(omittedContentResult.finishReason).toBe(FinishReason.STOP);
  });

  it('populates modelVersion across all response branches and leaves it undefined when absent', () => {
    const success = createLlmResponse(
      makeResponse({
        modelVersion: 'gemini-flash-latest',
        candidates: [
          {
            content: {parts: [{text: 'Response text'}]},
            finishReason: FinishReason.STOP,
          },
        ],
      }),
    );
    const candidateError = createLlmResponse(
      makeResponse({
        modelVersion: 'gemini-flash-latest',
        candidates: [
          {
            content: undefined,
            finishReason: FinishReason.SAFETY,
            finishMessage: 'Safety blocked',
          },
        ],
      }),
    );
    const promptBlocked = createLlmResponse(
      makeResponse({
        modelVersion: 'gemini-flash-latest',
        promptFeedback: {
          blockReason: BlockedReason.SAFETY,
          blockReasonMessage: 'Prompt blocked',
        },
      }),
    );
    const unknownFallback = createLlmResponse(
      makeResponse({
        modelVersion: 'gemini-flash-latest',
      }),
    );
    const absentVersion = createLlmResponse(
      makeResponse({
        candidates: [
          {
            content: {parts: [{text: 'No version'}]},
            finishReason: FinishReason.STOP,
          },
        ],
      }),
    );

    expect(success.modelVersion).toBe('gemini-flash-latest');
    expect(candidateError.modelVersion).toBe('gemini-flash-latest');
    expect(promptBlocked.modelVersion).toBe('gemini-flash-latest');
    expect(unknownFallback.modelVersion).toBe('gemini-flash-latest');
    expect(absentVersion.modelVersion).toBeUndefined();
  });
});
