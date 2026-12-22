/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  createSession,
  InMemoryArtifactService,
  InputValidationError,
  ScopedArtifactService,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {isRewindTombstone} from '../../src/artifacts/artifact_util.js';
import {
  computeArtifactDeltaForRewind,
  computeStateDeltaForRewind,
  createRewindTombstone,
} from '../../src/runner/rewind_utils.js';
import {logger} from '../../src/utils/logger.js';

const APP = 'rewindApp';
const USER = 'user-1';

function makeEvent(
  invocationId: string,
  actions?: Parameters<typeof createEventActions>[0],
  author = 'agent',
) {
  return createEvent({
    invocationId,
    author,
    actions: actions ? createEventActions(actions) : undefined,
  });
}

function makeSession(
  events: ReturnType<typeof createEvent>[],
  state: Record<string, unknown> = {},
  id = 'sess-1',
  appName = APP,
) {
  return createSession({id, appName, userId: USER, state, events});
}

function withProtoKey(
  record: Record<string, unknown>,
  protoVal: Record<string, string>,
): Record<string, unknown> {
  return Object.defineProperty(record, '__proto__', {
    value: protoVal,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

async function saveTexts(
  service: InMemoryArtifactService,
  sessionId: string,
  entries: ReadonlyArray<readonly [filename: string, text: string]>,
): Promise<void> {
  for (const [filename, text] of entries) {
    await service.saveArtifact({
      appName: APP,
      userId: USER,
      sessionId,
      filename,
      artifact: {text},
    });
  }
}

async function loadArt(
  service: InMemoryArtifactService,
  sessionId: string,
  filename: string,
) {
  return service.loadArtifact({
    appName: APP,
    userId: USER,
    sessionId,
    filename,
  });
}

describe('createRewindTombstone', () => {
  it('creates fresh parts recognized as rewind tombstones', () => {
    const first = createRewindTombstone();
    const second = createRewindTombstone();

    expect(isRewindTombstone(first)).toBe(true);
    expect(isRewindTombstone(second)).toBe(true);
    expect(first).not.toBe(second);
    expect(first.inlineData).not.toBe(second.inlineData);
  });
});

describe('computeStateDeltaForRewind', () => {
  it('restores modified session keys and clears undone keys while keeping initial state and scoped prefixes', () => {
    const session = makeSession(
      [
        makeEvent('inv-1', {
          stateDelta: {
            k1: 'v1',
            'app:globalKey': 'appBefore',
            'user:profileKey': 'userBefore',
          },
        }),
        makeEvent('inv-2', {
          stateDelta: {
            k1: 'v3',
            k2: 'v3',
            overwrittenInitial: 'updatedValue',
            'app:globalKey': 'appAfter',
            'user:profileKey': 'userAfter',
            'temp:scratchKey': 'tempAfter',
          },
        }),
      ],
      {
        untouchedInitial: 'keepMe',
        overwrittenInitial: 'updatedValue',
        k1: 'v3',
        k2: 'v3',
        'app:globalKey': 'appAfter',
        'user:profileKey': 'userAfter',
        'temp:scratchKey': 'tempAfter',
      },
    );

    const delta = computeStateDeltaForRewind(session, 1);

    expect(delta).toEqual({k1: 'v1', k2: null, overwrittenInitial: null});
    for (const key of [
      'untouchedInitial',
      'app:globalKey',
      'user:profileKey',
      'temp:scratchKey',
    ]) {
      expect(Object.hasOwn(delta, key)).toBe(false);
    }
  });

  it('respects keys cleared to null before the rewind point', () => {
    const session = makeSession(
      [
        makeEvent('inv-1', {
          stateDelta: {clearedBeforeRewind: 'v1', stayedCleared: 'v1'},
        }),
        makeEvent('inv-2', {
          stateDelta: {clearedBeforeRewind: null, stayedCleared: null},
        }),
        makeEvent('inv-3', {stateDelta: {clearedBeforeRewind: 'readded'}}),
      ],
      {clearedBeforeRewind: 'readded', stayedCleared: null},
    );

    const delta = computeStateDeltaForRewind(session, 2);
    expect(delta).toEqual({clearedBeforeRewind: null});
    expect(Object.hasOwn(delta, 'stayedCleared')).toBe(false);
  });

  it('omits unchanged deeply equal objects and deep-clones restored values', () => {
    const nestedAtRewind = {tags: ['alpha', 'beta'], meta: {count: 2}};
    const session = makeSession(
      [
        makeEvent('inv-1', {
          stateDelta: {
            unchangedNested: {tags: ['alpha', 'beta'], meta: {count: 2}},
            changedNested: nestedAtRewind,
          },
        }),
        makeEvent('inv-2', {
          stateDelta: {changedNested: {tags: ['gamma'], meta: {count: 9}}},
        }),
      ],
      {
        unchangedNested: {tags: ['alpha', 'beta'], meta: {count: 2}},
        changedNested: {tags: ['gamma'], meta: {count: 9}},
      },
    );

    const delta = computeStateDeltaForRewind(session, 1);
    expect(Object.hasOwn(delta, 'unchangedNested')).toBe(false);
    expect(delta['changedNested']).toEqual(nestedAtRewind);
    expect(delta['changedNested']).not.toBe(nestedAtRewind);
  });

  it('handles prototype-named keys as own data properties without polluting Object.prototype', () => {
    const session = makeSession(
      [
        makeEvent('inv-1', {
          stateDelta: withProtoKey(
            {constructor: 'ctorBefore', toString: 'strBefore'},
            {role: 'before'},
          ),
        }),
        makeEvent('inv-2', {
          stateDelta: withProtoKey(
            {constructor: 'ctorAfter', addedKey: 'v2'},
            {role: 'after'},
          ),
        }),
      ],
      withProtoKey({constructor: 'ctorAfter', addedKey: 'v2'}, {role: 'after'}),
      'sess-proto',
    );

    const delta = computeStateDeltaForRewind(session, 1);
    expect(Object.getPrototypeOf(delta)).toBe(Object.prototype);
    expect(Object.hasOwn(delta, '__proto__')).toBe(true);
    expect(Object.getOwnPropertyDescriptor(delta, '__proto__')?.value).toEqual({
      role: 'before',
    });
    expect(delta['constructor']).toBe('ctorBefore');
    expect(delta['toString']).toBe('strBefore');
    expect(delta['addedKey']).toBeNull();
    expect('role' in {}).toBe(false);
  });
});

describe('computeArtifactDeltaForRewind', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns an empty record when artifactService is omitted', async () => {
    const session = makeSession([
      makeEvent('inv-1', {artifactDelta: {report: 0}}),
    ]);
    expect(
      await computeArtifactDeltaForRewind({session, rewindEventIndex: 0}),
    ).toEqual({});
  });

  it('restores modified artifacts, tombstones new artifacts, and skips unchanged and user: artifacts', async () => {
    const artifactService = new InMemoryArtifactService();
    const sessionId = 'sess-art-1';
    await saveTexts(artifactService, sessionId, [
      ['stable.txt', 'stable'],
      ['draft.txt', 'v0'],
      ['draft.txt', 'v1'],
      ['extra.txt', 'createdLater'],
      ['user:prefs.json', '{"theme":"dark"}'],
    ]);

    const session = makeSession(
      [
        makeEvent('inv-1', {
          artifactDelta: {'stable.txt': 0, 'draft.txt': 0},
        }),
        makeEvent('inv-2', {
          artifactDelta: {
            'draft.txt': 1,
            'extra.txt': 0,
            'user:prefs.json': 0,
          },
        }),
      ],
      {},
      sessionId,
    );

    const delta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex: 1,
      artifactService,
    });

    expect(delta).toEqual({'draft.txt': 2, 'extra.txt': 1});
    expect(await loadArt(artifactService, sessionId, 'draft.txt')).toEqual({
      text: 'v0',
    });
    expect(
      await loadArt(artifactService, sessionId, 'extra.txt'),
    ).toBeUndefined();
    expect(
      await loadArt(artifactService, sessionId, 'user:prefs.json'),
    ).toEqual({text: '{"theme":"dark"}'});
  });

  it('logs a warning and writes a tombstone when the pre-rewind artifact version cannot be loaded', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const artifactService = new InMemoryArtifactService();
    const sessionId = 'sess-missing-ver';
    await saveTexts(artifactService, sessionId, [['missing.txt', 'onlyV0']]);

    const session = makeSession(
      [
        makeEvent('inv-1', {artifactDelta: {'missing.txt': 5}}),
        makeEvent('inv-2', {artifactDelta: {'missing.txt': 6}}),
      ],
      {},
      sessionId,
    );

    const delta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex: 1,
      artifactService,
      appName: APP,
    });

    expect(delta).toEqual({'missing.txt': 1});
    expect(warnSpy).toHaveBeenCalledWith(
      `Artifact missing.txt version 5 not found during rewind for session ${sessionId}. Replacing with empty data.`,
    );
    expect(
      await loadArt(artifactService, sessionId, 'missing.txt'),
    ).toBeUndefined();
  });

  it('throws InputValidationError without saving when appName is empty and a session artifact changed', async () => {
    const artifactService = new InMemoryArtifactService();
    const saveSpy = vi.spyOn(artifactService, 'saveArtifact');
    const session = makeSession(
      [makeEvent('inv-1', {artifactDelta: {'note.txt': 0}})],
      {},
      'sess-empty-app',
      '',
    );

    await expect(
      computeArtifactDeltaForRewind({
        session,
        rewindEventIndex: 0,
        artifactService,
        appName: '',
      }),
    ).rejects.toThrow(InputValidationError);
    await expect(
      computeArtifactDeltaForRewind({
        session,
        rewindEventIndex: 0,
        artifactService,
      }),
    ).rejects.toThrow('appName must not be empty.');
    expect(saveSpy).not.toHaveBeenCalled();
  });

  it('works directly with a SessionArtifactService without double-wrapping', async () => {
    const scopedService = new ScopedArtifactService(
      new InMemoryArtifactService(),
      'scopedApp',
      USER,
      'sess-scoped',
    );
    await scopedService.saveArtifact({
      filename: 'notes.txt',
      artifact: {text: 'v0'},
    });
    await scopedService.saveArtifact({
      filename: 'notes.txt',
      artifact: {text: 'v1'},
    });

    const session = makeSession(
      [
        makeEvent('inv-1', {artifactDelta: {'notes.txt': 0}}),
        makeEvent('inv-2', {artifactDelta: {'notes.txt': 1}}),
      ],
      {},
      'sess-scoped',
      '',
    );

    const delta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex: 1,
      artifactService: scopedService,
    });

    expect(delta).toEqual({'notes.txt': 2});
    expect(await scopedService.loadArtifact({filename: 'notes.txt'})).toEqual({
      text: 'v0',
    });
  });

  it('writes a tombstone directly without loading or warning when the pre-rewind artifact version was a rewind tombstone', async () => {
    const artifactService = new InMemoryArtifactService();
    const sessionId = 'sess-chained-tombstone';
    await saveTexts(artifactService, sessionId, [['ephemeral.txt', 'v0']]);
    await artifactService.saveArtifact({
      appName: APP,
      userId: USER,
      sessionId,
      filename: 'ephemeral.txt',
      artifact: createRewindTombstone(),
    });
    await saveTexts(artifactService, sessionId, [['ephemeral.txt', 'v2']]);

    const session = makeSession(
      [
        makeEvent('inv-1'),
        makeEvent('inv-2', {artifactDelta: {'ephemeral.txt': 0}}),
        makeEvent(
          'rw-1',
          {
            rewindBeforeInvocationId: 'inv-2',
            artifactDelta: {'ephemeral.txt': 1},
          },
          'user',
        ),
        makeEvent('inv-3', {artifactDelta: {'ephemeral.txt': 2}}),
      ],
      {},
      sessionId,
    );

    const loadSpy = vi.spyOn(artifactService, 'loadArtifact');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const delta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex: 3,
      artifactService,
      appName: APP,
    });

    expect(delta).toEqual({'ephemeral.txt': 3});
    expect(loadSpy).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
    expect(
      await loadArt(artifactService, sessionId, 'ephemeral.txt'),
    ).toBeUndefined();
  });

  it('restores active pre-rewind artifact version even when an earlier rewind marker omitted artifactDelta', async () => {
    const artifactService = new InMemoryArtifactService();
    const sessionId = 'sess-marker-no-artifact-delta';
    await saveTexts(artifactService, sessionId, [
      ['doc.txt', 'v0'],
      ['doc.txt', 'v1'],
      ['doc.txt', 'v2'],
    ]);

    const session = makeSession(
      [
        makeEvent('inv-1', {artifactDelta: {'doc.txt': 0}}),
        makeEvent('inv-2', {artifactDelta: {'doc.txt': 1}}),
        makeEvent('rw-1', {rewindBeforeInvocationId: 'inv-2'}, 'user'),
        makeEvent('inv-3', {artifactDelta: {'doc.txt': 2}}),
      ],
      {},
      sessionId,
    );

    const delta = await computeArtifactDeltaForRewind({
      session,
      rewindEventIndex: 3,
      artifactService,
      appName: APP,
    });

    expect(delta).toEqual({'doc.txt': 3});
    expect(await loadArt(artifactService, sessionId, 'doc.txt')).toEqual({
      text: 'v0',
    });
  });

  describe('custom metadata', () => {
    const sessionId = 'sess-metadata';
    const key = {appName: APP, userId: USER, sessionId, filename: 'route.csv'};
    const session = makeSession(
      [
        makeEvent('inv-1', {artifactDelta: {'route.csv': 0}}),
        makeEvent('inv-2', {artifactDelta: {'route.csv': 1}}),
      ],
      {},
      sessionId,
    );

    async function createService(customMetadata?: Record<string, unknown>) {
      const service = new InMemoryArtifactService();
      await service.saveArtifact({
        ...key,
        artifact: {text: 'Riverside,5'},
        customMetadata,
      });
      await service.saveArtifact({
        ...key,
        artifact: {text: 'Lakeside,8'},
        customMetadata: {unit: 'mi'},
      });
      return service;
    }

    it.each([[{unit: 'km'}], [undefined]])(
      'restores the custom metadata %j of the pre-rewind version',
      async (customMetadata) => {
        const artifactService = await createService(customMetadata);

        const delta = await computeArtifactDeltaForRewind({
          session,
          rewindEventIndex: 1,
          artifactService,
        });

        expect(delta).toEqual({'route.csv': 2});
        const restored = await artifactService.getArtifactVersion(key);
        expect(restored?.version).toBe(2);
        expect(restored?.customMetadata).toEqual(customMetadata);
        expect(await artifactService.loadArtifact(key)).toEqual({
          text: 'Riverside,5',
        });
      },
    );

    it('writes a tombstone without custom metadata', async () => {
      const artifactService = await createService({unit: 'km'});

      await computeArtifactDeltaForRewind({
        session,
        rewindEventIndex: 0,
        artifactService,
      });

      const tombstone = await artifactService.getArtifactVersion(key);
      expect(tombstone?.version).toBe(2);
      expect(tombstone?.customMetadata).toBeUndefined();
    });

    it('restores the content when the version metadata is not found', async () => {
      const artifactService = await createService({unit: 'km'});
      vi.spyOn(artifactService, 'getArtifactVersion').mockResolvedValue(
        undefined,
      );

      const delta = await computeArtifactDeltaForRewind({
        session,
        rewindEventIndex: 1,
        artifactService,
      });

      expect(delta).toEqual({'route.csv': 2});
      expect(await artifactService.loadArtifact(key)).toEqual({
        text: 'Riverside,5',
      });
    });

    it('logs a warning and restores the content when the metadata lookup throws', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const error = new Error('Not supported.');
      const artifactService = await createService({unit: 'km'});
      vi.spyOn(artifactService, 'getArtifactVersion').mockRejectedValue(error);

      const delta = await computeArtifactDeltaForRewind({
        session,
        rewindEventIndex: 1,
        artifactService,
      });

      expect(delta).toEqual({'route.csv': 2});
      expect(await artifactService.loadArtifact(key)).toEqual({
        text: 'Riverside,5',
      });
      expect(warnSpy).toHaveBeenCalledWith(
        'Failed to resolve artifact version for route.csv:',
        error,
      );
    });
  });
});
