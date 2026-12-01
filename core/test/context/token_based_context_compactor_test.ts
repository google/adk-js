/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BaseAgent,
  BaseLlm,
  BaseLlmConnection,
  BaseSummarizer,
  CompactedEvent,
  Event,
  FunctionTool,
  InMemoryRunner,
  InvocationContext,
  LlmAgent,
  LlmRequest,
  LlmResponse,
  LlmSummarizer,
  PluginManager,
  Session,
  TokenBasedContextCompactor,
  isCompactedEvent,
} from '@google/adk';
import {describe, expect, it, vi} from 'vitest';
import {z} from 'zod';

class MockSummarizer implements BaseSummarizer {
  async summarize(events: Event[]): Promise<CompactedEvent> {
    return {
      id: 'mock-id',
      invocationId: '',
      author: 'system',
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
      timestamp: Date.now(),
      isCompacted: true,
      startTime: events[0].timestamp,
      endTime: events[events.length - 1].timestamp,
      compactedContent: `Mock summary of ${events.length} events`,
      content: {
        role: 'model',
        parts: [{text: `Mock summary of ${events.length} events`}],
      },
    };
  }
}

function createMockEvent(
  id: string,
  tokenCount?: number,
  isFuncCall?: boolean,
  isFuncResp?: boolean,
  text?: string,
): Event {
  const event: Event = {
    id,
    author: 'user',
    timestamp: Date.now(),
    content: {role: 'user', parts: []},
  } as unknown as Event;
  if (tokenCount !== undefined) {
    event.usageMetadata = {promptTokenCount: tokenCount};
  }
  if (isFuncCall) {
    event.content!.parts!.push({functionCall: {name: 'mock', args: {}}});
  }
  if (isFuncResp) {
    event.content!.parts!.push({
      functionResponse: {name: 'mock', response: {}},
    });
  }
  if (text !== undefined) {
    event.content!.parts!.push({text});
  }
  return event;
}

function createMockInvocationContext(events: Event[]): InvocationContext {
  const session = {
    id: 'test-session',
    events,
    appName: 'test-app',
    userId: 'test-user',
  } as unknown as Session;
  return new InvocationContext({
    invocationId: 'test-invocation',
    agent: {name: 'test-agent'} as BaseAgent,
    session,
    pluginManager: new PluginManager([]),
  });
}

