/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  App,
  type BaseLlm,
  type Event,
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
} from '@google/adk';
import {AnthropicLlm, Claude} from '@google/adk-integrations';
import {createUserContent} from '@google/genai';
import * as dotenv from 'dotenv';
import {fileURLToPath} from 'node:url';
import {describe, expect, it} from 'vitest';
import {z} from 'zod';

dotenv.config({
  path: fileURLToPath(new URL('../.env', import.meta.url)),
  quiet: true,
});

const LIVE_TEST_TIMEOUT_MS = 120_000;

const PLACEHOLDER_VALUES = new Set([
  'your-api-key-here',
  'your-anthropic-api-key',
  'your-project-id',
  'placeholder-project',
  'placeholder-not-a-real-key',
]);

function isConfiguredEnvValue(value: string | undefined): boolean {
  if (value === undefined) {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return false;
  }
  return !PLACEHOLDER_VALUES.has(trimmed.toLowerCase());
}

const runAnthropicE2e = process.env['RUN_ANTHROPIC_E2E'] === '1';
const hasAnthropicApiCredentials =
  runAnthropicE2e && isConfiguredEnvValue(process.env['ANTHROPIC_API_KEY']);
const hasVertexClaudeCredentials =
  runAnthropicE2e &&
  isConfiguredEnvValue(process.env['GOOGLE_CLOUD_PROJECT']) &&
  isConfiguredEnvValue(process.env['GOOGLE_CLOUD_LOCATION']);

const DEFAULT_ANTHROPIC_E2E_MODEL =
  process.env['ANTHROPIC_E2E_MODEL'] ?? 'claude-sonnet-4-6';
const DEFAULT_VERTEX_CLAUDE_E2E_MODEL =
  process.env['VERTEX_CLAUDE_E2E_MODEL'] ?? 'claude-sonnet-4-6@default';

/**
 * Generates a deterministic system instruction exceeding 4,500 tokens so it
 * clears Claude's minimum cacheable prefix size across Sonnet, Opus, and Haiku.
 */
function buildLargeSystemInstruction(tag: string): string {
  const sections: string[] = [
    `Reference handbook identifier: ${tag}. Answer questions concisely in one sentence using the handbook below.`,
  ];
  for (let i = 1; i <= 180; i++) {
    sections.push(
      `Section ${i}: Service module ${i} handles regional inventory reconciliation, ` +
        `audit ledger verification, retry scheduling, and warehouse telemetry aggregation ` +
        `for facility cluster ${i}. Standard operating procedure ${i} requires deterministic ` +
        `checksum validation before committing batch updates to archival storage.`,
    );
  }
  return sections.join('\n');
}

