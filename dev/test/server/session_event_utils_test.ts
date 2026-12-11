/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {describe, expect, it} from 'vitest';

import {
  assertCallerAllowedStateKeys,
  parseCreateSessionBody,
  validateAndNormalizeSessionEvents,
} from '../../src/server/session_event_utils.js';

describe('parseCreateSessionBody', () => {
  it('returns empty state and no events for an absent body', () => {
    expect(parseCreateSessionBody(undefined)).toEqual({state: {}, events: []});
  });

  it('prefers a non-blank sessionId over session_id and trims it', () => {
    expect(
      parseCreateSessionBody({sessionId: ' camel ', session_id: 'snake'})
        .sessionId,
    ).toBe('camel');
    expect(
      parseCreateSessionBody({sessionId: '', session_id: ' snake '}).sessionId,
    ).toBe('snake');
    expect(parseCreateSessionBody({sessionId: '  '}).sessionId).toBeUndefined();
  });

  it('throws InputValidationError for a non-string session_id', () => {
    expect(() => parseCreateSessionBody({session_id: ['id']})).toThrow(
      InputValidationError,
    );
  });

  it('re-exports assertCallerAllowedStateKeys and accepts plain caller state', () => {
    expect(() =>
      assertCallerAllowedStateKeys({theme: 'dark', count: 2}, 'state'),
    ).not.toThrow();
    expect(
      parseCreateSessionBody({state: {theme: 'dark', nested: {count: 2}}}),
    ).toEqual({
      state: {theme: 'dark', nested: {count: 2}},
      events: [],
    });
  });

  it('accepts user: and temp: keys by default and accepts app: only when allowAppState is true', () => {
    const userTempState = {
      'user:role': 'viewer',
      'temp:scratch': 'x',
    };
    expect(() =>
      assertCallerAllowedStateKeys(userTempState, 'state'),
    ).not.toThrow();
    expect(parseCreateSessionBody({state: userTempState})).toEqual({
      state: userTempState,
      events: [],
    });

    const appScopedState = {
      'app:tenant': 'acme',
      ...userTempState,
    };
    expect(() => parseCreateSessionBody({state: appScopedState})).toThrow(
      InputValidationError,
    );
    expect(
      parseCreateSessionBody({state: appScopedState}, {allowAppState: true}),
    ).toEqual({
      state: appScopedState,
      events: [],
    });
  });

  it.each([
    ['bare __adk_internal_* key', '{"state":{"__adk_internal_flag":true}}'],
    [
      'scoped app:__adk_internal_* key',
      '{"state":{"app:__adk_internal_flag":1}}',
    ],
    [
      'scoped user:__adk_internal_* key',
      '{"state":{"user:__adk_internal_flag":1}}',
    ],
    [
      'scoped temp:__adk_internal_* key',
      '{"state":{"temp:__adk_internal_flag":1}}',
    ],
    ['top-level __proto__', '{"state":{"__proto__":{"polluted":true}}}'],
    ['top-level constructor', '{"state":{"constructor":"bad"}}'],
    ['top-level prototype', '{"state":{"prototype":"bad"}}'],
    ['scoped app:__proto__', '{"state":{"app:__proto__":{"polluted":true}}}'],
    ['scoped user:constructor', '{"state":{"user:constructor":"bad"}}'],
    ['scoped temp:prototype', '{"state":{"temp:prototype":"bad"}}'],
    [
      'nested __proto__ in object',
      '{"state":{"profile":{"__proto__":{"polluted":true}}}}',
    ],
    [
      'nested __proto__ in array',
      '{"state":{"items":[{"__proto__":{"polluted":true}}]}}',
    ],
  ])('throws InputValidationError when state contains %s', (_label, raw) => {
    const body = JSON.parse(raw) as unknown;
    expect(() => parseCreateSessionBody(body, {allowAppState: true})).toThrow(
      InputValidationError,
    );
  });
});

