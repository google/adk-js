/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {CompactedEvent, createEvent, createEventActions} from '@google/adk';
import {Content, Language, Outcome, Part} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  getContents,
  getCurrentTurnContents,
  mergeFunctionResponseEvents,
  removeClientFunctionCallId,
} from '../../../src/agents/processors/content_processor_utils.js';
import {createCompactedEvent} from '../../../src/events/compacted_event.js';
import {LogLevel, logger, setLogLevel} from '../../../src/utils/logger.js';

describe('getContents', () => {
  it('should handle object responses in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionResponse: {
              name: 'transfer_to_agent',
              response: {
                result: 'success',
                details: {
                  foo: 'bar',
                },
              },
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');

    // We expect the content to contain a string representation of the object, not [object Object]
    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('transfer_to_agent'),
    );
    expect(textPart).toBeDefined();
    expect(textPart?.text).not.toContain('[object Object]');
    expect(textPart?.text).toContain('{"result":"success"');
  });

  it('should handle object parameters in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'transfer_to_agent',
              args: {
                target_agent: 'foo',
                reason: 'bar',
              },
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');

    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('transfer_to_agent'),
    );
    expect(textPart).toBeDefined();
    expect(textPart?.text).not.toContain('[object Object]');
    expect(textPart?.text).toContain('{"target_agent":"foo"');
  });

  it('should handle circular objects in convertForeignEvent', () => {
    const circular: Record<string, unknown> = {a: 1};
    circular.self = circular;

    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'circular_tool',
              args: circular,
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');

    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('circular_tool'),
    );
    expect(textPart).toBeDefined();
    // It should fall back to String(obj) which is usually [object Object] for plain objects.
    expect(textPart?.text).toContain('[object Object]');
  });

  it('should not render the text "undefined" when toJSON returns nothing', () => {
    const args: Record<string, unknown> = {toJSON: () => undefined};

    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'to_json_nothing_tool', args}}],
      },
    });

    const contents = getContents([event], 'current_agent');

    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('to_json_nothing_tool'),
    );
    expect(textPart?.text).toBe(
      '[other_agent] called tool `to_json_nothing_tool` with parameters: [object Object]',
    );
  });

  it('should serialize a null-prototype argument object', () => {
    const args: Record<string, unknown> = Object.create(null);
    args['a'] = 1;

    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'null_proto_tool', args}}],
      },
    });

    const contents = getContents([event], 'current_agent');

    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('null_proto_tool'),
    );
    expect(textPart?.text).toBe(
      '[other_agent] called tool `null_proto_tool` with parameters: {"a":1}',
    );
  });

  it('should not throw on a circular null-prototype argument object', () => {
    const args: Record<string, unknown> = Object.create(null);
    args['self'] = args;

    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'null_proto_circular_tool', args}}],
      },
    });

    expect(() => getContents([event], 'current_agent')).not.toThrow();

    const contents = getContents([event], 'current_agent');
    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('null_proto_circular_tool'),
    );
    expect(textPart?.text).toBe(
      '[other_agent] called tool `null_proto_circular_tool` with parameters: <unstringifiable value>',
    );
  });

  it('should not throw when both toJSON and toString throw', () => {
    const response: Record<string, unknown> = {
      toJSON: () => {
        throw new Error('toJSON failed');
      },
      toString: () => {
        throw new Error('toString failed');
      },
    };

    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{functionResponse: {name: 'hostile_tool', response}}],
      },
    });

    expect(() => getContents([event], 'current_agent')).not.toThrow();

    const contents = getContents([event], 'current_agent');
    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('hostile_tool'),
    );
    expect(textPart?.text).toBe(
      '[other_agent] tool `hostile_tool` returned result: <unstringifiable value>',
    );
  });

  it('should rearrange basic function call and response events correctly', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const e1 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'intermediate user message'}],
      },
    });
    const e3 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    const contents = getContents([e0, e1, e2, e3], 'my_agent');

    // Expected output order: e0 (user input), e1 (function call), merged response (e3 response part)
    // Note that intermediate user input (e2) between call and response is discarded.
    expect(contents).toHaveLength(3);
    expect(contents[0].parts?.[0].text).toBe('hello');
    expect(contents[1].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[2].parts?.[0].functionResponse?.id).toBe('id1');
  });

  it('should avoid multiple mutations/overwrites and process multiple function calls safely', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const e1 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
          {
            functionCall: {
              name: 'tool2',
              id: 'id2',
              args: {},
            },
          },
        ],
      },
    });
    const e3 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    // We expect it to match the latest event e2 (which has id1 and id2) for the response id2,
    // and terminate the loop immediately. If it didn't terminate, it would continue back to e1,
    // matching id1 (due to mutated state), causing a subset error or wrong rearrangement index.
    const contents = getContents([e0, e1, e2, e3], 'my_agent');
    expect(contents).toHaveLength(4);
    expect(contents[0].parts?.[0].text).toBe('hello');
    expect(contents[1].parts?.[0].functionCall?.id).toBe('id1');
    // e2 has two function calls:
    expect(contents[2].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[2].parts?.[1].functionCall?.id).toBe('id2');
    // e3 is merged/rearranged after e2:
    expect(contents[3].parts?.[0].functionResponse?.id).toBe('id2');
  });

  it('should throw an error when last responses do not match the expected subset criteria of function calls', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const e1 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            // response with id2, but the call event e1 only has id1
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    setLogLevel(LogLevel.DEBUG);
    try {
      expect(() => getContents([e0, e1, e2], 'my_agent')).toThrowError(
        'No function call event found for function responses ids: id2',
      );
      expect(debugSpy).toHaveBeenCalledExactlyOnceWith(
        `No function call event found for function responses ids: id2 (eventCount=3, eventIds=${e0.id}, ${e1.id}, ${e2.id})`,
      );
    } finally {
      debugSpy.mockRestore();
      setLogLevel(LogLevel.ERROR);
    }
  });

  it('should throw subset error when response is for an id from a call event, but contains other unexpected ids', () => {
    // Actually, the subset error occurs when functionResponsesIds is NOT a subset of functionCallIds.
    // e.g. the last event has responses for id1 and id2, but the matched call event only has id1.
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
        ],
      },
    });
    const e0_5 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'success'},
            },
          },
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    expect(() => getContents([e0, e0_5, e1], 'my_agent')).toThrowError(
      'Last response event should only contain the responses for the function calls in the same function call event.',
    );
  });

  it('removes intermediate events when matching one response out of multiple function calls', () => {
    const callEvent = createEvent({
      invocationId: 'inv-1',
      author: 'myAgent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'func-123',
              name: 'testFunction',
              args: {param: 'value1'},
            },
          },
          {
            functionCall: {
              id: 'func-456',
              name: 'testFunction2',
              args: {param: 'value2'},
            },
          },
        ],
      },
    });
    const intermediateEvent = createEvent({
      invocationId: 'inv-2',
      author: 'myAgent',
      content: {
        role: 'model',
        parts: [{text: 'Processing...'}],
      },
    });
    const responseEvent = createEvent({
      invocationId: 'inv-3',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'func-123',
              name: 'testFunction',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    const contents = getContents(
      [callEvent, intermediateEvent, responseEvent],
      'myAgent',
    );

    expect(contents).toHaveLength(2);
    expect(contents[0].parts?.map((p) => p.functionCall?.id)).toEqual([
      'func-123',
      'func-456',
    ]);
    expect(contents[1].parts?.map((p) => p.functionResponse?.id)).toEqual([
      'func-123',
    ]);
  });

  it('throws subset error when latest response mixes a matching id with an unknown id across multiple calls', () => {
    const callEvent = createEvent({
      invocationId: 'inv-1',
      author: 'myAgent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              id: 'func-123',
              name: 'testFunction',
              args: {param: 'value1'},
            },
          },
          {
            functionCall: {
              id: 'func-456',
              name: 'testFunction2',
              args: {param: 'value2'},
            },
          },
        ],
      },
    });
    const intermediateEvent = createEvent({
      invocationId: 'inv-2',
      author: 'myAgent',
      content: {
        role: 'model',
        parts: [{text: 'Processing...'}],
      },
    });
    const responseEvent = createEvent({
      invocationId: 'inv-3',
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'func-123',
              name: 'testFunction',
              response: {result: 'success'},
            },
          },
          {
            functionResponse: {
              id: 'func-789',
              name: 'testFunction3',
              response: {result: 'other'},
            },
          },
        ],
      },
    });

    expect(() =>
      getContents([callEvent, intermediateEvent, responseEvent], 'myAgent'),
    ).toThrowError(
      'Last response event should only contain the responses for the function calls in the same function call event.',
    );
  });

  it('should handle empty events list gracefully', () => {
    const contents = getContents([], 'my_agent');
    expect(contents).toEqual([]);
  });

  it('should collect and merge intermediate response events for parallel function calls', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
          {
            functionCall: {
              name: 'tool2',
              id: 'id2',
              args: {},
            },
          },
        ],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'success1'},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success2'},
            },
          },
        ],
      },
    });

    const contents = getContents([e0, e1, e2], 'my_agent');
    expect(contents).toHaveLength(2);
    expect(contents[0].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[0].parts?.[1].functionCall?.id).toBe('id2');

    // e1 and e2 should be merged:
    expect(contents[1].parts?.[0].functionResponse?.id).toBe('id1');
    expect(contents[1].parts?.[0].functionResponse?.response).toEqual({
      result: 'success1',
    });
    expect(contents[1].parts?.[1].functionResponse?.id).toBe('id2');
    expect(contents[1].parts?.[1].functionResponse?.response).toEqual({
      result: 'success2',
    });
  });

  it('should not mutate input events content', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
          {
            functionCall: {
              name: 'tool2',
              id: 'id2',
              args: {},
            },
          },
        ],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'success1'},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success2'},
            },
          },
        ],
      },
    });

    const originalE1PartsLength = e1.content?.parts?.length;

    getContents([e0, e1, e2], 'my_agent');

    expect(e1.content?.parts?.length).toBe(originalE1PartsLength);
  });

  it('should convert CompactedEvent correctly', () => {
    const compactedEvent = {
      isCompacted: true,
      author: 'user',
      compactedContent: 'synthesized summary',
      timestamp: 12345,
      invocationId: 'inv1',
      branch: 'main',
    } as unknown as CompactedEvent;

    const contents = getContents([compactedEvent], 'my_agent');
    expect(contents).toHaveLength(1);
    expect(contents[0].role).toBe('user');
    expect(contents[0].parts?.[0].text).toContain(
      '[Previous Context Summary]:\nsynthesized summary',
    );
  });

  it('should filter compacted events by isolation scope', () => {
    const peerSummary = {
      isCompacted: true,
      isolationScope: 'peer',
      author: 'system',
      compactedContent: 'peer summary',
      timestamp: 12345,
      invocationId: 'peer-invocation',
      branch: 'main',
    } as unknown as CompactedEvent;
    const currentSummary = {
      isCompacted: true,
      isolationScope: 'current',
      author: 'system',
      compactedContent: 'current summary',
      timestamp: 12346,
      invocationId: 'current-invocation',
      branch: 'main',
    } as unknown as CompactedEvent;

    const contents = getContents(
      [peerSummary, currentSummary],
      'my_agent',
      undefined,
      'current',
    );

    expect(contents).toHaveLength(1);
    expect(contents[0].parts?.[0].text).toContain('current summary');
    expect(contents[0].parts?.[0].text).not.toContain('peer summary');
  });

  it('should skip rearranging when the second latest event contains the corresponding function calls', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const e1 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'tool1',
              id: 'id1',
              args: {},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'success'},
            },
          },
        ],
      },
    });

    const contents = getContents([e0, e1, e2], 'my_agent');
    expect(contents).toHaveLength(3);
    expect(contents[0].parts?.[0].text).toBe('hello');
    expect(contents[1].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[2].parts?.[0].functionResponse?.id).toBe('id1');
  });

  it('should handle string arguments in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'transfer_to_agent',
              args: 'plain_string_args' as unknown as Record<string, unknown>,
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    const textPart = contents[0].parts?.find((p) =>
      p.text?.includes('transfer_to_agent'),
    );
    expect(textPart).toBeDefined();
    expect(textPart?.text).toContain('plain_string_args');
  });

  it('should handle plain text parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            text: 'hello from other agent',
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toHaveLength(1);
    expect(contents[0].parts).toHaveLength(2);
    expect(contents[0].parts?.[1].text).toBe(
      '[other_agent] said: hello from other agent',
    );
  });

  it('should replace function responses with the same id and append non-function-response parts during merge', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {functionCall: {name: 'tool1', id: 'id1', args: {}}},
          {functionCall: {name: 'tool2', id: 'id2', args: {}}},
        ],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'initial'},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'updated'},
            },
          },
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'success2'},
            },
          },
          {text: 'some extra message'},
        ],
      },
    });

    const contents = getContents([e0, e1, e2], 'my_agent');
    expect(contents).toHaveLength(2);
    const mergedResponseParts = contents[1].parts;
    expect(mergedResponseParts).toHaveLength(3);
    expect(mergedResponseParts?.[0].functionResponse?.response).toEqual({
      result: 'updated',
    });
    expect(mergedResponseParts?.[1].functionResponse?.response).toEqual({
      result: 'success2',
    });
    expect(mergedResponseParts?.[2].text).toBe('some extra message');
  });

  it('should merge multiple function responses in history when size > 1', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {functionCall: {name: 'tool1', id: 'id1', args: {}}},
          {functionCall: {name: 'tool2', id: 'id2', args: {}}},
        ],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              id: 'id1',
              response: {result: 'res1'},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool2',
              id: 'id2',
              response: {result: 'res2'},
            },
          },
        ],
      },
    });
    const e3 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });

    const contents = getContents([e0, e1, e2, e3], 'my_agent');
    expect(contents).toHaveLength(3);
    expect(contents[0].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[1].parts).toHaveLength(2);
    expect(contents[1].parts?.[0].functionResponse?.id).toBe('id1');
    expect(contents[1].parts?.[1].functionResponse?.id).toBe('id2');
    expect(contents[2].parts?.[0].text).toBe('hello');
  });

  describe('one message answering calls from different turns', () => {
    function callEvent(id: string, name: string) {
      return createEvent({
        author: 'my_agent',
        content: {role: 'model', parts: [{functionCall: {id, name, args: {}}}]},
        longRunningToolIds: [id],
      });
    }

    function userEvent(parts: Part[]) {
      return createEvent({author: 'user', content: {role: 'user', parts}});
    }

    function response(id: string, name: string, result: string): Part {
      return {functionResponse: {id, name, response: {result}}};
    }

    function summarize(contents: Content[]): string[][] {
      return contents.map((content) =>
        (content.parts ?? []).map((part) =>
          part.functionCall
            ? `call:${part.functionCall.id}`
            : part.functionResponse
              ? `response:${part.functionResponse.id}`
              : (part.text ?? ''),
        ),
      );
    }

    const sharedResponse = userEvent([
      response('call_a', 'tool_a', 'A done'),
      response('call_b', 'tool_b', 'B done'),
      {text: 'note'},
    ]);
    const history = [
      userEvent([{text: 'A'}]),
      callEvent('call_a', 'tool_a'),
      userEvent([{text: 'B'}]),
      callEvent('call_b', 'tool_b'),
      sharedResponse,
    ];

    it('follows each call with only its own result when the message is the latest event', () => {
      expect(
        summarize(getContents(history, 'my_agent', undefined, undefined, true)),
      ).toEqual([
        ['A'],
        ['call:call_a'],
        ['response:call_a'],
        ['B'],
        ['call:call_b'],
        ['response:call_b', 'note'],
      ]);
    });

    it('follows each call with only its own result once later events exist', () => {
      const events = [
        ...history,
        createEvent({
          author: 'my_agent',
          content: {role: 'model', parts: [{text: 'both done'}]},
        }),
        userEvent([{text: 'thanks'}]),
      ];

      expect(
        summarize(getContents(events, 'my_agent', undefined, undefined, true)),
      ).toEqual([
        ['A'],
        ['call:call_a'],
        ['response:call_a'],
        ['B'],
        ['call:call_b'],
        ['response:call_b', 'note'],
        ['both done'],
        ['thanks'],
      ]);
    });

    it('drops a result that a later event supersedes', () => {
      const events = [
        ...history,
        userEvent([response('call_b', 'tool_b', 'B updated')]),
        userEvent([{text: 'thanks'}]),
      ];

      const contents = getContents(
        events,
        'my_agent',
        undefined,
        undefined,
        true,
      );

      expect(summarize(contents)).toEqual([
        ['A'],
        ['call:call_a'],
        ['response:call_a', 'note'],
        ['B'],
        ['call:call_b'],
        ['response:call_b'],
        ['thanks'],
      ]);
      expect(contents[5].parts?.[0].functionResponse?.response).toEqual({
        result: 'B updated',
      });
    });
  });

  it('should skip mapping function response event when response id is missing', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'tool1', id: 'id1', args: {}}}],
      },
    });
    const e1 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: 'tool1',
              response: {result: 'res1'},
            },
          },
        ],
      },
    });
    const e2 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });

    const contents = getContents([e0, e1, e2], 'my_agent');
    expect(contents).toHaveLength(2);
    expect(contents[0].parts?.[0].functionCall?.id).toBe('id1');
    expect(contents[1].parts?.[0].text).toBe('hello');
  });

  it('should handle empty agentName in getContents', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{text: 'hello'}],
      },
    });
    const contents = getContents([event], '');
    expect(contents).toHaveLength(1);
    expect(contents[0].parts?.[0].text).toBe('hello');
  });

  describe('getCurrentTurnContents', () => {
    it('should return empty list when no events are provided', () => {
      const contents = getCurrentTurnContents([], 'my_agent');
      expect(contents).toEqual([]);
    });

    it('should slice events from the last user or foreign agent event', () => {
      const e0 = createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'hello'}]},
      });
      const e1 = createEvent({
        author: 'my_agent',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });
      const e2 = createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'how are you?'}]},
      });
      const e3 = createEvent({
        author: 'my_agent',
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool1', id: 'id1', args: {}}}],
        },
      });

      const contents = getCurrentTurnContents([e0, e1, e2, e3], 'my_agent');
      expect(contents).toHaveLength(2);
      expect(contents[0].parts?.[0].text).toBe('how are you?');
      expect(contents[1].parts?.[0].functionCall?.id).toBe('id1');
    });

    it('should return empty list if no user or foreign agent starts a turn', () => {
      const e0 = createEvent({
        author: 'my_agent',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });
      const contents = getCurrentTurnContents([e0], 'my_agent');
      expect(contents).toEqual([]);
    });

    it('should handle empty agentName in getCurrentTurnContents', () => {
      const e0 = createEvent({
        author: 'other_agent',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });
      const contents = getCurrentTurnContents([e0], '');
      expect(contents).toEqual([]);
    });

    it('should skip trailing thought-only foreign events when finding turn start', () => {
      const e0 = createEvent({
        author: 'other_agent',
        content: {
          role: 'model',
          parts: [{text: 'answer from other agent'}],
        },
      });
      const e1 = createEvent({
        author: 'other_agent',
        content: {
          role: 'model',
          parts: [
            {
              text: 'trailing thought',
              thought: true,
              thoughtSignature: 'sig-1',
            },
            {
              text: '',
              thoughtSignature: 'sig-2',
            },
          ],
        },
      });

      const contents = getCurrentTurnContents([e0, e1], 'current_agent');
      expect(contents).toEqual([
        {
          role: 'user',
          parts: [
            {text: 'For context:'},
            {text: '[other_agent] said: answer from other agent'},
          ],
        },
      ]);
    });
    it.each<{name: string; parts: Part[]}>([
      {name: 'signature-only', parts: [{thoughtSignature: 'sig123'}]},
      {name: 'empty', parts: [{}]},
    ])(
      'should skip trailing $name foreign events when finding turn start',
      ({parts}) => {
        const e0 = createEvent({
          author: 'other_agent',
          content: {
            role: 'model',
            parts: [{text: 'answer from other agent'}],
          },
        });
        const e1 = createEvent({
          author: 'other_agent',
          content: {role: 'model', parts},
        });

        const contents = getCurrentTurnContents([e0, e1], 'current_agent');
        expect(contents).toEqual([
          {
            role: 'user',
            parts: [
              {text: 'For context:'},
              {text: '[other_agent] said: answer from other agent'},
            ],
          },
        ]);
      },
    );

    it('should skip trailing contentless stateDelta user events without truncating the turn', () => {
      const e0 = createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'start task'}]},
      });
      const e1 = createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [{functionCall: {id: 'fc-1', name: 'toolOne', args: {}}}],
        },
      });
      const e2 = createEvent({
        author: 'user',
        actions: createEventActions({stateDelta: {checkpoint: 1}}),
      });

      const contents = getCurrentTurnContents([e0, e1, e2], 'myAgent');
      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'start task'}]},
        {
          role: 'model',
          parts: [{functionCall: {id: 'fc-1', name: 'toolOne', args: {}}}],
        },
      ]);
    });
  });

  it('should handle media parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'base64data',
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toHaveLength(1);
    expect(contents[0].parts).toHaveLength(2); // 'For context:' part and the inlineData part
    expect(contents[0].parts?.[1]).toEqual({
      inlineData: {
        mimeType: 'image/png',
        data: 'base64data',
      },
    });
  });

  it('should not mutate original event media parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'base64data',
            },
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');

    // Mutate the returned content
    if (contents[0].parts?.[1]?.inlineData) {
      contents[0].parts[1].inlineData.data = 'mutated';
    }

    // Check if original event was mutated
    expect(event.content?.parts?.[0]?.inlineData?.data).toBe('base64data');
  });

  it('should exclude thought parts and thoughtSignature in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            text: 'private reasoning',
            thought: true,
            thoughtSignature: 'c2lnLWZyb20tYWdlbnQtYQ==',
          },
          {
            text: 'answer from other agent',
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[other_agent] said: answer from other agent'},
        ],
      },
    ]);
  });

  it('should drop foreign event completely when all parts are thought parts', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'first user turn'}]},
      }),
      createEvent({
        author: 'other_agent',
        content: {
          role: 'model',
          parts: [
            {
              text: 'deliberating about the request',
              thought: true,
              thoughtSignature: 'c2lnLXRoaW5raW5n',
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'second user turn'}]},
      }),
    ];

    const contents = getContents(events, 'current_agent');
    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'first user turn'}]},
      {role: 'user', parts: [{text: 'second user turn'}]},
    ]);
  });

  it('should summarize thought-marked functionCall and functionResponse parts in convertForeignEvent without leaking thought metadata', () => {
    const events = [
      createEvent({
        author: 'other_agent',
        content: {
          role: 'model',
          parts: [
            {
              thought: true,
              thoughtSignature: 'c2lnLXRvb2wtY2FsbA==',
              functionCall: {
                name: 'lookup_weather',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'other_agent',
        content: {
          role: 'user',
          parts: [
            {
              thought: true,
              functionResponse: {
                name: 'lookup_weather',
                response: {temp: '20C'},
              },
            },
          ],
        },
      }),
    ];

    const contents = getContents(events, 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {
            text: '[other_agent] called tool `lookup_weather` with parameters: {"city":"Paris"}',
          },
        ],
      },
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {
            text: '[other_agent] tool `lookup_weather` returned result: {"temp":"20C"}',
          },
        ],
      },
    ]);
  });

  it('should skip trailing empty-text thoughtSignature parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{text: 'answer'}, {text: '', thoughtSignature: 'sig-a'}],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [{text: 'For context:'}, {text: '[other_agent] said: answer'}],
      },
    ]);
  });

  it('should strip thoughtSignature from non-thought media parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'base64data',
            },
            thoughtSignature: 'sig-b',
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {
            inlineData: {
              mimeType: 'image/png',
              data: 'base64data',
            },
          },
        ],
      },
    ]);
  });

  it.each<{name: string; parts: Part[]}>([
    {name: 'signature-only', parts: [{thoughtSignature: 'sig123'}]},
    {
      name: 'thought-false signature',
      parts: [{thought: false, thoughtSignature: 'sig'}],
    },
    {name: 'empty', parts: [{}]},
  ])(
    'should drop foreign event completely when all parts are $name parts',
    ({parts}) => {
      const events = [
        createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'first user turn'}]},
        }),
        createEvent({
          author: 'other_agent',
          content: {role: 'model', parts},
        }),
        createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'second user turn'}]},
        }),
      ];

      const contents = getContents(events, 'current_agent');
      expect(contents).toEqual([
        {role: 'user', parts: [{text: 'first user turn'}]},
        {role: 'user', parts: [{text: 'second user turn'}]},
      ]);
    },
  );

  it('should not emit empty parts for signature-only parts mixed with visible parts in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [{text: 'hello'}, {thoughtSignature: 'sig-trailing'}],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [{text: 'For context:'}, {text: '[other_agent] said: hello'}],
      },
    ]);
  });

  it('should not leak thought text from a thought-marked functionCall part in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            thought: true,
            text: 'secret reasoning',
            functionCall: {name: 'calc', args: {value: 42}},
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {
            text: '[other_agent] called tool `calc` with parameters: {"value":42}',
          },
        ],
      },
    ]);
  });

  it('should not leak thought text from a thought-marked functionResponse part in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            thought: true,
            text: 'secret evaluation',
            functionResponse: {name: 'calc', response: {output: 42}},
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {
            text: '[other_agent] tool `calc` returned result: {"output":42}',
          },
        ],
      },
    ]);
  });

  it('should keep both non-thought text and functionCall from one part in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            text: 'Calling calculator',
            functionCall: {name: 'calc', args: {x: 1}},
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[other_agent] said: Calling calculator'},
          {
            text: '[other_agent] called tool `calc` with parameters: {"x":1}',
          },
        ],
      },
    ]);
  });

  it('should keep both non-thought text and functionResponse from one part in convertForeignEvent', () => {
    const event = createEvent({
      author: 'other_agent',
      content: {
        role: 'model',
        parts: [
          {
            text: 'Calculation complete',
            functionResponse: {name: 'calc', response: {result: 10}},
          },
        ],
      },
    });

    const contents = getContents([event], 'current_agent');
    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[other_agent] said: Calculation complete'},
          {
            text: '[other_agent] tool `calc` returned result: {"result":10}',
          },
        ],
      },
    ]);
  });

  describe('mergeFunctionResponseEvents', () => {
    it('should throw an error when merging empty list of events', () => {
      expect(() => mergeFunctionResponseEvents([])).toThrowError(
        'Cannot merge an empty list of events.',
      );
    });

    it('should throw an error when first event has no parts', () => {
      const e0 = createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [],
        },
      });
      expect(() => mergeFunctionResponseEvents([e0])).toThrowError(
        'There should be at least one function_response part.',
      );
    });

    it('should throw an error when first event has no content', () => {
      const e0 = createEvent({
        author: 'user',
      });
      expect(() => mergeFunctionResponseEvents([e0])).toThrowError(
        'There should be at least one function_response part.',
      );
    });

    it('should throw an error when subsequent event has no content or parts', () => {
      const e0 = createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'tool1',
                id: 'id1',
                response: {result: 'success'},
              },
            },
          ],
        },
      });
      const e1 = createEvent({
        author: 'user',
      });
      expect(() => mergeFunctionResponseEvents([e0, e1])).toThrowError(
        'There should be at least one function_response part.',
      );
    });

    it('should not mutate subsequent events when merging', () => {
      const e0 = createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'tool1',
                id: 'id1',
                response: {result: 'initial'},
              },
            },
          ],
        },
      });
      const e1 = createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'tool2',
                id: 'id2',
                response: {result: 'success2'},
              },
            },
          ],
        },
      });

      const merged = mergeFunctionResponseEvents([e0, e1]);

      // Mutate the merged event parts
      if (merged.content?.parts?.[0]?.functionResponse) {
        merged.content.parts[0].functionResponse.response = {
          result: 'mutated0',
        };
      }
      if (merged.content?.parts?.[1]?.functionResponse) {
        merged.content.parts[1].functionResponse.response = {
          result: 'mutated1',
        };
      }

      // Check if e0 was mutated
      expect(e0.content?.parts?.[0]?.functionResponse?.response).toEqual({
        result: 'initial',
      });

      // Check if e1 was mutated
      expect(e1.content?.parts?.[0]?.functionResponse?.response).toEqual({
        result: 'success2',
      });
    });

    it.each(['__proto__', 'constructor', 'toString'])(
      'appends a function response part whose id is %s without prototype collision',
      (prototypeKey) => {
        const e0 = createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'tool1',
                  id: 'initial-call',
                  response: {result: 'initial'},
                },
              },
            ],
          },
        });
        const e1 = createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'tool2',
                  id: prototypeKey,
                  response: {result: 'appended'},
                },
              },
            ],
          },
        });

        const merged = mergeFunctionResponseEvents([e0, e1]);

        expect(merged.content?.parts).toHaveLength(2);
        expect(merged.content?.parts?.[0]?.functionResponse?.id).toBe(
          'initial-call',
        );
        expect(merged.content?.parts?.[1]?.functionResponse).toEqual({
          name: 'tool2',
          id: prototypeKey,
          response: {result: 'appended'},
        });
      },
    );

    it.each(['__proto__', 'constructor', 'toString'])(
      'replaces an existing function response part whose id is %s',
      (prototypeKey) => {
        const e0 = createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'tool1',
                  id: prototypeKey,
                  response: {status: 'pending'},
                },
              },
            ],
          },
        });
        const e1 = createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: 'tool1',
                  id: prototypeKey,
                  response: {status: 'done'},
                },
              },
            ],
          },
        });

        const merged = mergeFunctionResponseEvents([e0, e1]);

        expect(merged.content?.parts).toHaveLength(1);
        expect(merged.content?.parts?.[0]?.functionResponse).toEqual({
          name: 'tool1',
          id: prototypeKey,
          response: {status: 'done'},
        });
      },
    );

    it.each(['__proto__', 'constructor', 'toString'])(
      'replaces resumed functionResponse parts when id is %s without polluting Object.prototype',
      (functionCallId) => {
        const preAuthResponse = createEvent({
          author: 'myAgent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: functionCallId,
                  name: 'authTool',
                  response: {status: 'auth_required'},
                },
              },
            ],
          },
        });
        const resumedResponse = createEvent({
          author: 'myAgent',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: functionCallId,
                  name: 'authTool',
                  response: {status: 'ok', result: 'resumed-value'},
                },
              },
            ],
          },
        });

        const merged = mergeFunctionResponseEvents([
          preAuthResponse,
          resumedResponse,
        ]);

        expect(merged.content?.parts).toHaveLength(1);
        expect(merged.content?.parts?.[0]?.functionResponse).toEqual({
          id: functionCallId,
          name: 'authTool',
          response: {status: 'ok', result: 'resumed-value'},
        });
        expect(
          Object.getOwnPropertyDescriptor(Object.prototype, '0'),
        ).toBeUndefined();
      },
    );
  });

  it('should skip tool confirmation events in getContents', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'adk_request_confirmation',
              args: {},
            },
          },
        ],
      },
    });
    const contents = getContents([e0], 'my_agent');
    expect(contents).toEqual([]);
  });

  it('skips tool confirmation functionResponse events in getContents', () => {
    const confirmationResponse = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'confirm-1',
              name: 'adk_request_confirmation',
              response: {confirmed: true},
            },
          },
        ],
      },
    });
    expect(getContents([confirmationResponse], 'myAgent')).toEqual([]);
  });

  it('should skip auth events in getContents', () => {
    const e0 = createEvent({
      author: 'my_agent',
      content: {
        role: 'model',
        parts: [
          {
            functionCall: {
              name: 'adk_request_credential',
              args: {},
            },
          },
        ],
      },
    });
    const contents = getContents([e0], 'my_agent');
    expect(contents).toEqual([]);
  });

  it('skips auth functionResponse events in getContents', () => {
    const authResponse = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'auth-1',
              name: 'adk_request_credential',
              response: {authConfig: {}},
            },
          },
        ],
      },
    });
    expect(getContents([authResponse], 'myAgent')).toEqual([]);
  });

  it('should skip events with missing parts in getContents', () => {
    const userEvent = createEvent({
      author: 'myAgent',
      content: {
        role: 'user',
      },
    });
    const modelEvent = createEvent({
      author: 'myAgent',
      content: {
        role: 'model',
      },
    });
    const contents = getContents([userEvent, modelEvent], 'myAgent');
    expect(contents).toEqual([]);
  });

  it('should skip events with empty parts array in getContents', () => {
    const ownEvent = createEvent({
      author: 'myAgent',
      content: {
        role: 'model',
        parts: [],
      },
    });
    const foreignEvent = createEvent({
      author: 'otherAgent',
      content: {
        role: 'model',
        parts: [],
      },
    });
    const contents = getContents([ownEvent, foreignEvent], 'myAgent');
    expect(contents).toEqual([]);
  });

  it('skips state-only, empty-part, and own-agent thought-only events while keeping visible payloads', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
      createEvent({
        author: 'myAgent',
        actions: {
          stateDelta: {key: 'val'},
          artifactDelta: {},
          requestedAuthConfigs: {},
          requestedToolConfirmations: {},
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {role: 'model', parts: [{text: ''}, {text: ''}]},
      }),
      createEvent({
        author: 'myAgent',
        content: {role: 'model', parts: [{}]},
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [{text: 'internal thinking', thought: true}],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [{inlineData: {data: 'dGVzdA==', mimeType: 'image/png'}}],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              fileData: {
                fileUri: 'gs://test-bucket/test-file.png',
                mimeType: 'image/png',
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [{text: ''}, {text: 'Mixed content'}],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {
              executableCode: {
                code: "console.log('hello')",
                language: Language.PYTHON,
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {text: ''},
            {
              codeExecutionResult: {
                outcome: Outcome.OUTCOME_OK,
                output: '42',
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {text: 'thinking first', thought: true},
            {text: 'Final answer'},
          ],
        },
      }),
    ];

    const contents = getContents(events, 'myAgent');

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'Hello'}]},
      {
        role: 'user',
        parts: [{inlineData: {data: 'dGVzdA==', mimeType: 'image/png'}}],
      },
      {
        role: 'user',
        parts: [
          {
            fileData: {
              fileUri: 'gs://test-bucket/test-file.png',
              mimeType: 'image/png',
            },
          },
        ],
      },
      {role: 'user', parts: [{text: ''}, {text: 'Mixed content'}]},
      {
        role: 'model',
        parts: [
          {
            executableCode: {
              code: "console.log('hello')",
              language: Language.PYTHON,
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {text: ''},
          {
            codeExecutionResult: {
              outcome: Outcome.OUTCOME_OK,
              output: '42',
            },
          },
        ],
      },
      {
        role: 'model',
        parts: [
          {text: 'thinking first', thought: true},
          {text: 'Final answer'},
        ],
      },
    ]);
  });

  it.each<{name: string; part: Part}>([
    {
      name: 'signature-only marked thought with empty text',
      part: {text: '', thought: true, thoughtSignature: 'sig-1'},
    },
    {
      name: 'signature-only marked thought',
      part: {thought: true, thoughtSignature: 'sig-1'},
    },
    {
      name: 'unmarked signature-only',
      part: {thoughtSignature: 'sig-1'},
    },
    {
      name: 'thought text with signature',
      part: {text: 'reasoning', thought: true, thoughtSignature: 'sig-1'},
    },
    {
      name: 'answer text with signature',
      part: {text: 'the answer', thoughtSignature: 'sig-1'},
    },
  ])('retains own-agent part with $name', ({part}) => {
    const contents = getContents(
      [
        createEvent({
          author: 'user',
          content: {role: 'user', parts: [{text: 'What happened?'}]},
        }),
        createEvent({
          author: 'myAgent',
          content: {role: 'model', parts: [part]},
        }),
      ],
      'myAgent',
    );

    expect(contents).toHaveLength(2);
    expect(contents[1].parts?.[0].thoughtSignature).toBe('sig-1');
  });

  it('retains own-agent function calls, function responses, and server-side tool parts marked as thought', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Run tools'}]},
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {text: 'Thinking', thought: true},
            {
              thought: true,
              functionCall: {
                id: 'fc-thought-1',
                name: 'calcTool',
                args: {x: 1},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'user',
          parts: [
            {
              thought: true,
              functionResponse: {
                id: 'fc-thought-1',
                name: 'calcTool',
                response: {result: 2},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {
              thought: true,
              toolCall: {
                id: 'tc-1',
                args: {url: 'https://example.com'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'myAgent',
        content: {
          role: 'model',
          parts: [
            {
              toolResponse: {
                id: 'tc-1',
                response: {content: 'page text'},
              },
            },
          ],
        },
      }),
    ];

    const contents = getContents(events, 'myAgent');

    expect(contents).toHaveLength(5);
    expect(contents[1].parts?.[1].functionCall?.id).toBe('fc-thought-1');
    expect(contents[2].parts?.[0].functionResponse?.id).toBe('fc-thought-1');
    expect(contents[3].parts?.[0].toolCall?.id).toBe('tc-1');
    expect(contents[4].parts?.[0].toolResponse?.id).toBe('tc-1');
  });

  it('skips parts whose optional payload fields are explicitly null in deserialized JSON', () => {
    const nullPayloadPart: Part = JSON.parse(
      '{"text":"","inlineData":null,"fileData":null}',
    );
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Hello'}]},
      }),
      createEvent({
        author: 'myAgent',
        content: {role: 'model', parts: [nullPayloadPart]},
      }),
      createEvent({
        author: 'otherAgent',
        content: {role: 'model', parts: [nullPayloadPart]},
      }),
    ];

    expect(getContents(events, 'myAgent')).toEqual([
      {role: 'user', parts: [{text: 'Hello'}]},
    ]);
  });

  it('allows all branched and unbranched events when currentBranch is omitted and hides child branches from parent', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'root question'}]},
      }),
      createEvent({
        author: 'parentAgent',
        branch: 'parentAgent',
        content: {role: 'model', parts: [{text: 'parent reply'}]},
      }),
      createEvent({
        author: 'childAgent',
        branch: 'parentAgent.childAgent',
        content: {role: 'model', parts: [{text: 'child reply'}]},
      }),
    ];

    const unbranchedContents = getContents(events, 'parentAgent');
    expect(unbranchedContents).toHaveLength(3);

    const parentContents = getContents(events, 'parentAgent', 'parentAgent');
    expect(parentContents).toEqual([
      {role: 'user', parts: [{text: 'root question'}]},
      {role: 'model', parts: [{text: 'parent reply'}]},
    ]);
  });

  it('includes own-agent turns verbatim alongside multiple other agents formatted as user context', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Hello everyone'}]},
      }),
      createEvent({
        author: 'agentOne',
        content: {role: 'model', parts: [{text: 'Hi from agentOne'}]},
      }),
      createEvent({
        author: 'currentAgent',
        content: {role: 'model', parts: [{text: 'My own reply'}]},
      }),
      createEvent({
        author: 'agentTwo',
        content: {role: 'model', parts: [{text: 'Hi from agentTwo'}]},
      }),
    ];

    const contents = getContents(events, 'currentAgent');

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'Hello everyone'}]},
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[agentOne] said: Hi from agentOne'},
        ],
      },
      {role: 'model', parts: [{text: 'My own reply'}]},
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[agentTwo] said: Hi from agentTwo'},
        ],
      },
    ]);
  });

  it('starts current turn from the latest foreign-agent event when includeContents is none', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'First user message'}]},
      }),
      createEvent({
        author: 'otherAgent',
        content: {role: 'model', parts: [{text: 'Other agent reply'}]},
      }),
      createEvent({
        author: 'currentAgent',
        content: {role: 'model', parts: [{text: 'Current agent first'}]},
      }),
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Current turn request'}]},
      }),
      createEvent({
        author: 'anotherAgent',
        content: {role: 'model', parts: [{text: 'Another agent responds'}]},
      }),
      createEvent({
        author: 'currentAgent',
        content: {role: 'model', parts: [{text: 'Current agent in turn'}]},
      }),
    ];

    const contents = getCurrentTurnContents(events, 'currentAgent');

    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[anotherAgent] said: Another agent responds'},
        ],
      },
      {role: 'model', parts: [{text: 'Current agent in turn'}]},
    ]);
  });

  it('should skip events with no role in getContents', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        parts: [{text: 'hello'}],
      } as unknown as Content,
    });
    const contents = getContents([e0], 'my_agent');
    expect(contents).toEqual([]);
  });

  it('should skip events with empty first part text in getContents', () => {
    const e0 = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [{text: ''}],
      },
    });
    const contents = getContents([e0], 'my_agent');
    expect(contents).toEqual([]);
  });

  it('should skip events from non-matching branch in getContents', () => {
    const e0 = createEvent({
      author: 'user',
      branch: 'main.agentB',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const contents = getContents([e0], 'my_agent', 'main.agentA');
    expect(contents).toEqual([]);
  });

  it('should not skip events from matching branch in getContents', () => {
    const e0 = createEvent({
      author: 'user',
      branch: 'main.agentA',
      content: {
        role: 'user',
        parts: [{text: 'hello'}],
      },
    });
    const contents = getContents([e0], 'my_agent', 'main.agentA.subAgent');
    expect(contents).toHaveLength(1);
    expect(contents[0].parts?.[0].text).toBe('hello');
  });

  it('should reject substring false positives in getContents (e.g. agent_1.agent vs agent_1.agent_2)', () => {
    const e0 = createEvent({
      author: 'user',
      branch: 'agent_1.agent',
      content: {
        role: 'user',
        parts: [{text: 'event from agent_1.agent'}],
      },
    });
    const e1 = createEvent({
      author: 'user',
      branch: 'agent_1.agent_2',
      content: {
        role: 'user',
        parts: [{text: 'event from agent_1.agent_2'}],
      },
    });

    const contentsForAgent2 = getContents(
      [e0, e1],
      'my_agent',
      'agent_1.agent_2',
    );
    expect(contentsForAgent2).toHaveLength(1);
    expect(contentsForAgent2[0].parts?.[0].text).toBe(
      'event from agent_1.agent_2',
    );

    const contentsForAgent = getContents([e0, e1], 'my_agent', 'agent_1.agent');
    expect(contentsForAgent).toHaveLength(1);
    expect(contentsForAgent[0].parts?.[0].text).toBe(
      'event from agent_1.agent',
    );
  });

  it('should handle complex multi-agent tree execution branch hierarchy seamlessly in getContents', () => {
    const eRoot = createEvent({
      author: 'user',
      branch: 'coordinator',
      content: {role: 'user', parts: [{text: 'start task'}]},
    });
    const eResearcher = createEvent({
      author: 'researcher',
      branch: 'coordinator.researcher',
      content: {role: 'model', parts: [{text: 'research data'}]},
    });
    const eScraper = createEvent({
      author: 'scraper',
      branch: 'coordinator.researcher.scraper',
      content: {role: 'model', parts: [{text: 'scraped output'}]},
    });
    const eWriter = createEvent({
      author: 'writer',
      branch: 'coordinator.writer',
      content: {role: 'model', parts: [{text: 'written draft'}]},
    });

    const scraperContents = getContents(
      [eRoot, eResearcher, eScraper, eWriter],
      'scraper',
      'coordinator.researcher.scraper',
    );

    expect(scraperContents).toHaveLength(3);
    expect(scraperContents[0].parts?.[0].text).toBe('start task');
    expect(scraperContents[1].parts?.[0].text).toBe('For context:');
    expect(scraperContents[1].parts?.[1].text).toContain('research data');
    expect(scraperContents[2].parts?.[0].text).toBe('scraped output');
  });

  it('returns empty contents without throwing for a single orphaned functionResponse event', () => {
    const orphanedResponseEvent = createEvent({
      author: 'user',
      content: {
        role: 'user',
        parts: [
          {
            functionResponse: {
              id: 'orphan-fc-1',
              name: 'lookupTool',
              response: {result: 'ok'},
            },
          },
        ],
      },
    });

    expect(getContents([orphanedResponseEvent], 'myAgent')).toEqual([]);
  });
});

