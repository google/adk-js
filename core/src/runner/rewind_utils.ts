/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Part} from '@google/genai';
import {cloneDeep, isEqual} from 'lodash-es';

import {filterRewoundEvents} from '../agents/processors/content_processor_utils.js';
import type {BaseArtifactService} from '../artifacts/base_artifact_service.js';
import {ScopedArtifactService} from '../artifacts/scoped_artifact_service.js';
import {
  isSessionArtifactService,
  type SessionArtifactService,
} from '../artifacts/session_artifact_service.js';
import {InputValidationError} from '../errors/input_validation_error.js';
import type {Event} from '../events/event.js';
import {defineStateProperty} from '../sessions/internal_state.js';
import type {Session} from '../sessions/session.js';
import {State} from '../sessions/state.js';
import {logger} from '../utils/logger.js';

const NON_SESSION_STATE_PREFIXES = [
  State.APP_PREFIX,
  State.USER_PREFIX,
  State.TEMP_PREFIX,
] as const;

function isSessionScopedStateKey(key: string): boolean {
  return !NON_SESSION_STATE_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function collectLatestArtifactVersions(
  events: readonly Event[],
): Map<string, number> {
  const versions = new Map<string, number>();
  for (const event of events) {
    const artifactDelta = event.actions?.artifactDelta;
    if (!artifactDelta) {
      continue;
    }
    for (const [filename, version] of Object.entries(artifactDelta)) {
      versions.set(filename, version);
    }
  }
  return versions;
}

/**
 * Creates an empty `application/octet-stream` inline-data tombstone part
 * representing an artifact that did not exist at a rewind target point.
 */
export function createRewindTombstone(): Part {
  return {
    inlineData: {
      mimeType: 'application/octet-stream',
      data: '',
    },
  };
}

/**
 * Computes the state delta needed to reverse session-scoped state changes made
 * at or after `rewindEventIndex`, leaving `app:`, `user:`, `temp:`, and
 * untouched initial state keys intact.
 */
export function computeStateDeltaForRewind(
  session: Session,
  rewindEventIndex: number,
): Record<string, unknown> {
  const stateAtRewindPoint = new Map<string, unknown>();

  for (let i = 0; i < rewindEventIndex; i++) {
    const stateDelta = session.events[i]?.actions?.stateDelta;
    if (!stateDelta) {
      continue;
    }
    for (const [key, value] of Object.entries(stateDelta)) {
      if (!isSessionScopedStateKey(key)) {
        continue;
      }
      if (value == null) {
        stateAtRewindPoint.delete(key);
      } else {
        stateAtRewindPoint.set(key, value);
      }
    }
  }

  const currentState = session.state;
  const rewindStateDelta: Record<string, unknown> = {};

  for (const [key, valueAtRewind] of stateAtRewindPoint) {
    if (
      !Object.hasOwn(currentState, key) ||
      !isEqual(currentState[key], valueAtRewind)
    ) {
      defineStateProperty(rewindStateDelta, key, cloneDeep(valueAtRewind));
    }
  }

  for (let i = rewindEventIndex; i < session.events.length; i++) {
    const stateDelta = session.events[i]?.actions?.stateDelta;
    if (!stateDelta) {
      continue;
    }
    for (const key of Object.keys(stateDelta)) {
      if (
        isSessionScopedStateKey(key) &&
        !stateAtRewindPoint.has(key) &&
        Object.hasOwn(currentState, key)
      ) {
        defineStateProperty(rewindStateDelta, key, null);
      }
    }
  }

  return rewindStateDelta;
}

/** Parameters for {@link computeArtifactDeltaForRewind}. */
export interface ComputeArtifactDeltaForRewindParams {
  /** The session being rewound. */
  readonly session: Session;
  /** Index in `session.events` of the first event being rewound. */
  readonly rewindEventIndex: number;
  /** Artifact service storing session and user artifacts, if configured. */
  readonly artifactService?: BaseArtifactService | SessionArtifactService;
  /** Application name used to scope a {@link BaseArtifactService}. */
  readonly appName?: string;
}

/**
 * Restores changed session-scoped artifacts to their pre-rewind versions (or
 * writes a rewind tombstone for artifacts created at or after the rewind point)
 * and returns the resulting artifact delta.
 */
export async function computeArtifactDeltaForRewind({
  session,
  rewindEventIndex,
  artifactService,
  appName,
}: ComputeArtifactDeltaForRewindParams): Promise<Record<string, number>> {
  if (!artifactService) {
    return {};
  }

  const preRewindEvents = session.events.slice(0, rewindEventIndex);
  const versionsAtRewindPoint = collectLatestArtifactVersions(preRewindEvents);
  const activeVersionsAtRewindPoint = collectLatestArtifactVersions(
    filterRewoundEvents(preRewindEvents),
  );
  const currentVersions = collectLatestArtifactVersions(session.events);

  const changedEntries: Array<readonly [string, number | undefined]> = [];
  for (const [filename, currentVersion] of currentVersions) {
    if (filename.startsWith(State.USER_PREFIX)) {
      continue;
    }
    const rewindVersion = versionsAtRewindPoint.get(filename);
    if (rewindVersion === currentVersion) {
      continue;
    }
    const targetVersion = activeVersionsAtRewindPoint.get(filename);
    changedEntries.push([filename, targetVersion]);
  }

  if (changedEntries.length === 0) {
    return {};
  }

  let scopedArtifactService: SessionArtifactService;
  if (isSessionArtifactService(artifactService)) {
    scopedArtifactService = artifactService;
  } else {
    const effectiveAppName = appName ? appName : session.appName;
    if (!effectiveAppName) {
      throw new InputValidationError('appName must not be empty.');
    }
    scopedArtifactService = new ScopedArtifactService(
      artifactService,
      effectiveAppName,
      session.userId,
      session.id,
    );
  }

  const savedEntries = await Promise.all(
    changedEntries.map(async ([filename, rewindVersion]) => {
      let artifact: Part;
      let customMetadata: Record<string, unknown> | undefined;
      if (rewindVersion === undefined) {
        artifact = createRewindTombstone();
      } else {
        const loaded = await scopedArtifactService.loadArtifact({
          filename,
          version: rewindVersion,
        });
        if (loaded === undefined) {
          logger.warn(
            `Artifact ${filename} version ${rewindVersion} not found during rewind for session ${session.id}. Replacing with empty data.`,
          );
          artifact = createRewindTombstone();
        } else {
          artifact = loaded;
          // `loadArtifact` returns only the content, not the metadata.
          try {
            const artifactVersion =
              await scopedArtifactService.getArtifactVersion({
                filename,
                version: rewindVersion,
              });
            customMetadata = artifactVersion?.customMetadata;
          } catch (error) {
            logger.warn(
              `Failed to resolve artifact version for ${filename}:`,
              error,
            );
          }
        }
      }
      const savedVersion = await scopedArtifactService.saveArtifact({
        filename,
        artifact,
        customMetadata,
      });
      return [filename, savedVersion] as const;
    }),
  );

  return Object.fromEntries(savedEntries);
}
