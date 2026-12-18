# Artifacts (`BaseArtifactService`, `InMemoryArtifactService`, `FileArtifactService`, and `GcsArtifactService`)

Artifact services in the Agent Development Kit (ADK) persist versioned binary and text payloads (`Part` objects from `@google/genai`) scoped to an application, user, and session, or shared across all of a user's sessions through the `user:` filename prefix.

All storage backends implement `BaseArtifactService` and can be resolved from a connection URI via `getArtifactServiceFromUri`:

- `InMemoryArtifactService` (`memory://`) - Stores artifacts in process memory for unit tests, local development, and ephemeral runs.
- `FileArtifactService` (`file://<path>`) - Persists versioned artifact payloads and `metadata.json` files on the local filesystem under a root directory.
- `GcsArtifactService` (`gs://<bucket>`) - Persists versioned artifacts as objects in Google Cloud Storage, loading `@google-cloud/storage` as an optional peer on first use.
- `ScopedArtifactService` (`SessionArtifactService`) - Wraps a `BaseArtifactService` with fixed `appName`, `userId`, and `sessionId` coordinates so agents and tools call `ctx.artifactService` with only a `filename`.

## Introduction

Conversation events carry small structured turns, whereas generated reports, images, audio clips, and reference files benefit from versioned storage outside the prompt history. `BaseArtifactService` assigns an incrementing zero-based integer revision (`0`, `1`, `2`, ...) every time a `filename` is saved and records the resulting `{[filename]: version}` mapping in `EventActions.artifactDelta`.

Within an agent or tool callback, ADK exposes a session-bound `SessionArtifactService` on `ctx.artifactService` (implemented by `ScopedArtifactService`). Application code outside an invocation interacts directly with `BaseArtifactService` implementations (`InMemoryArtifactService`, `FileArtifactService`, or `GcsArtifactService`), passing `{appName, userId, sessionId?}` on each request and omitting `sessionId` for user-scoped operations.

## Get started

Create an `InMemoryArtifactService`, save two revisions of a session-scoped document alongside a `user:`-scoped preference artifact, and read back specific revisions.

```ts
import {InMemoryArtifactService} from '@google/adk';

const artifactService = new InMemoryArtifactService();
const sessionScope = {
  appName: 'reporting_app',
  userId: 'user-1',
  sessionId: 'session-1',
};

const rev0 = await artifactService.saveArtifact({
  ...sessionScope,
  filename: 'quarterly_report.md',
  artifact: {text: '# Q1 Report (Draft)\nRevenue: $1.2M'},
  customMetadata: {stage: 'draft'},
});

const rev1 = await artifactService.saveArtifact({
  ...sessionScope,
  filename: 'quarterly_report.md',
  artifact: {text: '# Q1 Report (Final)\nRevenue: $1.4M'},
  customMetadata: {stage: 'final'},
});

await artifactService.saveArtifact({
  ...sessionScope,
  filename: 'user:report_theme.json',
  artifact: {text: JSON.stringify({currency: 'USD', format: 'markdown'})},
});

const draft = await artifactService.loadArtifact({
  ...sessionScope,
  filename: 'quarterly_report.md',
  version: rev0,
});
const latest = await artifactService.loadArtifact({
  ...sessionScope,
  filename: 'quarterly_report.md',
});
const versions = await artifactService.listVersions({
  ...sessionScope,
  filename: 'quarterly_report.md',
});
const keys = await artifactService.listArtifactKeys(sessionScope);
const userKeys = await artifactService.listArtifactKeys({
  appName: 'reporting_app',
  userId: 'user-1',
});

console.log('Saved revisions:', [rev0, rev1]); // [0, 1]
console.log('Draft text:', draft?.text);
console.log('Latest text:', latest?.text);
console.log('Available versions:', versions); // [0, 1]
console.log('Session + user keys:', keys); // ['quarterly_report.md', 'user:report_theme.json']
console.log('User-scoped keys only:', userKeys); // ['user:report_theme.json']
```

## How it works