describe('removeClientFunctionCallId', () => {
  it('should remove client generated ID from functionCall', () => {
    const content: Content = {
      role: 'model',
      parts: [{functionCall: {name: 'testTool', args: {}, id: 'adk-test-id'}}],
    };
    removeClientFunctionCallId(content);
    expect(content.parts![0].functionCall!.id).toBeUndefined();
  });

  it('should remove client generated ID from functionResponse', () => {
    const content: Content = {
      role: 'user',
      parts: [
        {functionResponse: {name: 'testTool', response: {}, id: 'adk-test-id'}},
      ],
    };
    removeClientFunctionCallId(content);
    expect(content.parts![0].functionResponse!.id).toBeUndefined();
  });

  it('should not remove non-client generated ID', () => {
    const content: Content = {
      role: 'model',
      parts: [{functionCall: {name: 'testTool', args: {}, id: 'server-id'}}],
    };
    removeClientFunctionCallId(content);
    expect(content.parts![0].functionCall!.id).toBe('server-id');
  });

  it('should safely handle null, undefined, or empty content objects without throwing', () => {
    expect(() =>
      removeClientFunctionCallId(undefined as unknown as Content),
    ).not.toThrow();
    expect(() =>
      removeClientFunctionCallId(null as unknown as Content),
    ).not.toThrow();
    const emptyContent: Content = {};
    expect(() => removeClientFunctionCallId(emptyContent)).not.toThrow();
    const noParts: Content = {role: 'user', parts: []};
    expect(() => removeClientFunctionCallId(noParts)).not.toThrow();
  });
});