describe('TokenBasedContextCompactor', () => {
  it('does not summarize events from another isolation scope', async () => {
    const summarized: Event[][] = [];
    const summarizer: BaseSummarizer = {
      async summarize(events) {
        summarized.push(events);
        return {
          id: 'summary',
          invocationId: '',
          author: 'system',
          timestamp: Date.now(),
          isCompacted: true,
          startTime: events[0].timestamp,
          endTime: events[events.length - 1].timestamp,
          compactedContent: 'summary',
          content: {role: 'model', parts: [{text: 'summary'}]},
        } as CompactedEvent;
      },
    };
    const current = createMockEvent(
      'current',
      undefined,
      false,
      false,
      'current',
    );
    current.isolationScope = 'current';
    const current2 = createMockEvent(
      'current2',
      undefined,
      false,
      false,
      'current2',
    );
    current2.isolationScope = 'current';
    const peer = createMockEvent('peer', undefined, false, false, 'peer');
    peer.isolationScope = 'peer';
    const context = createMockInvocationContext([current, peer, current2]);
    context.isolationScope = 'current';
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 0,
      eventRetentionSize: 1,
      summarizer,
    });

    await compactor.compact(context);

    expect(summarized).toHaveLength(1);
    expect(summarized[0]).toEqual([current]);
    expect(context.session.events.at(-1)?.isolationScope).toBe('current');
  });
  it('should not compact if event count is within retention size', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 3,
      summarizer: new MockSummarizer(),
    });

    const context = createMockInvocationContext([
      createMockEvent('1', 5),
      createMockEvent('2', 5),
      createMockEvent('3', 5),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);

    await compactor.compact(context);
    expect(context.session.events.length).toBe(3);
  });

  it('should compact if token threshold exceeded and retention size met', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Latest observed prompt token count: 15 > 10. Length = 4 > 2.
    const context = createMockInvocationContext([
      createMockEvent('1', 5),
      createMockEvent('2', 8),
      createMockEvent('3', 12),
      createMockEvent('4', 15),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(true);

    await compactor.compact(context);

    // Should append 1 compacted event and keep all 4 initial events.
    // Resulting length = 4 (initial) + 1 (compacted) = 5
    expect(context.session.events.length).toBe(5);
    const compacted = context.session.events[4];
    expect((compacted as unknown as {isCompacted: boolean}).isCompacted).toBe(
      true,
    );
    expect(
      (compacted as unknown as {compactedContent: string}).compactedContent,
    ).toBe('Mock summary of 2 events');
    expect(context.session.events[2].id).toBe('3');
    expect(context.session.events[3].id).toBe('4');
  });

  it('should not split tool call and responses', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Suppose we have 4 events. Retention = 2 implies events[2] and events[3] retained.
    // If events[2] is a response, and events[1] is the call, then events[1] should safely be retained too.
    const context = createMockInvocationContext([
      createMockEvent('0', 5), // text
      createMockEvent('1', 5, true, false), // call
      createMockEvent('2', 5, false, true), // response
      createMockEvent('3', 5), // text
    ]);

    await compactor.compact(context);

    // Initial split index would be 2. Since events[1] is a call and events[2] is a resp, it drops split index to 1.
    // So only events[0] is compacted, and the new CompactedEvent is appended.
    expect(context.session.events.length).toBe(5); // 4 initial + 1 compacted
    const compacted = context.session.events[4];
    expect((compacted as unknown as {isCompacted: boolean}).isCompacted).toBe(
      true,
    );
    expect(
      (compacted as unknown as {compactedContent: string}).compactedContent,
    ).toBe('Mock summary of 1 events');
    expect(context.session.events[1].id).toBe('1');
    expect(context.session.events[2].id).toBe('2');
    expect(context.session.events[3].id).toBe('3');
  });

  it('should use the latest prompt token count, not the sum across events', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Each event's promptTokenCount is the full request size of the call that
    // produced it, so summing re-counts history: 6 + 7 + 8 + 9 = 30 > 10, but
    // the actual latest request was only 9 tokens — must NOT compact.
    const context = createMockInvocationContext([
      createMockEvent('1', 6),
      createMockEvent('2', 7),
      createMockEvent('3', 8),
      createMockEvent('4', 9),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('uses the initial prompt token count of a resumed generation', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });
    const resumed = createMockEvent('3');
    resumed.usageMetadata = {promptTokenCount: 27, initialPromptTokenCount: 9};
    const context = createMockInvocationContext([
      createMockEvent('1', 6),
      createMockEvent('2', 7),
      resumed,
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('should prefer the newest usage metadata over older events', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // Newest event with metadata reads 4 (< 10); an older event reads 15.
    // The latest observation wins - must NOT compact.
    const context = createMockInvocationContext([
      createMockEvent('1', 15),
      createMockEvent('2', 4),
      createMockEvent('3'), // no usage metadata (e.g. user message)
      createMockEvent('4'),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('should fall back to a character estimate when no usage metadata exists', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // No event has usageMetadata; text totals 80 chars -> ~20 tokens > 10.
    const bigText = 'x'.repeat(80);
    const overThreshold = createMockInvocationContext([
      createMockEvent('1', undefined, false, false, bigText),
      createMockEvent('2', undefined, false, false, 'hi'),
      createMockEvent('3', undefined, false, false, 'hi'),
      createMockEvent('4', undefined, false, false, 'hi'),
    ]);
    expect(await compactor.shouldCompact(overThreshold)).toBe(true);

    // Text totals 8 chars -> ~2 tokens < 10.
    const underThreshold = createMockInvocationContext([
      createMockEvent('1', undefined, false, false, 'hi'),
      createMockEvent('2', undefined, false, false, 'hi'),
      createMockEvent('3', undefined, false, false, 'hi'),
      createMockEvent('4', undefined, false, false, 'hi'),
    ]);
    expect(await compactor.shouldCompact(underThreshold)).toBe(false);
  });

  it('should not compact when no token count or estimate is available', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });

    // No usage metadata and no measurable content.
    const context = createMockInvocationContext([
      createMockEvent('1'),
      createMockEvent('2'),
      createMockEvent('3'),
      createMockEvent('4'),
    ]);

    expect(await compactor.shouldCompact(context)).toBe(false);
  });

  it('records endEventId from the last compacted raw event', async () => {
    const compactor = new TokenBasedContextCompactor({
      tokenThreshold: 10,
      eventRetentionSize: 2,
      summarizer: new MockSummarizer(),
    });
    const context = createMockInvocationContext([
      createMockEvent('1', 5),
      createMockEvent('2', 8),
      createMockEvent('3', 12),
      createMockEvent('4', 15),
    ]);

    await compactor.compact(context);

    const compacted = context.session.events[4] as CompactedEvent;
    expect(compacted.endEventId).toBe('2');
  });

  it('retains a function call sharing a millisecond with the last summarized event', async () => {
    class ScriptedLlm extends BaseLlm {
      private calls = 0;

      constructor(private readonly script: LlmResponse[]) {
        super({model: 'scripted'});
      }

      async *generateContentAsync(
        _llmRequest: LlmRequest,
      ): AsyncGenerator<LlmResponse, void> {
        yield structuredClone(this.script[this.calls++]);
      }

      async connect(): Promise<BaseLlmConnection> {
        throw new Error('Method not implemented.');
      }
    }

    const textResponse = (value: string): LlmResponse => ({
      content: {role: 'model', parts: [{text: value}]},
    });
    const toolCallResponse = (): LlmResponse => ({
      content: {
        role: 'model',
        parts: [{functionCall: {name: 'read', args: {}}}],
      },
      usageMetadata: {promptTokenCount: 1000},
    });

    // Freeze Date.now so consecutive events share the same millisecond, then
    // advance by 1 ms on tool execution so the function response lands later
    // than its call (the exact condition from issue #1437).
    let now = 1_700_000_000_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const read = new FunctionTool({
        name: 'read',
        description: 'Reads.',
        parameters: z.object({}),
        execute: async () => {
          now += 1;
          return {ok: true};
        },
      });
      const compactor = new TokenBasedContextCompactor({
        tokenThreshold: 10,
        eventRetentionSize: 2,
        summarizer: new LlmSummarizer({
          llm: new ScriptedLlm(
            Array.from({length: 10}, (_, i) => textResponse(`summary ${i}`)),
          ),
        }),
      });
      const agent = new LlmAgent({
        name: 'agent',
        model: new ScriptedLlm([
          ...Array.from({length: 6}, toolCallResponse),
          textResponse('done'),
        ]),
        tools: [read],
        contextCompactors: [compactor],
      });
      const runner = new InMemoryRunner({agent, appName: 'repro'});
      const session = await runner.sessionService.createSession({
        appName: 'repro',
        userId: 'u',
      });

      const finalTexts: string[] = [];
      for await (const event of runner.runAsync({
        userId: 'u',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      })) {
        expect(event.errorMessage).toBeUndefined();
        for (const part of event.content?.parts ?? []) {
          if (part.text) {
            finalTexts.push(part.text);
          }
        }
      }

      expect(finalTexts).toContain('done');
      const stored = await runner.sessionService.getSession({
        appName: 'repro',
        userId: 'u',
        sessionId: session.id,
      });
      const compactedEvents = stored!.events.filter(isCompactedEvent);
      expect(compactedEvents.length).toBeGreaterThan(0);
      expect(compactedEvents.every((e) => Boolean(e.endEventId))).toBe(true);
    } finally {
      dateNowSpy.mockRestore();
    }
  });
});
