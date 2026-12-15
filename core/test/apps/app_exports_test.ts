/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  AppOptions,
  BaseLlmConnection,
  CompactedEvent,
  Event,
  EventsCompactionConfig,
  InvocationContext,
  LlmEventSummarizerOptions,
  LlmRequest,
  LlmResponse,
} from '@google/adk';
import {
  App,
  BaseAgent,
  BaseEventsSummarizer,
  BaseLlm,
  LlmEventSummarizer,
  createContextCacheConfig,
  createEventsCompactionConfig,
  createResumabilityConfig,
  isApp,
  isBaseEventsSummarizer,
  isLlmEventSummarizer,
  validateAppName,
} from '@google/adk';
import {describe, expect, it} from 'vitest';

class DummyAgent extends BaseAgent {
  constructor(name = 'dummy_agent') {
    super({name});
  }
  protected async *runAsyncImpl(_context: InvocationContext) {}
  protected async *runLiveImpl(_context: InvocationContext) {}
}

class BarrelMockLlm extends BaseLlm {
  constructor() {
    super({model: 'gemini-flash-latest'});
  }

  override async *generateContentAsync(
    _llmRequest: LlmRequest,
  ): AsyncGenerator<LlmResponse, void> {
    yield {content: {role: 'model', parts: [{text: 'Summary'}]}};
  }

  override async connect(_llmRequest: LlmRequest): Promise<BaseLlmConnection> {
    throw new Error('Live connections are not used in this test.');
  }
}

class BarrelCustomSummarizer extends BaseEventsSummarizer {
  override async maybeSummarizeEvents(
    _events: readonly Event[],
  ): Promise<CompactedEvent | undefined> {
    return undefined;
  }
}

describe('apps/app exports from @google/adk', () => {
  it('exports App as the real class', () => {
    const app = new App({name: 'barrel_app', rootAgent: new DummyAgent()});

    expect(app.name).toBe('barrel_app');
  });

  it('exports isApp', () => {
    const app = new App({name: 'barrel_app', rootAgent: new DummyAgent()});

    expect(isApp(app)).toBe(true);
    expect(isApp({name: 'barrel_app'})).toBe(false);
  });

  it('exports validateAppName with its rules intact', () => {
    expect(() => validateAppName('barrel_app')).not.toThrow();
    expect(() => validateAppName('1_app')).toThrow(/Invalid app name '1_app'/);
    expect(() => validateAppName('user')).toThrow(
      /reserved for end-user input/,
    );
  });

  it('exports AppOptions as a type', () => {
    // `npm run ts:check` is what pins this: an unexported `AppOptions` fails
    // the annotation below at compile time, not at run time.
    const options: AppOptions = {
      name: 'barrel_app',
      rootAgent: new DummyAgent(),
    };

    expect(new App(options).name).toBe('barrel_app');
  });

  it('exports createContextCacheConfig and createResumabilityConfig for AppOptions', () => {
    const contextCacheConfig = createContextCacheConfig({ttlSeconds: 600});
    const resumabilityConfig = createResumabilityConfig({isResumable: true});
    const options: AppOptions = {
      name: 'configuredBarrelApp',
      rootAgent: new DummyAgent(),
      contextCacheConfig,
      resumabilityConfig,
    };

    const app = new App(options);
    expect(app.contextCacheConfig).toBe(contextCacheConfig);
    expect(app.resumabilityConfig).toBe(resumabilityConfig);
  });

  it('exports event compaction config, summarizer classes, type guards, and types', () => {
    const llmOptions: LlmEventSummarizerOptions = {llm: new BarrelMockLlm()};
    const llmSummarizer = new LlmEventSummarizer(llmOptions);
    const customSummarizer = new BarrelCustomSummarizer();

    expect(isBaseEventsSummarizer(llmSummarizer)).toBe(true);
    expect(isLlmEventSummarizer(llmSummarizer)).toBe(true);
    expect(isBaseEventsSummarizer(customSummarizer)).toBe(true);
    expect(isLlmEventSummarizer(customSummarizer)).toBe(false);
    expect(isBaseEventsSummarizer({})).toBe(false);
    expect(isLlmEventSummarizer({})).toBe(false);

    const eventsCompactionConfig: EventsCompactionConfig =
      createEventsCompactionConfig({
        summarizer: llmSummarizer,
        compactionInterval: 3,
        overlapSize: 1,
      });
    const app = new App({
      name: 'compactionBarrelApp',
      rootAgent: new DummyAgent(),
      eventsCompactionConfig,
    });

    expect(app.eventsCompactionConfig).toBe(eventsCompactionConfig);
  });
});