describe('preserveFunctionCallIds', () => {
  it('should strip adk-* client function call and response IDs by default in getContents', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Weather in Paris?'}]},
      }),
      createEvent({
        author: 'my_agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: 'adk-12345',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: 'adk-12345',
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      }),
    ];

    const contents = getContents(events, 'my_agent');
    expect(contents).toHaveLength(3);
    expect(contents[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(contents[2]?.parts?.[0]?.functionResponse?.id).toBeUndefined();
  });

  it('should preserve adk-* client function call and response IDs when preserveFunctionCallIds is true in getContents', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Weather in Paris?'}]},
      }),
      createEvent({
        author: 'my_agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: 'adk-12345',
                args: {city: 'Paris'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: 'adk-12345',
                response: {result: 'Sunny'},
              },
            },
          ],
        },
      }),
    ];

    const contents = getContents(
      events,
      'my_agent',
      undefined,
      undefined,
      true,
    );
    expect(contents).toHaveLength(3);
    expect(contents[1]?.parts?.[0]?.functionCall?.id).toBe('adk-12345');
    expect(contents[2]?.parts?.[0]?.functionResponse?.id).toBe('adk-12345');
  });

  it('should forward preserveFunctionCallIds from getCurrentTurnContents to getContents', () => {
    const events = [
      createEvent({
        author: 'user',
        content: {role: 'user', parts: [{text: 'Check weather'}]},
      }),
      createEvent({
        author: 'my_agent',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                name: 'get_weather',
                id: 'adk-67890',
                args: {city: 'London'},
              },
            },
          ],
        },
      }),
      createEvent({
        author: 'my_agent',
        content: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                name: 'get_weather',
                id: 'adk-67890',
                response: {result: 'Cloudy'},
              },
            },
          ],
        },
      }),
    ];

    const preserved = getCurrentTurnContents(
      events,
      'my_agent',
      undefined,
      undefined,
      true,
    );
    expect(preserved).toHaveLength(3);
    expect(preserved[1]?.parts?.[0]?.functionCall?.id).toBe('adk-67890');
    expect(preserved[2]?.parts?.[0]?.functionResponse?.id).toBe('adk-67890');

    const stripped = getCurrentTurnContents(
      events,
      'my_agent',
      undefined,
      undefined,
      false,
    );
    expect(stripped).toHaveLength(3);
    expect(stripped[1]?.parts?.[0]?.functionCall?.id).toBeUndefined();
    expect(stripped[2]?.parts?.[0]?.functionResponse?.id).toBeUndefined();
  });
});

