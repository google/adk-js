/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Apps (`App`, `isApp`, `validateAppName`, `createContextCacheConfig`,
 * `createEventsCompactionConfig`, `LlmEventSummarizer`, and
 * `createResumabilityConfig`)
 * ../../docs/guides/apps/index.md
 *
 * Demonstrates packaging a root agent, plugins, context caching, sliding-window
 * event compaction, and resumability settings into an `App` and executing it
 * with `InMemoryRunner` without requiring an API key:
 * 1. Validating app names with `validateAppName` and checking instances with
 *    `isApp`, `isBaseEventsSummarizer`, and `isLlmEventSummarizer`.
 * 2. Constructing `App` with `rootAgent`, a `BasePlugin`,
 *    `createContextCacheConfig(...)`, `createEventsCompactionConfig(...)`, and
 *    `createResumabilityConfig({isResumable: true})`.
 * 3. Running two turns on a shared session via `new InMemoryRunner({app})` so
 *    `runner.appName` defaults to `app.name`, inherits `contextCacheConfig`
 *    and `eventsCompactionConfig`, and appends a `CompactedEvent` after the
 *    second turn.
 * 4. Overriding `appName` via `new InMemoryRunner({app, appName: ...})`.
 *
 * Run (offline, no API key):
 *   npm run build
 *   npx tsx samples/apps/agent.ts
 *   npm run sample -- samples/apps/agent.ts
 */

import {
  App,
  BaseLlm,
  type BaseLlmConnection,
  BasePlugin,
  InMemoryRunner,
  type InvocationContext,
  LlmAgent,
  LlmEventSummarizer,
  type LlmRequest,
  type LlmResponse,
  createContextCacheConfig,
  createEventsCompactionConfig,
  createResumabilityConfig,
  isApp,
  isBaseEventsSummarizer,
  isCompactedEvent,
  isFinalResponse,
  isLlmEventSummarizer,
  stringifyContent,
  validateAppName,
} from '@google/adk';
import {fileURLToPath} from 'node:url';

/**
 * Deterministic offline `BaseLlm` used so the sample runs without credentials.
 */
class DeterministicAppsLlm extends BaseLlm {
  constructor() {
    super({model: 'deterministic-apps-llm'});
  }

  override async *generateContentAsync(
    llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void, void> {
    const lastContent = llmRequest.contents[llmRequest.contents.length - 1];
    const prompt =
      lastContent?.parts
        ?.map((part) => part.text ?? '')
        .join(' ')
        .trim() ?? '';

    const text = prompt.includes('summarize the context so far')
      ? 'Conversation Language: English. Summary: checked application status and confirmed health.'
      : `Handled request: ${prompt || 'empty prompt'}`;

    yield {
      content: {
        role: 'model',
        parts: [{text}],
      },
    };
  }

  override async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connection is not used in this sample.');
  }
}

/**
 * Simple plugin that counts how many runs start under the `App`.
 */
class InvocationCounterPlugin extends BasePlugin {
  runCount = 0;

  constructor() {
    super('invocationCounterPlugin');
  }

  override async beforeRunCallback({
    invocationContext: _invocationContext,
  }: {
    invocationContext: InvocationContext;
  }): Promise<undefined> {
    this.runCount += 1;
    return undefined;
  }
}

const offlineLlm = new DeterministicAppsLlm();
const counterPlugin = new InvocationCounterPlugin();
const eventSummarizer = new LlmEventSummarizer({llm: offlineLlm});

export const rootAgent = new LlmAgent({
  name: 'appsDemoAgent',
  model: offlineLlm,
  description: 'Responds deterministically for the Apps guide sample.',
  instruction: 'Answer user questions concisely.',
});

export const app = new App({
  name: 'appsDemo',
  rootAgent,
  plugins: [counterPlugin],
  contextCacheConfig: createContextCacheConfig({
    cacheIntervals: 10,
    ttlSeconds: 1800,
    minTokens: 0,
  }),
  eventsCompactionConfig: createEventsCompactionConfig({
    summarizer: eventSummarizer,
    compactionInterval: 2,
    overlapSize: 1,
  }),
  resumabilityConfig: createResumabilityConfig({isResumable: true}),
});

async function runTurnInSession(
  runner: InMemoryRunner,
  userId: string,
  sessionId: string,
  text: string,
): Promise<string> {
  let finalText = '';
  for await (const event of runner.runAsync({
    userId,
    sessionId,
    newMessage: {role: 'user', parts: [{text}]},
  })) {
    if (isFinalResponse(event)) {
      const content = stringifyContent(event);
      if (content) {
        finalText = content;
      }
    }
  }
  return finalText;
}

async function main(): Promise<void> {
  validateAppName(app.name);
  process.stdout.write(`isApp(app): ${isApp(app)}\n`);
  process.stdout.write(
    `summarizer guards: base=${isBaseEventsSummarizer(eventSummarizer)}, llm=${isLlmEventSummarizer(eventSummarizer)}\n`,
  );

  try {
    validateAppName('user');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'validation failed';
    process.stdout.write(`Reserved name rejected: ${message}\n`);
  }

  const defaultRunner = new InMemoryRunner({app});
  try {
    const session = await defaultRunner.sessionService.createSession({
      appName: defaultRunner.appName,
      userId: 'user-1',
    });
    const firstReply = await runTurnInSession(
      defaultRunner,
      session.userId,
      session.id,
      'Check application status',
    );
    const secondReply = await runTurnInSession(
      defaultRunner,
      session.userId,
      session.id,
      'Confirm deployment health',
    );
    const updatedSession = await defaultRunner.sessionService.getSession({
      appName: defaultRunner.appName,
      userId: session.userId,
      sessionId: session.id,
    });
    const compactedCount =
      updatedSession?.events.filter(isCompactedEvent).length ?? 0;
    process.stdout.write(
      `Default runner appName="${defaultRunner.appName}", cacheIntervals=${defaultRunner.contextCacheConfig?.cacheIntervals}, compactionInterval=${defaultRunner.eventsCompactionConfig?.compactionInterval}, resumable=${defaultRunner.resumabilityConfig?.isResumable}, compactedEvents=${compactedCount}, replies=["${firstReply}", "${secondReply}"]\n`,
    );
  } finally {
    await defaultRunner.close();
  }

  const customNameRunner = new InMemoryRunner({
    app,
    appName: 'customAppsDemo',
  });
  try {
    const session = await customNameRunner.sessionService.createSession({
      appName: customNameRunner.appName,
      userId: 'user-2',
    });
    const reply = await runTurnInSession(
      customNameRunner,
      session.userId,
      session.id,
      'Check overridden app name',
    );
    process.stdout.write(
      `Overridden runner appName="${customNameRunner.appName}", reply="${reply}"\n`,
    );
  } finally {
    await customNameRunner.close();
  }

  process.stdout.write(
    `Total plugin runs observed: ${counterPlugin.runCount}\n`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => {
    const message =
      error instanceof Error
        ? (error.stack ?? error.message)
        : (JSON.stringify(error) ?? 'Unknown error');
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
