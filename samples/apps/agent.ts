/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Apps (`App`, `isApp`, `validateAppName`, `createContextCacheConfig`, and
 * `createResumabilityConfig`)
 * ../../docs/guides/apps/index.md
 *
 * Demonstrates packaging a root agent, plugins, context cache settings, and
 * resumability settings into an `App` and executing it with `InMemoryRunner`
 * without requiring an API key:
 * 1. Validating app names with `validateAppName` and checking instances with
 *    `isApp`.
 * 2. Constructing `App` with `rootAgent`, a `BasePlugin`,
 *    `createContextCacheConfig(...)`, and
 *    `createResumabilityConfig({isResumable: true})`.
 * 3. Running the app via `new InMemoryRunner({app})` so `runner.appName`,
 *    `runner.contextCacheConfig`, and `runner.resumabilityConfig` inherit from
 *    `app`.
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
  type LlmRequest,
  type LlmResponse,
  createContextCacheConfig,
  createResumabilityConfig,
  isApp,
  isFinalResponse,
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

    yield {
      content: {
        role: 'model',
        parts: [{text: `Handled request: ${prompt || 'empty prompt'}`}],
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

const counterPlugin = new InvocationCounterPlugin();

export const rootAgent = new LlmAgent({
  name: 'appsDemoAgent',
  model: new DeterministicAppsLlm(),
  description: 'Responds deterministically for the Apps guide sample.',
  instruction: 'Answer user questions concisely.',
});

export const app = new App({
  name: 'appsDemo',
  rootAgent,
  plugins: [counterPlugin],
  contextCacheConfig: createContextCacheConfig({
    cacheIntervals: 15,
    ttlSeconds: 3600,
    minTokens: 1024,
  }),
  resumabilityConfig: createResumabilityConfig({isResumable: true}),
});

async function runOneTurn(
  runner: InMemoryRunner,
  userId: string,
  text: string,
): Promise<string> {
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId,
  });

  let finalText = '';
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {role: 'user', parts: [{text}]},
  })) {
    if (isFinalResponse(event)) {
      finalText = stringifyContent(event);
    }
  }
  return finalText;
}

async function main(): Promise<void> {
  validateAppName(app.name);
  process.stdout.write(`isApp(app): ${String(isApp(app))}\n`);

  try {
    validateAppName('user');
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'validation failed';
    process.stdout.write(`Reserved name rejected: ${message}\n`);
  }

  const defaultRunner = new InMemoryRunner({app});
  try {
    const reply = await runOneTurn(
      defaultRunner,
      'user-1',
      'Check application status',
    );
    process.stdout.write(
      `Default runner appName="${defaultRunner.appName}", cacheIntervals=${String(defaultRunner.contextCacheConfig?.cacheIntervals)}, resumable=${String(defaultRunner.resumabilityConfig?.isResumable)}, reply="${reply}"\n`,
    );
  } finally {
    await defaultRunner.close();
  }

  const customNameRunner = new InMemoryRunner({
    app,
    appName: 'customAppsDemo',
  });
  try {
    const reply = await runOneTurn(
      customNameRunner,
      'user-2',
      'Check overridden app name',
    );
    process.stdout.write(
      `Overridden runner appName="${customNameRunner.appName}", reply="${reply}"\n`,
    );
  } finally {
    await customNameRunner.close();
  }

  process.stdout.write(
    `Total plugin runs observed: ${String(counterPlugin.runCount)}\n`,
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