const LIVE_AGENT_NAME = 'liveAgent';
const SAVED_USER_AUDIO_PART: Part = {
  fileData: {
    fileUri:
      'artifact://live-app/user-1/session-1/_adk_live/adk_live_audio_storage_input_audio_1700000000000.pcm#0',
    mimeType: 'audio/pcm;rate=16000',
  },
};
const SAVED_MODEL_AUDIO_PART: Part = {
  fileData: {
    fileUri:
      'artifact://live-app/user-1/session-1/_adk_live/adk_live_audio_storage_output_audio_1700000000001.pcm#0',
    mimeType: 'audio/pcm;rate=24000',
  },
};

function userText(text: string) {
  return createEvent({
    author: 'user',
    content: {role: 'user', parts: [{text}]},
  });
}

function modelText(text: string, author = LIVE_AGENT_NAME) {
  return createEvent({author, content: {role: 'model', parts: [{text}]}});
}

function savedUserAudio() {
  return createEvent({
    author: 'user',
    content: {role: 'user', parts: [SAVED_USER_AUDIO_PART]},
  });
}

function savedModelAudio(author = LIVE_AGENT_NAME) {
  return createEvent({
    author,
    content: {role: 'model', parts: [SAVED_MODEL_AUDIO_PART]},
  });
}

