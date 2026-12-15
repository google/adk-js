# Artifacts Sample (`BaseArtifactService` and `SessionArtifactService`)

This sample demonstrates how ADK agents store, version, and retrieve session-scoped and `user:`-scoped artifacts through `ctx.artifactService` (`SessionArtifactService`) and `InMemoryArtifactService`, recording each saved revision in `EventActions.artifactDelta`.

## Overview

`ArtifactsShowcaseAgent` is a deterministic `BaseAgent` subclass that writes two revisions (`0` and `1`) of a session-scoped markdown report (`quarterly_report.md`), a cross-session user preference artifact (`user:report_theme.json`), and an `artifact://` reference alias (`latest_report_alias.md`) built with `getArtifactUri` and inspected with `isArtifactRef` and `parseArtifactUri`. It loads the initial draft (`version: 0`), the latest revision (`version: undefined`), and the resolved `artifact://` alias, inspects `ArtifactVersion` metadata (`createTime`, `mimeType`, `canonicalUri`, `customMetadata`) with `listArtifactVersions` and `getArtifactVersion`, verifies that `user:report_theme.json` remains visible from a separate session for the same user, and calls `listArtifactKeys({appName, userId})` without `sessionId` to retrieve user-scoped artifacts directly.

## Sample Inputs

- `Save the Q1 report draft, final revision, and user theme.`

  _Saves revisions `0` and `1` of `quarterly_report.md`, revision `0` of `user:report_theme.json`, and an `artifact://` alias `latest_report_alias.md`, then returns the `ArtifactVersion` metadata, resolved alias text, and visible keys._

- `List the saved report revisions and verify the user theme artifact.`

  _Exercises the same artifact lifecycle in `adk web` and surfaces the `artifactDelta` chips on the tool response event._

## Running the Sample

Run the self-contained `InMemoryRunner` script directly to inspect the `artifactDelta` on each emitted `Event` and confirm cross-session visibility for `user:` keys:

```bash
npx tsx samples/artifacts/agent.ts
```

Or run the exported `rootAgent` interactively through the ADK CLI after building the workspace:

```bash
npm run build
npm run sample -- samples/artifacts/agent.ts
```

`samples/` is not an npm workspace, so it is type-checked separately:

```bash
npm run ts:check:samples
```

## Related Guides

- [Artifacts](../../docs/guides/artifacts/index.md) - `BaseArtifactService`, `InMemoryArtifactService`, `FileArtifactService`, `GcsArtifactService`, and `ctx.artifactService` (`SessionArtifactService`).