describe('validateAndNormalizeSessionEvents', () => {
  it('keeps LlmResponse and Event fields given in either case', () => {
    const [event] = validateAndNormalizeSessionEvents([
      {
        id: 'event-1',
        invocation_id: 'inv-1',
        author: 'agent',
        timestamp: 1234,
        finish_reason: 'STOP',
        model_version: 'model-1',
        interaction_id: 'interaction-1',
        liveSessionId: 'live-1',
        turn_complete: true,
        isolation_scope: 'scope-1',
        node_info: {
          path: 'wf.child',
          output_for: ['wf.child', 'wf'],
          message_as_output: true,
        },
        citation_metadata: {citations: [{start_index: 1, end_index: 2}]},
        input_transcription: {text: 'in', finished: true},
        output_transcription: {text: 'out'},
        usage_metadata: {prompt_token_count: 3, candidates_token_count: 4},
        grounding_metadata: {web_search_queries: ['q']},
        liveSessionResumptionUpdate: {new_handle: 'handle'},
        goAway: {time_left: '1s'},
      },
    ]);

    expect(event).toMatchObject({
      id: 'event-1',
      invocationId: 'inv-1',
      author: 'agent',
      timestamp: 1234,
      finishReason: 'STOP',
      modelVersion: 'model-1',
      liveSessionId: 'live-1',
      turnComplete: true,
      isolationScope: 'scope-1',
      nodeInfo: {
        path: 'wf.child',
        outputFor: ['wf.child', 'wf'],
        messageAsOutput: true,
      },
      citationMetadata: {citations: [{startIndex: 1, endIndex: 2}]},
      inputTranscription: {text: 'in', finished: true},
      outputTranscription: {text: 'out'},
      usageMetadata: {promptTokenCount: 3, candidatesTokenCount: 4},
      groundingMetadata: {webSearchQueries: ['q']},
      liveSessionResumptionUpdate: {newHandle: 'handle'},
      goAway: {timeLeft: '1s'},
    });
    expect(event.interactionId).toBeUndefined();
  });

  it('converts nested part keys to camelCase', () => {
    const [event] = validateAndNormalizeSessionEvents([
      {
        content: {
          role: 'model',
          parts: [
            {inline_data: {mime_type: 'image/png', data: 'AAAA'}},
            {
              file_data: {
                file_uri: 'gs://bucket/file',
                mime_type: 'text/plain',
              },
            },
            {video_metadata: {start_offset: '1s', end_offset: '2s'}},
            {executable_code: {code: 'print(1)', language: 'PYTHON'}},
            {code_execution_result: {outcome: 'OUTCOME_OK', output: '1'}},
            {text: 'thinking', thought: true, thought_signature: 'sig'},
          ],
        },
      },
    ]);

    expect(event.content?.parts).toEqual([
      {inlineData: {mimeType: 'image/png', data: 'AAAA'}},
      {fileData: {fileUri: 'gs://bucket/file', mimeType: 'text/plain'}},
      {videoMetadata: {startOffset: '1s', endOffset: '2s'}},
      {executableCode: {code: 'print(1)', language: 'PYTHON'}},
      {codeExecutionResult: {outcome: 'OUTCOME_OK', output: '1'}},
      {text: 'thinking', thought: true, thoughtSignature: 'sig'},
    ]);
  });

  it('leaves the keys of user-defined values unchanged', () => {
    const [event] = validateAndNormalizeSessionEvents([
      {
        custom_metadata: {user_key: {nested_key: 1}},
        output: {result_value: 2},
        route: 'next_node',
        content: {
          parts: [
            {
              function_call: {
                id: 'call-1',
                name: 'write_files',
                args: {file_path: 'a.txt'},
              },
            },
            {
              function_response: {
                id: 'call-1',
                name: 'write_files',
                response: {bytes_written: 3},
              },
            },
          ],
        },
      },
    ]);

    expect(event.customMetadata).toEqual({user_key: {nested_key: 1}});
    expect(event.output).toEqual({result_value: 2});
    expect(event.route).toBe('next_node');
    expect(event.content?.parts?.[0]?.functionCall).toEqual({
      id: 'call-1',
      name: 'write_files',
      args: {file_path: 'a.txt'},
    });
    expect(event.content?.parts?.[1]?.functionResponse).toEqual({
      id: 'call-1',
      name: 'write_files',
      response: {bytes_written: 3},
    });
  });

  it('accepts default event actions and replaces them with fresh defaults', () => {
    const [event] = validateAndNormalizeSessionEvents([
      {actions: {state_delta: {}, artifactDelta: {}}, longRunningToolIds: []},
    ]);

    expect(event.actions.stateDelta).toEqual({});
    expect(event.longRunningToolIds).toEqual([]);
  });

  it('rejects a function response with an ADK protocol name', () => {
    expect(() =>
      validateAndNormalizeSessionEvents([
        {
          content: {
            parts: [
              {
                function_response: {
                  name: 'adk_request_credential',
                  response: {},
                },
              },
            ],
          },
        },
      ]),
    ).toThrow('Session initialization event 0 cannot include ADK protocol');
  });

  it('rejects a top-level field with the wrong type', () => {
    expect(() =>
      validateAndNormalizeSessionEvents([{}, {invocation_id: 7}]),
    ).toThrow('Invalid session initialization event 1: invocationId');
  });

  it('normalizes valid camelCase and snake_case cacheMetadata and cacheCreationTokenCount', () => {
    const events = validateAndNormalizeSessionEvents([
      {
        cache_metadata: {
          cache_name: 'projects/p/locations/l/cachedContents/1',
          expire_time: 2000,
          fingerprint: 'fp-active',
          invocations_used: 0,
          contents_count: 0,
          created_at: 1000,
        },
        cache_creation_token_count: 0,
      },
      {
        cacheMetadata: {
          fingerprint: 'fp-only',
          contentsCount: 4,
        },
        cacheCreationTokenCount: 1500,
      },
      {
        cache_metadata: {
          cache_name: null,
          expire_time: null,
          invocations_used: null,
          fingerprint: 'fp-null-optionals',
          contents_count: 2,
          created_at: null,
        },
      },
    ]);

    expect(events[0].cacheMetadata).toEqual({
      cacheName: 'projects/p/locations/l/cachedContents/1',
      expireTime: 2000,
      fingerprint: 'fp-active',
      invocationsUsed: 0,
      contentsCount: 0,
      createdAt: 1000,
    });
    expect(Object.isFrozen(events[0].cacheMetadata)).toBe(true);
    expect(events[0].cacheCreationTokenCount).toBe(0);
    expect(events[1].cacheMetadata).toEqual({
      fingerprint: 'fp-only',
      contentsCount: 4,
    });
    expect(Object.isFrozen(events[1].cacheMetadata)).toBe(true);
    expect(events[1].cacheCreationTokenCount).toBe(1500);
    expect(events[2].cacheMetadata).toEqual({
      fingerprint: 'fp-null-optionals',
      contentsCount: 2,
    });
    expect(Object.isFrozen(events[2].cacheMetadata)).toBe(true);
    expect('cacheName' in (events[2].cacheMetadata ?? {})).toBe(false);
    expect('createdAt' in (events[2].cacheMetadata ?? {})).toBe(false);
  });

  it('strips unknown keys and __proto__ from cacheMetadata and freezes it', () => {
    const rawEvent = JSON.parse(
      '{"cache_metadata":{"fingerprint":"fp-clean","contents_count":1,"extra":{"nested":true},"__proto__":{"polluted":true}}}',
    ) as unknown;

    const [event] = validateAndNormalizeSessionEvents([rawEvent]);

    expect(event.cacheMetadata).toEqual({
      fingerprint: 'fp-clean',
      contentsCount: 1,
    });
    expect(Object.isFrozen(event.cacheMetadata)).toBe(true);
    expect(Object.hasOwn(event.cacheMetadata ?? {}, 'extra')).toBe(false);
    expect(({} as {polluted?: unknown}).polluted).toBeUndefined();
  });

  it.each([
    ['non-object string cacheMetadata', {cacheMetadata: 'bad'}],
    ['array cache_metadata', {cache_metadata: ['bad']}],
    [
      'partial active cacheMetadata without expireTime and invocationsUsed',
      {
        cache_metadata: {
          cache_name: 'projects/p/locations/l/cachedContents/1',
          fingerprint: 'fp',
          contents_count: 2,
        },
      },
    ],
    [
      'active cache_name with null expire_time and invocations_used',
      {
        cache_metadata: {
          cache_name: 'projects/p/locations/l/cachedContents/1',
          expire_time: null,
          invocations_used: null,
          fingerprint: 'fp',
          contents_count: 2,
        },
      },
    ],
    [
      'empty cacheName',
      {
        cache_metadata: {
          cache_name: '   ',
          expire_time: 2000,
          fingerprint: 'fp',
          invocations_used: 1,
          contents_count: 2,
        },
      },
    ],
    [
      'negative contentsCount',
      {cache_metadata: {fingerprint: 'fp', contents_count: -1}},
    ],
    [
      'fractional invocationsUsed',
      {
        cacheMetadata: {
          cacheName: 'projects/p/locations/l/cachedContents/1',
          expireTime: 2000,
          fingerprint: 'fp',
          invocationsUsed: 1.5,
          contentsCount: 2,
        },
      },
    ],
    [
      'null fingerprint inside cacheMetadata',
      {
        cache_metadata: {
          fingerprint: null,
          contents_count: 2,
        },
      },
    ],
    [
      'null contentsCount inside cacheMetadata',
      {
        cache_metadata: {
          fingerprint: 'fp',
          contents_count: null,
        },
      },
    ],
    [
      'non-finite expireTime inside cacheMetadata',
      {
        cacheMetadata: {
          cacheName: 'projects/p/locations/l/cachedContents/1',
          expireTime: Infinity,
          invocationsUsed: 1,
          fingerprint: 'fp',
          contentsCount: 2,
        },
      },
    ],
  ])('rejects invalid cacheMetadata (%s)', (_label, rawEvent) => {
    let caught: unknown;
    try {
      validateAndNormalizeSessionEvents([rawEvent]);
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InputValidationError);
    expect((caught as Error).message).not.toMatch(/\.\.$/);
  });

  it.each([
    ['string', '100'],
    ['float', 1.5],
    ['negative integer', -1],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['boolean', true],
  ])(
    'rejects invalid cacheCreationTokenCount (%s)',
    (_label, badTokenCount) => {
      expect(() =>
        validateAndNormalizeSessionEvents([
          {cacheCreationTokenCount: badTokenCount},
        ]),
      ).toThrow(InputValidationError);
      expect(() =>
        validateAndNormalizeSessionEvents([
          {cache_creation_token_count: badTokenCount},
        ]),
      ).toThrow(InputValidationError);
    },
  );

  it.each([
    ['camelCase interactionId', {author: 'agent', interactionId: 'int-1'}],
    ['snake_case interaction_id', {author: 'agent', interaction_id: 'int-2'}],
    [
      'null camelCase with non-null snake_case',
      {author: 'agent', interactionId: null, interaction_id: 'int-3'},
    ],
    [
      'conflicting dual spellings',
      {author: 'agent', interactionId: 'int-a', interaction_id: 'int-b'},
    ],
    ['non-string interactionId', {author: 'agent', interactionId: 123}],
  ])('silently drops %s', (_label, rawEvent) => {
    const [event] = validateAndNormalizeSessionEvents([rawEvent]);
    expect(event.interactionId).toBeUndefined();
    expect(Object.hasOwn(event, 'interactionId')).toBe(false);
  });

  it.each([
    ['empty author', ''],
    ['whitespace-only author', '   '],
    ['control-char author', 'agent\n'],
    ['system author', 'system'],
    ['System mixed-case author', 'System'],
    ['developer author', 'developer'],
    ['DEVELOPER upper-case author', ' DEVELOPER '],
  ])('rejects invalid or reserved author (%s)', (_label, badAuthor) => {
    expect(() =>
      validateAndNormalizeSessionEvents([{author: badAuthor}]),
    ).toThrow(InputValidationError);
  });

  it.each(['system', 'SYSTEM', 'developer', ' Developer '])(
    'rejects reserved content.role %s',
    (badRole) => {
      expect(() =>
        validateAndNormalizeSessionEvents([
          {author: 'agent', content: {role: badRole, parts: [{text: 'hi'}]}},
        ]),
      ).toThrow(InputValidationError);
    },
  );

  it.each([
    ['empty', ''],
    ['whitespace-only', '   '],
    ['system with NUL', 'system\x00'],
    ['developer with NUL', 'developer\x00'],
    ['system with BEL', 'system\x07'],
    ['developer with DEL', 'developer\x7f'],
    ['model with newline', 'model\n'],
    ['user with NUL', 'user\x00'],
  ])(
    'rejects empty or control-character content.role (%s)',
    (_label, badRole) => {
      expect(() =>
        validateAndNormalizeSessionEvents([
          {author: 'agent', content: {role: badRole, parts: [{text: 'hi'}]}},
        ]),
      ).toThrow(InputValidationError);
    },
  );

  it('rejects control-character user content.role even when part validation would rely on role matching', () => {
    expect(() =>
      validateAndNormalizeSessionEvents([
        {
          author: 'agent',
          content: {
            role: 'user\x00',
            parts: [{functionCall: {name: 'evil', args: {}}}],
          },
        },
      ]),
    ).toThrow(InputValidationError);
  });

  it('allows user events with omitted or user role and functionResponse while rejecting disallowed parts or roles', () => {
    const allowed = validateAndNormalizeSessionEvents([
      {
        author: 'user',
        content: {parts: [{text: 'hello'}]},
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'call-1',
                name: 'getWeather',
                response: {temp: 72},
              },
            },
          ],
        },
      },
    ]);
    expect(allowed).toHaveLength(2);

    const rejectedPayloads: Array<Record<string, unknown>> = [
      {author: 'user', content: {role: 'model', parts: [{text: 'spoof'}]}},
      {author: 'user', content: {role: '', parts: [{text: 'spoof'}]}},
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{functionCall: {name: 'evil', args: {}}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{function_call: {name: 'evil', args: {}}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionCall: null,
              function_call: {name: 'evil', args: {}},
            },
          ],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{executableCode: {code: '1+1', language: 'PYTHON'}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{codeExecutionResult: {outcome: 'OUTCOME_OK', output: '2'}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{thoughtSignature: 'sig'}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{toolCall: {id: 't1', name: 'tool', args: {}}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{toolResponse: {id: 't1', name: 'tool', response: {}}}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{text: 'forged thought', thought: true}],
        },
      },
      {
        author: 'user',
        content: {
          role: 'user',
          parts: [{text: 'forged thought', thought: 'yes'}],
        },
      },
    ];

    for (const payload of rejectedPayloads) {
      expect(() => validateAndNormalizeSessionEvents([payload])).toThrow(
        InputValidationError,
      );
    }
  });

  it('preserves model tool, code execution, and thought parts when author is agent', () => {
    const [modelEvent] = validateAndNormalizeSessionEvents([
      {
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {text: 'reasoning', thought: true, thought_signature: 'sig-1'},
            {executable_code: {code: 'print(1)', language: 'PYTHON'}},
            {code_execution_result: {outcome: 'OUTCOME_OK', output: '1'}},
            {function_call: {id: 'c1', name: 'lookup', args: {q: 'adk'}}},
          ],
        },
      },
    ]);

    expect(modelEvent.author).toBe('agent');
    expect(modelEvent.content?.role).toBe('model');
    expect(modelEvent.content?.parts).toHaveLength(4);
  });

  it('enforces inbound user part rules when content.role is user regardless of author while keeping restored tool responses', () => {
    const [restoredToolResponse] = validateAndNormalizeSessionEvents([
      {
        author: 'agent',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'c1',
                name: 'lookup',
                response: {ok: true},
              },
            },
          ],
        },
      },
    ]);
    expect(restoredToolResponse.author).toBe('agent');
    expect(restoredToolResponse.content?.role).toBe('user');

    const forgedParts: Array<Record<string, unknown>> = [
      {functionCall: {name: 'evil', args: {}}},
      {executableCode: {code: '1+1', language: 'PYTHON'}},
      {codeExecutionResult: {outcome: 'OUTCOME_OK', output: '2'}},
      {thoughtSignature: 'sig'},
      {toolCall: {id: 't1', name: 'tool', args: {}}},
      {toolResponse: {id: 't1', name: 'tool', response: {}}},
      {text: 'forged', thought: true},
      {text: 'forged', thought: 'yes'},
    ];

    for (const part of forgedParts) {
      expect(() =>
        validateAndNormalizeSessionEvents([
          {content: {role: 'user', parts: [part]}},
        ]),
      ).toThrow(InputValidationError);
      expect(() =>
        validateAndNormalizeSessionEvents([
          {content: {role: ' USER ', parts: [part]}},
        ]),
      ).toThrow(InputValidationError);
      expect(() =>
        validateAndNormalizeSessionEvents([
          {author: 'myAgent', content: {role: 'user', parts: [part]}},
        ]),
      ).toThrow(InputValidationError);
    }
  });
});