function inputTranscription(text: string) {
  return createEvent({author: 'user', inputTranscription: {text}});
}

function outputTranscription(text: string, author = LIVE_AGENT_NAME) {
  return createEvent({author, outputTranscription: {text}});
}

describe('getContents with saved live audio', () => {
  it('omits the events that only reference audio that a live session saved', () => {
    const contents = getContents(
      [userText('hello'), savedUserAudio(), savedModelAudio(), modelText('hi')],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'hello'}]},
      {role: 'model', parts: [{text: 'hi'}]},
    ]);
  });

  it('omits the saved audio of another agent instead of presenting it as context', () => {
    const contents = getContents(
      [userText('hello'), savedModelAudio('greeterAgent')],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([{role: 'user', parts: [{text: 'hello'}]}]);
  });

  it('removes the reference and keeps the other parts of an event, and does not change the event', () => {
    const ownEvent = createEvent({
      author: LIVE_AGENT_NAME,
      content: {
        role: 'model',
        parts: [SAVED_MODEL_AUDIO_PART, {text: 'It is sunny.'}],
      },
    });
    const foreignEvent = createEvent({
      author: 'greeterAgent',
      content: {
        role: 'model',
        parts: [{text: 'Welcome.'}, SAVED_MODEL_AUDIO_PART],
      },
    });

    const contents = getContents([ownEvent, foreignEvent], LIVE_AGENT_NAME);

    expect(contents).toEqual([
      {role: 'model', parts: [{text: 'It is sunny.'}]},
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[greeterAgent] said: Welcome.'},
        ],
      },
    ]);
    expect(ownEvent.content?.parts).toHaveLength(2);
    expect(foreignEvent.content?.parts).toHaveLength(2);
  });

  it('keeps a file reference that is not a saved live artifact', () => {
    const userArtifactPart: Part = {
      fileData: {
        fileUri: 'artifact://live-app/user-1/session-1/report.pdf#0',
        mimeType: 'application/pdf',
      },
    };
    const cloudAudioPart: Part = {
      fileData: {fileUri: 'gs://bucket/voice.wav', mimeType: 'audio/wav'},
    };

    const contents = getContents(
      [
        createEvent({
          author: 'user',
          content: {role: 'user', parts: [userArtifactPart, cloudAudioPart]},
        }),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [userArtifactPart, cloudAudioPart]},
    ]);
  });
});

