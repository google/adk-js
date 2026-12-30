# Runner

The runner executes an agent for one application and yields the events the run
produces. It owns the session, the plugin callbacks, the event persistence and
the tracing span, so a caller sends a message and reads events.

## Introduction

An agent on its own answers one invocation. It does not load a conversation, it
does not store what it said, and it does not know which application it belongs
to. The runner supplies all three. It is the object an application holds, and
every other entry point into ADK, including the `adk web` development server,
reaches an agent through one.

A runner is built from an agent and a set of services. The session service is
the only required one, because a run needs somewhere to read the conversation
from and somewhere to append the new events to. The artifact, memory and
credential services are optional, and a feature that needs one fails at the
point it is used rather than at construction, so a runner without a memory
service still runs.

Two classes cover the two situations. `Runner` takes the services you pass it,
which is what a deployed application wants, because the session and artifact
stores are the parts that have to survive a restart.
[`InMemoryRunner`](#zero-setup-with-inmemoryrunner) supplies in-process
implementations of all three, which is what a test or a prototype wants.

## Get started

This example runs one turn of a conversation and collects the reply. The
session is created first, because `runAsync` reads an existing session and
throws when the identifier does not resolve.

```ts
import {InMemoryRunner, LlmAgent} from '@google/adk';

const assistant = new LlmAgent({
  name: 'travel_assistant',
  model: 'gemini-flash-latest',
  instruction: 'Answer questions about the travel plans of the user.',
});

const runner = new InMemoryRunner({agent: assistant, appName: 'travel'});

const session = await runner.sessionService.createSession({
  appName: 'travel',
  userId: 'user_1',
});

let reply = '';
for await (const event of runner.runAsync({
  userId: 'user_1',
  sessionId: session.id,
  newMessage: {role: 'user', parts: [{text: 'Where am I staying in Lisbon?'}]},
})) {
  const text = event.content?.parts?.[0]?.text;
  if (text) {
    reply += text;
  }
}
```

## How it works

`runAsync` is an async generator, so the work happens as the caller pulls
events. A caller that stops iterating stops the run.

One call performs this sequence. Every step is visible to the caller, either as
an event or as a thrown error.

1. The message is checked when `newMessage` is provided. When `newMessage.role`
   is omitted or is not `'user'`, the runner creates a shallow copy
   `{...newMessage, role: 'user'}` without mutating the caller's object (so
   frozen messages and non-`'user'` roles are accepted safely). A message
   carrying one of the framework's own function calls
   (`adk_request_confirmation`, `adk_request_credential`, `adk_request_input`)
   is rejected, because a client may answer those questions but never raise
   them.
2. The runner loads the session from the session service. A missing session
   throws `SessionNotFoundError` with
   `Session not found: <id> (appName=<app>, userId=<user>)` unless
   `autoCreateSession: true` is set on the runner, in which case the runner
   creates it with `getOrCreateSession`. Calling `runAsync` with neither
   `newMessage` nor `invocationId` throws an error.
