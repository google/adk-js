# Apps

An `App` is the top-level container for an agentic application in `@google/adk`. It packages a validated application name, a root agent or workflow, application-wide plugins, and an optional resumability configuration into a single object that `Runner`, `InMemoryRunner`, and the ADK CLI can consume directly:

- `App`, `AppOptions`, `isApp`, and `validateAppName` - Application container class, options interface, symbol-branded type guard, and name validator.
- `ResumabilityConfig` and `createResumabilityConfig` - Configuration controlling whether invocations pause and resume on long-running function calls.

## Introduction

Without `App`, a caller passes `appName`, `agent`, `plugins`, and `resumabilityConfig` separately to every `Runner` or `InMemoryRunner` instance. `App` consolidates those settings into one reusable definition so application code, tests, `adk run`, and `adk web` share the same root, plugins, and resumability behavior.

`App.rootAgent` is typed as `RunnableRoot` (`BaseAgent | Workflow`): a `BaseAgent` subclass (`LlmAgent`, `SequentialAgent`, `ParallelAgent`, `LoopAgent`, or a custom agent) or a `Workflow` (with `asRunnableRoot` adapting node-like values at runtime).

## Get started

Create an `App` with a root `LlmAgent`, a `BasePlugin`, and `createResumabilityConfig`, then pass it to `InMemoryRunner`:

```ts
import {
  App,
  BasePlugin,
  InMemoryRunner,
  LlmAgent,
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
4. **Resumability (`resumabilityConfig`)**: `app.resumabilityConfig` takes precedence over `RunnerConfig.resumabilityConfig`.

### CLI discovery (`adk run` and `adk web`)

When the ADK CLI loads an agent module (for example `agent.ts` or `app.ts`), `AgentFile.load()` checks for an `App` export first in this order:

1. Named export `app` matching `isApp(...)`
2. Named export `rootApp` matching `isApp(...)`
3. Default export matching `isApp(...)`
4. Any other exported value matching `isApp(...)`

If no `App` export is found, `AgentFile.load()` returns the discovered `RunnableRoot` (`rootAgent`, default export, or exported `BaseAgent` or `Workflow`) directly: `adk run` runs it directly with `appName` defaulting to `rootAgent.name`, and `adk web` runs it with the directory or module app name. By contrast, `AgentFile.loadApp()` wraps a discovered `RunnableRoot` in an `App` using `agent.name`. Exporting both `rootAgent` and `app` works cleanly with `adk run`, `adk web`, and direct script imports.

## Configuration options

### `AppOptions`

| Option               | Type                 | Default     | Description                                                                       |
| :------------------- | :------------------- | :---------- | :-------------------------------------------------------------------------------- |
| `name`               | `string`             | Required    | Application identifier validated by `validateAppName`. Cannot be `'user'`.        |
| `rootAgent`          | `RunnableRoot`       | Required    | Root `BaseAgent` or `Workflow` executed by the application.                       |
| `plugins`            | `BasePlugin[]`       | `[]`        | Application-wide plugins attached to every `Runner` constructed with this `App`.  |
| `resumabilityConfig` | `ResumabilityConfig` | `undefined` | Optional resumability settings controlling long-running function-call resumption. |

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

- [samples/apps/](../../../samples/apps/README.md) - Runnable offline sample demonstrating `App`, `isApp`, `validateAppName`, `createResumabilityConfig`, `BasePlugin` registration, and `InMemoryRunner` with default and overridden `appName`.

## Related guides

- [Agents](../agents/index.md) - `BaseAgent`, `LlmAgent`, orchestration agents, `RunConfig`, and `validateAgentName`.
- [Runner](../runners/index.md) - `Runner`, `InMemoryRunner`, precedence rules with `App`, and lifecycle management.
- [Plugins](../plugins/index.md) - `BasePlugin`, `PluginManager`, and callback registration through `App` and `Runner`.