describe('getContents with transcription events', () => {
  it('turns an input transcription into user content and an output transcription into model content', () => {
    const contents = getContents(
      [
        inputTranscription('What is the weather?'),
        outputTranscription('It is sunny.'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
      {role: 'model', parts: [{text: 'It is sunny.'}]},
    ]);
  });

  it('joins consecutive transcription events of the same kind into one content', () => {
    const contents = getContents(
      [
        inputTranscription('What is'),
        inputTranscription(' the weather?'),
        outputTranscription('It is'),
        outputTranscription(' sunny.'),
        inputTranscription('Thanks.'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
      {role: 'model', parts: [{text: 'It is sunny.'}]},
      {role: 'user', parts: [{text: 'Thanks.'}]},
    ]);
  });

  it('does not join transcription events that an event with content separates', () => {
    const contents = getContents(
      [
        inputTranscription('First.'),
        modelText('Noted.'),
        inputTranscription('Second.'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'First.'}]},
      {role: 'model', parts: [{text: 'Noted.'}]},
      {role: 'user', parts: [{text: 'Second.'}]},
    ]);
  });

  it('joins transcription events across an event that is not sent to the model', () => {
    const contents = getContents(
      [
        inputTranscription('What is'),
        savedUserAudio(),
        createEvent({author: LIVE_AGENT_NAME, turnComplete: true}),
        inputTranscription(' the weather?'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
    ]);
  });

  it('presents the output transcription of another agent as context', () => {
    const contents = getContents(
      [
        inputTranscription('Hello.'),
        outputTranscription('Welcome.', 'greeterAgent'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'Hello.'}]},
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[greeterAgent] said: Welcome.'},
        ],
      },
    ]);
  });

  it('does not join the output transcriptions of two agents', () => {
    const contents = getContents(
      [
        outputTranscription('Welcome.', 'greeterAgent'),
        outputTranscription('How can', LIVE_AGENT_NAME),
        outputTranscription(' I help?', LIVE_AGENT_NAME),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[greeterAgent] said: Welcome.'},
        ],
      },
      {role: 'model', parts: [{text: 'How can I help?'}]},
    ]);
  });

  it.each([
    {name: 'an input transcription', event: inputTranscription('')},
    {name: 'an output transcription', event: outputTranscription('')},
    {
      name: 'a transcription that only reports that it finished',
      event: createEvent({
        author: 'user',
        inputTranscription: {finished: true},
      }),
    },
  ])('omits $name without text', ({event}) => {
    expect(getContents([userText('hello'), event], LIVE_AGENT_NAME)).toEqual([
      {role: 'user', parts: [{text: 'hello'}]},
    ]);
  });

  it('omits a transcription event of another branch', () => {
    const contents = getContents(
      [
        createEvent({
          author: 'user',
          branch: 'rootAgent.otherAgent',
          inputTranscription: {text: 'Not for this agent.'},
        }),
        createEvent({
          author: 'user',
          branch: 'rootAgent',
          inputTranscription: {text: 'Hello.'},
        }),
      ],
      LIVE_AGENT_NAME,
      'rootAgent.liveAgent',
    );

    expect(contents).toEqual([{role: 'user', parts: [{text: 'Hello.'}]}]);
  });

  it('does not change the transcription events of the session', () => {
    const events = [inputTranscription('What is'), inputTranscription(' it?')];

    getContents(events, LIVE_AGENT_NAME);

    expect(events.map((event) => event.content)).toEqual([
      undefined,
      undefined,
    ]);
    expect(events.map((event) => event.inputTranscription?.text)).toEqual([
      'What is',
      ' it?',
    ]);
  });
});

