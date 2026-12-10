/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {
  A2AEvent,
  createMessage,
  createTaskArtifactUpdateEvent,
  createTaskCompletedEvent,
  createTextPart,
  Role,
  TaskState,
} from '../../src/a2a/a2a_event.js';
import {A2ARemoteAgentRunProcessor} from '../../src/a2a/a2a_remote_agent_run_processor.js';
import {toAdkEvent} from '../../src/a2a/event_converter_utils.js';
import {A2AMetadataKeys} from '../../src/a2a/metadata_converter_utils.js';
import {InvocationContext} from '../../src/agents/invocation_context.js';
import {createEvent} from '../../src/events/event.js';

describe('A2ARemoteAgentRunProcessor', () => {
  const createMockContext = (): InvocationContext => {
    return {
      invocationId: 'test-invocation',
      agent: {name: 'test-agent'},
      session: {appName: 'test-app', userId: 'user-1', id: 'sess-1'},
    } as unknown as InvocationContext;
  };

  it('should collapse contiguous text parts', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();

    const a2aEvent1: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: false,
    });
    const adkEvent1 = createEvent({
      content: {role: 'model', parts: [{text: 'Hello'}]},
    });

    const a2aEvent2: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: true,
    });
    const adkEvent2 = createEvent({
      content: {role: 'model', parts: [{text: ' World'}]},
    });

    const result1 = processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    expect(result1.length).toBe(1);
    expect(result1[0]).toBe(adkEvent1);

    const result2 = processor.aggregatePartial(context, a2aEvent2, adkEvent2);
    expect(result2.length).toBe(2);
    expect(result2[1].content?.parts?.length).toBe(1);
    expect(result2[1].content?.parts?.[0].text).toBe('Hello World');
    expect(result2[1].partial).toBe(false);
  });

  it('should collapse contiguous thoughts', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();

    const a2aEvent1: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: false,
    });
    const adkEvent1 = createEvent({
      content: {role: 'model', parts: [{thought: true, text: 'Thinking'}]},
    });

    const a2aEvent2: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: true,
    });
    const adkEvent2 = createEvent({
      content: {role: 'model', parts: [{thought: true, text: ' hard'}]},
    });

    processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    const result2 = processor.aggregatePartial(context, a2aEvent2, adkEvent2);

    expect(result2[1].content?.parts?.[0].text).toBe('Thinking hard');
    expect(result2[1].content?.parts?.[0].thought).toBe(true);
  });

  it('should aggregate citations', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();

    const a2aEvent1: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: false,
    });
    const adkEvent1 = createEvent({
      citationMetadata: {citations: [{uri: 'http://a.com'}]},
    });

    const a2aEvent2: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: true,
    });
    const adkEvent2 = createEvent({
      citationMetadata: {citations: [{uri: 'http://b.com'}]},
    });

    processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    const result2 = processor.aggregatePartial(context, a2aEvent2, adkEvent2);

    const aggregated = result2[1];
    expect(aggregated.citationMetadata?.citations?.length).toBe(2);
    expect(aggregated.citationMetadata?.citations?.[0].uri).toBe(
      'http://a.com',
    );
    expect(aggregated.citationMetadata?.citations?.[1].uri).toBe(
      'http://b.com',
    );
  });

  it('should merge custom metadata', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();

    const a2aEvent1: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: false,
    });
    const adkEvent1 = createEvent({
      content: {role: 'model', parts: [{text: 'part 1'}]},
      customMetadata: {foo: 'bar'},
    });

    const a2aEvent2: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: true,
    });
    const adkEvent2 = createEvent({
      content: {role: 'model', parts: [{text: 'part 2'}]},
      customMetadata: {baz: 'qux'},
    });

    processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    const result2 = processor.aggregatePartial(context, a2aEvent2, adkEvent2);

    const aggregated = result2[1];
    expect(aggregated.customMetadata).toEqual({foo: 'bar', baz: 'qux'});
  });

  it('should not mutate customMetadata prototype when aggregating peer adk_custom_metadata containing __proto__', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();
    const peerCustomMeta: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"safe":"ok"}',
    );

    const a2aEvent1: A2AEvent = {
      append: true,
      lastChunk: false,
      artifact: {
        artifactId: 'art-1',
        name: '',
        description: '',
        extensions: [],
        metadata: undefined,
        parts: [createTextPart('part-1')],
      },
      metadata: {
        [A2AMetadataKeys.CUSTOM_METADATA]: peerCustomMeta,
      },
      taskId: 't1',
      contextId: 'c1',
    };
    const adkEvent1 = toAdkEvent(a2aEvent1, 'test-invocation', 'test-agent');
    if (!adkEvent1) {
      throw new Error('Expected adkEvent1 to be defined');
    }

    const a2aEvent2: A2AEvent = {
      append: true,
      lastChunk: true,
      artifact: {
        artifactId: 'art-1',
        name: '',
        description: '',
        extensions: [],
        metadata: undefined,
        parts: [createTextPart('part-2')],
      },
      metadata: {
        [A2AMetadataKeys.CUSTOM_METADATA]: {extra: 'val'},
      },
      taskId: 't1',
      contextId: 'c1',
    };
    const adkEvent2 = toAdkEvent(a2aEvent2, 'test-invocation', 'test-agent');
    if (!adkEvent2) {
      throw new Error('Expected adkEvent2 to be defined');
    }

    processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    const result2 = processor.aggregatePartial(context, a2aEvent2, adkEvent2);

    const customMetadata = result2[1].customMetadata;
    expect(customMetadata).toBeDefined();
    if (!customMetadata) {
      return;
    }
    expect(Object.getPrototypeOf(customMetadata)).toBe(Object.prototype);
    expect(Reflect.get(customMetadata, 'hasOwnProperty')).toBe(
      Object.prototype.hasOwnProperty,
    );
    expect(String(customMetadata)).toBe('[object Object]');
    expect(Object.hasOwn(customMetadata, '__proto__')).toBe(true);
    expect(customMetadata['__proto__']).toEqual({polluted: true});
    expect('polluted' in customMetadata).toBe(false);
    expect(customMetadata['safe']).toBe('ok');
    expect(customMetadata['extra']).toBe('val');
    expect('polluted' in Object.prototype).toBe(false);
  });

  it('should emit aggregated events on final status update', () => {
    const processor = new A2ARemoteAgentRunProcessor();
    const context = createMockContext();

    const a2aEvent1: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't1',
      contextId: 'c1',
      artifactId: 'art-1',
      append: true,
      lastChunk: false,
    });
    const adkEvent1 = createEvent({content: {parts: [{text: 'art 1'}]}});

    const a2aEvent2: A2AEvent = createTaskArtifactUpdateEvent({
      taskId: 't2',
      contextId: 'c2',
      artifactId: 'art-2',
      append: true,
      lastChunk: false,
    });
    const adkEvent2 = createEvent({content: {parts: [{text: 'art 2'}]}});

    processor.aggregatePartial(context, a2aEvent1, adkEvent1);
    processor.aggregatePartial(context, a2aEvent2, adkEvent2);

    const finalEvent: A2AEvent = createTaskCompletedEvent({
      taskId: 't',
      contextId: 'c',
    });
    const finalAdkEvent = createEvent({turnComplete: true});

    const result = processor.aggregatePartial(
      context,
      finalEvent,
      finalAdkEvent,
    );

    expect(result.length).toBe(3);
    expect(result[0].content?.parts?.[0].text).toBe('art 1');
    expect(result[1].content?.parts?.[0].text).toBe('art 2');
    expect(result[2]).toBe(finalAdkEvent);
  });

  describe('contentless TaskArtifactUpdateEvent handling', () => {
    it.each([true, false])(
      'removes prior aggregation and returns empty when append is false and lastChunk is %s',
      (lastChunk) => {
        const processor = new A2ARemoteAgentRunProcessor();
        const context = createMockContext();

        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: true,
            lastChunk: false,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent({content: {role: 'model', parts: [{text: 'draft'}]}}),
        );
        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: true,
            lastChunk: false,
            artifact: {
              artifactId: 'art-2',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent({content: {role: 'model', parts: [{text: 'kept'}]}}),
        );

        const emptyReplaceResult = processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: false,
            lastChunk,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent({}),
        );
        expect(emptyReplaceResult).toEqual([]);

        const finalAdkEvent = createEvent({turnComplete: true});
        const flushed = processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            taskId: 't1',
            contextId: 'c1',
          },
          finalAdkEvent,
        );
        expect(flushed).toHaveLength(2);
        expect(flushed[0].content?.parts).toEqual([{text: 'kept'}]);
        expect(flushed[1]).toBe(finalAdkEvent);
      },
    );

    it('returns empty without buffering when append is true and lastChunk is false without parts or citations', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const context = createMockContext();

      const chunkResult = processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          append: true,
          lastChunk: false,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        },
        createEvent({}),
      );
      expect(chunkResult).toEqual([]);

      const finalAdkEvent = createEvent({turnComplete: true});
      const flushed = processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          taskId: 't1',
          contextId: 'c1',
        },
        finalAdkEvent,
      );
      expect(flushed).toEqual([finalAdkEvent]);
    });

    it('keeps an existing aggregation open when an append non-closing chunk has no parts', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const context = createMockContext();

      processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          append: true,
          lastChunk: false,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        },
        createEvent({content: {role: 'model', parts: [{text: 'draft'}]}}),
      );

      const chunkResult = processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          append: true,
          lastChunk: false,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        },
        createEvent({}),
      );
      expect(chunkResult).toEqual([]);

      const finalAdkEvent = createEvent({turnComplete: true});
      const flushed = processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          status: {
            state: TaskState.TASK_STATE_COMPLETED,
            message: undefined,
            timestamp: undefined,
          },
          taskId: 't1',
          contextId: 'c1',
        },
        finalAdkEvent,
      );
      expect(flushed).toHaveLength(2);
      expect(flushed[0].content?.parts).toEqual([{text: 'draft'}]);
      expect(flushed[1]).toBe(finalAdkEvent);
    });

    it.each([
      {label: 'only transport metadata', extra: {}},
      {
        label: 'peer customMetadata, usageMetadata, and groundingMetadata',
        extra: {
          customMetadata: {peerTag: 'ignored-unbuffered'},
          usageMetadata: {totalTokenCount: 5},
          groundingMetadata: {webSearchQueries: ['adk']},
        },
      },
    ])(
      'returns empty when append and lastChunk are true with $label and nothing was buffered',
      ({extra}) => {
        const processor = new A2ARemoteAgentRunProcessor();
        const context = createMockContext();
        const closingA2aEvent: A2AEvent = {
          metadata: undefined,
          append: true,
          lastChunk: true,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        };
        const closingAdkEvent = createEvent(extra);
        processor.updateCustomMetadata(closingAdkEvent, closingA2aEvent);

        const closingResult = processor.aggregatePartial(
          context,
          closingA2aEvent,
          closingAdkEvent,
        );
        expect(closingResult).toEqual([]);

        const finalAdkEvent = createEvent({turnComplete: true});
        expect(
          processor.aggregatePartial(
            context,
            {
              metadata: undefined,
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              taskId: 't1',
              contextId: 'c1',
            },
            finalAdkEvent,
          ),
        ).toEqual([finalAdkEvent]);
      },
    );

    it('flushes existing aggregation once and retains closing metadata when append closing chunk has no parts', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const context = createMockContext();
      const firstA2aEvent: A2AEvent = {
        metadata: undefined,
        append: true,
        lastChunk: false,
        artifact: {
          artifactId: 'art-1',
          name: '',
          description: '',
          extensions: [],
          metadata: undefined,
          parts: [],
        },
        taskId: 't1',
        contextId: 'c1',
      };
      const firstAdkEvent = createEvent({
        content: {role: 'model', parts: [{text: 'Hello '}]},
        customMetadata: {firstKey: 'firstValue'},
      });
      processor.updateCustomMetadata(firstAdkEvent, firstA2aEvent);

      const first = processor.aggregatePartial(
        context,
        firstA2aEvent,
        firstAdkEvent,
      );
      expect(first).toHaveLength(1);

      const closingA2aEvent: A2AEvent = {
        metadata: undefined,
        append: true,
        lastChunk: true,
        artifact: {
          artifactId: 'art-1',
          name: '',
          description: '',
          extensions: [],
          metadata: undefined,
          parts: [],
        },
        taskId: 't1',
        contextId: 'c1',
      };
      const closingAdkEvent = createEvent({
        customMetadata: {closingKey: 'closingValue'},
        groundingMetadata: {webSearchQueries: ['adk']},
        usageMetadata: {totalTokenCount: 12},
        actions: {escalate: true},
      });
      processor.updateCustomMetadata(closingAdkEvent, closingA2aEvent);

      const closing = processor.aggregatePartial(
        context,
        closingA2aEvent,
        closingAdkEvent,
      );
      expect(closing).toHaveLength(1);
      expect(closing[0].partial).toBe(false);
      expect(closing[0].content?.parts).toEqual([{text: 'Hello '}]);
      expect(closing[0].groundingMetadata).toEqual({
        webSearchQueries: ['adk'],
      });
      expect(closing[0].usageMetadata).toEqual({totalTokenCount: 12});
      expect(closing[0].actions.escalate).toBe(true);
      expect(closing[0].customMetadata).toEqual({
        firstKey: 'firstValue',
        closingKey: 'closingValue',
        'a2a:response': {
          append: true,
          artifact: {artifactId: 'art-1'},
          contextId: 'c1',
          lastChunk: true,
          taskId: 't1',
        },
        'a2a:task_id': 't1',
        'a2a:context_id': 'c1',
      });

      const finalAdkEvent = createEvent({turnComplete: true});
      expect(
        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            taskId: 't1',
            contextId: 'c1',
          },
          finalAdkEvent,
        ),
      ).toEqual([finalAdkEvent]);
    });

    it.each([
      {
        field: 'citationMetadata',
        eventInit: {
          citationMetadata: {citations: [{uri: 'http://example.com'}]},
        },
      },
      {
        field: 'actions.escalate',
        eventInit: {actions: {escalate: true}},
      },
    ])(
      'preserves a non-append closing artifact update carrying $field without parts and clears prior aggregation',
      ({eventInit}) => {
        const processor = new A2ARemoteAgentRunProcessor();
        const context = createMockContext();

        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: true,
            lastChunk: false,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent({content: {role: 'model', parts: [{text: 'draft'}]}}),
        );

        const closingEvent = createEvent(eventInit);
        const result = processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: false,
            lastChunk: true,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          closingEvent,
        );

        expect(result).toEqual([closingEvent]);
        expect(result[0].partial).toBe(false);

        const finalAdkEvent = createEvent({turnComplete: true});
        expect(
          processor.aggregatePartial(
            context,
            {
              metadata: undefined,
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              taskId: 't1',
              contextId: 'c1',
            },
            finalAdkEvent,
          ),
        ).toEqual([finalAdkEvent]);
      },
    );

    it.each([
      {
        field: 'groundingMetadata',
        eventInit: {groundingMetadata: {webSearchQueries: ['adk']}},
      },
      {
        field: 'usageMetadata',
        eventInit: {usageMetadata: {totalTokenCount: 9}},
      },
      {
        field: 'peer customMetadata',
        eventInit: {customMetadata: {traceTag: 'closing'}},
      },
    ])(
      'drops a non-append closing artifact update carrying only $field without parts and clears prior aggregation',
      ({eventInit}) => {
        const processor = new A2ARemoteAgentRunProcessor();
        const context = createMockContext();

        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: true,
            lastChunk: false,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent({content: {role: 'model', parts: [{text: 'draft'}]}}),
        );

        const result = processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            append: false,
            lastChunk: true,
            artifact: {
              artifactId: 'art-1',
              name: '',
              description: '',
              extensions: [],
              metadata: undefined,
              parts: [],
            },
            taskId: 't1',
            contextId: 'c1',
          },
          createEvent(eventInit),
        );

        expect(result).toEqual([]);

        const finalAdkEvent = createEvent({turnComplete: true});
        expect(
          processor.aggregatePartial(
            context,
            {
              metadata: undefined,
              status: {
                state: TaskState.TASK_STATE_COMPLETED,
                message: undefined,
                timestamp: undefined,
              },
              taskId: 't1',
              contextId: 'c1',
            },
            finalAdkEvent,
          ),
        ).toEqual([finalAdkEvent]);
      },
    );

    it('emits an append closing chunk carrying actions.escalate alone and non-partial when nothing was buffered', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const context = createMockContext();
      const closingEvent = createEvent({
        partial: true,
        actions: {escalate: true},
      });

      const result = processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          append: true,
          lastChunk: true,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        },
        closingEvent,
      );

      expect(result).toEqual([closingEvent]);
      expect(result[0].partial).toBe(false);
      expect(result[0].content).toBeUndefined();

      const finalAdkEvent = createEvent({turnComplete: true});
      expect(
        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            taskId: 't1',
            contextId: 'c1',
          },
          finalAdkEvent,
        ),
      ).toEqual([finalAdkEvent]);
    });

    it('clears a buffered aggregation when removeAggregation is called directly', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const context = createMockContext();

      processor.aggregatePartial(
        context,
        {
          metadata: undefined,
          append: true,
          lastChunk: false,
          artifact: {
            artifactId: 'art-1',
            name: '',
            description: '',
            extensions: [],
            metadata: undefined,
            parts: [],
          },
          taskId: 't1',
          contextId: 'c1',
        },
        createEvent({content: {role: 'model', parts: [{text: 'draft'}]}}),
      );

      processor.removeAggregation('art-1');

      const finalAdkEvent = createEvent({turnComplete: true});
      expect(
        processor.aggregatePartial(
          context,
          {
            metadata: undefined,
            status: {
              state: TaskState.TASK_STATE_COMPLETED,
              message: undefined,
              timestamp: undefined,
            },
            taskId: 't1',
            contextId: 'c1',
          },
          finalAdkEvent,
        ),
      ).toEqual([finalAdkEvent]);
    });
  });

  describe('updateCustomMetadata', () => {
    it('records a2a:context_id on a Message without taskId', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const event = createEvent({turnComplete: true});
      const response: A2AEvent = createMessage({
        messageId: 'msg-1',
        role: Role.ROLE_AGENT,
        contextId: 'ctx-message-only',
        parts: [createTextPart('hello')],
      });

      processor.updateCustomMetadata(event, response);

      expect(event.customMetadata).toEqual({
        'a2a:response': {
          messageId: 'msg-1',
          contextId: 'ctx-message-only',
          role: 'ROLE_AGENT',
          parts: [{text: 'hello'}],
        },
        'a2a:context_id': 'ctx-message-only',
      });
    });

    it('records both task_id and context_id on a Message with taskId', () => {
      const processor = new A2ARemoteAgentRunProcessor();
      const event = createEvent({turnComplete: true});
      const response: A2AEvent = createMessage({
        messageId: 'msg-2',
        role: Role.ROLE_AGENT,
        taskId: 'task-1',
        contextId: 'ctx-1',
        parts: [createTextPart('hello')],
      });

      processor.updateCustomMetadata(event, response);

      expect(event.customMetadata).toEqual({
        'a2a:response': {
          messageId: 'msg-2',
          contextId: 'ctx-1',
          taskId: 'task-1',
          role: 'ROLE_AGENT',
          parts: [{text: 'hello'}],
        },
        'a2a:task_id': 'task-1',
        'a2a:context_id': 'ctx-1',
      });
    });
  });
});