1. **Zero-based revision numbering (`saveArtifact`)**: The first save for a given `{appName, userId, sessionId, filename}` tuple (or `{appName, userId, filename}` for user-scoped artifacts) stores revision `0` and returns `0`. Each subsequent save appends the next integer (`1`, `2`, ...) without overwriting prior revisions. `InMemoryArtifactService`, `GcsArtifactService`, and `FileArtifactService` validate before mutating storage that `artifact` contains valid `inlineData` (with non-nullish `data`), `text`, or `fileData` (with non-empty `fileUri`, and an in-scope `artifact://` URI when `isArtifactRef(artifact)` is true), rejecting invalid inputs with `InputValidationError`. `FileArtifactService` reserves each version atomically through an exclusive `.{version}.pending` staging directory before renaming it to `{version}`, discarding failed writes without publishing partial versions, and rejects `metadata.json` filenames and `versions` path segments on `saveArtifact` with `InputValidationError`. `InMemoryArtifactService` deep-clones stored and returned `Part` and `customMetadata` values (rejecting non-structured-cloneable values with `InputValidationError`) so caller mutations never alter persisted versions.
2. **Session vs. user namespace (`user:` prefix and optional `sessionId`)**: Filenames that start with `'user:'` (for example, `'user:report_theme.json'`) are stored under the user's namespace (`apps/{appName}/users/{userId}/artifacts/...` on disk, `{appName}/{userId}/user/...` in GCS) instead of a single session. When `sessionId` is provided, `listArtifactKeys` merges both the active session's keys and the user's `'user:'`-prefixed keys in lexicographical order, making `'user:'` artifacts readable from every session belonging to that `userId`. When `sessionId` is omitted (`undefined`), `listArtifactKeys({appName, userId})` returns only user-scoped keys across `InMemoryArtifactService`, `GcsArtifactService`, and `FileArtifactService`. For `saveArtifact`, `loadArtifact`, `deleteArtifact`, `listVersions`, `listArtifactVersions`, and `getArtifactVersion`, `InMemoryArtifactService` and `GcsArtifactService` accept an omitted `sessionId` for `'user:'`-prefixed filenames and reject an omitted or empty `sessionId` with `InputValidationError` for session-scoped filenames, whereas `FileArtifactService` stores omitted-`sessionId` artifacts in the app-scoped user namespace (`apps/{appName}/users/{userId}/artifacts/`) and rejects an explicit empty string `sessionId: ''` with `InputValidationError`.
3. **Loading latest or pinned revisions (`loadArtifact`)**: Leaving `version` as `undefined` loads the highest revision number for `filename`. Passing an explicit `version: number` retrieves that historical snapshot. If the artifact or version does not exist, `loadArtifact` resolves to `undefined` (`InMemoryArtifactService` and `FileArtifactService` also return `undefined` for negative or non-integer versions, while `GcsArtifactService` rejects them with `InputValidationError`). Across `InMemoryArtifactService`, `GcsArtifactService`, and `FileArtifactService`, empty text (`{text: ''}`) and explicitly empty non-tombstone `inlineData` (for example `{inlineData: {data: '', mimeType: 'application/pdf'}}`) round-trip as saved, `inlineData.displayName` and `fileData.displayName` are preserved, and rewind tombstones (`{inlineData: {mimeType: 'application/octet-stream', data: ''}}` with no other fields) resolve to `undefined`. `FileArtifactService` decodes text payloads with strict UTF-8 and returns `undefined` when corrupted metadata leaves a binary payload unreadable as UTF-8.
4. **Version metadata inspection (`listArtifactVersions`, `getArtifactVersion`)**: `BaseArtifactService` exposes `listArtifactVersions` and `getArtifactVersion`, returning `ArtifactVersion` records carrying `version`, `canonicalUri`, `createTime` (Unix timestamp in milliseconds), `mimeType`, and `customMetadata`. `InMemoryArtifactService` populates `createTime` via `Date.now()` and records `mimeType` for `inlineData`, `text` (`'text/plain'`), and external `fileData` (leaving `mimeType` `undefined` for `artifact://` references). `FileArtifactService` writes compact single-line camelCase `metadata.json` with `createTime` (`Date.now()`), defaults `customMetadata` to `{}`, derives `file://` `canonicalUri` from storage layout on read, and resolves `listArtifactVersions` metadata concurrently. `GcsArtifactService` populates `createTime` from GCS `timeCreated`, strips reserved internal bookkeeping keys (`adkDisplayName`, `adkIsText`, `adkFileUri`, `adkFileMimeType`, and legacy `file_uri`) on save and read, preserves `fileData.displayName`, and resolves `listArtifactVersions` metadata concurrently.
5. **Session-scoped delegation (`ctx.artifactService`)**: When `Runner` constructs an `InvocationContext`, it wraps the configured `BaseArtifactService` in a `ScopedArtifactService` implementing `SessionArtifactService` (identifiable via `isSessionArtifactService`). Inside `BaseAgent.runAsyncImpl` or tool callbacks, callers pass `{filename, artifact, customMetadata?}` to `ctx.artifactService.saveArtifact(...)` without repeating `appName`, `userId`, or `sessionId`, and then record `{[filename]: revision}` on `EventActions.artifactDelta`.