describe('getCurrentTurnContents with live session events', () => {
  it('starts the turn at the first event of a spoken user turn', () => {
    const contents = getCurrentTurnContents(
      [
        inputTranscription('Hello.'),
        outputTranscription('Welcome.'),
        inputTranscription('What is'),
        inputTranscription(' the weather?'),
        outputTranscription('It is sunny.'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
      {role: 'model', parts: [{text: 'It is sunny.'}]},
    ]);
  });

  it.each([
    {
      name: 'a session resumption update',
      event: createEvent({
        author: LIVE_AGENT_NAME,
        liveSessionResumptionUpdate: {newHandle: 'handle-1'},
      }),
    },
    {
      name: 'a usage metadata event',
      event: createEvent({
        author: LIVE_AGENT_NAME,
        usageMetadata: {totalTokenCount: 12},
      }),
    },
    {
      name: 'a turn-complete event without content',
      event: createEvent({author: LIVE_AGENT_NAME, turnComplete: true}),
    },
    {name: 'a reference to saved live audio', event: savedUserAudio()},
  ])(
    'keeps the whole spoken user turn when $name separates its events',
    ({event}) => {
      const events = [
        inputTranscription('Hello.'),
        outputTranscription('Welcome.'),
        inputTranscription('What is'),
        event,
        inputTranscription(' the weather?'),
      ];
      const expected: Content[] = [
        {role: 'user', parts: [{text: 'What is the weather?'}]},
      ];

      expect(getCurrentTurnContents(events, LIVE_AGENT_NAME)).toEqual(expected);
      expect(getContents(events.slice(2), LIVE_AGENT_NAME)).toEqual(expected);
    },
  );

  it('does not move the start of a typed user turn back to a spoken turn', () => {
    const contents = getCurrentTurnContents(
      [inputTranscription('Hello.'), userText('What is the weather?')],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
    ]);
  });

  it('starts the spoken user turn after a compaction summary', () => {
    const contents = getCurrentTurnContents(
      [
        inputTranscription('Hello.'),
        createCompactedEvent({
          author: 'user',
          compactedContent: 'The user said hello.',
          startTime: 1,
          endTime: 2,
        }),
        inputTranscription('What is'),
        inputTranscription(' the weather?'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'What is the weather?'}]},
    ]);
  });

  it('starts the turn at the output transcription of another agent', () => {
    const contents = getCurrentTurnContents(
      [
        inputTranscription('Hello.'),
        outputTranscription('Welcome.', 'greeterAgent'),
        modelText('How can I help?'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[greeterAgent] said: Welcome.'},
        ],
      },
      {role: 'model', parts: [{text: 'How can I help?'}]},
    ]);
  });

  it('starts the turn at the first output transcription event of what another agent said', () => {
    const events = [
      inputTranscription('Hello.'),
      outputTranscription('Wel', 'greeterAgent'),
      savedModelAudio('greeterAgent'),
      outputTranscription('come.', 'greeterAgent'),
      modelText('How can I help?'),
    ];
    const expected: Content[] = [
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[greeterAgent] said: Welcome.'},
        ],
      },
      {role: 'model', parts: [{text: 'How can I help?'}]},
    ];

    expect(getCurrentTurnContents(events, LIVE_AGENT_NAME)).toEqual(expected);
    expect(getContents(events.slice(1), LIVE_AGENT_NAME)).toEqual(expected);
  });

  it('does not move the start of the turn back to the output transcription of a different agent', () => {
    const contents = getCurrentTurnContents(
      [
        outputTranscription('Welcome.', 'greeterAgent'),
        outputTranscription('It is sunny.', 'weatherAgent'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {
        role: 'user',
        parts: [
          {text: 'For context:'},
          {text: '[weatherAgent] said: It is sunny.'},
        ],
      },
    ]);
  });

  it('does not start the turn at an event of another agent that has only a thought beside its saved live audio', () => {
    const contents = getCurrentTurnContents(
      [
        userText('hello'),
        modelText('hi'),
        createEvent({
          author: 'greeterAgent',
          content: {
            role: 'model',
            parts: [
              SAVED_MODEL_AUDIO_PART,
              {text: 'A thought.', thought: true},
            ],
          },
        }),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'hello'}]},
      {role: 'model', parts: [{text: 'hi'}]},
    ]);
  });

  it('does not start the turn at an event that only references saved live audio', () => {
    const contents = getCurrentTurnContents(
      [
        userText('hello'),
        modelText('hi'),
        savedUserAudio(),
        savedModelAudio('greeterAgent'),
      ],
      LIVE_AGENT_NAME,
    );

    expect(contents).toEqual([
      {role: 'user', parts: [{text: 'hello'}]},
      {role: 'model', parts: [{text: 'hi'}]},
    ]);
  });

  it('omits own-agent and user events that mix saved live audio with invisible parts', () => {
    const events = [
      userText('hello'),
      modelText('hi'),
      createEvent({
        author: LIVE_AGENT_NAME,
        content: {
          role: 'model',
          parts: [
            SAVED_MODEL_AUDIO_PART,
            {text: 'internal thinking', thought: true},
          ],
        },
      }),
      createEvent({
        author: 'user',
        content: {
          role: 'user',
          parts: [SAVED_USER_AUDIO_PART, {text: ''}],
        },
      }),
    ];
    const expected: Content[] = [
      {role: 'user', parts: [{text: 'hello'}]},
      {role: 'model', parts: [{text: 'hi'}]},
    ];

    expect(getContents(events, LIVE_AGENT_NAME)).toEqual(expected);
    expect(getCurrentTurnContents(events, LIVE_AGENT_NAME)).toEqual(expected);
  });
});

