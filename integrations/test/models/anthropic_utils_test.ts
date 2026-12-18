/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Anthropic} from '@anthropic-ai/sdk';
import {logger} from '@google/adk';
import {
  FinishReason,
  Language,
  type Part,
  type Schema,
  Type,
} from '@google/genai';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  type AnthropicUsageLike,
  applyCacheBreakpoints,
  buildAnthropicThinkingParam,
  buildAnthropicUsageMetadata,
  buildFinalAnthropicResponse,
  ClaudeRole,
  contentBlockToPart,
  contentToMessageParam,
  createAnthropicClient,
  createDirectAnthropicClient,
  extractNumericUsageCounts,
  extractSystemInstructionText,
  extractThinkingTokenCount,
  functionDeclarationToToolParam,
  isTruncatingStopReason,
  messageToGenerateContentResponse,
  parseToolUseArgsJson,
  partToMessageBlock,
  REFUSED_TOOL_USE_ERROR_MESSAGE,
  toCacheControl,
  toClaudeRole,
  toGoogleGenaiFinishReason,
  ToolUseIdSanitizer,
  TRUNCATED_TOOL_USE_ERROR_MESSAGE,
} from '../../src/models/anthropic_utils.js';

const {mockAnthropicVertexCtor, mockImportState} = vi.hoisted(() => {
  const importState = {shouldFailImport: false};
  const ctorFn = vi.fn(function (this: {options?: unknown}, options: unknown) {
    this.options = options;
  });
  return {
    mockAnthropicVertexCtor: ctorFn,
    mockImportState: importState,
  };
});

const {mockAnthropicCtor, mockAnthropicSdkState} = vi.hoisted(() => {
  const anthropicSdkState: {
    shouldFailImport: boolean;
    ctorError?: Error;
    credentials?: unknown;
    authStateFactory?: (client: {
      credentials?: unknown;
    }) => {resolution?: Promise<unknown> | null; error?: unknown} | undefined;
  } = {
    shouldFailImport: false,
  };
  const anthropicCtorFn = vi.fn(function (
    this: {
      options?: unknown;
      apiKey?: string | null;
      authToken?: string | null;
      credentials?: unknown;
      _authState?: {resolution?: Promise<unknown> | null; error?: unknown};
    },
    options: unknown,
  ) {
    if (anthropicSdkState.ctorError) {
      throw anthropicSdkState.ctorError;
    }
    this.options = options;
    this.apiKey = process.env['ANTHROPIC_API_KEY'] || null;
    this.authToken = process.env['ANTHROPIC_AUTH_TOKEN'] || null;
    this.credentials = anthropicSdkState.credentials ?? null;
    if (anthropicSdkState.authStateFactory) {
      this._authState = anthropicSdkState.authStateFactory(this);
    }
  });
  return {
    mockAnthropicCtor: anthropicCtorFn,
    mockAnthropicSdkState: anthropicSdkState,
  };
});

vi.mock('@anthropic-ai/sdk', () => ({
  get Anthropic() {
    if (mockAnthropicSdkState.shouldFailImport) {
      return undefined;
    }
    return mockAnthropicCtor;
  },
}));

vi.mock('@anthropic-ai/vertex-sdk', () => ({
  get AnthropicVertex() {
    if (mockImportState.shouldFailImport) {
      return undefined;
    }
    return mockAnthropicVertexCtor;
  },
}));

function createSampleAnthropicMessage(
  overrides: Partial<Anthropic.Message> = {},
): Anthropic.Message {
  return {
    id: 'msg_01',
    type: 'message',
    role: 'assistant',
    model: 'claude-sonnet-4-6@default',
    container: null,
    content: [{type: 'text', text: 'Hello from Claude!', citations: null}],
    diagnostics: null,
    stop_details: null,
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 15,
      output_tokens: 8,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
      cache_creation: null,
      inference_geo: null,
      output_tokens_details: null,
      server_tool_use: null,
      service_tier: null,
      speed: null,
    },
    ...overrides,
  };
}