function registerLiveAnthropicSuite({
  suiteName,
  skip,
  createModel,
}: {
  suiteName: string;
  skip: boolean;
  createModel: () => BaseLlm;
}): void {
  describe.skipIf(skip)(suiteName, () => {
    it(
      'streams multi-turn tool calls and adaptive thinking under StreamingMode.SSE with thoughtSignature round-trip',
      async () => {
        let toolCallCount = 0;
        const getCityForecast = new FunctionTool({
          name: 'getCityForecast',
          description: 'Returns the weather forecast for a given city.',
          parameters: z.object({
            city: z.string().describe('City name to check.'),
          }),
          execute: async ({city}: {city: string}) => {
            toolCallCount += 1;
            return {
              city,
              condition: 'clear skies',
              temperatureCelsius: 22,
            };
          },
        });

        const agent = new LlmAgent({
          name: 'anthropicStreamingAgent',
          model: createModel(),
          instruction:
            'Always call getCityForecast when asked about weather, then reply in one sentence.',
          generateContentConfig: {
            thinkingConfig: {thinkingBudget: -1},
          },
          tools: [getCityForecast],
        });

        const runner = new InMemoryRunner({
          agent,
          appName: 'anthropicStreamingE2eApp',
        });
        const session = await runner.sessionService.createSession({
          appName: 'anthropicStreamingE2eApp',
          userId: 'e2eUser',
        });

        const turn1Events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: 'e2eUser',
          sessionId: session.id,
          newMessage: createUserContent(
            'What is the weather forecast in Zurich right now?',
          ),
          runConfig: {streamingMode: StreamingMode.SSE},
        })) {
          turn1Events.push(event);
        }

        const partialEvents = turn1Events.filter(
          (event) => event.partial === true,
        );
        const finalEvents = turn1Events.filter(
          (event) =>
            event.author === agent.name &&
            event.partial === false &&
            event.content?.parts?.some((part) => Boolean(part.text)),
        );
        expect(partialEvents.length).toBeGreaterThan(1);
        expect(finalEvents.length).toBeGreaterThanOrEqual(1);
        expect(toolCallCount).toBeGreaterThanOrEqual(1);

        const storedAfterTurn1 = await runner.sessionService.getSession({
          appName: 'anthropicStreamingE2eApp',
          userId: 'e2eUser',
          sessionId: session.id,
        });
        const hasThoughtSignature = (storedAfterTurn1?.events ?? []).some(
          (event) =>
            event.content?.parts?.some(
              (part) => part.thought === true && Boolean(part.thoughtSignature),
            ),
        );
        expect(hasThoughtSignature).toBe(true);

        const turn2Events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: 'e2eUser',
          sessionId: session.id,
          newMessage: createUserContent(
            'Based on that forecast, should I bring an umbrella? Answer in one short sentence.',
          ),
          runConfig: {streamingMode: StreamingMode.SSE},
        })) {
          turn2Events.push(event);
        }

        const turn2Final = turn2Events
          .filter(
            (event) => event.author === agent.name && event.partial === false,
          )
          .at(-1);
        const turn2Text =
          turn2Final?.content?.parts
            ?.filter((part) => !part.thought && Boolean(part.text))
            .map((part) => part.text ?? '')
            .join('') ?? '';
        expect(turn2Text.trim().length).toBeGreaterThan(0);
      },
      LIVE_TEST_TIMEOUT_MS,
    );

    it.each([
      {
        label: '5-minute default TTL in non-streaming mode',
        ttlSeconds: 300,
        streamingMode: StreamingMode.NONE,
      },
      {
        label: '5-minute default TTL in StreamingMode.SSE mode',
        ttlSeconds: 300,
        streamingMode: StreamingMode.SSE,
      },
      {
        label: '1-hour TTL in non-streaming mode',
        ttlSeconds: 3600,
        streamingMode: StreamingMode.NONE,
      },
    ])(
      'writes and reads prompt cache across turns with $label',
      async ({ttlSeconds, streamingMode}) => {
        const tag = `${suiteName}-${ttlSeconds}-${streamingMode}-${Date.now()}`;
        const agent = new LlmAgent({
          name: 'anthropicCacheAgent',
          model: createModel(),
          instruction: buildLargeSystemInstruction(tag),
        });
        const app = new App({
          name: 'anthropicCacheE2eApp',
          rootAgent: agent,
          contextCacheConfig: {ttlSeconds},
        });
        const runner = new InMemoryRunner({app});
        const session = await runner.sessionService.createSession({
          appName: app.name,
          userId: 'e2eCacheUser',
        });

        const turn1Events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: 'e2eCacheUser',
          sessionId: session.id,
          newMessage: createUserContent(
            'What does Section 42 cover? Answer in one sentence.',
          ),
          runConfig: {streamingMode},
        })) {
          turn1Events.push(event);
        }

        const turn1Final = turn1Events
          .filter(
            (event) => event.author === agent.name && event.partial !== true,
          )
          .at(-1);
        expect(turn1Final).toBeDefined();
        const turn1Created = turn1Final?.cacheCreationTokenCount ?? 0;
        const turn1Read =
          turn1Final?.usageMetadata?.cachedContentTokenCount ?? 0;
        expect(turn1Created > 0 || turn1Read > 0).toBe(true);

        const turn2Events: Event[] = [];
        for await (const event of runner.runAsync({
          userId: 'e2eCacheUser',
          sessionId: session.id,
          newMessage: createUserContent(
            'What does Section 100 cover? Answer in one sentence.',
          ),
          runConfig: {streamingMode},
        })) {
          turn2Events.push(event);
        }

        const turn2Final = turn2Events
          .filter(
            (event) => event.author === agent.name && event.partial !== true,
          )
          .at(-1);
        expect(turn2Final).toBeDefined();
        expect(
          turn2Final?.usageMetadata?.cachedContentTokenCount ?? 0,
        ).toBeGreaterThan(0);
      },
      LIVE_TEST_TIMEOUT_MS,
    );
  });
}

registerLiveAnthropicSuite({
  suiteName: 'Live AnthropicLlm E2E (Anthropic API)',
  skip: !hasAnthropicApiCredentials,
  createModel: () => new AnthropicLlm({model: DEFAULT_ANTHROPIC_E2E_MODEL}),
});

registerLiveAnthropicSuite({
  suiteName: 'Live Claude E2E (Vertex AI)',
  skip: !hasVertexClaudeCredentials,
  createModel: () => new Claude({model: DEFAULT_VERTEX_CLAUDE_E2E_MODEL}),
});
