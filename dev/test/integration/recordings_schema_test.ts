/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type LlmRequest, type LlmResponse, State} from '@google/adk';
import {Modality, Type} from '@google/genai';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, describe, expect, it} from 'vitest';
import {
  parseRecordingSessionConfig,
  parseRecordingsYaml,
  serializeRecordingsToYaml,
  snapshotLlmRequest,
  snapshotToolResponse,
  writeRecordingsFile,
} from '../../src/integration/recordings_yaml.js';
import type {Recordings} from '../../src/integration/test_types.js';

describe('recordings YAML schema serialization and validation', () => {
  it('round-trips LlmRecording and ToolRecording while preserving user-defined keys', () => {
    const originalLlmRequest: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [
        {
          role: 'user',
          parts: [
            {text: 'check order'},
            {
              functionCall: {
                id: 'fc-1',
                name: 'lookupOrder',
                args: {order_id: 'ORD-1', includeDetails: true},
              },
              partMetadata: {trace_tag: 'step-1', camelTag: 2},
            },
            {
              functionResponse: {
                id: 'fc-1',
                name: 'lookupOrder',
                response: {order_status: 'shipped', trackingNumber: null},
              },
            },
          ],
        },
      ],
      config: {
        temperature: 0.2,
        topP: 0.9,
        labels: {customLabel: 'keepMe', snake_label: 'alsoKeep'},
        httpOptions: {
          headers: {Authorization: 'Bearer secret-token'},
          baseUrl: 'https://proxy.example/?sig=secret',
        },
        tools: [
          {
            functionDeclarations: [
              {
                name: 'lookupOrder',
                description: 'Look up an order.',
                parameters: {
                  type: Type.OBJECT,
                  properties: {
                    order_id: {
                      type: Type.STRING,
                      minLength: '3',
                      default: {nestedCamel: 1, nested_snake: 2},
                    },
                    camelOption: {
                      type: Type.BOOLEAN,
                    },
                  },
                  required: ['order_id'],
                },
                parametersJsonSchema: {
                  type: 'object',
                  additionalProperties: false,
                  minLength: 1,
                  maxLength: 64,
                  anyOf: [
                    {required: ['billing_zip']},
                    {required: ['postal_code']},
                  ],
                  allOf: [{type: 'object'}],
                  oneOf: [{additionalProperties: false}],
                  dependentRequired: {
                    billing_zip: ['billing_country'],
                  },
                  $defs: {
                    Custom_Def: {
                      type: 'object',
                      additionalProperties: false,
                      properties: {
                        user_key: {type: 'string', maxLength: 10},
                      },
                    },
                  },
                  definitions: {
                    LegacyDef: {
                      type: 'number',
                    },
                  },
                },
                responseJsonSchema: {
                  type: 'object',
                  additionalProperties: false,
                  dependentRequired: {
                    order_status: ['shipped_at'],
                  },
                },
              },
            ],
          },
        ],
      },
      liveConnectConfig: {},
      toolsDict: {},
    };

    const streamingChunk: LlmResponse = {
      content: {role: 'model', parts: [{text: 'Order '}]},
      partial: true,
    };
    const finalResponse: LlmResponse = {
      content: {role: 'model', parts: [{text: 'Order shipped.'}]},
      partial: false,
      turnComplete: true,
      customMetadata: {camelMeta: 'a', snake_meta: 'b'},
      usageMetadata: {promptTokenCount: 10, totalTokenCount: 15},
    };

    const input: Recordings = {
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'supportAgent',
          llmRecording: {
            llmRequest: originalLlmRequest,
            llmResponses: [streamingChunk, finalResponse],
          },
        },
        {
          userMessageIndex: 0,
          agentName: 'supportAgent',
          toolRecording: {
            toolCall: {
              id: 'fc-2',
              name: 'exit_loop',
              args: {camelArg: 'v1', snake_arg: null},
            },
            toolResponse: {
              id: 'fc-2',
              name: 'exit_loop',
              response: {result: null, nestedCamel: {inner_snake: true}},
            },
          },
        },
      ],
    };

    const dumped = serializeRecordingsToYaml(input);
    expect(dumped).toContain('user_message_index: 0');
    expect(dumped).toContain('agent_name: supportAgent');
    expect(dumped).toContain('llm_responses:');
    expect(dumped).not.toContain('llm_response:');
    expect(dumped).toContain('tool_call:');
    expect(dumped).toContain('tool_response:');
    expect(dumped).toContain('parameters_json_schema:');
    expect(dumped).toContain('response_json_schema:');
    expect(dumped).toContain('additionalProperties: false');
    expect(dumped).toContain('minLength: 1');
    expect(dumped).toContain('maxLength: 10');
    expect(dumped).toContain('anyOf:');
    expect(dumped).toContain('allOf:');
    expect(dumped).toContain('oneOf:');
    expect(dumped).toContain('dependentRequired:');
    expect(dumped).toContain('billing_zip:');
    expect(dumped).toContain('- billing_country');
    expect(dumped).toContain('order_status:');
    expect(dumped).toContain('- shipped_at');
    expect(dumped).not.toContain('additional_properties:');
    expect(dumped).not.toContain('dependent_required:');
    expect(dumped).not.toContain('any_of:');
    expect(dumped).not.toContain('all_of:');
    expect(dumped).not.toContain('one_of:');
    expect(dumped).not.toContain('max_length:');
    expect(dumped).not.toContain('http_options');
    expect(dumped).not.toContain('tools_dict');
    expect(dumped).not.toContain('secret-token');
    expect(dumped).not.toContain('live_connect_config');
    // Caller-owned request keeps its httpOptions untouched.
    expect(originalLlmRequest.config?.httpOptions?.headers).toEqual({
      Authorization: 'Bearer secret-token',
    });

    const parsed = parseRecordingsYaml(dumped);
    expect(parsed.recordings).toHaveLength(2);

    const parsedLlm = parsed.recordings[0]?.llmRecording;
    expect(parsedLlm?.llmResponses).toHaveLength(2);
    expect(parsedLlm?.llmResponses?.[1]?.customMetadata).toEqual({
      camelMeta: 'a',
      snake_meta: 'b',
    });
    expect(parsedLlm?.llmResponses?.[1]?.usageMetadata).toEqual({
      promptTokenCount: 10,
      totalTokenCount: 15,
    });

    const parsedReq = parsedLlm?.llmRequest;
    expect(parsedReq?.config?.labels).toEqual({
      customLabel: 'keepMe',
      snake_label: 'alsoKeep',
    });
    expect(parsedReq?.config?.httpOptions).toBeUndefined();
    expect(parsedReq?.contents[0]?.parts?.[1]?.functionCall?.args).toEqual({
      order_id: 'ORD-1',
      includeDetails: true,
    });
    expect(parsedReq?.contents[0]?.parts?.[1]?.partMetadata).toEqual({
      trace_tag: 'step-1',
      camelTag: 2,
    });
    expect(
      parsedReq?.contents[0]?.parts?.[2]?.functionResponse?.response,
    ).toEqual({
      order_status: 'shipped',
      trackingNumber: null,
    });

    const parsedDecl =
      parsedReq?.config?.tools?.[0] &&
      'functionDeclarations' in parsedReq.config.tools[0]
        ? parsedReq.config.tools[0].functionDeclarations?.[0]
        : undefined;
    expect(parsedDecl?.parameters?.properties?.['order_id']).toEqual({
      type: Type.STRING,
      minLength: '3',
      default: {nestedCamel: 1, nested_snake: 2},
    });
    expect(parsedDecl?.parameters?.properties?.['camelOption']).toEqual({
      type: Type.BOOLEAN,
    });
    expect(parsedDecl?.parametersJsonSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      minLength: 1,
      maxLength: 64,
      anyOf: [{required: ['billing_zip']}, {required: ['postal_code']}],
      allOf: [{type: 'object'}],
      oneOf: [{additionalProperties: false}],
      dependentRequired: {
        billing_zip: ['billing_country'],
      },
      $defs: {
        Custom_Def: {
          type: 'object',
          additionalProperties: false,
          properties: {
            user_key: {type: 'string', maxLength: 10},
          },
        },
      },
      definitions: {
        LegacyDef: {
          type: 'number',
        },
      },
    });
    expect(parsedDecl?.responseJsonSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      dependentRequired: {
        order_status: ['shipped_at'],
      },
    });

    const parsedTool = parsed.recordings[1]?.toolRecording;
    expect(parsedTool?.toolCall?.args).toEqual({
      camelArg: 'v1',
      snake_arg: null,
    });
    expect(parsedTool?.toolResponse?.response).toEqual({
      result: null,
      nestedCamel: {inner_snake: true},
    });
  });

  it('omits nullish SDK fields and config/liveConnectConfig httpOptions and abortSignal when serializing or snapshotting', () => {
    const controller = new AbortController();
    const request: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [{role: 'user', parts: [{text: 'hello'}]}],
      config: {
        abortSignal: controller.signal,
        httpOptions: {headers: {Authorization: 'Bearer skip'}},
      },
      liveConnectConfig: {
        abortSignal: controller.signal,
        httpOptions: {headers: {Authorization: 'Bearer live-skip'}},
      },
      toolsDict: {},
      allowedTools: undefined,
    };

    const dumped = serializeRecordingsToYaml({
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'agentA',
          llmRecording: {
            llmRequest: request,
            llmResponses: [{content: {role: 'model', parts: [{text: 'hi'}]}}],
          },
        },
      ],
    });

    expect(dumped).not.toContain('abort_signal');
    expect(dumped).not.toContain('http_options');
    expect(dumped).not.toContain('live-skip');
    expect(dumped).not.toContain('config:');
    expect(dumped).not.toContain('live_connect_config:');
    expect(request.config?.abortSignal).toBe(controller.signal);
    expect(request.config?.httpOptions).toBeDefined();
    expect(request.liveConnectConfig.abortSignal).toBe(controller.signal);
    expect(request.liveConnectConfig.httpOptions).toBeDefined();

    const liveWithFields: LlmRequest = {
      model: 'gemini-flash-latest',
      contents: [{role: 'user', parts: [{text: 'hello'}]}],
      liveConnectConfig: {
        abortSignal: controller.signal,
        httpOptions: {headers: {Authorization: 'Bearer live-secret-hdr'}},
        responseModalities: [Modality.TEXT],
        generationConfig: {
          responseJsonSchema: {
            type: 'object',
            additionalProperties: false,
          },
        },
      },
      toolsDict: {},
    };
    const snapped = snapshotLlmRequest(liveWithFields);
    expect(snapped.liveConnectConfig.httpOptions).toBeUndefined();
    expect(snapped.liveConnectConfig.abortSignal).toBeUndefined();
    expect(snapped.liveConnectConfig.responseModalities).toEqual([
      Modality.TEXT,
    ]);
    expect(
      snapped.liveConnectConfig.generationConfig?.responseJsonSchema,
    ).toEqual({
      type: 'object',
      additionalProperties: false,
    });
    const dumpedLive = serializeRecordingsToYaml({
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'liveAgent',
          llmRecording: {
            llmRequest: liveWithFields,
            llmResponses: [{content: {role: 'model', parts: [{text: 'ok'}]}}],
          },
        },
      ],
    });
    expect(dumpedLive).toContain('live_connect_config:');
    expect(dumpedLive).toContain('response_modalities:');
    expect(dumpedLive).toContain('additionalProperties: false');
    expect(dumpedLive).not.toContain('http_options');
    expect(dumpedLive).not.toContain('abort_signal');
    expect(dumpedLive).not.toContain('live-secret-hdr');
  });

  it('normalizes legacy llmResponse to llm_responses on write while parsing legacy llm_response YAML', () => {
    const legacyYaml = `
recordings:
  - user_message_index: 0
    agent_name: legacyAgent
    llm_recording:
      llm_request:
        model: gemini-flash-latest
        contents:
          - role: user
            parts:
              - text: hi
      llm_response:
        content:
          role: model
          parts:
            - text: Legacy reply
`;
    const parsedLegacy = parseRecordingsYaml(legacyYaml);
    expect(
      parsedLegacy.recordings[0]?.llmRecording?.llmResponse?.content?.parts?.[0]
        ?.text,
    ).toBe('Legacy reply');

    const normalizedYaml = serializeRecordingsToYaml({
      recordings: [
        ...parsedLegacy.recordings,
        {
          userMessageIndex: 1,
          agentName: 'modernAgent',
          llmRecording: {
            llmRequest: {
              model: 'gemini-flash-latest',
              contents: [{role: 'user', parts: [{text: 'next'}]}],
              liveConnectConfig: {},
              toolsDict: {},
            },
            llmResponses: [
              {content: {role: 'model', parts: [{text: 'Modern reply'}]}},
            ],
          },
        },
      ],
    });
    expect(normalizedYaml).toContain('llm_responses:');
    expect(normalizedYaml).not.toContain('llm_response:');
    const reparsed = parseRecordingsYaml(normalizedYaml);
    expect(
      reparsed.recordings[0]?.llmRecording?.llmResponses?.[0]?.content
        ?.parts?.[0]?.text,
    ).toBe('Legacy reply');
    expect(reparsed.recordings[0]?.llmRecording?.llmResponse).toBeUndefined();

    // Empty llmResponses paired with deprecated llmResponse also normalizes.
    const emptyListNormalized = serializeRecordingsToYaml({
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'legacyAgent',
          llmRecording: {
            llmResponses: [],
            llmResponse: {
              content: {role: 'model', parts: [{text: 'Fallback reply'}]},
            },
          },
        },
      ],
    });
    expect(emptyListNormalized).toContain('llm_responses:');
    expect(emptyListNormalized).not.toContain('llm_response:');
    expect(
      parseRecordingsYaml(emptyListNormalized).recordings[0]?.llmRecording
        ?.llmResponses?.[0]?.content?.parts?.[0]?.text,
    ).toBe('Fallback reply');
  });

  it('accepts an empty mapping and camelCase wrapper keys on parse', () => {
    expect(parseRecordingsYaml('{}')).toEqual({recordings: []});

    const camelYaml = `
recordings:
  - userMessageIndex: 2
    agentName: agentCamel
    toolRecording:
      toolCall:
        id: fc-9
        name: rollDie
        args:
          sides: 6
      toolResponse:
        id: fc-9
        name: rollDie
        response:
          rolled: 4
`;
    expect(parseRecordingsYaml(camelYaml)).toEqual({
      recordings: [
        {
          userMessageIndex: 2,
          agentName: 'agentCamel',
          toolRecording: {
            toolCall: {id: 'fc-9', name: 'rollDie', args: {sides: 6}},
            toolResponse: {
              id: 'fc-9',
              name: 'rollDie',
              response: {rolled: 4},
            },
          },
        },
      ],
    });
  });

  it.each([
    {name: 'empty YAML string', content: ''},
    {name: 'YAML null', content: 'null'},
    {name: 'top-level array', content: '- item'},
    {
      name: 'top-level unknown key',
      content: 'not_a_real_field: 1\nrecordings: []',
    },
    {
      name: 'recording-level unknown key',
      content:
        'recordings:\n  - user_message_index: 0\n    agent_name: a\n    tool_recordings: {}\n',
    },
    {
      name: 'llm_recording-level unknown key',
      content:
        'recordings:\n  - user_message_index: 0\n    agent_name: a\n    llm_recording:\n      extra_field: 1\n',
    },
    {
      name: 'tool_recording-level unknown key',
      content:
        'recordings:\n  - user_message_index: 0\n    agent_name: a\n    tool_recording:\n      extra_field: 1\n',
    },
    {
      name: 'missing user_message_index',
      content: 'recordings:\n  - agent_name: a\n',
    },
    {
      name: 'negative user_message_index',
      content: 'recordings:\n  - user_message_index: -1\n    agent_name: a\n',
    },
    {
      name: 'fractional user_message_index',
      content: 'recordings:\n  - user_message_index: 1.5\n    agent_name: a\n',
    },
    {
      name: 'missing agent_name',
      content: 'recordings:\n  - user_message_index: 0\n',
    },
    {
      name: 'non-string agent_name',
      content: 'recordings:\n  - user_message_index: 0\n    agent_name: 123\n',
    },
    {
      name: 'duplicate camelCase and snake_case keys on recording',
      content:
        'recordings:\n  - user_message_index: 0\n    agent_name: a\n    agentName: b\n',
    },
    {
      name: 'top-level constructor key',
      content: 'constructor: {}\nrecordings: []\n',
    },
    {
      name: 'top-level prototype key',
      content: 'prototype: {}\nrecordings: []\n',
    },
    {
      name: 'top-level __proto__ key',
      content: '__proto__:\n  polluted: true\nrecordings: []\n',
    },
    {
      name: 'nested __proto__ key inside tool args',
      content:
        'recordings:\n  - user_message_index: 0\n    agent_name: a\n    tool_recording:\n      tool_call:\n        name: rollDie\n        args:\n          __proto__:\n            polluted: true\n',
    },
  ])('rejects $name', ({content}) => {
    expect(() => parseRecordingsYaml(content)).toThrow();
  });

  it('rejects cyclic structures when serializing recordings', () => {
    const cyclicArgs: Record<string, unknown> = {};
    cyclicArgs['selfRef'] = cyclicArgs;
    expect(() =>
      serializeRecordingsToYaml({
        recordings: [
          {
            userMessageIndex: 0,
            agentName: 'agentA',
            toolRecording: {
              toolCall: {name: 'loopTool', args: cyclicArgs},
            },
          },
        ],
      }),
    ).toThrow(/cyclic/i);
  });

  it('preserves literal null JSON schema keywords while stripping null SDK metadata fields', () => {
    const dumped = serializeRecordingsToYaml({
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'schemaAgent',
          llmRecording: {
            llmRequest: {
              model: 'gemini-flash-latest',
              contents: [{role: 'user', parts: [{text: 'hi'}]}],
              config: {
                responseJsonSchema: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    optionalFlag: {
                      type: ['boolean', 'null'],
                      default: null,
                      const: null,
                      example: null,
                      examples: [null, true],
                      enum: [null, true, false],
                    },
                    default: {
                      type: 'string',
                      default: null,
                    },
                  },
                },
                tools: [
                  {
                    functionDeclarations: [
                      {
                        name: 'nullableTool',
                        description: 'Accepts nullable values.',
                        parametersJsonSchema: {
                          type: 'object',
                          additionalProperties: false,
                          properties: {
                            marker: {
                              type: ['string', 'null'],
                              default: null,
                              const: null,
                            },
                          },
                        },
                      },
                    ],
                  },
                ],
              },
              liveConnectConfig: {},
              toolsDict: {},
            },
            llmResponses: [{content: {role: 'model', parts: [{text: 'done'}]}}],
          },
        },
      ],
    });

    expect(dumped).toContain('default: null');
    expect(dumped).toContain('const: null');
    expect(dumped).toContain('example: null');
    expect(dumped).toContain('additionalProperties: false');

    const parsed = parseRecordingsYaml(dumped);
    const req = parsed.recordings[0]?.llmRecording?.llmRequest;
    expect(req?.config?.responseJsonSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        optionalFlag: {
          type: ['boolean', 'null'],
          default: null,
          const: null,
          example: null,
          examples: [null, true],
          enum: [null, true, false],
        },
        default: {
          type: 'string',
          default: null,
        },
      },
    });

    const decl =
      req?.config?.tools?.[0] && 'functionDeclarations' in req.config.tools[0]
        ? req.config.tools[0].functionDeclarations?.[0]
        : undefined;
    expect(decl?.parametersJsonSchema).toEqual({
      type: 'object',
      additionalProperties: false,
      properties: {
        marker: {
          type: ['string', 'null'],
          default: null,
          const: null,
        },
      },
    });

    const yamlWithNullMetadata = `
recordings:
  - user_message_index: 0
    agent_name: schemaAgent
    llm_recording:
      llm_request:
        model: gemini-flash-latest
        contents: []
        config:
          response_schema:
            type: OBJECT
            description: null
            properties:
              nullableField:
                type: STRING
                description: null
                default: null
                const: null
`;
    const parsedFromYaml = parseRecordingsYaml(yamlWithNullMetadata);
    expect(
      parsedFromYaml.recordings[0]?.llmRecording?.llmRequest?.config
        ?.responseSchema,
    ).toEqual({
      type: Type.OBJECT,
      properties: {
        nullableField: {
          type: Type.STRING,
          default: null,
          const: null,
        },
      },
    });
  });

  it('normalizes class instances, toJSON values, and non-plain objects into YAML-safe plain data', () => {
    class OrderStatus {
      constructor(
        readonly status: string,
        readonly updatedAt: Date,
      ) {}
    }

    class CustomReceipt {
      constructor(private readonly receiptId: string) {}

      toJSON(): Record<string, unknown> {
        return {receiptId: this.receiptId, verified: true};
      }
    }

    const instanceResult = snapshotToolResponse(
      new OrderStatus('shipped', new Date('2026-01-02T03:04:05.000Z')),
    );
    expect(Object.getPrototypeOf(instanceResult)).toBe(Object.prototype);
    expect(instanceResult).toEqual({
      status: 'shipped',
      updatedAt: '2026-01-02T03:04:05.000Z',
    });

    const toJsonResult = snapshotToolResponse(new CustomReceipt('rcpt-1'));
    expect(toJsonResult).toEqual({receiptId: 'rcpt-1', verified: true});

    expect(snapshotToolResponse(['first', 'second'])).toEqual({
      results: ['first', 'second'],
    });
    expect(snapshotToolResponse(null)).toEqual({result: null});

    const dumped = serializeRecordingsToYaml({
      recordings: [
        {
          userMessageIndex: 0,
          agentName: 'orderAgent',
          toolRecording: {
            toolCall: {id: 'fc-1', name: 'getStatus', args: {}},
            toolResponse: {
              id: 'fc-1',
              name: 'getStatus',
              response: instanceResult,
            },
          },
        },
      ],
    });
    expect(
      parseRecordingsYaml(dumped).recordings[0]?.toolRecording?.toolResponse,
    ).toEqual({
      id: 'fc-1',
      name: 'getStatus',
      response: {
        status: 'shipped',
        updatedAt: '2026-01-02T03:04:05.000Z',
      },
    });
  });

  describe('parseRecordingSessionConfig', () => {
    it('treats explicit undefined camelCase aliases as unset and allows matching duplicate aliases', () => {
      const state = new State({
        _adk_recordings_config: {
          dir: '/tmp/case-1',
          userMessageIndex: undefined,
          user_message_index: 0,
          streamingMode: undefined,
          streaming_mode: 'sse',
        },
      });
      const parsed = parseRecordingSessionConfig(
        state,
        '_adk_recordings_config',
      );
      expect(parsed).toEqual({
        dir: '/tmp/case-1',
        userMessageIndex: 0,
        rawStreamingMode: 'sse',
        rawConfig: state.get('_adk_recordings_config'),
      });

      const matchingState = new State({
        _adk_recordings_config: {
          dir: '/tmp/case-2',
          userMessageIndex: 2,
          user_message_index: 2,
          streamingMode: 'none',
          streaming_mode: 'none',
        },
      });
      expect(
        parseRecordingSessionConfig(matchingState, '_adk_recordings_config'),
      ).toMatchObject({
        dir: '/tmp/case-2',
        userMessageIndex: 2,
        rawStreamingMode: 'none',
      });
    });

    it.each([
      {
        name: 'null byte in dir',
        config: {dir: '/tmp/bad\0dir', user_message_index: 0},
        pattern: /control characters/i,
      },
      {
        name: 'newline control character in dir',
        config: {dir: '/tmp/bad\ndir', user_message_index: 0},
        pattern: /control characters/i,
      },
      {
        name: 'DEL control character in dir',
        config: {dir: '/tmp/bad\x7fdir', user_message_index: 0},
        pattern: /control characters/i,
      },
      {
        name: 'conflicting userMessageIndex and user_message_index',
        config: {dir: '/tmp/case', userMessageIndex: 0, user_message_index: 1},
        pattern: /conflicting duplicate keys/i,
      },
      {
        name: 'conflicting null userMessageIndex and numeric user_message_index',
        config: {
          dir: '/tmp/case',
          userMessageIndex: null,
          user_message_index: 0,
        },
        pattern: /conflicting duplicate keys/i,
      },
      {
        name: 'conflicting streamingMode and streaming_mode',
        config: {
          dir: '/tmp/case',
          user_message_index: 0,
          streamingMode: 'none',
          streaming_mode: 'sse',
        },
        pattern: /conflicting duplicate keys/i,
      },
    ])('rejects $name', ({config, pattern}) => {
      const state = new State({_adk_recordings_config: config});
      expect(() =>
        parseRecordingSessionConfig(state, '_adk_recordings_config'),
      ).toThrow(pattern);
    });
  });

  describe('writeRecordingsFile atomic writes', () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      await Promise.all(
        tempDirs
          .splice(0)
          .map((dir) => fs.rm(dir, {recursive: true, force: true})),
      );
    });

    it('writes atomically via sibling temp file and cleans up temp files on rename failure', async () => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-rec-yaml-'));
      tempDirs.push(dir);
      const targetFile = path.join(dir, 'generated-recordings.yaml');

      await writeRecordingsFile(targetFile, {
        recordings: [
          {
            userMessageIndex: 0,
            agentName: 'agentA',
            toolRecording: {
              toolCall: {id: 'fc-1', name: 'rollDie', args: {sides: 6}},
              toolResponse: {
                id: 'fc-1',
                name: 'rollDie',
                response: {result: 4},
              },
            },
          },
        ],
      });

      const entriesAfterWrite = await fs.readdir(dir);
      expect(entriesAfterWrite).toEqual(['generated-recordings.yaml']);

      // Pointing writeRecordingsFile at an existing directory fails on rename and cleans up the temp file.
      const blockingDir = path.join(dir, 'blocking-dir');
      await fs.mkdir(blockingDir);
      await expect(
        writeRecordingsFile(blockingDir, {recordings: []}),
      ).rejects.toThrow();
      const entriesAfterFailure = await fs.readdir(dir);
      expect(entriesAfterFailure.sort()).toEqual([
        'blocking-dir',
        'generated-recordings.yaml',
      ]);
    });
  });
});
