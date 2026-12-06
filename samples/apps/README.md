# Apps Sample (`App`, `isApp`, `validateAppName`, `createContextCacheConfig`, and `createResumabilityConfig`)

This sample demonstrates packaging a root `LlmAgent`, an application-wide `BasePlugin`, a `ContextCacheConfig`, and a `ResumabilityConfig` into an `App` container and running it through `InMemoryRunner`.

## Overview

`samples/apps/agent.ts` exports both `rootAgent` (`appsDemoAgent`) and `app` (`appsDemo`). When run directly via `main()`, it:

1. Checks `isApp(app)` and validates app names with `validateAppName` (including verifying that the reserved name `'user'` is rejected).
2. Runs a turn with `new InMemoryRunner({app})`, showing that `runner.appName` defaults to `app.name`, `runner.contextCacheConfig` inherits `app.contextCacheConfig`, and `runner.resumabilityConfig` inherits `app.resumabilityConfig`.
3. Runs a second turn with `new InMemoryRunner({app, appName: 'customAppsDemo'})`, showing explicit `appName` precedence while still invoking `app.plugins`.

## Running the Sample

The sample uses an offline `BaseLlm` (`DeterministicAppsLlm`), so no API key or network access is required.

Build the workspace packages and run the script directly:

```bash
npm run build
npx tsx samples/apps/agent.ts
```

Or run the exported app interactively through the ADK CLI:

```bash
npm run build
npm run sample -- samples/apps/agent.ts
```

`samples/` is not an npm workspace, so type-check it separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [Apps](../../docs/guides/apps/index.md) - `App`, `AppOptions`, `isApp`, `validateAppName`, `ContextCacheConfig`, `createContextCacheConfig`, `ResumabilityConfig`, and `createResumabilityConfig`.
- [Runner](../../docs/guides/runners/index.md) - `Runner` and `InMemoryRunner` configuration and precedence rules.