describe('actions.compaction events', () => {
  it('emits actions.compaction.compactedContent as native model content without content or isCompacted', () => {
    const compactionEvent = createEvent({
      invocationId: 'inv-compaction',
      author: 'user',
      timestamp: 200,
      actions: createEventActions({
        compaction: {
          startTimestamp: 100,
          endTimestamp: 200,
          compactedContent: {
            role: 'model',
            parts: [{text: 'Native model summary'}],
          },
        },
      }),
    });

    const contents = getContents([compactionEvent], 'myAgent');

    expect(contents).toEqual([
      {role: 'model', parts: [{text: 'Native model summary'}]},
    ]);
  });

  it('defaults omitted compactedContent role to model and avoids foreign-agent wrapping', () => {
    const foreignAuthoredCompaction = createEvent({
      invocationId: 'inv-compaction',
      author: 'otherAgent',
      timestamp: 300,
      actions: createEventActions({
        compaction: {
          startTimestamp: 100,
          endTimestamp: 300,
          compactedContent: {
            parts: [{text: 'Summary without explicit role'}],
          },
        },
      }),
    });

    expect(getContents([foreignAuthoredCompaction], 'myAgent')).toEqual([
      {role: 'model', parts: [{text: 'Summary without explicit role'}]},
    ]);
    expect(getContents([foreignAuthoredCompaction], '')).toEqual([
      {role: 'model', parts: [{text: 'Summary without explicit role'}]},
    ]);
  });

  it('respects branch visibility and isolationScope on actions.compaction events', () => {
    const hiddenBranchSummary = createEvent({
      invocationId: 'inv-branch-b',
      author: 'user',
      branch: 'root.agentB',
      timestamp: 100,
      actions: createEventActions({
        compaction: {
          startTimestamp: 50,
          endTimestamp: 100,
          compactedContent: {role: 'model', parts: [{text: 'Agent B summary'}]},
        },
      }),
    });
    const peerScopeSummary = createEvent({
      invocationId: 'inv-peer',
      author: 'user',
      isolationScope: 'peerScope',
      timestamp: 150,
      actions: createEventActions({
        compaction: {
          startTimestamp: 100,
          endTimestamp: 150,
          compactedContent: {role: 'model', parts: [{text: 'Peer summary'}]},
        },
      }),
    });
    const visibleAncestorSummary = createEvent({
      invocationId: 'inv-root',
      author: 'user',
      branch: 'root',
      timestamp: 200,
      actions: createEventActions({
        compaction: {
          startTimestamp: 150,
          endTimestamp: 200,
          compactedContent: {role: 'model', parts: [{text: 'Root summary'}]},
        },
      }),
    });

    const contents = getContents(
      [hiddenBranchSummary, peerScopeSummary, visibleAncestorSummary],
      'agentA',
      'root.agentA',
      'currentScope',
    );

    expect(contents).toEqual([
      {role: 'model', parts: [{text: 'Root summary'}]},
    ]);
  });

  it('skips user-authored actions.compaction events when finding the current turn start', () => {
    const compactionOnly = [
      createEvent({
        invocationId: 'inv-c1',
        author: 'user',
        timestamp: 200,
        content: {role: 'model', parts: [{text: 'Summary text'}]},
        actions: createEventActions({
          compaction: {
            startTimestamp: 100,
            endTimestamp: 200,
            compactedContent: {role: 'model', parts: [{text: 'Summary text'}]},
          },
        }),
      }),
    ];

    expect(getCurrentTurnContents(compactionOnly, 'myAgent')).toEqual([]);

    const withTrailingCompaction = [
      createEvent({
        invocationId: 'inv-1',
        author: 'user',
        timestamp: 100,
        content: {role: 'user', parts: [{text: 'First turn'}]},
      }),
      createEvent({
        invocationId: 'inv-2',
        author: 'user',
        timestamp: 300,
        content: {role: 'user', parts: [{text: 'Current turn'}]},
      }),
      createEvent({
        invocationId: 'inv-2',
        author: 'myAgent',
        timestamp: 350,
        content: {role: 'model', parts: [{text: 'Agent reply'}]},
      }),
      ...compactionOnly,
    ];

    expect(getCurrentTurnContents(withTrailingCompaction, 'myAgent')).toEqual([
      {role: 'user', parts: [{text: 'Current turn'}]},
      {role: 'model', parts: [{text: 'Agent reply'}]},
      {role: 'model', parts: [{text: 'Summary text'}]},
    ]);
  });

  it('omits unrenderable actions.compaction events without splitting utterances and strips live-artifact parts non-mutatingly', () => {
    const events = [
      createEvent({
        invocationId: 'inv-1',
        author: 'user',
        inputTranscription: {text: 'Hello ', finished: false},
      }),
      createEvent({
        invocationId: 'inv-compact-thought',
        author: 'user',
        timestamp: 200,
        actions: createEventActions({
          compaction: {
            startTimestamp: 100,
            endTimestamp: 200,
            compactedContent: {
              role: 'model',
              parts: [{thought: true, text: 'hidden'}],
            },
          },
        }),
      }),
      createEvent({
        invocationId: 'inv-2',
        author: 'user',
        inputTranscription: {text: 'world', finished: true},
      }),
    ];
    const expected: Content[] = [
      {role: 'user', parts: [{text: 'Hello world'}]},
    ];

    expect(getContents(events, 'myAgent')).toEqual(expected);
    expect(getCurrentTurnContents(events, 'myAgent')).toEqual(expected);

    const liveArtifactPart: Part = {
      fileData: {
        fileUri: 'artifact://app/user/sess/_adk_live/audio.pcm',
        mimeType: 'audio/pcm',
      },
    };
    const compactionEvent = createEvent({
      invocationId: 'inv-compact-live',
      author: 'user',
      timestamp: 300,
      actions: createEventActions({
        compaction: {
          startTimestamp: 200,
          endTimestamp: 300,
          compactedContent: {
            role: 'model',
            parts: [liveArtifactPart, {text: 'Summary text'}],
          },
        },
      }),
    });

    expect(getContents([compactionEvent], 'myAgent')).toEqual([
      {role: 'model', parts: [{text: 'Summary text'}]},
    ]);
    expect(compactionEvent.actions.compaction?.compactedContent.parts).toEqual([
      liveArtifactPart,
      {text: 'Summary text'},
    ]);
  });
});