3. The runner resolves whether this call starts a new invocation or resumes a
   paused one (see [Resuming paused invocations](#resuming-paused-invocations)).
4. When a new message is appended, plugins see it through
   `onUserMessageCallback` and may replace it (updating
   `invocationContext.userContent` as well). The runner appends the message as
   an event authored by `user`, carrying sanitized `stateDelta` and
   `customMetadata`, and stamps `branch` (and `isolationScope` when unset and
   shared) from matching function call(s) when all `functionResponse` parts in
   the message target the same branch (leaving `branch` unset if responses span
   multiple branches). A message with no parts throws
   `No parts in the newMessage.` If a non-`functionResponse` `newMessage` is
   supplied for an `invocationId` that already has a user message (unless it is
   a plain-text reply to an unresolved `plainTextToolConfirmation` gate or
   `adk_request_input` interrupt on a resumable invocation), or when resuming a
   resumable invocation without `newMessage`, the runner skips duplicate
   user-message creation (warning when a `newMessage` was skipped) and persists
   any sanitized `stateDelta` as a content-less `user` event instead of dropping
   it.
5. The runner picks the agent that continues the conversation, described in
   [Which agent answers](#which-agent-answers), and restores the selected
   sub-agent's non-tool branch from session history when present.
6. When resuming a resumable invocation whose active agent already recorded
   `endOfAgent: true`, `runAsync` returns immediately with zero events without
   running `beforeRunCallback`, `afterRunCallback`, or the agent (any
   `onUserMessageCallback` and user-event persistence from step 4 still run when
   a `newMessage` is supplied).
7. Plugins get `beforeRunCallback`. When a plugin returns content there, the
   runner wraps it in an event authored by `model` and passes that event
   through `onEventCallback`. The runner stores the resulting event unless it
   is partial, yields it, and never starts the agent.
8. The agent runs. Each event it produces receives the active `invocationId`
   when omitted, goes through `onEventCallback`, is appended to the session
   unless it is partial, and is then yielded.
9. Plugins receive `afterRunCallback` when the started run finishes normally,
   aborts, or is closed early, including when `beforeRunCallback` returns a
   response. An execution error instead triggers the error callbacks described
   below.
10. When `eventsCompactionConfig` is configured (on the `App`, the `Runner`, or
    via `invocationContext.eventsCompactionConfig` in `beforeRunCallback`) and
    `runAsync` completed normally without aborting, the runner runs
    sliding-window event compaction and appends any compacted summary event to
    the session (discarding stale summaries on concurrent session updates).

Partial events are yielded but not stored. A streaming model emits the same
text several times as it grows, and storing every partial event would record
the same sentence repeatedly, so only the completed event reaches the session.

The invocation runs inside an OpenTelemetry span named
`invoke_workflow <entrypoint name>`. Plugin callbacks run within this telemetry
scope. Inner `runRoot`, agent `runAsync`/`runLive`, and `runNodeAsInvocation`
streams are consumed through `Aclosing` so early exit, downstream `onEventCallback`
errors, or `next()` rejections await generator `return(undefined)` cleanup, while
outer telemetry and plugin lifecycle scopes keep `yield*` delegation so errors
injected through `generator.throw(err)` reach `onRunErrorCallback` and span
error status. When the `runAsync` (or `runEphemeral`) generator finishes, including when the
caller closes it early, the runner cleans up every `BaseToolset` reachable across
the root agent, sub-agents, and workflow nodes with a 10-second per-toolset
timeout, without closing registered plugins so stateful plugins remain active
across turns. `afterRunCallback` finishes before this cleanup. Calling
`await runner.close()`, or disposing the runner via `await using runner = new
Runner(...)` (`[Symbol.asyncDispose]()` on `Runner.prototype` plus a dynamic
`Symbol.for('Symbol.asyncDispose')` forwarder that preserves subclass
overrides), cleans up all reachable toolsets and then closes all registered
plugins within `pluginCloseTimeoutMs` (default `5000` ms).

### Plugin completion and errors

`afterRunCallback` signals completion of a started plugin lifecycle, not proof
that the run succeeded. It runs once on normal completion, abort, or early
iterator close. The lifecycle starts at `beforeRunCallback`; session setup and
user-message preprocessing happen before it. An iterator that is never started,
or a run aborted before entering that lifecycle, receives no completion callback.

When an error escapes an agent's execution or lifecycle callbacks,
`onAgentErrorCallback` notifies plugins for that agent. If the error also escapes
the run lifecycle, `onRunErrorCallback` notifies plugins for the run, and
`afterRunCallback` is skipped. A parent agent can handle a child's error and
still complete the run normally. Errors handled internally as model or tool
responses do not trigger these execution-error hooks.

Both error callbacks are notifications: they do not replace the original thrown
value, and a failing error callback is logged without preventing notification of
the remaining plugins. If `afterRunCallback` itself fails, `onRunErrorCallback`
is notified. That failure propagates on normal completion; during early close or
thrown cancellation, it is logged while preserving the close or cancellation.

### The entry points

Each method answers a different question about where the conversation lives.

| Method                                                       | Use it when                                                                        |
| :----------------------------------------------------------- | :--------------------------------------------------------------------------------- |
| `runAsync({userId, sessionId, newMessage?, invocationId?})`  | The conversation has a session, and you want to run a turn or resume a paused one. |
| `runDebug(userMessages, options?)`                           | You are prototyping locally and want multi-turn output printed and collected.      |
| `runEphemeral({userId, newMessage})`                         | The turn is a one-off. The runner creates a session and deletes it in a `finally`. |
| `runLive({userId, sessionId, liveRequestQueue})`             | The conversation is bidirectional streaming audio or text. Experimental.           |
| `rewindAsync({userId, sessionId, rewindBeforeInvocationId})` | You want to roll session state and artifacts back before a target invocation.      |
| `close()`                                                    | You want to clean up reachable toolsets and close registered plugins within `pluginCloseTimeoutMs`. |
| `[Symbol.asyncDispose]()`                                    | You manage runner lifetime with `await using runner = new Runner(...)`.            |

`runAsync` also takes optional `invocationId`, `stateDelta`, `runConfig`,
`abortSignal`, and `customMetadata`.
`newMessage` is optional on `runAsync` when resuming a paused resumable
invocation with `invocationId`. `runEphemeral` requires `newMessage` and takes
the same options except `sessionId`, `invocationId`, and `abortSignal`. It
deletes its session on every exit path, including the error path, so nothing
accumulates when it is called in a loop. It does not return the identifier of
the session it created, so the conversation cannot be read back after the
generator finishes.

`runLive` differs from `runAsync` in four ways:

- It creates the session when it does not exist (`getOrCreateSession`).
- It defaults `runConfig.responseModalities` to `[Modality.AUDIO]` when unset or
  empty. `createRunConfig()` defaults `inputAudioTranscription` to a fresh `{}`
  object and defaults `outputAudioTranscription` to a fresh `{}` object when
  audio output is enabled (`supportCfc` is not `true` and `responseModalities`
  is unset, empty, or includes `Modality.AUDIO`); pass `undefined` explicitly
  to opt out. When the root agent has `subAgents`, `runLive` preserves explicit
  `undefined` opt-outs and logs a warning instead of overwriting `runConfig`,
  because a transferred agent may lack spoken context without transcription.
- It does not store model media events carrying raw inline bytes (`audio/`,
  `video/` or `image/` MIME types). They are yielded, but kept out of the
  session so it does not fill with audio. Transcriptions, tool calls and
  `fileData` references are stored.
- It accepts `liveSessionResumptionHandle`, a handle from an earlier `runLive`
  on the same conversation, so the server restores its own state instead of
  the client replaying history.

### Resuming paused invocations

When `resumabilityConfig.isResumable` is `true`, an invocation that pauses on an
unresolved long-running tool call (or confirmation request) can be resumed in
either of two ways:

- Pass `invocationId` to `runAsync`, optionally omitting `newMessage`. The
  runner restores the invocation's original user message (including multimodal
  messages whose first part is not text), persists any sanitized `stateDelta` as
  a content-less user event when `newMessage` is omitted (or when a duplicate
  non-`functionResponse` `newMessage` is skipped with a warning), calls
  `populateInvocationAgentStates()`, and returns zero events immediately if the
  active agent already recorded `endOfAgent: true`. Passing `invocationId` on a
  resumable app always enters resumption and requires a non-empty session;
  passing a caller-chosen `invocationId` with `newMessage` on an empty session
  throws `Session <id> has no events to resume.`
- Send a `newMessage` containing `functionResponse` parts matching the paused
  call(s). For agent roots, the runner infers `invocationId` strictly from the
  matching function call in session history (throwing if any response lacks an
  `id`, matches no call, matches a call event without an `invocationId`, or
  spans multiple invocations, and warning if an explicit `invocationId`
  disagrees) and stamps the user event with the call's `branch` and
  `isolationScope` when all matched calls share a branch (leaving `branch` unset
  if a message spans multiple branches). When resuming paused `LlmAgent` sibling
  branches inside a `ParallelAgent`, send a separate `runAsync` call per branch
  (one branch per message), because `LlmAgent` history reconstruction expects
  each response event to answer calls from a single call event and
  `determineAgentForResumption` rejects multi-agent response messages on
  resumable apps.

When `resumabilityConfig.isResumable` is `false`, `runAsync` requires
`newMessage`. For agent roots, if `newMessage` carries function responses that
unambiguously match a single prior invocation, the runner reuses that
`invocationId` leniently; otherwise it uses the provided `invocationId` (even on
an empty session) or generates a new one. Workflow roots always require
`newMessage` (rejecting `invocationId`-only calls without `newMessage`), ignore
and warn on any caller-supplied `invocationId`, and do not infer `invocationId`
from `functionResponse` parts on either resumable or non-resumable runners, so
each turn receives a fresh `invocationId` for workflow run delimiting. If an
explicit `invocationId` is supplied with a non-`functionResponse` `newMessage`
and that `invocationId` already has a user message in the session, the runner
logs a warning, skips `onUserMessageCallback` and duplicate user-event append
(keeping the original user message in session history while setting
`invocationContext.userContent` to `newMessage`), and persists any sanitized
`stateDelta` as a content-less user event.

### Which agent answers

A conversation with sub-agents does not always restart at the root. Before the
agent runs, the runner reads the session and picks, in order:

1. When the last event answers a function call, the agent that made that call.
   A function response the user sends always routes there, so a sub-agent that
   asked for a credential or a long-running result gets the answer even without
   resumability. A function response written by an agent routes there only with
   `resumabilityConfig.isResumable` set. A call that an abort closed is not
   resumed: when the last event, or the newest event not from the user, is an
   abort event, this step is skipped. When the answers resolve to calls from
   more than one agent, the run throws with `isResumable` set, because no single
   agent can be resumed; without it, this step is skipped.
2. Otherwise, walking back from the newest event, the author of the most recent
   non-user event, when it is the root, or when it is an `LlmAgent` whose
   ancestors are all `LlmAgent`s with `disallowTransferToParent` unset. An
   author not in the agent tree is skipped.
3. Otherwise, the root agent.

The same logic is exported as `determineAgentForResumption` and
`isRoutableLlmAgent`, for a caller that needs to predict the choice.

### Quick experimentation with `runDebug`

`await runner.runDebug(userMessages, options?)` (`RunDebugOptions`) runs one
prompt or a `readonly string[]` of prompts sequentially for quick local
experimentation, creates or reuses a debug session (`userId: 'debug_user_id'`,
`sessionId: 'debug_session_id'` by default), and returns all collected `Event`
objects as `Promise<Event[]>`.

```ts
const events = await runner.runDebug(['Hello!', 'What can you help me with?'], {
  verbose: true,
});
```

- **Session reuse and concurrency:** `runDebug` checks
  `sessionService.getSession` and creates the session if missing, recovering
  from a concurrent `AlreadyExistsError` by reading the existing session back.
- **Output:** Unless `quiet: true` is set, session status
  (`Created new session: <id>` or `Continue session: <id>`), each prompt
  (`User > <message>`), and each streamed `Event` are written to `console.log`
  (`verbose: true` includes tool calls, tool responses, code execution, media
  parts, and thoughts).
- **Forwarding and cleanup:** `runConfig` and `abortSignal` are forwarded to
  each `runAsync` call, `abortSignal` is checked before each turn, and each
  `runAsync` async generator is closed deterministically on normal completion or
  error. Use `runAsync` directly for production workloads that require
  incremental streaming or custom error handling.

### Rewinding a session

`await runner.rewindAsync({userId, sessionId, rewindBeforeInvocationId})` (`RewindAsyncParams`) rolls a session back to the point before the first event of `rewindBeforeInvocationId` and appends a rewind marker event authored by `'user'` carrying `actions.rewindBeforeInvocationId`, `stateDelta`, and `artifactDelta`.

```ts
await runner.rewindAsync({
  userId: 'user_1',
  sessionId: session.id,
  rewindBeforeInvocationId: targetInvocationId,
});
```

- **State rollback:** Session-scoped keys changed at or after the target invocation are restored to their pre-rewind values (skipping deeply equal values), and session-scoped keys added only by undone events are cleared to `null`. Untouched initial state from `createSession` and `app:`, `user:`, and `temp:` keys stay unchanged.
- **Artifact rollback:** When `artifactService` is configured, changed session-scoped artifacts are loaded at their pre-rewind versions via `loadArtifact` and saved as new versions, with their `customMetadata`, via `saveArtifact`. Artifacts created at or after the target invocation (or missing their pre-rewind version in storage) receive an empty `application/octet-stream` tombstone so `loadArtifact` treats them as absent, while `user:` artifacts are skipped.
- **Routing and history:** Subsequent `runAsync` calls ignore rewound invocations during prompt building, agent resumption (`determineAgentForResumption`), function-response invocation inference, initial user-message lookup, sub-agent branch restoration, agent-state reconstruction, pause detection, and post-invocation compaction. Resumable `runAsync` rejects resuming a rewound invocation or a session whose events were all rewound.
- **Errors:** Missing `appName` throws an `Error`. Missing sessions always throw `SessionNotFoundError` without auto-creation even when `autoCreateSession: true` is set. Empty, unknown, already-rewound, or rewind-marker `rewindBeforeInvocationId` values throw `InvocationNotFoundError` (a `NotFoundError` subclass guarded by `isInvocationNotFoundError`).

### Archiving a finished conversation

The runner has no archiving method of its own. Hand the finished session to the
memory service with `addSessionToMemory`, which makes its events searchable
through `searchMemory`. This is what turns a session that has ended into
something a later conversation can recall.

```ts
await runner.memoryService!.addSessionToMemory(session);

const {memories} = await runner.memoryService!.searchMemory({
  appName: 'travel',
  userId: 'user_1',
  query: 'Lisbon',
});
```

Two properties are worth knowing before you call it.

A rejection from the memory service reaches the caller unchanged. An ingest
that fails is a conversation that is silently unsearchable later, so the error
is not swallowed.

The session is not mutated and not deleted. `addSessionToMemory` reads it, and
calling it twice ingests it twice, which the memory service is expected to
tolerate.

### Zero setup with InMemoryRunner

`InMemoryRunner` is a `Runner` that constructs an `InMemoryArtifactService`, an
`InMemorySessionService` and an `InMemoryMemoryService` for you, and defaults
`appName` to `'InMemoryRunner'`. It takes only `app`, `agent`, `appName`,
`plugins`, `resumabilityConfig`, `contextCacheConfig`, `eventsCompactionConfig`,
and `pluginCloseTimeoutMs`; the services are not replaceable.

```ts
await using runner = new InMemoryRunner({agent: assistant, appName: 'travel'});
```

Everything it stores lives in the process and disappears with it. That is the
property a test wants, because each test starts from an empty store without
cleaning up after the last one.

## Configuration options

`Runner` takes one `RunnerConfig` object. An `App` is an alternative to naming
the parts separately, not an addition to them.

| Option                   | Type                                            | Default  | Description                                                                                                                                                           |
| :----------------------- | :---------------------------------------------- | :------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app`                    | `App`                                           | none     | Supplies `appName`, `agent`, `plugins`, `contextCacheConfig`, `eventsCompactionConfig`, and `resumabilityConfig` from one object.                                     |
| `appName`                | `string`                                        | none     | The application name. Required when `app` is absent.                                                                                                                  |
| `agent`                  | `RunnableNode`                                  | none     | The root agent or workflow. Required when `app` is absent.                                                                                                            |
| `plugins`                | `BasePlugin[]`                                  | `[]`     | Callbacks applied across every agent in the run.                                                                                                                      |
| `sessionService`         | `BaseSessionService`                            | required | Where conversations are read and appended.                                                                                                                            |
| `artifactService`        | `BaseArtifactService \| SessionArtifactService` | none     | Where binary parts of a message are stored.                                                                                                                           |
| `memoryService`          | `BaseMemoryService`                             | none     | Where a finished session is archived with `addSessionToMemory`.                                                                                                       |
| `credentialService`      | `BaseCredentialService`                         | none     | Where tools store exchanged authentication credentials.                                                                                                               |
| `resumabilityConfig`     | `ResumabilityConfig`                            | none     | Forwarded to `InvocationContext` in `runAsync` and `runLive` so `LlmAgent`, `SequentialAgent`, `ParallelAgent`, and `LoopAgent` pause on unresolved calls and resume. |
| `contextCacheConfig`     | `ContextCacheConfig`                            | none     | Normalized by `createContextCacheConfig` (`RangeError` on invalid bounds) and forwarded to `InvocationContext.contextCacheConfig` in `runAsync` and `runLive`.        |
| `eventsCompactionConfig` | `EventsCompactionConfig`                        | none     | Normalized by `createEventsCompactionConfig` and used to run sliding-window event compaction after `runAsync` invocations complete.                                   |
| `autoCreateSession`      | `boolean`                                       | `false`  | Whether `runAsync` creates a missing session instead of throwing `SessionNotFoundError`.                                                                              |
| `pluginCloseTimeoutMs`   | `number`                                        | `5000`   | Timeout in milliseconds for closing registered plugins in `Runner.close()`, forwarded to `PluginManagerOptions.closeTimeoutMs` (positive finite number up to `2147483647`). |

When both `app` and individual fields are provided, an explicit `appName` overrides `app.name`, while `app.rootAgent`, `app.contextCacheConfig`, `app.eventsCompactionConfig`, and `app.resumabilityConfig` take precedence over `agent`, `contextCacheConfig`, `eventsCompactionConfig`, and `resumabilityConfig`. Plugins are concatenated: the runner registers `app.plugins` first, followed by `plugins` from the runner configuration. A runner built with neither `app.rootAgent` nor `agent` throws at construction. See the [Apps guide](../apps/index.md) for `App` validation, `ContextCacheConfig`, `EventsCompactionConfig`, and CLI discovery rules.

`sessionService` is the one service a run cannot proceed without. `runAsync`
calls `getSession` before anything else and `appendEvent` after every
non-partial event, so the service decides both what the agent sees as history
and what survives the call.

`artifactService` is what makes a binary part of a message storable. A
`BaseArtifactService` is wrapped per run so the agent sees it scoped to the
current app, user and session. Prefer registering `SaveFilesAsArtifactsPlugin`
over the deprecated `runConfig.saveInputBlobsAsArtifacts` option (which still
defaults to `false` and remains supported for backward compatibility): when
`invocationContext.artifactService` is present and
`runConfig.saveInputBlobsAsArtifacts` is `true`, `runAsync` logs a deprecation
warning once per `Runner` instance pointing to `SaveFilesAsArtifactsPlugin`,
saves each `inlineData` part of the incoming message under its `displayName` (or
`artifact_<invocationId>_<index>` when it has none), and replaces it in the
stored message with `[Uploaded Artifact: "<name>"]` plus an optional `fileData`
part when the saved version exposes a `gs:`, `http:` or `https:` canonical URI.
When `invocationContext.artifactService` is absent, both artifact saving and
the warning are skipped. A part that fails to save is logged and kept inline.

`memoryService` is passed to the invocation context, so a memory tool the agent
calls searches the same store you archive a finished session to with
`addSessionToMemory`.

`runConfig.supportCfc` (default `false`) enables compositional function calling
for an `LlmAgent` root. The runner throws `CFC is not supported for model: ...`
unless the model is Gemini 2 or later, and sets the agent's `codeExecutor` to a
`BuiltInCodeExecutor` when it is not one already.

## Advanced applications

Two configurations change what the runner does rather than which services it
uses.

### Running a workflow instead of an agent

`agent` accepts any runnable node, so a `Workflow` is a valid root and the
runner drives it directly. A graph therefore needs no wrapper agent to be run,
and its events reach the session through the same path, with the same plugin
callbacks and persistence.

```ts
const runner = new InMemoryRunner({agent: myWorkflow, appName: 'pipeline'});
```

`runLive` is the exception: it throws `runLive is only supported for agents.`
when the root is a bare node.

### Cancelling a run

`runAsync` and `runLive` accept an `abortSignal`. The runner checks it between
steps and can end the generator without an error. Executing code may instead
throw a cancellation. With an aborted invocation signal, the exact signal
reason, an `AbortError`, or an `InvocationAbortedError` is recognized as
cancellation, including through wrapped causes. It still propagates to the
caller, but runs `afterRunCallback` instead of the execution-error callbacks.
An unrelated error after abort remains an error.

```ts
const controller = new AbortController();
for await (const event of runner.runAsync({
  userId: 'user_1',
  sessionId: session.id,
  newMessage: {role: 'user', parts: [{text: 'Summarize the itinerary.'}]},
  abortSignal: controller.signal,
})) {
  // Call controller.abort() from elsewhere to stop the run.
}
```

Events already appended to the session stay there. Aborting stops the run; it
does not undo it. Before the generator ends, the runner seals the aborted
invocation in session history: it answers any dangling function call with a
synthetic error `functionResponse` event, or records a plain abort event when
there is nothing to answer.

## Limitations

`runAsync` does not create a missing session by default (`autoCreateSession:
false`). A caller that has not created one yet calls `createSession` or
`getOrCreateSession` on the session service first, or sets
`autoCreateSession: true` on the runner to have `runAsync` create it.

There is no synchronous `run`. A JavaScript function cannot block on a promise,
so streaming entry points (`runAsync`, `runEphemeral`, `runLive`) are async
generators, while `runDebug` and `rewindAsync` return promises.

`runEphemeral` cannot be paired with archiving. It deletes the session when the
generator finishes and never exposes the identifier, so there is no point at
which a caller holds the session to archive it. Create the session yourself and
use `runAsync` when the conversation has to be kept.

`addSessionToMemory` archives only what the session service holds. Partial
events are never appended, so the streamed fragments of a reply are not
searchable, and the completed event that replaces them is.

`runLive` does not populate `InvocationContext.activeStreamingTools`, so a
streaming tool that expects its own `LiveRequestQueue` is not tracked.

If an undone event overwrote a session-scoped key originally passed to
`createSession`, `rewindAsync` clears that key to `null` instead of restoring
its initial value because `createSession` state is not recorded in an event.

Memory services (`InMemoryMemoryService`, `VertexAiMemoryBankService`, and
`VertexAiRagMemoryService`) currently read raw `session.events` without
filtering rewound events, so calling `addSessionToMemory` on a rewound session
makes rewound turns searchable.

`VertexAiSessionService` omits `actions.rewindBeforeInvocationId` when reloading
a session, so Vertex AI sessions lose rewind markers on reload.

## Related samples

- [`samples/runners/`](../../../samples/runners/README.md) - Archiving a
  finished conversation with `addSessionToMemory`, reading it back through a
  memory-search tool, and rewinding session state with `rewindAsync`.

## Related guides

- [Apps](../apps/index.md) - `App`, `validateAppName`, `ResumabilityConfig`,
  and `Runner` / `InMemoryRunner` integration.