describe('Claude conversion helpers', () => {
  describe('buildAnthropicThinkingParam', () => {
    it('enables thinking with budget_tokens when a positive thinkingBudget is configured', () => {
      expect(
        buildAnthropicThinkingParam({
          thinkingConfig: {thinkingBudget: 5000},
        }),
      ).toEqual({
        type: 'enabled',
        budget_tokens: 5000,
      });
    });

    it('returns disabled thinking when thinkingBudget is zero', () => {
      expect(
        buildAnthropicThinkingParam({
          thinkingConfig: {thinkingBudget: 0},
        }),
      ).toEqual({
        type: 'disabled',
      });
    });

    it('throws when thinkingConfig is provided without a thinkingBudget', () => {
      expect(() =>
        buildAnthropicThinkingParam({
          thinkingConfig: {},
        }),
      ).toThrow('thinkingBudget must be set explicitly');
    });

    it('uses adaptive thinking with summarized display when thinkingBudget is -1', () => {
      expect(
        buildAnthropicThinkingParam({
          thinkingConfig: {thinkingBudget: -1},
        }),
      ).toEqual({
        type: 'adaptive',
        display: 'summarized',
      });
    });

    it('uses adaptive thinking with summarized display for any negative thinkingBudget', () => {
      expect(
        buildAnthropicThinkingParam({
          thinkingConfig: {thinkingBudget: -5},
        }),
      ).toEqual({
        type: 'adaptive',
        display: 'summarized',
      });
    });

    it('omits display when a manual positive thinkingBudget is configured', () => {
      const result = buildAnthropicThinkingParam({
        thinkingConfig: {thinkingBudget: 2048},
      });
      expect(result).toBeDefined();
      expect('display' in (result ?? {})).toBe(false);
    });

    it('returns undefined when config or thinkingConfig is omitted', () => {
      expect(buildAnthropicThinkingParam(undefined)).toBeUndefined();
      expect(
        buildAnthropicThinkingParam({systemInstruction: 'test'}),
      ).toBeUndefined();
    });
  });

  describe('extractSystemInstructionText', () => {
    it('extracts systemInstruction when passed as a string, Content, Part, or PartUnion[]', () => {
      expect(
        extractSystemInstructionText({
          contents: [],
          config: {systemInstruction: 'Be helpful.'},
          liveConnectConfig: {},
          toolsDict: {},
        }),
      ).toBe('Be helpful.');

      expect(
        extractSystemInstructionText({
          contents: [],
          config: {
            systemInstruction: {
              role: 'system',
              parts: [{text: 'Line 1'}, {text: 'Line 2'}],
            },
          },
          liveConnectConfig: {},
          toolsDict: {},
        }),
      ).toBe('Line 1\nLine 2');

      expect(
        extractSystemInstructionText({
          contents: [],
          config: {
            systemInstruction: {text: 'Single part instruction'},
          },
          liveConnectConfig: {},
          toolsDict: {},
        }),
      ).toBe('Single part instruction');

      expect(
        extractSystemInstructionText({
          contents: [],
          config: {
            systemInstruction: [
              'First array entry',
              {text: 'Second array entry'},
            ],
          },
          liveConnectConfig: {},
          toolsDict: {},
        }),
      ).toBe('First array entry\nSecond array entry');
    });
  });

  describe('toClaudeRole', () => {
    it('maps model and assistant roles to assistant', () => {
      expect(toClaudeRole('model')).toBe('assistant');
      expect(toClaudeRole('assistant')).toBe('assistant');
      expect(toClaudeRole('model')).toBe(ClaudeRole.ASSISTANT);
    });

    it('maps user and other roles to user', () => {
      expect(toClaudeRole('user')).toBe('user');
      expect(toClaudeRole(undefined)).toBe('user');
      expect(toClaudeRole('system')).toBe('user');
      expect(toClaudeRole('user')).toBe(ClaudeRole.USER);
    });
  });

  describe('toGoogleGenaiFinishReason', () => {
    it('maps end_turn, stop_sequence, tool_use, and pause_turn to STOP', () => {
      expect(toGoogleGenaiFinishReason('end_turn')).toBe(FinishReason.STOP);
      expect(toGoogleGenaiFinishReason('stop_sequence')).toBe(
        FinishReason.STOP,
      );
      expect(toGoogleGenaiFinishReason('tool_use')).toBe(FinishReason.STOP);
      expect(toGoogleGenaiFinishReason('pause_turn')).toBe(FinishReason.STOP);
    });

    it('maps max_tokens and model_context_window_exceeded to MAX_TOKENS', () => {
      expect(toGoogleGenaiFinishReason('max_tokens')).toBe(
        FinishReason.MAX_TOKENS,
      );
      expect(toGoogleGenaiFinishReason('model_context_window_exceeded')).toBe(
        FinishReason.MAX_TOKENS,
      );
    });

    it('maps refusal to SAFETY', () => {
      expect(toGoogleGenaiFinishReason('refusal')).toBe(FinishReason.SAFETY);
    });

    it('maps unknown or null stop reasons to FINISH_REASON_UNSPECIFIED', () => {
      expect(toGoogleGenaiFinishReason(null)).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
      expect(toGoogleGenaiFinishReason(undefined)).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
      expect(toGoogleGenaiFinishReason('unknown_reason')).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
    });

    it.each<[Anthropic.StopReason | string | null | undefined, FinishReason]>([
      ['end_turn', FinishReason.STOP],
      ['stop_sequence', FinishReason.STOP],
      ['tool_use', FinishReason.STOP],
      ['pause_turn', FinishReason.STOP],
      ['max_tokens', FinishReason.MAX_TOKENS],
      ['model_context_window_exceeded', FinishReason.MAX_TOKENS],
      ['refusal', FinishReason.SAFETY],
      ['unknown', FinishReason.FINISH_REASON_UNSPECIFIED],
      [null, FinishReason.FINISH_REASON_UNSPECIFIED],
      [undefined, FinishReason.FINISH_REASON_UNSPECIFIED],
    ])(
      'maps stop reason %s to the expected FinishReason',
      (stopReason, expectedFinishReason) => {
        expect(toGoogleGenaiFinishReason(stopReason)).toBe(
          expectedFinishReason,
        );
      },
    );
  });

  describe('ToolUseIdSanitizer', () => {
    it('pairs multiple missing tool IDs with the same tool name in FIFO order', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const call1 = partToMessageBlock(
        {functionCall: {name: 'get_weather', args: {city: 'Paris'}}},
        sanitizer,
      );
      const call2 = partToMessageBlock(
        {functionCall: {name: 'get_weather', args: {city: 'London'}}},
        sanitizer,
      );
      const result1 = partToMessageBlock(
        {
          functionResponse: {
            name: 'get_weather',
            response: {result: 'Sunny'},
          },
        },
        sanitizer,
      );
      const result2 = partToMessageBlock(
        {
          functionResponse: {
            name: 'get_weather',
            response: {result: 'Rainy'},
          },
        },
        sanitizer,
      );

      expect(call1).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'get_weather',
        input: {city: 'Paris'},
      });
      expect(call2).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_1',
        name: 'get_weather',
        input: {city: 'London'},
      });
      expect(result1).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_0',
        content: 'Sunny',
        is_error: false,
      });
      expect(result2).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_1',
        content: 'Rainy',
        is_error: false,
      });
    });

    it('pairs missing tool IDs by tool name when responses arrive out of order', () => {
      const sanitizer = new ToolUseIdSanitizer();
      expect(sanitizer.sanitize(undefined, 'tool_a', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(undefined, 'tool_b', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize(undefined, 'tool_b', false)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize(undefined, 'tool_a', false)).toBe(
        'toolu_fallback_0',
      );
    });

    it('falls back to FIFO order across unpaired calls when response toolName does not match', () => {
      const sanitizer = new ToolUseIdSanitizer();
      expect(sanitizer.sanitize(undefined, 'tool_a', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(undefined, 'other_tool', false)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(undefined, 'tool_a', false)).toBe(
        'toolu_fallback_1',
      );
    });

    it('removes assigned ID from unpairedCallsList when a named response claims it', () => {
      const sanitizer = new ToolUseIdSanitizer();
      expect(sanitizer.sanitize('', 'fetch_schema', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('', 'execute_sql', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize('', 'fetch_schema', false)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('', '', false)).toBe('toolu_fallback_1');
    });

    it('removes assigned ID from unpairedCallsByName when an anonymous response claims it', () => {
      const sanitizer = new ToolUseIdSanitizer();
      expect(sanitizer.sanitize('', 'fetch_schema', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('', 'fetch_schema', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize('', '', false)).toBe('toolu_fallback_0');
      expect(sanitizer.sanitize('', 'fetch_schema', false)).toBe(
        'toolu_fallback_1',
      );
    });

    it('maps an unmapped non-empty invalid ID on a response to a deterministic fallback ID', () => {
      const sanitizer = new ToolUseIdSanitizer();
      expect(sanitizer.sanitize('bad id!', 'tool_a', false)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('bad id!', 'tool_a', false)).toBe(
        'toolu_fallback_0',
      );
    });

    it('preserves 128-character valid tool IDs and remaps 129-character IDs consistently', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const maxValidId = 'a'.repeat(128);
      const overlongId = 'b'.repeat(129);

      expect(sanitizer.sanitize(maxValidId, 'lookup', true)).toBe(maxValidId);
      expect(sanitizer.sanitize(maxValidId, 'lookup', false)).toBe(maxValidId);

      expect(sanitizer.sanitize(overlongId, 'lookup', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(overlongId, 'lookup', false)).toBe(
        'toolu_fallback_0',
      );
    });

    it('avoids colliding fallback IDs with incoming valid toolu_fallback_N IDs', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const overlongId = 'b'.repeat(129);

      expect(sanitizer.sanitize('toolu_fallback_0', 'lookup', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(overlongId, 'lookup', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize('toolu_fallback_0', 'lookup', false)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize(overlongId, 'lookup', false)).toBe(
        'toolu_fallback_1',
      );
    });

    it('remaps an incoming literal toolu_fallback_0 consistently when an invalid ID minted it first', () => {
      const sanitizer = new ToolUseIdSanitizer();

      expect(sanitizer.sanitize('bad id!', 'lookupTool', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('toolu_fallback_0', 'searchTool', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize('bad id!', 'lookupTool', false)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('toolu_fallback_0', 'searchTool', false)).toBe(
        'toolu_fallback_1',
      );
    });

    it('remaps an incoming literal toolu_fallback_0 when missing IDs minted it first without corrupting unpaired queues', () => {
      const sanitizer = new ToolUseIdSanitizer();

      expect(sanitizer.sanitize(undefined, 'lookupTool', true)).toBe(
        'toolu_fallback_0',
      );
      expect(sanitizer.sanitize('', 'searchTool', true)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize('toolu_fallback_0', 'literalTool', true)).toBe(
        'toolu_fallback_2',
      );
      expect(sanitizer.sanitize('toolu_fallback_0', 'literalTool', false)).toBe(
        'toolu_fallback_2',
      );
      expect(sanitizer.sanitize('', 'searchTool', false)).toBe(
        'toolu_fallback_1',
      );
      expect(sanitizer.sanitize(undefined, 'lookupTool', false)).toBe(
        'toolu_fallback_0',
      );

      const emptyFirst = new ToolUseIdSanitizer();
      expect(emptyFirst.sanitize('', 'lookupTool', true)).toBe(
        'toolu_fallback_0',
      );
      expect(emptyFirst.sanitize('toolu_fallback_0', 'literalTool', true)).toBe(
        'toolu_fallback_1',
      );
      expect(
        emptyFirst.sanitize('toolu_fallback_0', 'literalTool', false),
      ).toBe('toolu_fallback_1');
      expect(emptyFirst.sanitize('', 'lookupTool', false)).toBe(
        'toolu_fallback_0',
      );
    });

    it('resolves chained fallback collisions and skips pre-existing valid fallback IDs', () => {
      const chained = new ToolUseIdSanitizer();

      expect(chained.sanitize('bad id!', 'toolA', true)).toBe(
        'toolu_fallback_0',
      );
      expect(chained.sanitize('toolu_fallback_0', 'toolB', true)).toBe(
        'toolu_fallback_1',
      );
      expect(chained.sanitize('toolu_fallback_1', 'toolC', true)).toBe(
        'toolu_fallback_2',
      );
      expect(chained.sanitize('toolu_fallback_0', 'toolB', true)).toBe(
        'toolu_fallback_1',
      );
      expect(chained.sanitize('toolu_fallback_0', 'toolB', false)).toBe(
        'toolu_fallback_1',
      );
      expect(chained.sanitize('toolu_fallback_1', 'toolC', false)).toBe(
        'toolu_fallback_2',
      );
      expect(chained.sanitize('bad id!', 'toolA', false)).toBe(
        'toolu_fallback_0',
      );

      const mixed = new ToolUseIdSanitizer();
      expect(mixed.sanitize('toolu_fallback_1', 'validTool', true)).toBe(
        'toolu_fallback_1',
      );
      expect(mixed.sanitize('bad id!', 'invalidTool', true)).toBe(
        'toolu_fallback_0',
      );
      expect(mixed.sanitize('toolu_fallback_0', 'literalTool', true)).toBe(
        'toolu_fallback_2',
      );
      expect(mixed.sanitize('toolu_fallback_1', 'validTool', false)).toBe(
        'toolu_fallback_1',
      );
      expect(mixed.sanitize('bad id!', 'invalidTool', false)).toBe(
        'toolu_fallback_0',
      );
      expect(mixed.sanitize('toolu_fallback_0', 'literalTool', false)).toBe(
        'toolu_fallback_2',
      );
    });

    it('produces unique tool_use IDs and matching tool_result IDs in contentToMessageParam across mixed fallback collisions', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const assistantMessage = contentToMessageParam(
        {
          role: 'model',
          parts: [
            {functionCall: {id: 'bad id!', name: 'toolAlpha', args: {}}},
            {functionCall: {name: 'toolBeta', args: {}}},
            {
              functionCall: {
                id: 'toolu_fallback_0',
                name: 'toolGamma',
                args: {},
              },
            },
          ],
        },
        sanitizer,
      );
      const userMessage = contentToMessageParam(
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'toolu_fallback_0',
                name: 'toolGamma',
                response: {result: 'gamma'},
              },
            },
            {
              functionResponse: {
                name: 'toolBeta',
                response: {result: 'beta'},
              },
            },
            {
              functionResponse: {
                id: 'bad id!',
                name: 'toolAlpha',
                response: {result: 'alpha'},
              },
            },
          ],
        },
        sanitizer,
      );

      const assistantBlocks = Array.isArray(assistantMessage.content)
        ? assistantMessage.content
        : [];
      const userBlocks = Array.isArray(userMessage.content)
        ? userMessage.content
        : [];
      const toolUseIds = assistantBlocks.flatMap((block) =>
        block.type === 'tool_use' ? [block.id] : [],
      );
      const toolResultIds = userBlocks.flatMap((block) =>
        block.type === 'tool_result' ? [block.tool_use_id] : [],
      );

      expect(toolUseIds).toEqual([
        'toolu_fallback_0',
        'toolu_fallback_1',
        'toolu_fallback_2',
      ]);
      expect(new Set(toolUseIds).size).toBe(3);
      expect(toolResultIds).toEqual([
        'toolu_fallback_2',
        'toolu_fallback_1',
        'toolu_fallback_0',
      ]);
      expect(new Set(toolResultIds)).toEqual(new Set(toolUseIds));
    });
  });

  describe('partToMessageBlock', () => {
    it('converts a text part into a TextBlockParam', () => {
      expect(partToMessageBlock({text: 'Check status'})).toEqual({
        type: 'text',
        text: 'Check status',
      });
    });

    it('converts a functionCall part into a ToolUseBlockParam', () => {
      expect(
        partToMessageBlock({
          functionCall: {
            id: 'toolu_123',
            name: 'lookup_order',
            args: {orderId: 'ORD-42'},
          },
        }),
      ).toEqual({
        type: 'tool_use',
        id: 'toolu_123',
        name: 'lookup_order',
        input: {orderId: 'ORD-42'},
      });
    });

    it('assigns a fallback id and defaults missing functionCall args', () => {
      expect(
        partToMessageBlock({
          functionCall: {
            name: 'ping',
          },
        }),
      ).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'ping',
        input: {},
      });
    });

    it('preserves valid tool use IDs matching ^[a-zA-Z0-9_-]+$', () => {
      const validIds = ['toolu_01A09q90qw90lq917835lq9', 'adk-12345-abc_DEF'];
      for (const validId of validIds) {
        expect(
          partToMessageBlock({
            functionCall: {id: validId, name: 'test_tool', args: {}},
          }),
        ).toEqual({
          type: 'tool_use',
          id: validId,
          name: 'test_tool',
          input: {},
        });
        expect(
          partToMessageBlock({
            functionResponse: {
              id: validId,
              name: 'test_tool',
              response: {result: 'ok'},
            },
          }),
        ).toEqual({
          type: 'tool_result',
          tool_use_id: validId,
          content: 'ok',
          is_error: false,
        });
      }
    });

    it('preserves valid 128-character tool IDs and remaps 129-character IDs across paired functionCall and functionResponse blocks', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const maxValidId = 'a'.repeat(128);
      const overlongId = 'b'.repeat(129);

      expect(
        partToMessageBlock(
          {functionCall: {id: maxValidId, name: 'lookup', args: {}}},
          sanitizer,
        ),
      ).toEqual({
        type: 'tool_use',
        id: maxValidId,
        name: 'lookup',
        input: {},
      });
      expect(
        partToMessageBlock(
          {
            functionResponse: {
              id: maxValidId,
              name: 'lookup',
              response: {result: 'ok'},
            },
          },
          sanitizer,
        ),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: maxValidId,
        content: 'ok',
        is_error: false,
      });

      expect(
        partToMessageBlock(
          {functionCall: {id: overlongId, name: 'lookup', args: {}}},
          sanitizer,
        ),
      ).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'lookup',
        input: {},
      });
      expect(
        partToMessageBlock(
          {
            functionResponse: {
              id: overlongId,
              name: 'lookup',
              response: {result: 'ok'},
            },
          },
          sanitizer,
        ),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_0',
        content: 'ok',
        is_error: false,
      });
    });

    it('sanitizes invalid or missing tool use IDs consistently across a shared ToolUseIdSanitizer', () => {
      const invalidIds: Array<string | undefined> = [
        'invalid id with spaces!',
        'another@invalid#id',
        '',
        undefined,
      ];
      const sanitizer = new ToolUseIdSanitizer();

      for (const [index, badId] of invalidIds.entries()) {
        const expectedFallback = `toolu_fallback_${index}`;
        const callBlock = partToMessageBlock(
          {
            functionCall: {id: badId, name: 'test_tool', args: {}},
          },
          sanitizer,
        );
        const resultBlock = partToMessageBlock(
          {
            functionResponse: {
              id: badId,
              name: 'test_tool',
              response: {result: 'ok'},
            },
          },
          sanitizer,
        );

        expect(callBlock).toEqual({
          type: 'tool_use',
          id: expectedFallback,
          name: 'test_tool',
          input: {},
        });
        expect(resultBlock).toEqual({
          type: 'tool_result',
          tool_use_id: expectedFallback,
          content: 'ok',
          is_error: false,
        });
      }
    });

    it('sanitizes an undefined functionCall id to toolu_fallback_0', () => {
      const result = partToMessageBlock({
        functionCall: {
          id: undefined,
          name: 'test_tool',
          args: {key: 'value'},
        },
      });
      expect(result).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'test_tool',
        input: {key: 'value'},
      });
    });

    it('sanitizes an empty functionCall id to toolu_fallback_0', () => {
      const result = partToMessageBlock({
        functionCall: {
          id: '',
          name: 'test_tool',
          args: {key: 'value'},
        },
      });
      expect(result).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'test_tool',
        input: {key: 'value'},
      });
    });

    it('sanitizes a functionCall id with invalid characters to toolu_fallback_0', () => {
      const result = partToMessageBlock({
        functionCall: {
          id: 'invalid id with spaces!',
          name: 'test_tool',
          args: {key: 'value'},
        },
      });
      expect(result).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'test_tool',
        input: {key: 'value'},
      });
    });

    it('sanitizes an undefined functionResponse id to toolu_fallback_0', () => {
      const result = partToMessageBlock({
        functionResponse: {
          id: undefined,
          name: 'test_tool',
          response: {result: 'ok'},
        },
      });
      expect(result).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_0',
        content: 'ok',
        is_error: false,
      });
    });

    it('sanitizes an empty functionResponse id to toolu_fallback_0', () => {
      const result = partToMessageBlock({
        functionResponse: {
          id: '',
          name: 'test_tool',
          response: {result: 'ok'},
        },
      });
      expect(result).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_0',
        content: 'ok',
        is_error: false,
      });
    });

    it('throws when functionCall has no name', () => {
      expect(() =>
        partToMessageBlock({
          functionCall: {},
        }),
      ).toThrow('FunctionCall must have a name.');
    });

    it('passes a string functionResponse result through unchanged', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_123',
            name: 'lookup_order',
            response: {result: 'Order shipped'},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_123',
        content: 'Order shipped',
        is_error: false,
      });
    });

    it('serializes a non-string functionResponse result as JSON', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_456',
            name: 'calculate_totals',
            response: {result: {subtotal: 120, tax: 12, items: ['a', 'b']}},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_456',
        content: '{"subtotal":120,"tax":12,"items":["a","b"]}',
        is_error: false,
      });
    });

    it('returns an empty string when functionResponse result is null or undefined', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_null',
            name: 'noop',
            response: {result: null},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_null',
        content: '',
        is_error: false,
      });

      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_undef',
            name: 'noop',
            response: {result: undefined},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_undef',
        content: '',
        is_error: false,
      });
    });

    it('serializes the whole response object as JSON when it has no result key', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_789',
            name: 'get_weather',
            response: {city: 'Tokyo', tempC: 19},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_789',
        content: '{"city":"Tokyo","tempC":19}',
        is_error: false,
      });
    });

    it('serializes the whole response object when sibling keys exist alongside result', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_err_sibling',
            name: 'run_query',
            response: {result: null, error: 'failed'},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_err_sibling',
        content: '{"result":null,"error":"failed"}',
        is_error: true,
      });
    });

    it.each<[Record<string, unknown>, boolean]>([
      [{result: 'ok'}, false],
      [{result: 'ok', is_error: false}, false],
      [{result: 'failed', is_error: true}, true],
      [{result: 'failed', isError: true}, true],
      [{error: 'Permission denied'}, true],
      [{is_error: false, error: 'Permission denied'}, true],
      [{isError: false, error: 'Permission denied'}, true],
      [{is_error: false, isError: true}, true],
      [{is_error: false, isError: false, error: ''}, false],
    ])(
      'sets is_error on tool_result blocks from response %j to %s',
      (responsePayload, expectedIsError) => {
        const block = partToMessageBlock({
          functionResponse: {
            id: 'toolu_err_check',
            name: 'check_tool',
            response: responsePayload,
          },
        });
        expect(block).toMatchObject({
          type: 'tool_result',
          tool_use_id: 'toolu_err_check',
          is_error: expectedIsError,
        });
      },
    );

    it('returns an empty string when functionResponse.response is empty or undefined', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_empty',
            name: 'noop',
            response: {},
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_empty',
        content: '',
        is_error: false,
      });

      expect(
        partToMessageBlock({
          functionResponse: {
            name: 'noop',
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_fallback_0',
        content: '',
        is_error: false,
      });
    });

    it.each<{
      name: string;
      response: Record<string, unknown>;
      expectedContent: string;
    }>([
      {
        name: 'extracts text from a single MCP content array entry',
        response: {
          content: [{type: 'text', text: '{"name":"root","children":[]}'}],
        },
        expectedContent: '{"name":"root","children":[]}',
      },
      {
        name: 'joins multiple text items in response.content with newlines',
        response: {
          content: [
            {type: 'text', text: 'First part'},
            {type: 'text', text: 'Second part'},
          ],
        },
        expectedContent: 'First part\nSecond part',
      },
      {
        name: 'serializes non-text objects and primitives in response.content as JSON',
        response: {
          content: [
            {type: 'text', text: 'Header'},
            {type: 'image', mimeType: 'image/png'},
            'plain line',
            42,
            true,
          ],
        },
        expectedContent:
          'Header\n{"type":"image","mimeType":"image/png"}\nplain line\n42\ntrue',
      },
      {
        name: 'passes non-empty string response.content through verbatim',
        response: {content: 'Direct string result', status: 'ok'},
        expectedContent: 'Direct string result',
      },
      {
        name: 'falls through to JSON when response.content is an empty string',
        response: {content: ''},
        expectedContent: '{"content":""}',
      },
      {
        name: 'falls through to JSON when response.content is an empty array with sibling keys',
        response: {content: [], status: 'empty'},
        expectedContent: '{"content":[],"status":"empty"}',
      },
    ])('$name', ({response, expectedContent}) => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu-content',
            name: 'contentTool',
            response,
          },
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu-content',
        content: expectedContent,
        is_error: false,
      });
    });

    it('drops a thoughtSignature on a text part', () => {
      expect(partToMessageBlock({text: 'hi', thoughtSignature: 'sig'})).toEqual(
        {
          type: 'text',
          text: 'hi',
        },
      );
    });

    it('drops a thoughtSignature on a functionCall part', () => {
      expect(
        partToMessageBlock({
          functionCall: {name: 'x', args: {}},
          thoughtSignature: 'sig',
        }),
      ).toEqual({
        type: 'tool_use',
        id: 'toolu_fallback_0',
        name: 'x',
        input: {},
      });
    });

    it('drops a thoughtSignature on a functionResponse part', () => {
      expect(
        partToMessageBlock({
          functionResponse: {
            id: 'toolu_sig',
            name: 'x',
            response: {result: 'done'},
          },
          thoughtSignature: 'sig',
        }),
      ).toEqual({
        type: 'tool_result',
        tool_use_id: 'toolu_sig',
        content: 'done',
        is_error: false,
      });
    });

    it('converts a thought part with text and no signature into a ThinkingBlockParam with an empty signature', () => {
      expect(
        partToMessageBlock({thought: true, text: 'internal reasoning'}),
      ).toEqual({
        type: 'thinking',
        thinking: 'internal reasoning',
        signature: '',
      });
    });

    it('converts a thought part with text and thoughtSignature into a ThinkingBlockParam', () => {
      expect(
        partToMessageBlock({
          text: 'My reasoning steps.',
          thought: true,
          thoughtSignature: 'roundtrip_sig',
        }),
      ).toEqual({
        type: 'thinking',
        thinking: 'My reasoning steps.',
        signature: 'roundtrip_sig',
      });
    });

    it('converts a thought part with thoughtSignature and no text into a RedactedThinkingBlockParam', () => {
      expect(
        partToMessageBlock({
          thought: true,
          thoughtSignature: 'encrypted_blob',
        }),
      ).toEqual({
        type: 'redacted_thinking',
        data: 'encrypted_blob',
      });
    });

    it('preserves signed empty-text thinking blocks across contentBlockToPart and partToMessageBlock round-trips', () => {
      const part = contentBlockToPart({
        type: 'thinking',
        thinking: '',
        signature: 'empty_thinking_sig',
      });
      expect(part).toEqual({
        text: '',
        thought: true,
        thoughtSignature: 'empty_thinking_sig',
      });
      expect(partToMessageBlock(part)).toEqual({
        type: 'thinking',
        thinking: '',
        signature: 'empty_thinking_sig',
      });
    });

    it('throws for unsigned empty-text thought parts in partToMessageBlock', () => {
      expect(() => partToMessageBlock({thought: true, text: ''})).toThrow(
        'Part kind "thought" is not supported by Claude.',
      );
      expect(() =>
        partToMessageBlock({thought: true, text: '', thoughtSignature: ''}),
      ).toThrow('Part kind "thought" is not supported by Claude.');
    });

    it('returns an empty text block and warns for a part that carries only a thoughtSignature', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(partToMessageBlock({thoughtSignature: 'sig'})).toEqual({
          type: 'text',
          text: '',
        });
        expect(warnSpy).toHaveBeenCalledWith(
          'Dropping a thought signature from another model.',
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns an empty text block when called directly with an empty text part', () => {
      expect(partToMessageBlock({text: ''})).toEqual({
        type: 'text',
        text: '',
      });
    });

    it('throws a descriptive error for unsupported part kinds', () => {
      expect(() => partToMessageBlock({thought: true})).toThrow(
        'Part kind "thought" is not supported by Claude.',
      );

      expect(() =>
        partToMessageBlock({
          inlineData: {mimeType: 'audio/wav', data: 'aGVsbG8='},
        }),
      ).toThrow('Part kind "inlineData" is not supported by Claude.');

      expect(() =>
        partToMessageBlock({
          fileData: {
            mimeType: 'application/pdf',
            fileUri: 'gs://bucket/doc.pdf',
          },
        }),
      ).toThrow('Part kind "fileData" is not supported by Claude.');

      expect(() => partToMessageBlock({})).toThrow(
        'Part kind "empty part" is not supported by Claude.',
      );
    });

    it('converts an inline image part into a base64 image block', () => {
      expect(
        partToMessageBlock({
          inlineData: {mimeType: 'image/png', data: 'aGVsbG8='},
        }),
      ).toEqual({
        type: 'image',
        source: {type: 'base64', media_type: 'image/png', data: 'aGVsbG8='},
      });
    });

    it.each([
      {mimeType: 'image/PNG', mediaType: 'image/png'},
      {mimeType: 'IMAGE/PNG', mediaType: 'image/png'},
      {mimeType: ' image/png ', mediaType: 'image/png'},
      {mimeType: 'image/jpeg ; charset=binary', mediaType: 'image/jpeg'},
      {mimeType: 'image/gif', mediaType: 'image/gif'},
      {mimeType: 'image/webp', mediaType: 'image/webp'},
    ])(
      'normalizes the image MIME type "$mimeType"',
      ({mimeType, mediaType}) => {
        expect(
          partToMessageBlock({inlineData: {mimeType, data: 'aGVsbG8='}}),
        ).toEqual({
          type: 'image',
          source: {type: 'base64', media_type: mediaType, data: 'aGVsbG8='},
        });
      },
    );

    it('throws for an image MIME type that Claude does not accept', () => {
      expect(() =>
        partToMessageBlock({
          inlineData: {mimeType: 'image/bmp', data: 'aGVsbG8='},
        }),
      ).toThrow('Unsupported Anthropic image MIME type: image/bmp');
    });

    it('throws for an image part without data', () => {
      expect(() =>
        partToMessageBlock({inlineData: {mimeType: 'image/png'}}),
      ).toThrow('Anthropic image parts require MIME type and data');
    });

    it('converts an executableCode part into a fenced python text block', () => {
      expect(partToMessageBlock({executableCode: {code: 'print(1)'}})).toEqual({
        type: 'text',
        text: 'Code:```python\nprint(1)\n```',
      });
      expect(
        partToMessageBlock({
          executableCode: {language: Language.PYTHON, code: 'print(1)'},
        }),
      ).toEqual({
        type: 'text',
        text: 'Code:```python\nprint(1)\n```',
      });
      expect(
        partToMessageBlock({
          executableCode: {
            language: Language.LANGUAGE_UNSPECIFIED,
            code: 'print(1)',
          },
        }),
      ).toEqual({
        type: 'text',
        text: 'Code:```python\nprint(1)\n```',
      });
    });

    // `@google/genai` types `ExecutableCode.language` strictly as the `Language`
    // enum (`LANGUAGE_UNSPECIFIED` | `PYTHON`), so construct non-enum runtime
    // payloads via `unknown` without misleading `as Language` casts.
    const createExecutableCodePart = (language: string, code: string): Part =>
      ({executableCode: {language, code}}) as unknown as Part;

    it.each<[string, string, string]>([
      ['JAVASCRIPT', 'console.log(1)', 'javascript'],
      ['javascript', 'console.log(1)', 'javascript'],
      ['BASH', 'echo hi', 'bash'],
    ])(
      'uses the lowercased explicit executableCode language %s in the code fence',
      (language, code, expectedFenceLanguage) => {
        expect(
          partToMessageBlock(createExecutableCodePart(language, code)),
        ).toEqual({
          type: 'text',
          text: `Code:\`\`\`${expectedFenceLanguage}\n${code}\n\`\`\``,
        });
      },
    );

    it('converts an executableCode part without code into an empty fenced block', () => {
      expect(partToMessageBlock({executableCode: {}})).toEqual({
        type: 'text',
        text: 'Code:```python\n\n```',
      });
    });

    it('converts a codeExecutionResult part into a fenced code_output text block', () => {
      expect(partToMessageBlock({codeExecutionResult: {output: '1'}})).toEqual({
        type: 'text',
        text: 'Execution Result:```code_output\n1\n```',
      });
    });

    it('converts a codeExecutionResult part without output into an empty fenced block', () => {
      expect(partToMessageBlock({codeExecutionResult: {}})).toEqual({
        type: 'text',
        text: 'Execution Result:```code_output\n\n```',
      });
    });
  });

  describe('contentToMessageParam', () => {
    it('keeps an image part on a user turn', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(
          contentToMessageParam({
            role: 'user',
            parts: [
              {text: 'What is in this image?'},
              {inlineData: {mimeType: 'image/png', data: 'aGVsbG8='}},
            ],
          }),
        ).toEqual({
          role: 'user',
          content: [
            {type: 'text', text: 'What is in this image?'},
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'aGVsbG8=',
              },
            },
          ],
        });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('keeps an image part when role is omitted', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(
          contentToMessageParam({
            parts: [
              {text: 'What is in this image?'},
              {inlineData: {mimeType: 'image/png', data: 'aGVsbG8='}},
            ],
          }),
        ).toEqual({
          role: 'user',
          content: [
            {type: 'text', text: 'What is in this image?'},
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: 'image/png',
                data: 'aGVsbG8=',
              },
            },
          ],
        });
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it.each(['model', 'assistant'])(
      'drops an image part on a %s turn and logs a warning',
      (role) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          expect(
            contentToMessageParam({
              role,
              parts: [
                {text: 'Here is the chart.'},
                {inlineData: {mimeType: 'image/png', data: 'aGVsbG8='}},
              ],
            }),
          ).toEqual({
            role: 'assistant',
            content: [{type: 'text', text: 'Here is the chart.'}],
          });
          expect(warnSpy).toHaveBeenCalledWith(
            'Image data is not supported in Claude for assistant turns.',
          );
        } finally {
          warnSpy.mockRestore();
        }
      },
    );

    it('converts a Content object with multiple parts into a MessageParam', () => {
      expect(
        contentToMessageParam({
          role: 'model',
          parts: [
            {text: 'Calling tool...'},
            {
              functionCall: {
                id: 'toolu_1',
                name: 'get_weather',
                args: {city: 'Berlin'},
              },
            },
          ],
        }),
      ).toEqual({
        role: 'assistant',
        content: [
          {type: 'text', text: 'Calling tool...'},
          {
            type: 'tool_use',
            id: 'toolu_1',
            name: 'get_weather',
            input: {city: 'Berlin'},
          },
        ],
      });
    });

    it('handles a Content object without parts', () => {
      expect(contentToMessageParam({role: 'user'})).toEqual({
        role: 'user',
        content: [],
      });
    });

    it('drops content-free thoughtSignature parts with a warning', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const message = contentToMessageParam({
          role: 'model',
          parts: [
            {text: '', thoughtSignature: 'sig_bin'},
            {thoughtSignature: 'AY89a18D'},
            {text: 'hello'},
          ],
        });

        expect(message).toEqual({
          role: 'assistant',
          content: [{type: 'text', text: 'hello'}],
        });
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledWith(
          'Dropping a thought signature from another model.',
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('preserves real content parts that carry thoughtSignature and drops content-free signatures', () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const message = contentToMessageParam({
          role: 'model',
          parts: [
            {
              functionCall: {id: 'c1', name: 'do_it', args: {}},
              thoughtSignature: 'sig_1',
            },
            {text: 'hi', thought: true, thoughtSignature: 'sig'},
            {thought: true, thoughtSignature: 'opaque'},
            {thoughtSignature: 'gone', partMetadata: {a: 1}},
          ],
        });

        expect(message).toEqual({
          role: 'assistant',
          content: [
            {type: 'tool_use', id: 'c1', name: 'do_it', input: {}},
            {type: 'thinking', thinking: 'hi', signature: 'sig'},
            {type: 'redacted_thinking', data: 'opaque'},
          ],
        });
        expect(warnSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('skips empty text parts and logs at debug level', () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      try {
        const result = contentToMessageParam({
          role: 'user',
          parts: [{text: 'run it'}, {text: ''}],
        });

        expect(result).toEqual({
          role: 'user',
          content: [{type: 'text', text: 'run it'}],
        });
        expect(debugSpy).toHaveBeenCalledWith(
          'Skipping empty text part for Claude request.',
        );
      } finally {
        debugSpy.mockRestore();
      }
    });

    it('skips empty text parts that only carry partMetadata', () => {
      const result = contentToMessageParam({
        role: 'user',
        parts: [{text: 'run it'}, {text: '', partMetadata: {key: 'value'}}],
      });

      expect(result).toEqual({
        role: 'user',
        content: [{type: 'text', text: 'run it'}],
      });
    });

    it('keeps non-text payload parts even when text is an empty string', () => {
      const result = contentToMessageParam({
        role: 'model',
        parts: [
          {
            text: '',
            functionCall: {id: 'call_1', name: 'tool', args: {}},
          },
        ],
      });

      expect(result).toEqual({
        role: 'assistant',
        content: [{type: 'tool_use', id: 'call_1', name: 'tool', input: {}}],
      });
    });

    it('emits a placeholder text block when a user turn has only an empty text part', () => {
      const result = contentToMessageParam({
        role: 'user',
        parts: [{text: ''}],
      });

      expect(result).toEqual({
        role: 'user',
        content: [{type: 'text', text: '.'}],
      });
    });

    it('emits no placeholder block when a model turn has only an empty text part', () => {
      const result = contentToMessageParam({
        role: 'model',
        parts: [{text: ''}],
      });

      expect(result).toEqual({
        role: 'assistant',
        content: [],
      });
    });

    it('preserves signed empty-text thinking parts and skips unsigned empty-text thinking parts on assistant turns', () => {
      const signedPart = contentBlockToPart({
        type: 'thinking',
        thinking: '',
        signature: 'sig_empty',
      });

      expect(
        contentToMessageParam({
          role: 'model',
          parts: [signedPart, {thought: true, text: ''}],
        }),
      ).toEqual({
        role: 'assistant',
        content: [{type: 'thinking', thinking: '', signature: 'sig_empty'}],
      });

      expect(
        contentToMessageParam({
          role: 'model',
          parts: [{thought: true, text: ''}],
        }),
      ).toEqual({
        role: 'assistant',
        content: [],
      });
    });

    it('forwards the provided ToolUseIdSanitizer across all parts in the content', () => {
      const sanitizer = new ToolUseIdSanitizer();
      const assistantMessage = contentToMessageParam(
        {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'bad id!',
                name: 'get_weather',
                args: {city: 'Rome'},
              },
            },
            {
              functionCall: {
                name: 'get_time',
                args: {city: 'Rome'},
              },
            },
          ],
        },
        sanitizer,
      );
      const userMessage = contentToMessageParam(
        {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_time',
                response: {result: '15:00'},
              },
            },
            {
              functionResponse: {
                id: 'bad id!',
                name: 'get_weather',
                response: {result: 'Warm'},
              },
            },
          ],
        },
        sanitizer,
      );

      expect(assistantMessage).toEqual({
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_fallback_0',
            name: 'get_weather',
            input: {city: 'Rome'},
          },
          {
            type: 'tool_use',
            id: 'toolu_fallback_1',
            name: 'get_time',
            input: {city: 'Rome'},
          },
        ],
      });
      expect(userMessage).toEqual({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_fallback_1',
            content: '15:00',
            is_error: false,
          },
          {
            type: 'tool_result',
            tool_use_id: 'toolu_fallback_0',
            content: 'Warm',
            is_error: false,
          },
        ],
      });
    });
  });

  describe('contentBlockToPart', () => {
    it('converts a thinking ContentBlock to a thought Part with thoughtSignature', () => {
      expect(
        contentBlockToPart({
          type: 'thinking',
          thinking: 'Let me reason about this.',
          signature: 'sig_abc123',
        }),
      ).toEqual({
        text: 'Let me reason about this.',
        thought: true,
        thoughtSignature: 'sig_abc123',
      });
    });

    it('omits thoughtSignature when a thinking ContentBlock has an empty signature', () => {
      expect(
        contentBlockToPart({
          type: 'thinking',
          thinking: 'Let me reason about this.',
          signature: '',
        }),
      ).toEqual({
        text: 'Let me reason about this.',
        thought: true,
      });
    });

    it('converts a redacted_thinking ContentBlock to a thought Part without text', () => {
      const part = contentBlockToPart({
        type: 'redacted_thinking',
        data: 'redacted_data',
      });

      expect(part.thought).toBe(true);
      expect(part.text).toBeUndefined();
      expect(part.thoughtSignature).toBe('redacted_data');
    });

    it('converts a text ContentBlock to a text Part', () => {
      expect(
        contentBlockToPart({
          type: 'text',
          text: 'Here is the summary.',
          citations: null,
        }),
      ).toEqual({
        text: 'Here is the summary.',
      });
    });

    it('converts a tool_use ContentBlock to a functionCall Part', () => {
      expect(
        contentBlockToPart({
          type: 'tool_use',
          id: 'toolu_abc',
          name: 'search_docs',
          input: {query: 'vertex claude'},
          caller: {type: 'direct'},
        }),
      ).toEqual({
        functionCall: {
          id: 'toolu_abc',
          name: 'search_docs',
          args: {query: 'vertex claude'},
        },
      });
    });

    it('throws when a tool_use block input is not a plain object', () => {
      expect(() =>
        contentBlockToPart({
          type: 'tool_use',
          id: 'toolu_bad',
          name: 'search_docs',
          input: ['not-an-object'],
          caller: {type: 'direct'},
        }),
      ).toThrow('ToolUseBlock input for "search_docs" must be a JSON object.');
    });

    it('throws for unsupported ContentBlock types', () => {
      expect(() =>
        contentBlockToPart({
          type: 'container_upload',
          file_id: 'file_01',
        }),
      ).toThrow(
        'Content block type "container_upload" is not supported by Claude.',
      );
    });
  });

  describe('messageToGenerateContentResponse', () => {
    it('converts an Anthropic Message into an LlmResponse with usage metadata', () => {
      const message = createSampleAnthropicMessage({
        content: [
          {type: 'text', text: 'Let me check that.', citations: null},
          {
            type: 'tool_use',
            id: 'toolu_99',
            name: 'get_forecast',
            input: {city: 'Paris'},
            caller: {type: 'direct'},
          },
        ],
        usage: {
          input_tokens: 42,
          output_tokens: 18,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      });

      expect(messageToGenerateContentResponse(message)).toEqual({
        content: {
          role: 'model',
          parts: [
            {text: 'Let me check that.'},
            {
              functionCall: {
                id: 'toolu_99',
                name: 'get_forecast',
                args: {city: 'Paris'},
              },
            },
          ],
        },
        finishReason: FinishReason.STOP,
        modelVersion: 'claude-sonnet-4-6@default',
        usageMetadata: {
          promptTokenCount: 42,
          candidatesTokenCount: 18,
          totalTokenCount: 60,
        },
      });
    });

    it('converts thinking, redacted_thinking, and text blocks in an Anthropic Message', () => {
      const message = createSampleAnthropicMessage({
        id: 'msg_test_thinking',
        content: [
          {
            type: 'thinking',
            thinking: 'I need to think about this.',
            signature: 'sig_xyz',
          },
          {
            type: 'redacted_thinking',
            data: 'hidden',
          },
          {
            type: 'text',
            text: 'Here is my answer.',
            citations: null,
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      });

      const response = messageToGenerateContentResponse(message);
      const parts = response.content?.parts ?? [];
      expect(parts).toHaveLength(3);
      expect(parts[0]).toEqual({
        text: 'I need to think about this.',
        thought: true,
        thoughtSignature: 'sig_xyz',
      });
      expect(parts[1]).toEqual({
        thought: true,
        thoughtSignature: 'hidden',
      });
      expect(parts[2]).toEqual({
        text: 'Here is my answer.',
      });
    });

    it('skips empty and whitespace-only text blocks when converting an Anthropic Message', () => {
      const message = createSampleAnthropicMessage({
        content: [
          {
            type: 'thinking',
            thinking: 'Reasoning step.',
            signature: 'sig_1',
          },
          {
            type: 'text',
            text: '\n\n',
            citations: null,
          },
          {
            type: 'text',
            text: '',
            citations: null,
          },
          {
            type: 'text',
            text: 'Final answer.',
            citations: null,
          },
        ],
      });

      const response = messageToGenerateContentResponse(message);
      expect(response.content?.parts).toEqual([
        {
          text: 'Reasoning step.',
          thought: true,
          thoughtSignature: 'sig_1',
        },
        {
          text: 'Final answer.',
        },
      ]);
    });

    it('filters out truncated tool_use blocks when stop_reason is max_tokens or model_context_window_exceeded', () => {
      for (const stopReason of [
        'max_tokens',
        'model_context_window_exceeded',
      ] as const) {
        const message = createSampleAnthropicMessage({
          stop_reason: stopReason,
          content: [
            {type: 'text', text: 'Partial explanation', citations: null},
            {
              type: 'tool_use',
              id: 'toolu_truncated',
              name: 'write_file',
              input: {path: '/tmp/incomplete'},
              caller: {type: 'direct'},
            },
          ],
        });

        const response = messageToGenerateContentResponse(message);
        expect(response.finishReason).toBe(FinishReason.MAX_TOKENS);
        expect(response.content?.parts).toEqual([
          {text: 'Partial explanation'},
        ]);
      }
    });

    it.each<[number, number | null, number, number | undefined]>([
      [100, 60, 40, 60],
      [20, 0, 20, 0],
      [20, null, 20, undefined],
      [20, 50, 0, 20],
    ])(
      'splits output_tokens (%d) and thinking_tokens (%s) across candidatesTokenCount and thoughtsTokenCount',
      (outputTokens, thinkingTokens, expectedCandidates, expectedThoughts) => {
        const message = createSampleAnthropicMessage({
          usage: {
            input_tokens: 10,
            output_tokens: outputTokens,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details:
              thinkingTokens === null
                ? null
                : {thinking_tokens: thinkingTokens},
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        });

        const response = messageToGenerateContentResponse(message);
        expect(response.usageMetadata?.candidatesTokenCount).toBe(
          expectedCandidates,
        );
        expect(response.usageMetadata?.thoughtsTokenCount).toBe(
          expectedThoughts,
        );
      },
    );

    it('does not double-count thinking tokens between candidatesTokenCount and thoughtsTokenCount', () => {
      const message = createSampleAnthropicMessage({
        usage: {
          input_tokens: 10,
          output_tokens: 100,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: null,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: {thinking_tokens: 60},
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      });

      const usageMetadata =
        messageToGenerateContentResponse(message).usageMetadata;
      expect(usageMetadata?.thoughtsTokenCount).toBe(60);
      expect(usageMetadata?.candidatesTokenCount).toBe(40);
      expect(usageMetadata?.totalTokenCount).toBe(110);
      expect(usageMetadata?.promptTokenCount).toBe(10);
      expect(
        (usageMetadata?.candidatesTokenCount ?? 0) +
          (usageMetadata?.thoughtsTokenCount ?? 0),
      ).toBe(100);
    });

    it.each<[Anthropic.StopReason | null, FinishReason]>([
      ['end_turn', FinishReason.STOP],
      ['stop_sequence', FinishReason.STOP],
      ['tool_use', FinishReason.STOP],
      ['pause_turn', FinishReason.STOP],
      ['max_tokens', FinishReason.MAX_TOKENS],
      ['model_context_window_exceeded', FinishReason.MAX_TOKENS],
      ['refusal', FinishReason.SAFETY],
      [null, FinishReason.FINISH_REASON_UNSPECIFIED],
    ])(
      'maps stop reason %s on the converted LlmResponse',
      (stopReason, expectedFinishReason) => {
        const message = createSampleAnthropicMessage({stop_reason: stopReason});
        const response = messageToGenerateContentResponse(message);
        expect(response.finishReason).toBe(expectedFinishReason);
      },
    );

    it('sets modelVersion when message.model is non-empty and omits it when empty', () => {
      const withModel = messageToGenerateContentResponse(
        createSampleAnthropicMessage({model: 'claude-sonnet-4-20250514'}),
      );
      expect(withModel.modelVersion).toBe('claude-sonnet-4-20250514');

      const withoutModel = messageToGenerateContentResponse(
        createSampleAnthropicMessage({model: ''}),
      );
      expect(withoutModel.modelVersion).toBeUndefined();
      expect('modelVersion' in withoutModel).toBe(false);
    });

    it('accounts for cache_read and cache_creation tokens in promptTokenCount and LlmResponse', () => {
      const message = createSampleAnthropicMessage({
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_creation_input_tokens: 15,
          cache_read_input_tokens: 75,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      });

      const response = messageToGenerateContentResponse(message);
      expect(response.usageMetadata).toEqual({
        promptTokenCount: 100,
        candidatesTokenCount: 20,
        totalTokenCount: 120,
        cachedContentTokenCount: 75,
      });
      expect(response.cacheCreationTokenCount).toBe(15);
    });

    it('preserves zero cache counts and omits null cache counts', () => {
      const zeroCounts = messageToGenerateContentResponse(
        createSampleAnthropicMessage({
          usage: {
            input_tokens: 12,
            output_tokens: 5,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      );
      expect(zeroCounts.usageMetadata?.cachedContentTokenCount).toBe(0);
      expect(zeroCounts.cacheCreationTokenCount).toBe(0);

      const nullCounts = messageToGenerateContentResponse(
        createSampleAnthropicMessage({
          usage: {
            input_tokens: 12,
            output_tokens: 5,
            cache_creation_input_tokens: null,
            cache_read_input_tokens: null,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        }),
      );
      expect(
        'cachedContentTokenCount' in (nullCounts.usageMetadata ?? {}),
      ).toBe(false);
      expect('cacheCreationTokenCount' in nullCounts).toBe(false);
    });

    it.each(['max_tokens', 'model_context_window_exceeded'] as const)(
      'sets errorCode and preserves preceding text when %s truncates tool_use',
      (stopReason) => {
        const message = createSampleAnthropicMessage({
          stop_reason: stopReason,
          content: [
            {type: 'text', text: 'Partial explanation', citations: null},
            {
              type: 'tool_use',
              id: 'toolu_truncated',
              name: 'writeFile',
              input: {path: '/tmp/incomplete'},
              caller: {type: 'direct'},
            },
          ],
          usage: {
            input_tokens: 5,
            output_tokens: 2,
            cache_creation_input_tokens: 7,
            cache_read_input_tokens: 0,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        });

        const response = messageToGenerateContentResponse(message);
        expect(response.finishReason).toBe(FinishReason.MAX_TOKENS);
        expect(response.errorCode).toBe(FinishReason.MAX_TOKENS);
        expect(response.errorMessage).toBe(TRUNCATED_TOOL_USE_ERROR_MESSAGE);
        expect(response.cacheCreationTokenCount).toBe(7);
        expect(response.content?.parts).toEqual([
          {text: 'Partial explanation'},
        ]);
      },
    );

    it.each(['max_tokens', 'model_context_window_exceeded'] as const)(
      'omits content and preserves usage when %s truncates a lone tool_use block',
      (stopReason) => {
        const message = createSampleAnthropicMessage({
          stop_reason: stopReason,
          content: [
            {type: 'text', text: '   ', citations: null},
            {
              type: 'tool_use',
              id: 'toolu_truncated',
              name: 'writeFile',
              input: {path: '/tmp/incomplete'},
              caller: {type: 'direct'},
            },
          ],
          usage: {
            input_tokens: 5,
            output_tokens: 2,
            cache_creation_input_tokens: 7,
            cache_read_input_tokens: 3,
            cache_creation: null,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
            speed: null,
          },
        });

        const response = messageToGenerateContentResponse(message);
        expect(response.content).toBeUndefined();
        expect('content' in response).toBe(false);
        expect(response.finishReason).toBe(FinishReason.MAX_TOKENS);
        expect(response.errorCode).toBe(FinishReason.MAX_TOKENS);
        expect(response.errorMessage).toBe(TRUNCATED_TOOL_USE_ERROR_MESSAGE);
        expect(response.cacheCreationTokenCount).toBe(7);
        expect(response.usageMetadata).toEqual({
          promptTokenCount: 15,
          candidatesTokenCount: 2,
          totalTokenCount: 17,
          cachedContentTokenCount: 3,
        });
      },
    );

    it.each<[Anthropic.StopReason | null | string, FinishReason]>([
      ['refusal', FinishReason.SAFETY],
      ['max_tokens', FinishReason.MAX_TOKENS],
      ['model_context_window_exceeded', FinishReason.MAX_TOKENS],
      ['unknown_reason', FinishReason.FINISH_REASON_UNSPECIFIED],
      [null, FinishReason.FINISH_REASON_UNSPECIFIED],
    ])(
      'sets errorCode and omits content on empty non-STOP response (%s)',
      (stopReason, expectedFinishReason) => {
        const message = createSampleAnthropicMessage({
          stop_reason: stopReason as Anthropic.StopReason | null,
          content: [{type: 'text', text: '\n  ', citations: null}],
        });

        const response = messageToGenerateContentResponse(message);
        expect(response.content).toBeUndefined();
        expect('content' in response).toBe(false);
        expect(response.finishReason).toBe(expectedFinishReason);
        expect(response.errorCode).toBe(expectedFinishReason);
        expect(response.errorMessage).toBe(
          `Claude stopped with ${expectedFinishReason} (${String(stopReason)}) and no content.`,
        );
      },
    );

    it('keeps thinking parts while setting errorCode on max_tokens with only thinking and empty text', () => {
      const message = createSampleAnthropicMessage({
        stop_reason: 'max_tokens',
        content: [
          {type: 'thinking', thinking: 'Reason.', signature: 'sig'},
          {type: 'redacted_thinking', data: 'hidden'},
          {type: 'text', text: '', citations: null},
        ],
      });

      const response = messageToGenerateContentResponse(message);
      expect(response.content?.parts).toEqual([
        {text: 'Reason.', thought: true, thoughtSignature: 'sig'},
        {thought: true, thoughtSignature: 'hidden'},
      ]);
      expect(response.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(response.errorCode).toBe(FinishReason.MAX_TOKENS);
      expect(response.errorMessage).toBe(
        'Claude stopped with MAX_TOKENS (max_tokens) and no content.',
      );
    });

    it('omits content without setting an error on empty end_turn responses', () => {
      const message = createSampleAnthropicMessage({
        stop_reason: 'end_turn',
        content: [],
      });

      const response = messageToGenerateContentResponse(message);
      expect(response.content).toBeUndefined();
      expect('content' in response).toBe(false);
      expect(response.finishReason).toBe(FinishReason.STOP);
      expect(response.errorCode).toBeUndefined();
      expect(response.errorMessage).toBeUndefined();
    });

    it('keeps a preceding complete tool_use block when max_tokens truncates trailing text', () => {
      const message = createSampleAnthropicMessage({
        stop_reason: 'max_tokens',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_complete',
            name: 'getWeather',
            input: {city: 'Paris'},
            caller: {type: 'direct'},
          },
          {
            type: 'text',
            text: 'Checking the forecast for',
            citations: null,
          },
        ],
      });

      const response = messageToGenerateContentResponse(message);
      expect(response.finishReason).toBe(FinishReason.MAX_TOKENS);
      expect(response.errorCode).toBeUndefined();
      expect(response.errorMessage).toBeUndefined();
      expect(response.content?.parts).toEqual([
        {
          functionCall: {
            id: 'toolu_complete',
            name: 'getWeather',
            args: {city: 'Paris'},
          },
        },
        {text: 'Checking the forecast for'},
      ]);
    });

    it('omits tool_use blocks and sets SAFETY errorCode on non-streaming refusal responses', () => {
      const toolOnlyMessage = createSampleAnthropicMessage({
        stop_reason: 'refusal',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_refused',
            name: 'writeFile',
            input: {path: '/tmp/blocked'},
            caller: {type: 'direct'},
          },
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          cache_creation_input_tokens: 6,
          cache_read_input_tokens: 2,
          cache_creation: null,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      });

      const toolOnlyResponse =
        messageToGenerateContentResponse(toolOnlyMessage);
      expect(toolOnlyResponse.content).toBeUndefined();
      expect('content' in toolOnlyResponse).toBe(false);
      expect(toolOnlyResponse.finishReason).toBe(FinishReason.SAFETY);
      expect(toolOnlyResponse.errorCode).toBe(FinishReason.SAFETY);
      expect(toolOnlyResponse.errorMessage).toBe(
        REFUSED_TOOL_USE_ERROR_MESSAGE,
      );
      expect(toolOnlyResponse.cacheCreationTokenCount).toBe(6);
      expect(toolOnlyResponse.usageMetadata).toEqual({
        promptTokenCount: 18,
        candidatesTokenCount: 4,
        totalTokenCount: 22,
        cachedContentTokenCount: 2,
      });

      const textAndToolMessage = createSampleAnthropicMessage({
        stop_reason: 'refusal',
        content: [
          {type: 'text', text: 'Cannot complete that action.', citations: null},
          {
            type: 'tool_use',
            id: 'toolu_refused_with_text',
            name: 'writeFile',
            input: {path: '/tmp/blocked'},
            caller: {type: 'direct'},
          },
        ],
      });

      const textAndToolResponse =
        messageToGenerateContentResponse(textAndToolMessage);
      expect(textAndToolResponse.finishReason).toBe(FinishReason.SAFETY);
      expect(textAndToolResponse.errorCode).toBe(FinishReason.SAFETY);
      expect(textAndToolResponse.errorMessage).toBe(
        REFUSED_TOOL_USE_ERROR_MESSAGE,
      );
      expect(textAndToolResponse.content?.parts).toEqual([
        {text: 'Cannot complete that action.'},
      ]);

      const textOnlyMessage = createSampleAnthropicMessage({
        stop_reason: 'refusal',
        content: [
          {type: 'text', text: 'I cannot assist with that.', citations: null},
        ],
      });

      const textOnlyResponse =
        messageToGenerateContentResponse(textOnlyMessage);
      expect(textOnlyResponse.finishReason).toBe(FinishReason.SAFETY);
      expect(textOnlyResponse.errorCode).toBeUndefined();
      expect(textOnlyResponse.errorMessage).toBeUndefined();
      expect(textOnlyResponse.content?.parts).toEqual([
        {text: 'I cannot assist with that.'},
      ]);
    });
  });

  describe('extractThinkingTokenCount', () => {
    it('clamps thinking tokens by output_tokens and handles nullish values', () => {
      expect(
        extractThinkingTokenCount({
          output_tokens: 100,
          output_tokens_details: {thinking_tokens: 60},
        }),
      ).toBe(60);
      expect(
        extractThinkingTokenCount({
          output_tokens: 20,
          output_tokens_details: {thinking_tokens: 50},
        }),
      ).toBe(20);
      expect(
        extractThinkingTokenCount({
          output_tokens: 20,
          output_tokens_details: {thinking_tokens: 0},
        }),
      ).toBe(0);
      expect(
        extractThinkingTokenCount({
          output_tokens: null,
          output_tokens_details: {thinking_tokens: 15},
        }),
      ).toBe(15);
      expect(
        extractThinkingTokenCount({
          output_tokens: 20,
          output_tokens_details: null,
        }),
      ).toBeUndefined();
      expect(extractThinkingTokenCount(null)).toBeUndefined();
    });
  });

  describe('extractNumericUsageCounts and buildAnthropicUsageMetadata', () => {
    it('extracts numeric counts and builds disjoint usage metadata', () => {
      const usage: AnthropicUsageLike = {
        input_tokens: 10,
        output_tokens: 100,
        cache_read_input_tokens: 75,
        cache_creation_input_tokens: 15,
        output_tokens_details: {thinking_tokens: 60},
      };

      expect(extractNumericUsageCounts(usage)).toEqual({
        uncachedInputTokens: 10,
        outputTokens: 100,
        cachedInputTokens: 75,
        cacheCreationTokens: 15,
        thinkingTokens: 60,
      });

      expect(buildAnthropicUsageMetadata(usage)).toEqual({
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 40,
          totalTokenCount: 110 + 90,
          cachedContentTokenCount: 75,
          thoughtsTokenCount: 60,
        },
        cacheCreationTokenCount: 15,
      });
    });

    it('defaults missing usage counts to zero while omitting optional fields', () => {
      expect(buildAnthropicUsageMetadata(undefined)).toEqual({
        usageMetadata: {
          promptTokenCount: 0,
          candidatesTokenCount: 0,
          totalTokenCount: 0,
        },
      });
    });
  });

  describe('isTruncatingStopReason', () => {
    it('identifies truncating stop reasons only', () => {
      expect(isTruncatingStopReason('max_tokens')).toBe(true);
      expect(isTruncatingStopReason('model_context_window_exceeded')).toBe(
        true,
      );
      expect(isTruncatingStopReason('end_turn')).toBe(false);
      expect(isTruncatingStopReason('tool_use')).toBe(false);
      expect(isTruncatingStopReason('refusal')).toBe(false);
      expect(isTruncatingStopReason(null)).toBe(false);
      expect(isTruncatingStopReason(undefined)).toBe(false);
    });
  });

  describe('parseToolUseArgsJson', () => {
    it('returns an empty object for empty or whitespace-only JSON', () => {
      expect(parseToolUseArgsJson('getWeather', '')).toEqual({});
      expect(parseToolUseArgsJson('getWeather', '  \n\t ')).toEqual({});
    });

    it('parses a valid JSON object string', () => {
      expect(
        parseToolUseArgsJson('getWeather', '{"city": "Paris", "days": 2}'),
      ).toEqual({city: 'Paris', days: 2});
    });

    it('throws with SyntaxError cause for malformed JSON', () => {
      let caught: unknown;
      try {
        parseToolUseArgsJson('getWeather', '{"city":');
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      const error = caught as Error;
      expect(error.message).toBe(
        'Invalid JSON arguments for tool "getWeather".',
      );
      expect(error.cause).toBeInstanceOf(SyntaxError);
    });

    it.each(['[1, 2]', '"hello"', '42', 'null', 'true'])(
      'throws when parsed JSON value (%s) is not a plain object',
      (rawJson) => {
        expect(() => parseToolUseArgsJson('searchDocs', rawJson)).toThrow(
          'ToolUseBlock input for "searchDocs" must be a JSON object.',
        );
      },
    );
  });

  describe('buildFinalAnthropicResponse', () => {
    it('preserves partial flag and visible content on non-STOP turns without setting empty error', () => {
      const response = buildFinalAnthropicResponse({
        parts: [{text: 'Partial answer'}],
        stopReason: 'max_tokens',
        usage: {input_tokens: 4, output_tokens: 3},
        modelVersion: 'claude-sonnet-5-5',
        partial: false,
      });

      expect(response).toEqual({
        content: {role: 'model', parts: [{text: 'Partial answer'}]},
        finishReason: FinishReason.MAX_TOKENS,
        usageMetadata: {
          promptTokenCount: 4,
          candidatesTokenCount: 3,
          totalTokenCount: 7,
        },
        modelVersion: 'claude-sonnet-5-5',
        partial: false,
      });
    });

    it('attaches streamErrorMessage ahead of empty-response errors on non-STOP turns', () => {
      const responseWithText = buildFinalAnthropicResponse({
        parts: [{text: 'Partial answer'}],
        stopReason: 'refusal',
        usage: {input_tokens: 4, output_tokens: 3},
        modelVersion: 'claude-sonnet-5-5',
        streamErrorMessage:
          'Claude stopped with SAFETY (refusal), so tool calls were not returned.',
        partial: false,
      });

      expect(responseWithText.finishReason).toBe(FinishReason.SAFETY);
      expect(responseWithText.errorCode).toBe(FinishReason.SAFETY);
      expect(responseWithText.errorMessage).toBe(
        'Claude stopped with SAFETY (refusal), so tool calls were not returned.',
      );
      expect(responseWithText.content?.parts).toEqual([
        {text: 'Partial answer'},
      ]);

      const responseWithoutParts = buildFinalAnthropicResponse({
        parts: [],
        stopReason: undefined,
        usage: {input_tokens: 4, output_tokens: 0},
        modelVersion: 'claude-sonnet-5-5',
        streamErrorMessage:
          'The stream ended unexpectedly before completion, so tool calls were not returned.',
        partial: false,
      });

      expect(responseWithoutParts.content).toBeUndefined();
      expect(responseWithoutParts.finishReason).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
      expect(responseWithoutParts.errorCode).toBe(
        FinishReason.FINISH_REASON_UNSPECIFIED,
      );
      expect(responseWithoutParts.errorMessage).toBe(
        'The stream ended unexpectedly before completion, so tool calls were not returned.',
      );
    });
  });

  describe('functionDeclarationToToolParam', () => {
    it('converts nested FunctionDeclaration.parameters via genaiSchemaToJsonSchema', () => {
      const tool = functionDeclarationToToolParam({
        name: 'create_shipment',
        description: 'Creates a shipment order.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            destination: {
              type: Type.OBJECT,
              description: 'Shipping destination.',
              properties: {
                city: {type: Type.STRING},
                postalCode: {type: Type.STRING},
              },
              required: ['city'],
            },
            tags: {
              type: Type.ARRAY,
              items: {type: Type.STRING},
            },
          },
          required: ['destination'],
        },
      });

      expect(tool).toEqual({
        name: 'create_shipment',
        description: 'Creates a shipment order.',
        input_schema: {
          type: 'object',
          properties: {
            destination: {
              type: 'object',
              description: 'Shipping destination.',
              properties: {
                city: {type: 'string'},
                postalCode: {type: 'string'},
              },
              required: ['city'],
            },
            tags: {
              type: 'array',
              items: {type: 'string'},
            },
          },
          required: ['destination'],
        },
      });
    });

    it('converts nullable properties and string-valued bounds into JSON Schema', () => {
      const tool = functionDeclarationToToolParam({
        name: 'tag_items',
        parameters: {
          type: Type.OBJECT,
          properties: {
            note: {type: Type.STRING, nullable: true, maxLength: '40'},
            tags: {
              type: Type.ARRAY,
              items: {type: Type.STRING},
              minItems: '1',
              maxItems: '5',
            },
          },
          required: ['tags'],
        },
      });

      expect(tool).toEqual({
        name: 'tag_items',
        description: '',
        input_schema: {
          type: 'object',
          properties: {
            note: {type: ['string', 'null'], maxLength: 40},
            tags: {
              type: 'array',
              items: {type: 'string'},
              minItems: 1,
              maxItems: 5,
            },
          },
          required: ['tags'],
        },
      });
    });

    it('passes parametersJsonSchema through with type set to object', () => {
      const rawJsonSchema = {
        type: 'object',
        properties: {
          query: {type: 'string', minLength: 1},
          filters: {
            type: 'object',
            properties: {limit: {type: 'integer'}},
          },
        },
        required: ['query'],
      };

      const tool = functionDeclarationToToolParam({
        name: 'search_catalog',
        description: 'Searches the product catalog.',
        parametersJsonSchema: rawJsonSchema,
      });

      expect(tool).toEqual({
        name: 'search_catalog',
        description: 'Searches the product catalog.',
        input_schema: rawJsonSchema,
      });
    });

    it('defaults to an empty object schema when no parameters are declared', () => {
      expect(
        functionDeclarationToToolParam({
          name: 'get_server_time',
        }),
      ).toEqual({
        name: 'get_server_time',
        description: '',
        input_schema: {
          type: 'object',
          properties: {},
        },
      });
    });

    it('throws when FunctionDeclaration has no name', () => {
      expect(() =>
        functionDeclarationToToolParam({
          description: 'Unnamed tool',
        }),
      ).toThrow('FunctionDeclaration must have a name.');
    });

    it('omits required when parameters has only optional properties', () => {
      const tool = functionDeclarationToToolParam({
        name: 'getWeather',
        description: 'Gets weather information for a location.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            location: {
              type: Type.STRING,
              description: 'City and state.',
            },
          },
        },
      });

      expect(tool).toEqual({
        name: 'getWeather',
        description: 'Gets weather information for a location.',
        input_schema: {
          type: 'object',
          properties: {
            location: {
              type: 'string',
              description: 'City and state.',
            },
          },
        },
      });
      expect('required' in tool.input_schema).toBe(false);
    });

    it('omits empty top-level required arrays from parameters', () => {
      const tool = functionDeclarationToToolParam({
        name: 'getWeather',
        description: 'Gets weather information for a location.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            location: {type: Type.STRING},
          },
          required: [],
        },
      });

      expect(tool).toEqual({
        name: 'getWeather',
        description: 'Gets weather information for a location.',
        input_schema: {
          type: 'object',
          properties: {
            location: {type: 'string'},
          },
        },
      });
      expect('required' in tool.input_schema).toBe(false);
    });

    it('preserves mixed required and optional parameters on parameters', () => {
      const tool = functionDeclarationToToolParam({
        name: 'submitOrder',
        description: 'Submits a product order.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            productId: {type: Type.STRING, description: 'The product ID'},
            quantity: {type: Type.INTEGER, description: 'The order quantity'},
            notes: {type: Type.STRING, description: 'Optional order notes'},
          },
          required: ['productId', 'quantity'],
        },
      });

      expect(tool).toEqual({
        name: 'submitOrder',
        description: 'Submits a product order.',
        input_schema: {
          type: 'object',
          properties: {
            productId: {type: 'string', description: 'The product ID'},
            quantity: {type: 'integer', description: 'The order quantity'},
            notes: {type: 'string', description: 'Optional order notes'},
          },
          required: ['productId', 'quantity'],
        },
      });
    });

    it('preserves required arrays inside nested array items', () => {
      const tool = functionDeclarationToToolParam({
        name: 'createPlaylist',
        description: 'Creates a playlist from a list of songs.',
        parameters: {
          type: Type.OBJECT,
          properties: {
            playlistName: {
              type: Type.STRING,
              description: 'The name for the new playlist',
            },
            songs: {
              type: Type.ARRAY,
              description: 'Songs to add to the playlist',
              items: {
                type: Type.OBJECT,
                properties: {
                  title: {type: Type.STRING},
                  artist: {type: Type.STRING},
                },
                required: ['title', 'artist'],
              },
            },
          },
          required: ['playlistName', 'songs'],
        },
      });

      expect(tool).toEqual({
        name: 'createPlaylist',
        description: 'Creates a playlist from a list of songs.',
        input_schema: {
          type: 'object',
          properties: {
            playlistName: {
              type: 'string',
              description: 'The name for the new playlist',
            },
            songs: {
              type: 'array',
              description: 'Songs to add to the playlist',
              items: {
                type: 'object',
                properties: {
                  title: {type: 'string'},
                  artist: {type: 'string'},
                },
                required: ['title', 'artist'],
              },
            },
          },
          required: ['playlistName', 'songs'],
        },
      });
    });

    it('recursively lowercases type values in parametersJsonSchema across JSON Schema keywords without mutating input or literals', () => {
      const rawJsonSchema = {
        type: 'OBJECT',
        $defs: {
          tag: {type: 'STRING'},
        },
        definitions: {
          score: {type: ['NUMBER', 'NULL']},
        },
        properties: {
          type: {
            type: 'STRING',
            enum: ['PRIMARY', 'SECONDARY'],
            const: 'PRIMARY',
            default: {type: 'PRESERVE_DEFAULT'},
          },
          tupleField: {
            type: 'ARRAY',
            prefixItems: [{type: 'STRING'}, {type: 'INTEGER'}],
            additionalItems: {type: 'BOOLEAN'},
            contains: {type: 'NUMBER'},
            unevaluatedItems: {type: 'STRING'},
          },
          composed: {
            allOf: [{type: 'OBJECT'}],
            anyOf: [{type: 'STRING'}, {type: 'NULL'}],
            oneOf: [{type: 'INTEGER'}],
            not: {type: 'BOOLEAN'},
          },
          conditional: {
            if: {properties: {kind: {type: 'STRING'}}},
            then: {properties: {value: {type: 'NUMBER'}}},
            else: {properties: {value: {type: 'STRING'}}},
          },
          mapped: {
            type: 'OBJECT',
            patternProperties: {'^x-': {type: 'STRING'}},
            propertyNames: {type: 'STRING'},
            additionalProperties: {type: 'INTEGER'},
            unevaluatedProperties: {type: 'BOOLEAN'},
            dependencies: {
              extra: {properties: {detail: {type: 'STRING'}}},
              legacy: ['other'],
            },
            dependentSchemas: {
              mode: {properties: {flag: {type: 'BOOLEAN'}}},
            },
          },
        },
      };
      const snapshot = structuredClone(rawJsonSchema);

      const tool = functionDeclarationToToolParam({
        name: 'complexJsonSchemaTool',
        parametersJsonSchema: rawJsonSchema,
      });

      expect(rawJsonSchema).toEqual(snapshot);
      expect(tool.input_schema).toEqual({
        type: 'object',
        $defs: {
          tag: {type: 'string'},
        },
        definitions: {
          score: {type: ['number', 'null']},
        },
        properties: {
          type: {
            type: 'string',
            enum: ['PRIMARY', 'SECONDARY'],
            const: 'PRIMARY',
            default: {type: 'PRESERVE_DEFAULT'},
          },
          tupleField: {
            type: 'array',
            prefixItems: [{type: 'string'}, {type: 'integer'}],
            additionalItems: {type: 'boolean'},
            contains: {type: 'number'},
            unevaluatedItems: {type: 'string'},
          },
          composed: {
            allOf: [{type: 'object'}],
            anyOf: [{type: 'string'}, {type: 'null'}],
            oneOf: [{type: 'integer'}],
            not: {type: 'boolean'},
          },
          conditional: {
            if: {properties: {kind: {type: 'string'}}},
            then: {properties: {value: {type: 'number'}}},
            else: {properties: {value: {type: 'string'}}},
          },
          mapped: {
            type: 'object',
            patternProperties: {'^x-': {type: 'string'}},
            propertyNames: {type: 'string'},
            additionalProperties: {type: 'integer'},
            unevaluatedProperties: {type: 'boolean'},
            dependencies: {
              extra: {properties: {detail: {type: 'string'}}},
              legacy: ['other'],
            },
            dependentSchemas: {
              mode: {properties: {flag: {type: 'boolean'}}},
            },
          },
        },
      });
    });

    it('lowercases nested additionalProperties on parameters without mutating caller input', () => {
      const parameters: Schema & {additionalProperties: {type: Type}} = {
        type: Type.OBJECT,
        properties: {
          label: {type: Type.STRING},
        },
        additionalProperties: {type: Type.STRING},
      };
      const snapshot = structuredClone(parameters);

      const tool = functionDeclarationToToolParam({
        name: 'updateMetadata',
        parameters,
      });

      expect(parameters).toEqual(snapshot);
      expect(tool.input_schema).toEqual({
        type: 'object',
        properties: {
          label: {type: 'string'},
        },
        additionalProperties: {type: 'string'},
      });
    });

    it('handles cyclic parametersJsonSchema graphs without infinite recursion', () => {
      const cyclicProperties: Record<string, unknown> = {};
      const cyclicSchema: Record<string, unknown> = {
        type: 'OBJECT',
        properties: cyclicProperties,
      };
      cyclicProperties['child'] = cyclicSchema;

      const tool = functionDeclarationToToolParam({
        name: 'traverseTree',
        parametersJsonSchema: cyclicSchema,
      });

      expect(cyclicSchema['type']).toBe('OBJECT');
      expect(tool.input_schema['type']).toBe('object');
      const properties = tool.input_schema['properties'];
      const childNode =
        typeof properties === 'object' && properties !== null
          ? Reflect.get(properties, 'child')
          : undefined;
      expect(childNode).toEqual(
        expect.objectContaining({
          type: 'object',
          properties,
        }),
      );
    });

    it('defaults properties to an empty object when parametersJsonSchema is empty', () => {
      const tool = functionDeclarationToToolParam({
        name: 'pingServer',
        description: 'Pings the server.',
        parametersJsonSchema: {},
      });

      expect(tool).toEqual({
        name: 'pingServer',
        description: 'Pings the server.',
        input_schema: {
          type: 'object',
          properties: {},
        },
      });
    });

    it('clones parametersJsonSchema containing non-clonable functions or symbols without throwing', () => {
      const marker = Symbol('schemaMarker');
      const rawJsonSchema: Record<string, unknown> = {
        type: 'OBJECT',
        properties: {
          query: {
            type: 'STRING',
            validate: () => true,
            marker,
          },
        },
        required: ['query'],
      };

      const tool = functionDeclarationToToolParam({
        name: 'searchItems',
        description: 'Searches items.',
        parametersJsonSchema: rawJsonSchema,
      });

      expect(rawJsonSchema['type']).toBe('OBJECT');
      expect(tool).toEqual({
        name: 'searchItems',
        description: 'Searches items.',
        input_schema: {
          type: 'object',
          properties: {
            query: {type: 'string'},
          },
          required: ['query'],
        },
      });
    });

    it('clones parameters with non-clonable functions or symbols in pass-through subschemas without throwing', () => {
      const validator = () => true;
      const parameters: Schema & {
        additionalProperties: {type: Type; validate: () => boolean};
      } = {
        type: Type.OBJECT,
        properties: {
          label: {type: Type.STRING},
        },
        additionalProperties: {
          type: Type.STRING,
          validate: validator,
        },
      };

      const tool = functionDeclarationToToolParam({
        name: 'updateTags',
        parameters,
      });

      expect(parameters.additionalProperties.type).toBe(Type.STRING);
      expect(parameters.additionalProperties.validate).toBe(validator);
      expect(tool.input_schema).toEqual({
        type: 'object',
        properties: {
          label: {type: 'string'},
        },
        additionalProperties: {type: 'string'},
      });
    });

    it('preserves a __proto__ schema property alongside a symbol and function without mutating prototypes', () => {
      const marker = Symbol('schemaMarker');
      const properties: Record<string, unknown> = JSON.parse(
        '{"__proto__":{"type":"STRING","extra":{"polluted":true}},"query":{"type":"STRING"}}',
      );
      properties['query'] = {
        type: 'STRING',
        validate: () => true,
        marker,
      };
      const rawJsonSchema: Record<string, unknown> = JSON.parse(
        '{"__proto__":{"polluted":true},"type":"OBJECT"}',
      );
      rawJsonSchema['properties'] = properties;
      rawJsonSchema['required'] = ['query'];

      const tool = functionDeclarationToToolParam({
        name: 'searchProtoItems',
        description: 'Searches items including prototype-named properties.',
        parametersJsonSchema: rawJsonSchema,
      });

      expect(Object.getPrototypeOf(tool.input_schema)).toBe(Object.prototype);
      expect(Object.hasOwn(tool.input_schema, '__proto__')).toBe(true);
      expect(
        Object.getOwnPropertyDescriptor(tool.input_schema, '__proto__'),
      ).toEqual({
        value: {polluted: true},
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect('polluted' in tool.input_schema).toBe(false);

      const outputProperties = tool.input_schema.properties;
      if (typeof outputProperties !== 'object' || outputProperties === null) {
        throw new Error('Expected input_schema.properties to be an object');
      }
      expect(Object.getPrototypeOf(outputProperties)).toBe(Object.prototype);
      expect(Object.hasOwn(outputProperties, '__proto__')).toBe(true);
      expect(
        Object.getOwnPropertyDescriptor(outputProperties, '__proto__'),
      ).toEqual({
        value: {
          type: 'string',
          extra: {polluted: true},
        },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect('polluted' in outputProperties).toBe(false);
      expect(Reflect.get(outputProperties, 'query')).toEqual({type: 'string'});
      expect(Object.hasOwn(Object.prototype, 'polluted')).toBe(false);
    });

    it('ignores inherited prototype schema keywords when lowercasing schema types', () => {
      const leakedDefs = {entry: {type: 'STRING'}};
      const leakedItems = {type: 'STRING'};
      const leakedAllOf = [{type: 'STRING'}];

      Object.defineProperty(Object.prototype, 'type', {
        value: 'ARRAY',
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, '$defs', {
        value: leakedDefs,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'items', {
        value: leakedItems,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(Object.prototype, 'allOf', {
        value: leakedAllOf,
        configurable: true,
        writable: true,
      });

      let tool: Anthropic.Tool;
      try {
        tool = functionDeclarationToToolParam({
          name: 'plainTool',
          parametersJsonSchema: {
            properties: {
              nested: {description: 'A plain field without type or children.'},
            },
          },
        });
      } finally {
        Reflect.deleteProperty(Object.prototype, 'type');
        Reflect.deleteProperty(Object.prototype, '$defs');
        Reflect.deleteProperty(Object.prototype, 'items');
        Reflect.deleteProperty(Object.prototype, 'allOf');
      }

      expect(tool.input_schema).toEqual({
        type: 'object',
        properties: {
          nested: {description: 'A plain field without type or children.'},
        },
      });
      expect(leakedDefs).toEqual({entry: {type: 'STRING'}});
      expect(leakedItems).toEqual({type: 'STRING'});
      expect(leakedAllOf).toEqual([{type: 'STRING'}]);
    });
  });

  describe('createAnthropicClient', () => {
    beforeEach(() => {
      mockAnthropicVertexCtor.mockClear();
      mockImportState.shouldFailImport = false;
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-gcp-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east5');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('creates an AnthropicVertex client from GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION', async () => {
      const client = await createAnthropicClient();
      expect(client).toBeDefined();
      expect(mockAnthropicVertexCtor).toHaveBeenCalledTimes(1);
      expect(mockAnthropicVertexCtor).toHaveBeenCalledWith({
        projectId: 'test-gcp-project',
        region: 'us-east5',
      });
    });

    it('throws when GOOGLE_CLOUD_PROJECT is unset', async () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
      await expect(createAnthropicClient()).rejects.toThrow(
        'GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION must be set for using Anthropic on Vertex.',
      );
      expect(mockAnthropicVertexCtor).not.toHaveBeenCalled();
    });

    it.each([
      ['empty', ''],
      ['undefined', undefined],
    ])(
      'throws when only GOOGLE_CLOUD_LOCATION is %s',
      async (_label, location) => {
        vi.stubEnv('GOOGLE_CLOUD_LOCATION', location);
        await expect(createAnthropicClient()).rejects.toThrow(
          'GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION must be set for using Anthropic on Vertex.',
        );
        expect(mockAnthropicVertexCtor).not.toHaveBeenCalled();
      },
    );

    it('throws an installation error that keeps the cause when the AnthropicVertex export is missing', async () => {
      mockImportState.shouldFailImport = true;
      await expect(createAnthropicClient()).rejects.toMatchObject({
        message: expect.stringContaining(
          'Install it with: npm install @anthropic-ai/sdk @anthropic-ai/vertex-sdk',
        ),
        cause: expect.any(Error),
      });
    });
  });

  describe('createAnthropicClient when @anthropic-ai/vertex-sdk cannot be imported', () => {
    const moduleNotFound = new Error(
      "Cannot find package '@anthropic-ai/vertex-sdk'",
    );

    beforeEach(() => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'test-gcp-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-east5');
      vi.resetModules();
      vi.doMock('@anthropic-ai/vertex-sdk', () => {
        throw moduleNotFound;
      });
    });

    afterEach(() => {
      vi.doUnmock('@anthropic-ai/vertex-sdk');
      vi.resetModules();
      vi.unstubAllEnvs();
    });

    it('throws an installation error that keeps the import failure as its cause', async () => {
      const utils = await import('../../src/models/anthropic_utils.js');

      await expect(utils.createAnthropicClient()).rejects.toMatchObject({
        message:
          "Claude requires the optional '@anthropic-ai/vertex-sdk' package. " +
          'Install it with: npm install @anthropic-ai/sdk @anthropic-ai/vertex-sdk',
        cause: expect.any(Error),
      });
    });
  });

  describe('createDirectAnthropicClient', () => {
    beforeEach(() => {
      mockAnthropicCtor.mockClear();
      mockAnthropicSdkState.shouldFailImport = false;
      mockAnthropicSdkState.ctorError = undefined;
      mockAnthropicSdkState.credentials = undefined;
      mockAnthropicSdkState.authStateFactory = undefined;
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    });

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it('creates an Anthropic client when ANTHROPIC_API_KEY is set', async () => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-api-key');

      const client = await createDirectAnthropicClient();

      expect(client.apiKey).toBe('placeholder-api-key');
      expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
      expect(mockAnthropicCtor).toHaveBeenCalledWith();
    });

    it('creates an Anthropic client when ANTHROPIC_AUTH_TOKEN is set', async () => {
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'placeholder-auth-token');

      const client = await createDirectAnthropicClient();

      expect(client.authToken).toBe('placeholder-auth-token');
      expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    });

    it('creates an Anthropic client when the SDK resolves credentials without env vars', async () => {
      const provider = {getAccessToken: vi.fn()};
      mockAnthropicSdkState.credentials = provider;

      const client = await createDirectAnthropicClient();

      expect(client.apiKey).toBeNull();
      expect(client.authToken).toBeNull();
      expect(client.credentials).toBe(provider);
      expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);
    });

    it('awaits async _authState.resolution before checking credentials', async () => {
      const provider = vi.fn();
      mockAnthropicSdkState.authStateFactory = (client) => ({
        resolution: Promise.resolve().then(() => {
          client.credentials = provider;
        }),
        error: null,
      });

      const client = await createDirectAnthropicClient();

      expect(client.credentials).toBe(provider);
    });

    it('surfaces async _authState.error instead of masking it', async () => {
      const profileError = new Error(
        'ANTHROPIC_PROFILE names the profile "missing", but it does not exist.',
      );
      mockAnthropicSdkState.authStateFactory = () => {
        const authState: {
          resolution?: Promise<unknown> | null;
          error?: unknown;
        } = {error: null};
        authState.resolution = Promise.resolve().then(() => {
          authState.error = profileError;
        });
        return authState;
      };

      await expect(createDirectAnthropicClient()).rejects.toBe(profileError);
    });

    it('throws a credential error naming ANTHROPIC_API_KEY and Claude when no credential is resolved', async () => {
      await expect(createDirectAnthropicClient()).rejects.toThrow(
        'No Anthropic credential was found for AnthropicLlm. ' +
          'Set ANTHROPIC_API_KEY (for example, `export ANTHROPIC_API_KEY=<your-key>`), ' +
          'or use Claude to call Claude models on Vertex AI.',
      );
      expect(mockAnthropicCtor).toHaveBeenCalledTimes(1);

      mockAnthropicSdkState.authStateFactory = () => ({
        resolution: Promise.resolve(),
        error: null,
      });

      await expect(createDirectAnthropicClient()).rejects.toThrow(
        'No Anthropic credential was found for AnthropicLlm. ' +
          'Set ANTHROPIC_API_KEY (for example, `export ANTHROPIC_API_KEY=<your-key>`), ' +
          'or use Claude to call Claude models on Vertex AI.',
      );
    });

    it('rethrows Anthropic constructor errors directly without masking them', async () => {
      const browserError = new Error(
        "It looks like you're running in a browser-like environment.\n\n" +
          'This is disabled by default, as it risks exposing your secret API credentials to attackers.\n' +
          'If you understand the risks and have appropriate mitigations in place,\n' +
          'you can set the `dangerouslyAllowBrowser` option to `true`, e.g.,\n\n' +
          'new Anthropic({ apiKey, dangerouslyAllowBrowser: true });\n',
      );
      mockAnthropicSdkState.ctorError = browserError;

      await expect(createDirectAnthropicClient()).rejects.toBe(browserError);

      const conflictingOptionsError = new TypeError(
        'Pass at most one of apiKey, authToken, credentials, or none',
      );
      mockAnthropicSdkState.ctorError = conflictingOptionsError;

      await expect(createDirectAnthropicClient()).rejects.toBe(
        conflictingOptionsError,
      );

      const genericError = new Error('Unexpected constructor failure');
      mockAnthropicSdkState.ctorError = genericError;

      await expect(createDirectAnthropicClient()).rejects.toBe(genericError);
    });

    it('throws an installation error that keeps the cause when the Anthropic export is missing', async () => {
      mockAnthropicSdkState.shouldFailImport = true;

      await expect(createDirectAnthropicClient()).rejects.toMatchObject({
        message:
          "AnthropicLlm requires the optional '@anthropic-ai/sdk' package. " +
          'Install it with: npm install @anthropic-ai/sdk',
        cause: expect.any(Error),
      });
    });
  });

  describe('createDirectAnthropicClient with real @anthropic-ai/sdk', () => {
    let tempConfigDir: string;

    beforeEach(() => {
      tempConfigDir = mkdtempSync(join(tmpdir(), 'adk-anthropic-test-'));
      vi.stubEnv('ANTHROPIC_API_KEY', '');
      vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
      vi.stubEnv('ANTHROPIC_PROFILE', '');
      vi.stubEnv('ANTHROPIC_CONFIG_DIR', tempConfigDir);
      vi.stubEnv('ANTHROPIC_FEDERATION_RULE_ID', '');
      vi.stubEnv('ANTHROPIC_ORGANIZATION_ID', '');
      vi.resetModules();
      vi.doMock('@anthropic-ai/sdk', async () =>
        vi.importActual('@anthropic-ai/sdk'),
      );
    });

    afterEach(() => {
      vi.doUnmock('@anthropic-ai/sdk');
      vi.resetModules();
      vi.unstubAllEnvs();
      rmSync(tempConfigDir, {recursive: true, force: true});
    });

    it('resolves credentials asynchronously when ANTHROPIC_PROFILE points to a valid profile', async () => {
      const configsDir = join(tempConfigDir, 'configs');
      mkdirSync(configsDir, {recursive: true});
      writeFileSync(
        join(configsDir, 'test-profile.json'),
        JSON.stringify({
          authentication: {
            type: 'user_oauth',
          },
        }),
      );
      vi.stubEnv('ANTHROPIC_PROFILE', 'test-profile');

      const utils = await import('../../src/models/anthropic_utils.js');
      const client = await utils.createDirectAnthropicClient();

      expect(client.apiKey).toBeNull();
      expect(client.authToken).toBeNull();
      expect(typeof client.credentials).toBe('function');
    });

    it('surfaces the SDK profile error when ANTHROPIC_PROFILE does not exist', async () => {
      vi.stubEnv('ANTHROPIC_PROFILE', 'missing-profile');

      const utils = await import('../../src/models/anthropic_utils.js');

      await expect(utils.createDirectAnthropicClient()).rejects.toThrow(
        'ANTHROPIC_PROFILE names the profile "missing-profile"',
      );
    });

    it('throws the missing credential error when no env var or profile is configured', async () => {
      const utils = await import('../../src/models/anthropic_utils.js');

      await expect(utils.createDirectAnthropicClient()).rejects.toThrow(
        'No Anthropic credential was found for AnthropicLlm.',
      );
    });
  });

  describe('toCacheControl', () => {
    it.each([300, 1800, 3599])(
      'omits ttl for ttlSeconds=%i so Claude uses its default 5-minute cache',
      (ttlSeconds) => {
        const result = toCacheControl({ttlSeconds});

        expect(result).toEqual({type: 'ephemeral'});
        expect('ttl' in result).toBe(false);
      },
    );

    it('omits ttl when using default ContextCacheConfig', () => {
      const result = toCacheControl({});

      expect(result).toEqual({type: 'ephemeral'});
      expect('ttl' in result).toBe(false);
    });

    it.each([3600, 7200, 86400])(
      'sets 1h ttl when ttlSeconds=%i is at least one hour',
      (ttlSeconds) => {
        expect(toCacheControl({ttlSeconds})).toEqual({
          type: 'ephemeral',
          ttl: '1h',
        });
      },
    );
  });

  describe('applyCacheBreakpoints', () => {
    const sampleTools: Anthropic.Tool[] = [
      {
        name: 'firstTool',
        description: 'First tool.',
        input_schema: {type: 'object', properties: {}},
      },
      {
        name: 'secondTool',
        description: 'Second tool.',
        input_schema: {type: 'object', properties: {}},
      },
    ];

    it('marks the last tool, converts system to a cached block, and marks the last cacheable message block', () => {
      const messages: Anthropic.MessageParam[] = [
        {role: 'user', content: [{type: 'text', text: 'First question'}]},
        {role: 'assistant', content: [{type: 'text', text: 'First answer'}]},
        {role: 'user', content: [{type: 'text', text: 'Follow-up'}]},
      ];

      const result = applyCacheBreakpoints({
        cacheConfig: {ttlSeconds: 1800},
        system: 'You are a helpful assistant.',
        messages,
        tools: sampleTools,
      });

      expect(result.system).toEqual([
        {
          type: 'text',
          text: 'You are a helpful assistant.',
          cache_control: {type: 'ephemeral'},
        },
      ]);
      expect(result.tools).toEqual([
        sampleTools[0],
        {...sampleTools[1], cache_control: {type: 'ephemeral'}},
      ]);
      expect(result.messages).toEqual([
        messages[0],
        messages[1],
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: 'Follow-up',
              cache_control: {type: 'ephemeral'},
            },
          ],
        },
      ]);
    });

    it('attaches 1h cache_control across all three tiers when ttlSeconds is at least 3600', () => {
      const messages: Anthropic.MessageParam[] = [
        {role: 'user', content: [{type: 'text', text: 'Hello'}]},
      ];

      const result = applyCacheBreakpoints({
        cacheConfig: {ttlSeconds: 3600},
        system: 'System prompt.',
        messages,
        tools: [sampleTools[0]],
      });

      const expected = {type: 'ephemeral', ttl: '1h'};
      expect(result.system).toEqual([
        {type: 'text', text: 'System prompt.', cache_control: expected},
      ]);
      expect(result.tools?.[0]?.cache_control).toEqual(expected);
      expect(result.messages[0]).toEqual({
        role: 'user',
        content: [{type: 'text', text: 'Hello', cache_control: expected}],
      });
    });

    it.each([undefined, ''])(
      'normalizes system=%j to undefined while still marking tools and messages',
      (system) => {
        const messages: Anthropic.MessageParam[] = [
          {role: 'user', content: [{type: 'text', text: 'Hello'}]},
        ];

        const result = applyCacheBreakpoints({
          cacheConfig: {},
          system,
          messages,
          tools: sampleTools,
        });

        expect(result.system).toBeUndefined();
        expect(result.tools?.[1]?.cache_control).toEqual({type: 'ephemeral'});
        expect(result.messages[0]).toEqual({
          role: 'user',
          content: [
            {type: 'text', text: 'Hello', cache_control: {type: 'ephemeral'}},
          ],
        });
      },
    );

    it('preserves undefined or empty tools while marking system and messages', () => {
      const messages: Anthropic.MessageParam[] = [
        {role: 'user', content: [{type: 'text', text: 'Hello'}]},
      ];

      const withoutTools = applyCacheBreakpoints({
        cacheConfig: {},
        system: 'System prompt.',
        messages,
        tools: undefined,
      });
      expect(withoutTools.tools).toBeUndefined();
      expect(withoutTools.system?.[0]?.cache_control).toEqual({
        type: 'ephemeral',
      });

      const withEmptyTools = applyCacheBreakpoints({
        cacheConfig: {},
        system: 'System prompt.',
        messages,
        tools: [],
      });
      expect(withEmptyTools.tools).toEqual([]);
      expect(withEmptyTools.system?.[0]?.cache_control).toEqual({
        type: 'ephemeral',
      });
    });

    it('handles empty messages, reasoning-only messages, and string-content messages without throwing', () => {
      const emptyResult = applyCacheBreakpoints({
        cacheConfig: {},
        system: 'System prompt.',
        messages: [],
        tools: sampleTools,
      });
      expect(emptyResult.messages).toEqual([]);
      expect(emptyResult.system?.[0]?.cache_control).toEqual({
        type: 'ephemeral',
      });
      expect(emptyResult.tools?.[1]?.cache_control).toEqual({
        type: 'ephemeral',
      });

      const reasoningOnlyMessages: Anthropic.MessageParam[] = [
        {
          role: 'assistant',
          content: [
            {type: 'thinking', thinking: 'Reasoning...', signature: 'sig-1'},
            {type: 'redacted_thinking', data: 'opaque-1'},
          ],
        },
        {role: 'user', content: 'plain string content'},
        {role: 'system', content: []},
      ];
      const noCacheableResult = applyCacheBreakpoints({
        cacheConfig: {},
        system: 'System prompt.',
        messages: reasoningOnlyMessages,
        tools: sampleTools,
      });
      expect(noCacheableResult.messages).toEqual(reasoningOnlyMessages);
      expect(noCacheableResult.system?.[0]?.cache_control).toEqual({
        type: 'ephemeral',
      });
      expect(noCacheableResult.tools?.[1]?.cache_control).toEqual({
        type: 'ephemeral',
      });
    });

    it('skips thinking and redacted_thinking blocks within and across turns', () => {
      const withinTurn: Anthropic.MessageParam[] = [
        {role: 'user', content: [{type: 'text', text: 'Question'}]},
        {
          role: 'assistant',
          content: [
            {type: 'text', text: 'Answer'},
            {type: 'thinking', thinking: 'Reasoning', signature: 'sig-1'},
            {type: 'redacted_thinking', data: 'opaque-1'},
          ],
        },
      ];
      const withinResult = applyCacheBreakpoints({
        cacheConfig: {},
        messages: withinTurn,
      });
      expect(withinResult.messages[1]).toEqual({
        role: 'assistant',
        content: [
          {type: 'text', text: 'Answer', cache_control: {type: 'ephemeral'}},
          {type: 'thinking', thinking: 'Reasoning', signature: 'sig-1'},
          {type: 'redacted_thinking', data: 'opaque-1'},
        ],
      });

      const acrossTurns: Anthropic.MessageParam[] = [
        {role: 'user', content: [{type: 'text', text: 'Question'}]},
        {
          role: 'assistant',
          content: [
            {type: 'thinking', thinking: 'Only thinking', signature: 'sig-2'},
          ],
        },
        {
          role: 'assistant',
          content: [{type: 'redacted_thinking', data: 'opaque-2'}],
        },
        {role: 'user', content: 'string-only turn'},
      ];
      const acrossResult = applyCacheBreakpoints({
        cacheConfig: {},
        messages: acrossTurns,
      });
      expect(acrossResult.messages[0]).toEqual({
        role: 'user',
        content: [
          {type: 'text', text: 'Question', cache_control: {type: 'ephemeral'}},
        ],
      });
      expect(acrossResult.messages[1]).toEqual(acrossTurns[1]);
      expect(acrossResult.messages[2]).toEqual(acrossTurns[2]);
      expect(acrossResult.messages[3]).toEqual(acrossTurns[3]);
    });

    it('marks the last block of a system-role message with array content', () => {
      const messages: Anthropic.MessageParam[] = [
        {
          role: 'system',
          content: [
            {type: 'text', text: 'First system note'},
            {type: 'text', text: 'Second system note'},
          ],
        },
      ];

      const result = applyCacheBreakpoints({
        cacheConfig: {},
        messages,
      });

      expect(result.messages).toEqual([
        {
          role: 'system',
          content: [
            {type: 'text', text: 'First system note'},
            {
              type: 'text',
              text: 'Second system note',
              cache_control: {type: 'ephemeral'},
            },
          ],
        },
      ]);
    });

    it.each<{label: string; block: Anthropic.ContentBlockParam}>([
      {label: 'text', block: {type: 'text', text: 'Hello'}},
      {
        label: 'tool_use',
        block: {
          type: 'tool_use',
          id: 'toolu-1',
          name: 'getWeather',
          input: {city: 'Paris'},
        },
      },
      {
        label: 'tool_result',
        block: {
          type: 'tool_result',
          tool_use_id: 'toolu-1',
          content: 'Sunny',
        },
      },
      {
        label: 'image',
        block: {
          type: 'image',
          source: {type: 'base64', media_type: 'image/png', data: 'aGVsbG8='},
        },
      },
      {
        label: 'document',
        block: {
          type: 'document',
          source: {
            type: 'base64',
            media_type: 'application/pdf',
            data: 'JVBERi0=',
          },
        },
      },
    ])(
      'marks $label content blocks via the uncacheable denylist',
      ({block}) => {
        const result = applyCacheBreakpoints({
          cacheConfig: {},
          messages: [{role: 'user', content: [block]}],
        });

        expect(result.messages[0]).toEqual({
          role: 'user',
          content: [{...block, cache_control: {type: 'ephemeral'}}],
        });
      },
    );

    it('does not mutate caller-owned tools, messages, or content blocks', () => {
      const tools: Anthropic.Tool[] = [
        {
          name: 'getWeather',
          description: 'Weather lookup.',
          input_schema: {type: 'object', properties: {}},
        },
      ];
      const textBlock: Anthropic.TextBlockParam = {type: 'text', text: 'Hi'};
      const contentBlocks: Anthropic.ContentBlockParam[] = [textBlock];
      const message: Anthropic.MessageParam = {
        role: 'user',
        content: contentBlocks,
      };
      const messages: Anthropic.MessageParam[] = [message];
      const toolsSnapshot = structuredClone(tools);
      const messagesSnapshot = structuredClone(messages);

      const result = applyCacheBreakpoints({
        cacheConfig: {ttlSeconds: 3600},
        system: 'Be concise.',
        messages,
        tools,
      });

      expect(tools).toEqual(toolsSnapshot);
      expect(messages).toEqual(messagesSnapshot);
      expect('cache_control' in tools[0]).toBe(false);
      expect('cache_control' in textBlock).toBe(false);
      expect(result.tools).not.toBe(tools);
      expect(result.tools?.[0]).not.toBe(tools[0]);
      expect(result.messages).not.toBe(messages);
      expect(result.messages[0]).not.toBe(message);
      expect(result.messages[0].content).not.toBe(contentBlocks);
    });
  });

  describe('createDirectAnthropicClient when @anthropic-ai/sdk cannot be imported', () => {
    const moduleNotFound = new Error("Cannot find package '@anthropic-ai/sdk'");

    beforeEach(() => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'placeholder-api-key');
      vi.resetModules();
      vi.doMock('@anthropic-ai/sdk', () => {
        throw moduleNotFound;
      });
    });

    afterEach(() => {
      vi.doUnmock('@anthropic-ai/sdk');
      vi.resetModules();
      vi.unstubAllEnvs();
    });

    it('throws an installation error that keeps the import failure as its cause', async () => {
      const utils = await import('../../src/models/anthropic_utils.js');

      await expect(utils.createDirectAnthropicClient()).rejects.toMatchObject({
        message:
          "AnthropicLlm requires the optional '@anthropic-ai/sdk' package. " +
          'Install it with: npm install @anthropic-ai/sdk',
        cause: expect.any(Error),
      });
    });
  });
});
