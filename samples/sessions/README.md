# Sessions Sample (`Session`, `State`, and `InMemorySessionService`)

This sample demonstrates how session state is scoped. One agent writes a session key, two `user:` keys, an `app:` key and a `temp:` key through `EventActions.stateDelta`, and `InMemorySessionService` stores each scope separately. It also shows `State.setDefault`, which initializes a key once.

## Overview

`SessionStateAgent` is a deterministic `BaseAgent` subclass that calls no model. On each turn it wraps `ctx.session.state` and a new `stateDelta` object in a `State`, writes through that `State`, and emits one event that carries the `stateDelta`. The delta sets:

- `turnCount`, a session key, so it counts turns in the current session only.
- `user:visits`, a user key, so it counts turns across every session of the user.
- `user:locale`, a user key that `state.setDefault('user:locale', 'en-US')` writes on the first turn of the user only. On later turns the key exists, so `setDefault` returns the stored value and adds nothing to the delta.
- `app:totalTurns`, an app key, so it counts turns across every user of the app.
- `temp:lastMessage`, a temporary key, so the session service never stores it.

The `main()` driver creates a session with the padded id `'  first-session  '`, which the service stores as `'first-session'`. It runs two turns in that session, one turn in a second session for `'user-1'`, and one turn for `'user-2'`, printing the state that `getSession` returns after each turn. In `'user-1'`'s second session, `user:visits` and `app:totalTurns` continue from the first session, `user:locale` keeps its value, `turnCount` starts again at `1`, and `temp:lastMessage` is absent everywhere. In `'user-2'`'s session, `app:totalTurns` continues from `'user-1'`, while `user:visits` and `turnCount` start at `1`. Finally, `main()` calls `listSessions({appName})` without `userId` to list sessions across both users.

## Sample Inputs

- `Hello`

  _Turn 1 of the session: every counter reads `1`, and `user:locale` is set to `en-US`._

- `Hello again`

  _Turn 2 of the same session: every counter reads `2`._

- Any message in a new session for the same user

  _`turnCount` reads `1`, while `user:visits` and `app:totalTurns` keep counting._

## Running the Sample

The sample needs nothing beyond the workspace build: no API key and no database.

Run the self-contained `InMemoryRunner` script directly to see the trimmed session id and the stored state after each turn:

```bash
npx tsx samples/sessions/agent.ts
```

Or run the exported `rootAgent` interactively through the ADK CLI after building the workspace:

```bash
npm run build
npm run sample -- samples/sessions/agent.ts
```

To use the browser UI instead, serve the file with `adk web`. From the repository, the built CLI is `dev/dist/esm/cli_entrypoint.js`:

```bash
node dev/dist/esm/cli_entrypoint.js web samples/sessions/agent.ts
```

`samples/` is not an npm workspace, so it is type-checked separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [Sessions](../../docs/guides/sessions/index.md) - `Session`, `State`, `BaseSessionService`, and the in-memory, database and Vertex AI session services.
