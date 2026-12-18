/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Event,
  Gemini,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
} from '@google/adk';
import {GoogleGenAI} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';

type Turn = {status: string; text?: string};

const COMPLETED: Turn = {status: 'completed', text: 'Second answer'};

function interaction(id: string, {status, text}: Turn) {
  return {
    id,
    status,
    steps: text
      ? [{type: 'model_output', content: [{type: 'text', text}]}]
      : [],
  };
}

async function* sse(id: string, {status, text}: Turn) {
  if (text) {
    yield {
      event_type: 'step.delta',
      delta: {type: 'text', text},
      interaction_id: id,
    };
  }
  yield {event_type: 'interaction.completed', interaction: {id, status}};
}

class FakeInteractionsGemini extends Gemini {
  readonly create = vi.fn();

  constructor(turns: Turn[]) {
    super({
      model: 'gemini-2.5-flash',
      apiKey: 'dummy',
      useInteractionsApi: true,
    });
    turns.forEach((turn, i) => {
      this.create.mockImplementationOnce(async ({stream}) =>
        stream ? sse(`int-${i + 1}`, turn) : interaction(`int-${i + 1}`, turn),
      );
    });
  }

  override get apiClient(): GoogleGenAI {
    return {interactions: {create: this.create}} as unknown as GoogleGenAI;
  }
}

async function runTurns(llm: FakeInteractionsGemini, streaming: boolean) {
  const agent = new LlmAgent({name: 'agent', model: llm});
  const runner = new InMemoryRunner({agent, appName: 'app'});
  const session = await runner.sessionService.createSession({
    appName: 'app',
    userId: 'u',
  });
  const turnEvents: Event[][] = [];
  for (const text of ['First question', 'Second question']) {
    const events: Event[] = [];
    for await (const event of runner.runAsync({
      userId: 'u',
      sessionId: session.id,
      newMessage: {role: 'user', parts: [{text}]},
      runConfig: {
        streamingMode: streaming ? StreamingMode.SSE : StreamingMode.NONE,
      },
    })) {
      if (!event.partial) {
        events.push(event);
      }
    }
    turnEvents.push(events);
  }
  return turnEvents;
}

describe.each([false, true])(
  'LlmAgent over the interactions API (streaming: %s)',
  (streaming) => {
    it('chains the next turn onto a completed interaction', async () => {
      const llm = new FakeInteractionsGemini([
        {status: 'completed', text: 'First answer'},
        COMPLETED,
      ]);
      const [first] = await runTurns(llm, streaming);

      expect(first.at(-1)?.content?.parts?.[0]?.text).toBe('First answer');
      expect(first.at(-1)?.errorCode).toBeUndefined();
      const secondRequest = llm.create.mock.calls[1][0];
      expect(secondRequest.previous_interaction_id).toBe('int-1');
      expect(secondRequest.input).toHaveLength(1);
    });

    it.each<[string, Turn, Partial<Event>]>([
      [
        'incomplete with text',
        {status: 'incomplete', text: 'Cut off'},
        {
          content: {role: 'model', parts: [{text: 'Cut off'}]},
          finishReason: 'MAX_TOKENS' as Event['finishReason'],
        },
      ],
      [
        'incomplete without text',
        {status: 'incomplete'},
        {
          errorCode: 'MAX_TOKENS',
          errorMessage: 'The interaction ended before producing any content.',
        },
      ],
      [
        'cancelled',
        {status: 'cancelled', text: 'Partial'},
        {
          errorCode: 'CANCELLED',
          errorMessage: 'The interaction was cancelled.',
        },
      ],
    ])(
      'surfaces an interaction that ended %s and resends the history next turn',
      async (_name, firstTurn, expected) => {
        const llm = new FakeInteractionsGemini([firstTurn, COMPLETED]);
        const [first, second] = await runTurns(llm, streaming);

        expect(first.at(-1)).toMatchObject({
          author: 'agent',
          interactionId: 'int-1',
          ...expected,
        });
        const secondRequest = llm.create.mock.calls[1][0];
        expect(secondRequest.previous_interaction_id).toBeUndefined();
        expect(JSON.stringify(secondRequest.input)).toContain('First question');
        expect(second.at(-1)?.content?.parts?.[0]?.text).toBe('Second answer');
      },
    );
  },
);
