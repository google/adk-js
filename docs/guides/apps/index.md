# Apps

An `App` is the top-level container for an agentic application in `@google/adk`. It packages a validated application name, a root agent or workflow, application-wide plugins, optional context cache settings, optional sliding-window event compaction settings, and an optional resumability configuration into a single object that `Runner`, `InMemoryRunner`, and the ADK CLI can consume directly:

- `App`, `AppOptions`, `isApp`, and `validateAppName` - Application container class, options interface, symbol-branded type guard, and name validator.
- `ContextCacheConfig`, `ResolvedContextCacheConfig`, `createContextCacheConfig`, and `formatCacheTtlString` - Context caching settings normalized, validated, and frozen for LLM agents across the app.
- `EventsCompactionConfig`, `createEventsCompactionConfig`, `BaseEventsSummarizer`, `isBaseEventsSummarizer`, `LlmEventSummarizer`, `LlmEventSummarizerOptions`, and `isLlmEventSummarizer` - Sliding-window event compaction configuration and LLM-backed event summarization.
- `ResumabilityConfig` and `createResumabilityConfig` - Configuration controlling whether invocations pause and resume on long-running function calls.

## Introduction

Without `App`, a caller passes `appName`, `agent`, `plugins`, `contextCacheConfig`, `eventsCompactionConfig`, and `resumabilityConfig` separately to every `Runner` or `InMemoryRunner` instance. `App` consolidates those settings into one reusable definition so application code, tests, `adk run`, and `adk web` share the same root, plugins, context caching, event compaction, and resumability behavior.

`App.rootAgent` is typed as `RunnableRoot` (`BaseAgent | Workflow`): a `BaseAgent` subclass (`LlmAgent`, `SequentialAgent`, `ParallelAgent`, `LoopAgent`, or a custom agent) or a `Workflow` (with `asRunnableRoot` adapting node-like values at runtime).

## Get started

Create an `App` with a root `LlmAgent`, a `BasePlugin`, `createContextCacheConfig`, `createEventsCompactionConfig`, and `createResumabilityConfig`, then pass it to `InMemoryRunner`:

```ts
import {
  App,
  BasePlugin,
  InMemoryRunner,
  LlmAgent,
  createContextCacheConfig,
  createEventsCompactionConfig,
  createResumabilityConfig,
  isApp,
  isFinalResponse,
  stringifyContent,
} from '@google/adk';

class AuditPlugin extends BasePlugin {
  constructor() {
    super('auditPlugin');
  }
}

export const rootAgent = new LlmAgent({
  name: 'supportAssistant',
  model: 'gemini-flash-latest',
  instruction: 'Answer support questions clearly and concisely.',
});

export const app = new App({
  name: 'supportPortal',
  rootAgent,
  plugins: [new AuditPlugin()],
  contextCacheConfig: createContextCacheConfig({
    cacheIntervals: 10,
    ttlSeconds: 1800,
    minTokens: 1024,
  }),
  eventsCompactionConfig: createEventsCompactionConfig({
    compactionInterval: 5,
    overlapSize: 1,
  }),
  resumabilityConfig: createResumabilityConfig({isResumable: true}),
});

export async function runSupportTurn(): Promise<string> {
  if (!isApp(app)) {
    throw new Error('Expected an App instance.');
  }

  const runner = new InMemoryRunner({app});
  const session = await runner.sessionService.createSession({
    appName: runner.appName,
    userId: 'user-1',
  });

  let reply = '';
  for await (const event of runner.runAsync({
    userId: session.userId,
    sessionId: session.id,
    newMessage: {
      role: 'user',
      parts: [{text: 'How do I reset my workspace?'}],
    },
  })) {
    if (isFinalResponse(event)) {
      reply = stringifyContent(event);
    }
  }
  await runner.close();
  return reply;
}
```

## How it works

### Name validation (`validateAppName`)

`new App(options)` calls `validateAppName(options.name)` before initializing the instance. You can also call `validateAppName` directly when checking user-supplied or configuration-file app names:

- The name must start with an ASCII letter (`a-z` or `A-Z`) and contain only letters, digits (`0-9`), underscores (`_`), and hyphens (`-`) (`^[a-zA-Z][a-zA-Z0-9_-]*$`).
- The reserved name `'user'` is rejected because `'user'` identifies end-user events in session history.

### `Runner` and `InMemoryRunner` integration

When an `App` is passed to `new Runner({app, sessionService, ...})` or `new InMemoryRunner({app, ...})`:

1. **Application name (`appName`)**: An explicit `appName` option overrides `app.name`. When `appName` is omitted, `Runner` uses `app.name`, and `InMemoryRunner` resolves `appName ?? app?.name ?? 'InMemoryRunner'`.
2. **Root runnable (`rootAgent`)**: `app.rootAgent` takes precedence over a separately supplied `agent` option. At compile time `AppOptions.rootAgent` is typed as `RunnableRoot` (`BaseAgent | Workflow`), and `new App({rootAgent})` passes it through `asRunnableRoot` (which also adapts node-like values at runtime).
3. **Plugins (`plugins`)**: `app.plugins` are registered first, followed by any extra `plugins` passed in `RunnerConfig` (`[...appPlugins, ...configPlugins]`).
4. **Context caching (`contextCacheConfig`)**: `app.contextCacheConfig` takes precedence over `RunnerConfig.contextCacheConfig` (and `InMemoryRunner`'s `contextCacheConfig`). `Runner` normalizes the resolved config with `createContextCacheConfig` and forwards it onto `InvocationContext.contextCacheConfig` in `runAsync`, `runEphemeral`, and `runLive`.
5. **Event compaction (`eventsCompactionConfig`)**: `app.eventsCompactionConfig` takes precedence over `RunnerConfig.eventsCompactionConfig` (and `InMemoryRunner`'s `eventsCompactionConfig`). `Runner` normalizes the resolved config with `createEventsCompactionConfig`, exposes it on `InvocationContext.eventsCompactionConfig` (which a plugin's `beforeRunCallback` may override), and runs post-invocation sliding-window compaction after each normally completed, non-live, non-ephemeral, non-aborted `runAsync` turn.
6. **Resumability (`resumabilityConfig`)**: `app.resumabilityConfig` takes precedence over `RunnerConfig.resumabilityConfig`.

### Sliding-window event compaction

When `eventsCompactionConfig` is configured, `Runner` inspects the session's non-isolated events after `afterRunCallback` completes on a normal `runAsync` invocation:

1. It counts distinct non-compacted `invocationId`s whose latest timestamp is strictly greater than the maximum non-subsumed `CompactedEvent.endTime`.
2. Once at least `compactionInterval` new invocations exist, it selects raw events starting `overlapSize` invocations before the first new invocation through the last new invocation, excluding prior `CompactedEvent`s.
3. It trims the candidate window to the longest prefix with no unanswered tool calls, pending confirmations, or auth requests (ignoring provably dead calls from older invocations so an orphaned call does not block future compactions).
4. It invokes `config.summarizer` — or constructs a default `LlmEventSummarizer` backed by `rootAgent.canonicalModel` when `summarizer` is omitted and `rootAgent` is an `LlmAgent` — and appends the returned `CompactedEvent` to the session. Operational summarizer errors are logged and skipped so a completed turn is not failed, and `StaleSessionError` writes are discarded cleanly.

`LlmEventSummarizer` discards a summary that has no text or that the model reports as incomplete, logs a warning, and keeps the uncompacted history. Incomplete means `turnComplete: false`, or a finish reason such as `MAX_TOKENS` or `SAFETY`. `STOP`, `FINISH_REASON_UNSPECIFIED` and a missing finish reason are accepted. It formats text, non-compaction thoughts, and tool calls/responses (truncating individual tool payloads at 2,000 characters) while skipping `adk_request_credential` events and thoughts on prior compacted summaries. When `ContentRequestProcessor` assembles later prompts, it retains every non-subsumed `CompactedEvent` ordered by `endTime` and elides only raw events whose timestamps fall within a retained `[startTime, endTime]` range.

To customize summarization, either supply a custom `LlmEventSummarizer({llm, promptTemplate})` or subclass `BaseEventsSummarizer`:

```ts
import {
  BaseEventsSummarizer,
  type CompactedEvent,
  type Event,
  createEventsCompactionConfig,
  isBaseEventsSummarizer,
} from '@google/adk';

class CustomSummarizer extends BaseEventsSummarizer {
  override async maybeSummarizeEvents(
    events: readonly Event[],
    abortSignal?: AbortSignal,
  ): Promise<CompactedEvent | undefined> {
    if (events.length === 0 || abortSignal?.aborted) {
      return undefined;
    }
    const text = `Compacted ${events.length} events.`;
    return {
      id: `compacted-${events[0].timestamp}`,
      invocationId: events[events.length - 1].invocationId,
      author: 'user',
      timestamp: Date.now(),
      isCompacted: true,
      startTime: events[0].timestamp,
      endTime: events[events.length - 1].timestamp,
      compactedContent: text,
      content: {role: 'model', parts: [{text}]},
      actions: {
        stateDelta: {},
        artifactDelta: {},
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
      },
    };
  }
}

const summarizer = new CustomSummarizer();
if (!isBaseEventsSummarizer(summarizer)) {
  throw new Error('Expected a BaseEventsSummarizer instance.');
}
const config = createEventsCompactionConfig({
  summarizer,
  compactionInterval: 4,
  overlapSize: 1,
});
```

Use `isBaseEventsSummarizer(obj)` and `isLlmEventSummarizer(obj)` for cross-package type checks.

### CLI discovery (`adk run` and `adk web`)

When the ADK CLI loads an agent module (for example `agent.ts` or `app.ts`), `AgentFile.load()` checks for an `App` export first in this order:

1. Named export `app` matching `isApp(...)`
2. Named export `rootApp` matching `isApp(...)`
3. Default export matching `isApp(...)`
4. Any other exported value matching `isApp(...)`

If no `App` export is found, `AgentFile.load()` returns the discovered `RunnableRoot` (`rootAgent`, default export, or exported `BaseAgent` or `Workflow`) directly: `adk run` runs it directly with `appName` defaulting to `rootAgent.name`, and `adk web` runs it with the directory or module app name. By contrast, `AgentFile.loadApp()` wraps a discovered `RunnableRoot` in an `App` using `agent.name`. Exporting both `rootAgent` and `app` works cleanly with `adk run`, `adk web`, and direct script imports.

## Configuration options

### `AppOptions`

| Option                   | Type                     | Default     | Description                                                                                              |
| :----------------------- | :----------------------- | :---------- | :------------------------------------------------------------------------------------------------------- |
| `name`                   | `string`                 | Required    | Application identifier validated by `validateAppName`. Cannot be `'user'`.                               |
| `rootAgent`              | `RunnableRoot`           | Required    | Root `BaseAgent` or `Workflow` executed by the application.                                              |
| `plugins`                | `BasePlugin[]`           | `[]`        | Application-wide plugins attached to every `Runner` constructed with this `App`.                         |
| `contextCacheConfig`     | `ContextCacheConfig`     | `undefined` | Optional context cache configuration normalized by `createContextCacheConfig` for LLM agents in the app. |
| `eventsCompactionConfig` | `EventsCompactionConfig` | `undefined` | Optional sliding-window event compaction configuration normalized by `createEventsCompactionConfig`.     |
| `resumabilityConfig`     | `ResumabilityConfig`     | `undefined` | Optional resumability settings controlling long-running function-call resumption.                        |

### `ContextCacheConfig`

`createContextCacheConfig(params)` validates a `ContextCacheConfig` object and returns a frozen `ResolvedContextCacheConfig` (`App.contextCacheConfig`). Invalid numeric bounds or non-safe integers throw `RangeError`, non-plain-object inputs or circular `createHttpOptions` references throw `TypeError`, and unrecognized option keys throw `Error`:

| Option              | Type          | Default     | Description                                                                                           |
| :------------------ | :------------ | :---------- | :---------------------------------------------------------------------------------------------------- |
| `cacheIntervals`    | `number`      | `10`        | Maximum invocations (`1` to `100` integer) to reuse an explicit cache before refreshing it.           |
| `ttlSeconds`        | `number`      | `1800`      | Time-to-live for cached content in seconds (positive safe integer).                                   |
| `minTokens`         | `number`      | `0`         | Minimum prior-request prompt token count required to enable caching (non-negative safe integer).      |
| `createHttpOptions` | `HttpOptions` | `undefined` | Optional `@google/genai` `HttpOptions` deeply cloned and frozen for explicit server-side cache calls. |

### `EventsCompactionConfig`

`createEventsCompactionConfig(params)` validates an `EventsCompactionConfig` object and returns a frozen configuration object (`App.eventsCompactionConfig`). Non-integer or out-of-range counts throw `RangeError`, non-plain-object inputs or invalid `summarizer` values throw `TypeError`, and unrecognized option keys throw `Error`:

| Option               | Type                   | Default     | Description                                                                                                          |
| :------------------- | :--------------------- | :---------- | :------------------------------------------------------------------------------------------------------------------- |
| `compactionInterval` | `number`               | Required    | Number of new completed invocations since the last compacted range that triggers compaction (integer `>= 1`).        |
| `overlapSize`        | `number`               | Required    | Number of preceding invocations to include before the first new invocation for context overlap (integer `>= 0`).     |
| `summarizer`         | `BaseEventsSummarizer` | `undefined` | Optional event summarizer; defaults to `LlmEventSummarizer` using `rootAgent.canonicalModel` for an `LlmAgent` root. |

### `LlmEventSummarizerOptions`

`new LlmEventSummarizer(options)` constructs an LLM-backed `BaseEventsSummarizer`. Non-`BaseLlm` `llm` values or non-string `promptTemplate` values throw `TypeError`:

| Option           | Type      | Default     | Description                                                                                                                 |
| :--------------- | :-------- | :---------- | :-------------------------------------------------------------------------------------------------------------------------- |
| `llm`            | `BaseLlm` | Required    | The `BaseLlm` instance invoked with non-streaming `generateContentAsync` to summarize the event window.                     |
| `promptTemplate` | `string`  | `undefined` | Optional prompt template containing `{conversation_history}`. Uses the built-in summarization prompt when omitted or empty. |

### `ResumabilityConfig`

`createResumabilityConfig(params)` creates a `ResumabilityConfig` with defaults filled in:

| Option        | Type      | Default | Description                                                                       |
| :------------ | :-------- | :------ | :-------------------------------------------------------------------------------- |
| `isResumable` | `boolean` | `false` | Enables invocation resumption routing based on matching function-response events. |

## Advanced applications

### Wrapping a `Workflow` in an `App`

Because `AppOptions.rootAgent` accepts any `RunnableRoot`, a `Workflow` can serve directly as an application root without a wrapper agent:

```ts
import {App, InMemoryRunner, Workflow, node} from '@google/adk';

const reviewWorkflow = new Workflow({
  name: 'reviewWorkflow',
  edges: [['START', node(() => 'Review complete.', {name: 'reviewStep'})]],
});

export const workflowApp = new App({
  name: 'reviewApp',
  rootAgent: reviewWorkflow,
});

export const workflowRunner = new InMemoryRunner({app: workflowApp});
```

## Related samples

- [samples/apps/](../../../samples/apps/README.md) - Runnable offline sample demonstrating `App`, `isApp`, `validateAppName`, `createContextCacheConfig`, `createEventsCompactionConfig`, `LlmEventSummarizer`, `createResumabilityConfig`, `BasePlugin` registration, and `InMemoryRunner` with sliding-window compaction and default or overridden `appName`.

## Related guides

- [Agents](../agents/index.md) - `BaseAgent`, `LlmAgent`, orchestration agents, `RunConfig`, and `validateAgentName`.
- [Models](../models/index.md) - `BaseLlm`, `ContextCacheConfig`, `GeminiContextCacheManager`, and explicit Gemini context caching.
- [Runner](../runners/index.md) - `Runner`, `InMemoryRunner`, precedence rules with `App`, and lifecycle management.
- [Plugins](../plugins/index.md) - `BasePlugin`, `PluginManager`, and callback registration through `App` and `Runner`.