## Configuration options

### `SaveArtifactRequest` (`BaseArtifactService.saveArtifact`)

| Property         | Type                      | Default     | Description                                                                                                                                       |
| :--------------- | :------------------------ | :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------ |
| `appName`        | `string`                  | Required    | Application identifier partitioning storage.                                                                                                      |
| `userId`         | `string`                  | Required    | User identifier owning the session or `user:` namespace.                                                                                          |
| `sessionId`      | `string`                  | `undefined` | Optional session identifier. Required for non-`user:` filenames on `InMemoryArtifactService` and `GcsArtifactService`; omit for user-scoped runs. |
| `filename`       | `string`                  | Required    | Artifact key; prefix with `'user:'` to share across all sessions for `userId`.                                                                    |
| `artifact`       | `Part`                    | Required    | `@google/genai` `Part` payload containing `text`, `inlineData`, or `fileData`.                                                                    |
| `customMetadata` | `Record<string, unknown>` | `undefined` | Optional key-value metadata persisted alongside the artifact version (must be structured-cloneable for `InMemoryArtifactService`).                |

### `LoadArtifactRequest` (`BaseArtifactService.loadArtifact` and `getArtifactVersion`)

| Property    | Type     | Default     | Description                                                               |
| :---------- | :------- | :---------- | :------------------------------------------------------------------------ |
| `appName`   | `string` | Required    | Application identifier.                                                   |
| `userId`    | `string` | Required    | User identifier.                                                          |
| `sessionId` | `string` | `undefined` | Optional session identifier; omit to target user-scoped artifacts.        |
| `filename`  | `string` | Required    | Artifact filename to retrieve.                                            |
| `version`   | `number` | `undefined` | Zero-based revision to load; when `undefined`, loads the latest revision. |

### `ListArtifactKeysRequest`, `DeleteArtifactRequest`, and `ListVersionsRequest`

| Property    | Type     | Default     | Description                                                                                     |
| :---------- | :------- | :---------- | :---------------------------------------------------------------------------------------------- |
| `appName`   | `string` | Required    | Application identifier.                                                                         |
| `userId`    | `string` | Required    | User identifier.                                                                                |
| `sessionId` | `string` | `undefined` | Optional session identifier. Omit on `listArtifactKeys` to list only user-scoped artifact keys. |
| `filename`  | `string` | Required    | Artifact filename for `DeleteArtifactRequest` and `ListVersionsRequest`.                        |

### `SessionArtifactService` (`ctx.artifactService`)

| Method                 | Request / Parameter Type                                               | Return Type                             | Description                                                                          |
| :--------------------- | :--------------------------------------------------------------------- | :-------------------------------------- | :----------------------------------------------------------------------------------- |
| `saveArtifact`         | `SessionSaveArtifactRequest` (`{filename, artifact, customMetadata?}`) | `Promise<number>`                       | Saves a new revision scoped to the active session and returns its revision number.   |
| `loadArtifact`         | `SessionLoadArtifactRequest` (`{filename, version?}`)                  | `Promise<Part \| undefined>`            | Loads the latest or specified revision from the active session or `user:` namespace. |
| `listArtifactKeys`     | `()` (no arguments)                                                    | `Promise<string[]>`                     | Lists sorted session-scoped and `user:`-scoped filenames visible to the session.     |
| `deleteArtifact`       | `filename: string`                                                     | `Promise<void>`                         | Deletes all revisions of `filename` in the active scope.                             |
| `listVersions`         | `filename: string`                                                     | `Promise<number[]>`                     | Lists ascending integer revisions (`[0, 1, ...]`) for `filename`.                    |
| `listArtifactVersions` | `filename: string`                                                     | `Promise<ArtifactVersion[]>`            | Lists `ArtifactVersion` metadata objects for every revision of `filename`.           |
| `getArtifactVersion`   | `SessionLoadArtifactRequest` (`{filename, version?}`)                  | `Promise<ArtifactVersion \| undefined>` | Returns the `ArtifactVersion` metadata for the specified or latest revision.         |

### `ArtifactVersion` properties

| Property         | Type                      | Default     | Description                                                                                                                                                    |
| :--------------- | :------------------------ | :---------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`        | `number`                  | Required    | Zero-based integer revision assigned by `saveArtifact`.                                                                                                        |
| `canonicalUri`   | `string`                  | `undefined` | Storage URI (`memory://...`, `file://...`, or public GCS blob URL).                                                                                            |
| `customMetadata` | `Record<string, unknown>` | `undefined` | Caller-supplied metadata stored with the revision (excluding internal GCS bookkeeping keys).                                                                   |
| `createTime`     | `number`                  | `undefined` | Unix timestamp in milliseconds when the version was created (`Date.now()` or GCS `timeCreated`). Other ADK language implementations may store seconds instead. |
| `mimeType`       | `string`                  | `undefined` | Content MIME type (`inlineData.mimeType`, `'text/plain'` for text, or external `fileData.mimeType`).                                                           |

### Artifact URI utilities (`GetArtifactUriParams`, `ParsedArtifactUri`)

| Symbol                 | Kind        | Signature / Properties                                                                                                                  | Description                                                                                  |
| :--------------------- | :---------- | :-------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------- |
| `getArtifactUri`       | `function`  | `(params: GetArtifactUriParams) => string`                                                                                              | Builds a session-scoped or user-scoped `artifact://` URI.                                    |
| `parseArtifactUri`     | `function`  | `(uri: string) => ParsedArtifactUri \| undefined`                                                                                       | Parses an `artifact://` URI (including `/` in identifiers/filenames) or returns `undefined`. |
| `isArtifactRef`        | `function`  | `(artifact: Part) => artifact is Part & {fileData: {fileUri: string}}`                                                                  | Type guard returning `true` when `artifact.fileData.fileUri` starts with `'artifact://'`.    |
| `GetArtifactUriParams` | `interface` | `{appName: string; userId: string; filename: string; version: number; sessionId?: string}`                                              | Options accepted by `getArtifactUri`; omit or pass `''` for `sessionId` for user scope.      |
| `ParsedArtifactUri`    | `interface` | `{readonly appName: string; readonly userId: string; readonly sessionId?: string; readonly filename: string; readonly version: number}` | Parsed components returned by `parseArtifactUri`.                                            |

## Advanced applications

### Referencing existing artifacts with `artifact://` URIs

Use `getArtifactUri`, `isArtifactRef`, and `parseArtifactUri` to store an alias pointing to an existing artifact version instead of duplicating its payload. `InMemoryArtifactService`, `FileArtifactService`, and `GcsArtifactService` validate scope on `saveArtifact` (`appName`, `userId`, and `sessionId` for session-scoped URIs) and dereference chains recursively on `loadArtifact` up to 5 hops, throwing `InputValidationError` on scope escapes or cycles.

```ts
import {
  getArtifactUri,
  InMemoryArtifactService,
  isArtifactRef,
  parseArtifactUri,
} from '@google/adk';

const service = new InMemoryArtifactService();
const scope = {appName: 'myApp', userId: 'user-1', sessionId: 'session-1'};

const rev = await service.saveArtifact({
  ...scope,
  filename: 'source.txt',
  artifact: {text: 'Shared content'},
});

const uri = getArtifactUri({
  ...scope,
  filename: 'source.txt',
  version: rev,
});
const refPart = {fileData: {fileUri: uri, mimeType: 'text/plain'}};
console.log(isArtifactRef(refPart), parseArtifactUri(uri));

await service.saveArtifact({
  ...scope,
  filename: 'alias.txt',
  artifact: refPart,
});

const resolved = await service.loadArtifact({...scope, filename: 'alias.txt'});
console.log(resolved?.text); // 'Shared content'
```

### Persisting artifacts locally with `FileArtifactService`

Use `FileArtifactService` when artifact revisions and metadata must survive process restarts on local disk, organized under `apps/{appName}/users/{userId}/`.

```ts
import {FileArtifactService} from '@google/adk';

const fileStore = new FileArtifactService('/tmp/adk-artifacts');
const scope = {appName: 'reportingApp', userId: 'user-1', sessionId: 'sess-1'};

await fileStore.saveArtifact({
  ...scope,
  filename: 'summary.md',
  artifact: {text: '# Summary\nPersisted on disk.'},
  customMetadata: {format: 'markdown'},
});

const reloaded = await new FileArtifactService(
  '/tmp/adk-artifacts',
).loadArtifact({
  ...scope,
  filename: 'summary.md',
});
const meta = await fileStore.getArtifactVersion({
  ...scope,
  filename: 'summary.md',
});
console.log(reloaded?.text, meta?.createTime, meta?.canonicalUri);
```

### Selecting a backend from a URI with `getArtifactServiceFromUri`

Use `getArtifactServiceFromUri` to switch between in-memory, local disk, and Google Cloud Storage backends via configuration strings without changing application code.

```ts
import {getArtifactServiceFromUri} from '@google/adk';

const memoryStore = getArtifactServiceFromUri('memory://');
const fileStore = getArtifactServiceFromUri('file:///tmp/adk-artifacts');
const gcsStore = getArtifactServiceFromUri('gs://my-adk-artifacts-bucket');
```

### Emitting `artifactDelta` from a custom `BaseAgent`

When an agent writes an artifact through `ctx.artifactService`, capture the returned revision number and attach it to `EventActions.artifactDelta` only when `ctx.artifactService` is configured.

```ts
import {
  BaseAgent,
  createEvent,
  createEventActions,
  Event,
  InvocationContext,
} from '@google/adk';

export class ReportWriterAgent extends BaseAgent {
  constructor() {
    super({name: 'report_writer_agent'});
  }

  protected override async *runAsyncImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    const artifactDelta: Record<string, number> = {};
    if (ctx.artifactService) {
      const rev = await ctx.artifactService.saveArtifact({
        filename: 'summary.txt',
        artifact: {text: `Summary for ${ctx.appName}`},
      });
      artifactDelta['summary.txt'] = rev;
    }

    yield createEvent({
      invocationId: ctx.invocationId,
      author: this.name,
      content: {role: 'model', parts: [{text: 'Saved summary.txt.'}]},
      actions: createEventActions({artifactDelta}),
    });
  }

  protected override async *runLiveImpl(
    ctx: InvocationContext,
  ): AsyncGenerator<Event, void, void> {
    yield* this.runAsyncImpl(ctx);
  }
}
```

## Limitations

- **`GcsArtifactService` optional peer dependency and metadata handling**: `GcsArtifactService` dynamically imports `@google-cloud/storage` on first bucket access via `loadOptionalPeer`. Install `@google-cloud/storage` in projects that use `GcsArtifactService` or `gs://` URIs. `GcsArtifactService` stringifies `customMetadata` values (`String(value)`) and strips internal bookkeeping keys (`adkDisplayName`, `adkIsText`, `adkFileUri`, `adkFileMimeType`, and `file_uri`) on save and read.
- **`FileArtifactService` path validation, layout isolation, and deletion semantics**: `FileArtifactService` validates `appName`, `userId`, and `sessionId` as single safe segments (forbidding `/`, `\`, `..`, empty/whitespace values, and control characters), rejects traversal/absolute/drive/UNC filenames and reserved `metadata.json` / `versions` names on `saveArtifact` with `InputValidationError`, and resolves paths with `realpath` containment checks. This containment check is not a kernel sandbox: it does not prevent TOCTOU races, hardlinks, or bind mounts. Pre-existing unscoped `root/users/{userId}/...` trees cannot be attributed to a single application and are neither read nor deleted. To migrate data from an earlier single-app root directory, move `users/` into `apps/{appName}/users/`. `deleteArtifact` deletes only the target artifact's `versions/` directory and prunes empty parents, preserving nested artifacts (such as keeping `doc/nested` when deleting `doc`) while propagating filesystem permission errors.
- **Deletion removes all revisions**: `deleteArtifact` deletes the entire revision history of `filename` in the target scope; individual historical versions cannot be deleted selectively.

## Related samples

- [`samples/artifacts/`](../../../samples/artifacts/README.md) - Runnable sample exercising `InMemoryArtifactService`, `ScopedArtifactService` (`ctx.artifactService`), revision history, `ArtifactVersion` metadata, `artifact://` URI references, `user:` cross-session scoping, and `EventActions.artifactDelta`.
