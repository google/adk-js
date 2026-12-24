/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Sessions} from '@google-cloud/vertexai/build/src/genai/sessions.js';
import {
  type AuthConfig,
  AuthSchemeType,
  createCacheMetadata,
  createEvent,
  createEventActions,
  createSession,
  InputValidationError,
  isCompactedEvent,
  State,
  type VertexAiCreateSessionRequest,
  VertexAiSessionService,
} from '@google/adk';
import {ApiError} from '@google/genai';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import {createCompactedEvent} from '../../src/events/compacted_event.js';
import {
  isFastForwardable,
  reconstructNodeStates,
} from '../../src/workflow/utils/rehydration_utils.js';

const clientConstructor = vi.hoisted(() => vi.fn());

// The service imports Client from the package root, so the mock must target
// the root. Keep the other root exports for the rest of the module graph.
vi.mock('@google-cloud/vertexai', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@google-cloud/vertexai')>()),
  Client: class {
    readonly agentEnginesInternal = {sessions: {}};

    constructor(options: {project?: string; location?: string}) {
      clientConstructor(options);
    }
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  clientConstructor.mockClear();
});

import {
  isVertexAiConnectionString,
  quoteFilterLiteral,
} from '@google/adk/sessions/vertex_ai_session_service.js';
import {logger} from '@google/adk/utils/logger.js';

describe('isVertexAiConnectionString', () => {
  it('returns true for vertexai://', () => {
    expect(isVertexAiConnectionString('vertexai://projects/abc')).toBe(true);
  });

  it('returns false for other strings', () => {
    expect(isVertexAiConnectionString('postgres://localhost:5432')).toBe(false);
    expect(isVertexAiConnectionString('memory:/')).toBe(false);
    expect(isVertexAiConnectionString('')).toBe(false);
    expect(isVertexAiConnectionString(undefined)).toBe(false);
  });
});

describe('quoteFilterLiteral', () => {
  it('quotes a plain value', () => {
    expect(quoteFilterLiteral('alice')).toBe('"alice"');
  });

  it('neutralizes quote injection', () => {
    // Must not break out of the literal and append an OR predicate that would
    // return every user's sessions.
    expect(quoteFilterLiteral('attacker" OR user_id!="')).toBe(
      '"attacker\\" OR user_id!=\\""',
    );
  });

  it('escapes a lone backslash', () => {
    expect(quoteFilterLiteral('\\')).toBe('"\\\\"');
  });

  it('quotes an empty string', () => {
    expect(quoteFilterLiteral('')).toBe('""');
  });
});

describe('VertexAiSessionService', () => {
  let service: VertexAiSessionService;
  interface MockSessions {
    createInternal: ReturnType<typeof vi.fn>;
    getSessionOperationInternal: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    listInternal: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    events: {
      listInternal: ReturnType<typeof vi.fn>;
      append: ReturnType<typeof vi.fn>;
    };
  }
  let mockClient: MockSessions;

  beforeEach(() => {
    mockClient = {
      createInternal: vi.fn().mockResolvedValue({
        name: 'operations/test-operation-id',
        done: true,
        response: {
          name: 'projects/p/locations/l/sessions/test-id',
          sessionState: {},
          update_time: {
            timestamp: new Date().toISOString(),
          },
        },
      }),
      getSessionOperationInternal: vi.fn().mockResolvedValue({
        done: true,
        response: {
          name: 'projects/p/locations/l/sessions/test-id',
          sessionState: {},
          update_time: {
            timestamp: new Date().toISOString(),
          },
        },
      }),
      get: vi.fn().mockResolvedValue({
        userId: 'testUser',
        sessionState: {},
        updateTime: new Date().toISOString(),
      }),
      listInternal: vi.fn().mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/test-list-1',
            userId: 'testUser',
          },
          {name: 'malformed_name', userId: 'testUser'},
        ],
      }),
      delete: vi.fn().mockResolvedValue({}),
      events: {
        listInternal: vi.fn().mockResolvedValue({sessionEvents: []}),
        append: vi.fn().mockResolvedValue({}),
      },
    };

    service = new VertexAiSessionService({
      sessions: mockClient as unknown as Sessions,
    });
  });

  it('can initialize without passing a client explicitly', () => {
    const defaultService = new VertexAiSessionService({
      projectId: 'test-project',
      location: 'us-central1',
    });
    expect(defaultService).toBeDefined();
  });

  it('throws an error if no client and no project/location provided', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);

    expect(() => new VertexAiSessionService({})).toThrow(
      'Project ID and Location are required.',
    );
    expect(
      () => new VertexAiSessionService({projectId: 'test-project'}),
    ).toThrow('Project ID and Location are required.');
  });

  describe('express mode', () => {
    beforeEach(() => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_API_KEY', 'env-api-key');
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', undefined);
    });

    it.each([
      ['an expressModeApiKey option', {expressModeApiKey: 'test-api-key'}],
      ['an API key from the environment', {}],
      ['an API key and only a project', {projectId: 'test-project'}],
    ])('throws for %s instead of dropping the key', (_, options) => {
      expect(() => new VertexAiSessionService(options)).toThrow(
        'Vertex AI Express Mode',
      );
      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it('keeps using project and location when an API key is also in the environment', () => {
      new VertexAiSessionService({
        projectId: 'test-project',
        location: 'us-central1',
      });

      expect(clientConstructor).toHaveBeenCalledWith({
        project: 'test-project',
        location: 'us-central1',
      });
    });

    it('never builds a client when sessions are injected', () => {
      new VertexAiSessionService({
        sessions: mockClient as unknown as Sessions,
      });

      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it('throws when projectId, location, and expressModeApiKey are specified together', () => {
      expect(
        () =>
          new VertexAiSessionService({
            projectId: 'test-project',
            location: 'us-central1',
            expressModeApiKey: 'test-api-key',
          }),
      ).toThrow(
        'Cannot specify project or location and expressModeApiKey. Either use project and location, or just the expressModeApiKey.',
      );
      expect(clientConstructor).not.toHaveBeenCalled();
    });
  });

  it('uses agentEngineId if provided', async () => {
    const serviceWithEngineId = new VertexAiSessionService({
      sessions: mockClient as unknown as Sessions,
      agentEngineId: 'custom-engine-id',
    });

    await serviceWithEngineId.createSession({
      appName: '12345',
      userId: 'testUser',
    });

    expect(mockClient.createInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'reasoningEngines/custom-engine-id',
      }),
    );
  });

  it('throws error if appName is invalid', async () => {
    await expect(
      service.createSession({
        appName: 'invalid-app-name',
        userId: 'testUser',
      }),
    ).rejects.toThrow('App name invalid-app-name is not valid');
  });

  it('extracts reasoning engine id from full resource name', async () => {
    mockClient.createInternal.mockResolvedValue({
      name: 'projects/p/locations/l/sessions/test-id',
      done: true,
      response: {
        name: 'projects/p/locations/l/sessions/test-id',
        session_state: {},
      },
    });

    await service.createSession({
      appName: 'projects/my-project/locations/us-central1/reasoningEngines/999',
      userId: 'testUser',
    });

    expect(mockClient.createInternal).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'reasoningEngines/999',
      }),
    );
  });

  describe('createSession', () => {
    it('creates a new session generating a random id', async () => {
      const session = await service.createSession({
        appName: '12345', // Must be digits or resource name
        userId: 'testUser',
        state: {foo: 'bar'},
      });

      expect(session.id).toBe('test-id'); // Read from mock name 'test-id'
      expect(session.appName).toBe('12345');
      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {sessionState: {foo: 'bar'}},
      });
    });

    it('filters out temporary state keys prefixed with temp:', async () => {
      const session = await service.createSession({
        appName: '12345',
        userId: 'testUser',
        state: {
          foo: 'bar',
          [`${State.TEMP_PREFIX}tempKey`]: 'tempValue',
        },
      });

      expect(session.id).toBe('test-id');
      expect(session.appName).toBe('12345');
      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {sessionState: {foo: 'bar'}},
      });
    });

    it('strips bare and scoped ADK-internal keys in createSession while appendEvent preserves them', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        state: {
          foo: 'bar',
          __adk_internal_bare: 'dropped',
          'app:__adk_internal_app': 'dropped',
          'user:__adk_internal_user': 'dropped',
          'temp:__adk_internal_temp': 'dropped',
        },
      });

      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {sessionState: {foo: 'bar'}},
      });

      const session = createSession({
        id: 'session-internal',
        appName: '12345',
        userId: 'testUser',
        state: {},
      });
      await service.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-internal',
          author: 'model',
          actions: {
            stateDelta: {
              __adk_internal_checkpoint: 'saved',
              'app:__adk_internal_flag': true,
            },
            artifactDelta: {},
            requestedAuthConfigs: {},
            requestedToolConfirmations: {},
          },
        }),
      });

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            actions: expect.objectContaining({
              stateDelta: {
                __adk_internal_checkpoint: 'saved',
                'app:__adk_internal_flag': true,
              },
            }),
          }),
        }),
      );
      expect(session.state['__adk_internal_checkpoint']).toBe('saved');
    });

    it('passes sessionId in config if provided', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'user-provided-id',
      });

      expect(mockClient.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            sessionId: 'user-provided-id',
          }),
        }),
      );
    });

    it('throws error if session creation operation times out', async () => {
      mockClient.createInternal.mockResolvedValue({
        name: 'operations/operation-123',
        done: false,
      });
      mockClient.getSessionOperationInternal.mockResolvedValue({
        name: 'operations/operation-123',
        done: false,
      });

      vi.useFakeTimers();

      const createPromise = service.createSession({
        appName: '12345',
        userId: 'testUser',
      });

      await Promise.all([
        expect(createPromise).rejects.toThrow(
          'Session creation operation operations/operation-123 did not complete in time.',
        ),
        vi.runAllTimersAsync(),
      ]);

      vi.useRealTimers();
    });

    it('falls back to Date.now if update_time is missing in createSession', async () => {
      mockClient.createInternal.mockResolvedValue({
        name: 'projects/p/locations/l/operations/o',
        done: true,
        response: {
          name: 'projects/p/locations/l/sessions/test-id',
          // update_time is missing!
        },
      });

      const session = await service.createSession({
        appName: '12345',
        userId: 'testUser',
      });

      expect(session.lastUpdateTime).toBeGreaterThan(0);
    });

    it('forwards ttl to the create config', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        ttl: '7200s',
      });

      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {ttl: '7200s'},
      });
    });

    it('forwards expireTime to the create config', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        expireTime: '2025-10-01T00:00:00Z',
      });

      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {expireTime: '2025-10-01T00:00:00Z'},
      });
    });

    it('throws when both ttl and expireTime are specified', async () => {
      await expect(
        service.createSession({
          appName: '12345',
          userId: 'testUser',
          ttl: '7200s',
          expireTime: '2025-10-01T00:00:00Z',
        }),
      ).rejects.toThrow(
        "Cannot specify both 'ttl' and 'expireTime' simultaneously.",
      );
      expect(mockClient.createInternal).not.toHaveBeenCalled();
    });

    it('allows undefined ttl and expireTime without throwing and omits both from config', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        ttl: undefined,
        expireTime: undefined,
      });

      expect(mockClient.createInternal).toHaveBeenCalledTimes(1);
      const sent = mockClient.createInternal.mock.calls[0]?.[0];
      expect(sent).toStrictEqual({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {},
      });
      expect('ttl' in sent.config).toBe(false);
      expect('expireTime' in sent.config).toBe(false);
    });

    it('forwards displayName and labels to the create config when provided', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        displayName: 'Support Session',
        labels: {env: 'dev', team: 'core'},
      });

      expect(mockClient.createInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {
          displayName: 'Support Session',
          labels: {env: 'dev', team: 'core'},
        },
      });
    });

    it('omits displayName and labels from the create config when undefined', async () => {
      await service.createSession({
        appName: '12345',
        userId: 'testUser',
        displayName: undefined,
        labels: undefined,
      });

      expect(mockClient.createInternal).toHaveBeenCalledTimes(1);
      const sent = mockClient.createInternal.mock.calls[0]?.[0];
      expect(sent).toStrictEqual({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {},
      });
      expect('displayName' in sent.config).toBe(false);
      expect('labels' in sent.config).toBe(false);
    });

    it('omits displayName and labels from the create config when null at runtime', async () => {
      const request: VertexAiCreateSessionRequest = {
        appName: '12345',
        userId: 'testUser',
      };
      Object.assign(request, {displayName: null, labels: null});

      await service.createSession(request);

      expect(mockClient.createInternal).toHaveBeenCalledTimes(1);
      const sent = mockClient.createInternal.mock.calls[0]?.[0];
      expect(sent).toStrictEqual({
        name: 'reasoningEngines/12345',
        userId: 'testUser',
        config: {},
      });
      expect('displayName' in sent.config).toBe(false);
      expect('labels' in sent.config).toBe(false);
    });

    it.each([
      ['only temp: keys', {[`${State.TEMP_PREFIX}scratch`]: 'ephemeral'}],
      ['only __adk_internal_* keys', {__adk_internal_checkpoint: 'hidden'}],
      [
        'mixed temp: and __adk_internal_* keys',
        {
          [`${State.TEMP_PREFIX}scratch`]: 'ephemeral',
          'app:__adk_internal_flag': true,
        },
      ],
      ['an empty state object', {}],
    ])(
      'omits sessionState from create config when state contains %s',
      async (_label, initialState) => {
        await service.createSession({
          appName: '12345',
          userId: 'testUser',
          state: initialState,
        });

        expect(mockClient.createInternal).toHaveBeenCalledTimes(1);
        const sent = mockClient.createInternal.mock.calls[0]?.[0];
        expect(sent).toEqual({
          name: 'reasoningEngines/12345',
          userId: 'testUser',
          config: {},
        });
        expect('sessionState' in sent.config).toBe(false);
      },
    );
  });

  describe('getSession', () => {
    it('returns the session if it exists', async () => {
      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeDefined();
      expect(session?.id).toBe('my-session-id');
      expect(session?.appName).toBe('12345');
      expect(mockClient.get).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345/sessions/my-session-id',
      });
      expect(mockClient.events.listInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        config: {},
      });
    });

    it('calls get without listing events when numRecentEvents is 0', async () => {
      await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
        config: {numRecentEvents: 0},
      });

      expect(mockClient.get).toHaveBeenCalled();
      expect(mockClient.events.listInternal).not.toHaveBeenCalled();
    });

    it('applies afterTimestamp filter when listing events', async () => {
      const afterTimestamp = 1600000000000;
      await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
        config: {afterTimestamp},
      });

      expect(mockClient.events.listInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            filter: `timestamp>="${new Date(afterTimestamp).toISOString()}"`,
          }),
        }),
      );
    });

    it('throws error if session does not belong to user', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'otherUser',
      });

      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(
        service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        }),
      ).rejects.toThrow(
        'Session my-session-id does not belong to user testUser',
      );

      loggerSpy.mockRestore();
    });

    it('throws error if session does not belong to user when agentEngineId is configured', async () => {
      const serviceWithEngineId = new VertexAiSessionService({
        sessions: mockClient as unknown as Sessions,
        agentEngineId: '123',
      });
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/123/sessions/my-session-id',
        userId: 'otherUser',
      });
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      onTestFinished(() => loggerSpy.mockRestore());

      await expect(
        serviceWithEngineId.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        }),
      ).rejects.toThrow(
        'Session my-session-id does not belong to user testUser',
      );
      expect(mockClient.get).toHaveBeenCalledWith({
        name: 'reasoningEngines/123/sessions/my-session-id',
      });
    });

    it('parses events from API response including compaction and usage metadata', async () => {
      const mockApiEvent = {
        name: 'projects/p/locations/l/sessions/s/events/e1',
        invocationId: 'inv-1',
        author: 'user',
        content: {role: 'user', parts: [{text: 'hi'}]},
        timestamp: '2026-04-09T13:00:00Z',
        eventMetadata: {
          customMetadata: {
            _compaction: {
              startTime: 1600000000000,
              endTime: 1610000000000,
              compactedContent: {role: 'user', parts: [{text: 'summary'}]},
            },
            _usage_metadata: {promptTokens: 10},
          },
        },
      };

      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [mockApiEvent],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toHaveLength(1);
      const parsedEvent = session?.events[0];
      // `isCompacted` is declared on `CompactedEvent`, a refinement of `Event`,
      // so it is only readable after narrowing with the exported type guard
      // (which checks exactly `isCompacted === true`).
      expect(parsedEvent !== undefined && isCompactedEvent(parsedEvent)).toBe(
        true,
      );
      expect(parsedEvent?.usageMetadata).toEqual({promptTokens: 10});
    });

    it('restores groundingMetadata when rawEvent is absent', async () => {
      const groundingMetadata = {
        webSearchQueries: ['adk js sessions'],
        groundingChunks: [
          {web: {uri: 'https://example.com', title: 'Example'}},
        ],
      };
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/e1',
            invocationId: 'inv-1',
            author: 'agent',
            content: {role: 'model', parts: [{text: 'grounded'}]},
            timestamp: '2026-04-09T13:00:00Z',
            eventMetadata: {groundingMetadata},
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events[0].groundingMetadata).toEqual(groundingMetadata);
    });

    it.each(['null', 123, true, [], null])(
      'decodes non-object fallback content and groundingMetadata (%j) to undefined when rawEvent is absent',
      async (invalidValue) => {
        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            {
              name: 'projects/p/locations/l/sessions/s/events/e1',
              invocationId: 'inv-1',
              author: 'agent',
              content: invalidValue,
              timestamp: '2026-04-09T13:00:00Z',
              eventMetadata: {groundingMetadata: invalidValue},
            },
          ],
        });

        const session = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        });

        expect(session?.events).toHaveLength(1);
        expect(session?.events[0].content).toBeUndefined();
        expect(session?.events[0].groundingMetadata).toBeUndefined();
      },
    );

    it('slices events based on numRecentEvents', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {name: 'e1', timestamp: '2026-04-09T13:00:00Z'},
          {name: 'e2', timestamp: '2026-04-09T13:01:00Z'},
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
        config: {numRecentEvents: 1},
      });

      expect(session?.events).toHaveLength(1);
      expect(session?.events[0].id).toBe('e2');
    });

    it('follows nextPageToken across all event pages and preserves filter config', async () => {
      const afterTimestamp = 1700000000000;
      const expectedFilter = `timestamp>="${new Date(
        afterTimestamp,
      ).toISOString()}"`;

      mockClient.events.listInternal
        .mockResolvedValueOnce({
          sessionEvents: [
            {name: 'projects/p/locations/l/sessions/s/events/e1'},
            {name: 'projects/p/locations/l/sessions/s/events/e2'},
          ],
          nextPageToken: 'page-2-token',
        })
        .mockResolvedValueOnce({
          // Page with omitted sessionEvents to cover empty fallback on follow-up page
          nextPageToken: 'page-3-token',
        })
        .mockResolvedValueOnce({
          sessionEvents: [
            {name: 'projects/p/locations/l/sessions/s/events/e3'},
          ],
        });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
        config: {afterTimestamp, numRecentEvents: 2},
      });

      expect(mockClient.events.listInternal).toHaveBeenCalledTimes(3);
      expect(mockClient.events.listInternal).toHaveBeenNthCalledWith(1, {
        name: 'reasoningEngines/12345/sessions/my-session-id',
        config: {filter: expectedFilter},
      });
      expect(mockClient.events.listInternal).toHaveBeenNthCalledWith(2, {
        name: 'reasoningEngines/12345/sessions/my-session-id',
        config: {filter: expectedFilter, pageToken: 'page-2-token'},
      });
      expect(mockClient.events.listInternal).toHaveBeenNthCalledWith(3, {
        name: 'reasoningEngines/12345/sessions/my-session-id',
        config: {filter: expectedFilter, pageToken: 'page-3-token'},
      });
      expect(session?.events.map((e) => e.id)).toEqual(['e2', 'e3']);
    });

    it('keeps events whose timestamp is newer than session updateTime', async () => {
      const sessionUpdateTime = '2024-12-12T12:12:12.123456Z';
      const newerEventTime = '2024-12-12T12:12:13.123456Z';

      mockClient.get.mockResolvedValue({
        name: 'projects/test-project/locations/test-location/reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
        updateTime: sessionUpdateTime,
      });
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/test-project/locations/test-location/reasoningEngines/12345/sessions/my-session-id/events/newer-event',
            invocationId: 'inv-newer',
            author: 'user',
            timestamp: newerEventTime,
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toHaveLength(1);
      expect(session?.events[0]?.id).toBe('newer-event');
      expect(session?.events[0]?.timestamp).toBe(Date.parse(newerEventTime));
      expect(session?.events[0]?.timestamp).toBeGreaterThan(
        session?.lastUpdateTime ?? 0,
      );
    });

    it('does not fetch subsequent event pages if session does not belong to user', async () => {
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'otherUser',
      });
      mockClient.events.listInternal.mockResolvedValueOnce({
        sessionEvents: [{name: 'projects/p/locations/l/sessions/s/events/e1'}],
        nextPageToken: 'page-2-token',
      });

      await expect(
        service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        }),
      ).rejects.toThrow(
        'Session my-session-id does not belong to user testUser',
      );

      expect(mockClient.events.listInternal).toHaveBeenCalledTimes(1);
      loggerSpy.mockRestore();
    });

    it('returns undefined if session does not exist (code 5)', async () => {
      mockClient.get.mockRejectedValueOnce({code: 5, message: 'Not found'});

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeUndefined();
    });

    it('returns undefined if session does not exist (code 404)', async () => {
      mockClient.get.mockRejectedValueOnce({code: 404, message: 'Not found'});

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeUndefined();
    });

    it('returns undefined when sessions.get rejects with an ApiError 404', async () => {
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      mockClient.get.mockRejectedValueOnce(
        new ApiError({message: 'Session not found', status: 404}),
      );

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeUndefined();
      expect(loggerSpy).not.toHaveBeenCalled();
      loggerSpy.mockRestore();
    });

    it('uses agentEngineId when configured and returns undefined if session does not exist', async () => {
      const serviceWithEngineId = new VertexAiSessionService({
        sessions: mockClient as unknown as Sessions,
        agentEngineId: 'custom-engine-id',
      });
      mockClient.get.mockRejectedValueOnce(
        new ApiError({message: 'Session not found', status: 404}),
      );

      const session = await serviceWithEngineId.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeUndefined();
      expect(mockClient.get).toHaveBeenCalledWith({
        name: 'reasoningEngines/custom-engine-id/sessions/my-session-id',
      });
    });

    it('returns undefined when events.listInternal rejects with an ApiError 404', async () => {
      mockClient.events.listInternal.mockRejectedValueOnce(
        new ApiError({message: 'Session not found', status: 404}),
      );

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session).toBeUndefined();
    });

    it('throws an ApiError 403 instead of reporting the session as missing', async () => {
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      mockClient.get.mockRejectedValueOnce(
        new ApiError({message: 'Permission denied', status: 403}),
      );

      await expect(
        service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        }),
      ).rejects.toThrow('Permission denied');
      expect(loggerSpy).toHaveBeenCalled();
      loggerSpy.mockRestore();
    });

    it('falls back to empty array if sessionEvents is missing in getSession', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
      });
      mockClient.events.listInternal.mockResolvedValue({}); // No sessionEvents!

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toEqual([]);
    });

    it('falls back to defaults in getSession when state or updateTime is missing', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
        // sessionState and updateTime missing!
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.state).toEqual({});
      expect(session?.lastUpdateTime).toBeGreaterThan(0);
    });

    it('falls back to defaults in _fromApiEvent when actions or timestamp is missing', async () => {
      const mockApiEvent = {
        name: 'projects/p/locations/l/sessions/s/events/e1',
        author: 'user',
        content: {role: 'user', parts: []},
        // actions and timestamp missing!
      };

      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
      });
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [mockApiEvent],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events[0].actions).toEqual({
        skipSummarization: undefined,
        stateDelta: {},
        artifactDelta: {},
        transferToAgent: undefined,
        escalate: undefined,
        requestedAuthConfigs: {},
        requestedToolConfirmations: {},
        compaction: undefined,
      });
      expect(session?.events[0].timestamp).toBeGreaterThan(0);
    });

    it('throws error and logs it if error is not NOT_FOUND', async () => {
      const loggerSpy = vi
        .spyOn(logger, 'error')
        .mockImplementation(() => undefined);
      mockClient.get.mockRejectedValueOnce({
        code: 9,
        message: 'Permission Denied',
      });

      await expect(
        service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'my-session-id',
        }),
      ).rejects.toThrow('Permission Denied');
      expect(loggerSpy).toHaveBeenCalled();
    });

    it('applies afterTimestamp filter when afterTimestamp is 0', async () => {
      await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
        config: {afterTimestamp: 0},
      });

      expect(mockClient.events.listInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        config: {filter: 'timestamp>="1970-01-01T00:00:00.000Z"'},
      });
    });

    it('falls back to top-level actions, content, and eventMetadata when rawEvent is empty', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/evt-fallback',
            invocationId: 'inv-fallback',
            author: 'model',
            timestamp: '2026-04-09T13:00:00Z',
            content: {role: 'model', parts: [{text: 'structured content'}]},
            actions: {
              stateDelta: {structuredKey: 'structuredValue'},
              transferAgent: 'specialistAgent',
              skipSummarization: true,
              requestedAuthConfigs: {
                authCall: {
                  authScheme: {type: AuthSchemeType.API_KEY},
                  credentialKey: 'cred-fallback',
                },
              },
            },
            eventMetadata: {
              partial: false,
              turnComplete: true,
              interrupted: false,
              branch: 'fallbackBranch',
              longRunningToolIds: ['tool-1'],
              customMetadata: {source: 'structured'},
            },
            errorCode: 'ERR-1',
            errorMessage: 'structured error',
            rawEvent: {},
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toHaveLength(1);
      const restored = session?.events[0];
      expect(restored?.id).toBe('evt-fallback');
      expect(restored?.content).toEqual({
        role: 'model',
        parts: [{text: 'structured content'}],
      });
      expect(restored?.actions.stateDelta).toEqual({
        structuredKey: 'structuredValue',
      });
      expect(restored?.actions.transferToAgent).toBe('specialistAgent');
      expect(restored?.actions.skipSummarization).toBe(true);
      expect(restored?.actions.requestedAuthConfigs).toEqual({
        authCall: {
          authScheme: {type: AuthSchemeType.API_KEY},
          credentialKey: 'cred-fallback',
        },
      });
      expect(restored?.branch).toBe('fallbackBranch');
      expect(restored?.longRunningToolIds).toEqual(['tool-1']);
      expect(restored?.customMetadata).toEqual({source: 'structured'});
      expect(restored?.errorCode).toBe('ERR-1');
      expect(restored?.errorMessage).toBe('structured error');
    });

    it('preserves non-empty rawEvent.id and falls back to resource name suffix when rawEvent.id is missing', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/server-id-1',
            invocationId: 'inv-1',
            author: 'model',
            timestamp: '2026-04-09T13:00:00Z',
            rawEvent: {
              id: 'client-id-1',
              invocationId: 'inv-1',
              author: 'model',
              content: {role: 'model', parts: [{text: 'with client id'}]},
              actions: {
                stateDelta: {},
                artifactDelta: {},
                requestedAuthConfigs: {},
                requestedToolConfirmations: {},
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/server-id-2',
            invocationId: 'inv-2',
            author: 'model',
            timestamp: '2026-04-09T13:01:00Z',
            rawEvent: {
              invocationId: 'inv-2',
              author: 'model',
              content: {role: 'model', parts: [{text: 'without client id'}]},
              actions: {
                stateDelta: {},
                artifactDelta: {},
                requestedAuthConfigs: {},
                requestedToolConfirmations: {},
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/server-id-3',
            invocationId: 'inv-3',
            author: 'model',
            timestamp: '2026-04-09T13:02:00Z',
            rawEvent: {
              id: '',
              invocationId: 'inv-3',
              author: 'model',
              content: {role: 'model', parts: [{text: 'with empty client id'}]},
              actions: {
                stateDelta: {},
                artifactDelta: {},
                requestedAuthConfigs: {},
                requestedToolConfirmations: {},
              },
            },
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toHaveLength(3);
      expect(session?.events[0]?.id).toBe('client-id-1');
      expect(session?.events[1]?.id).toBe('server-id-2');
      expect(session?.events[2]?.id).toBe('server-id-3');
    });
  });

  describe('listSessions', () => {
    it('returns list of sessions parsing name extracts', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/test-list-1',
            userId: 'testUser',
          },
          {name: 'malformed_name', userId: 'testUser'},
        ],
      });

      const response = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
      });

      expect(mockClient.listInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        config: {filter: 'user_id="testUser"'},
      });
      expect(response.sessions).toHaveLength(2);
      expect(response.sessions[0].id).toBe('test-list-1');
      expect(response.sessions[1].id).toBe('malformed_name');
    });

    it('escapes double quotes in userId to prevent AIP-160 filter injection', async () => {
      // A double quote in userId must not break out of the quoted filter
      // literal and append an `OR user_id!=""` predicate that would return
      // every user's sessions (cross-user session enumeration).
      mockClient.listInternal.mockResolvedValue({sessions: []});

      await service.listSessions({
        appName: '12345',
        userId: 'attacker" OR user_id!="',
      });

      expect(mockClient.listInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        config: {filter: 'user_id="attacker\\" OR user_id!=\\""'},
      });
    });

    it('lists sessions without filter if userId is missing', async () => {
      await service.listSessions({
        appName: '12345',
      });

      expect(mockClient.listInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: {},
        }),
      );
    });

    it('returns sessions across multiple users with each session id and userId preserved when userId is omitted', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'user1',
            sessionState: {topic: 'billing'},
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'user2',
            sessionState: {topic: 'shipping'},
          },
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'user1',
            sessionState: {topic: 'returns'},
          },
        ],
      });

      const response = await service.listSessions({appName: '12345'});

      expect(mockClient.listInternal).toHaveBeenCalledTimes(1);
      const sent = mockClient.listInternal.mock.calls[0]?.[0];
      expect(sent).toStrictEqual({
        name: 'reasoningEngines/12345',
        config: {},
      });
      expect('filter' in sent.config).toBe(false);
      expect(response.sessions).toHaveLength(3);
      expect(
        response.sessions.map((s) => ({
          id: s.id,
          userId: s.userId,
          state: s.state,
        })),
      ).toEqual([
        {id: 's1', userId: 'user1', state: {topic: 'billing'}},
        {id: 's2', userId: 'user2', state: {topic: 'shipping'}},
        {id: 's3', userId: 'user1', state: {topic: 'returns'}},
      ]);
    });

    it('falls back to defaults in listSessions when state or updateTime is missing', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [{name: 'projects/p/locations/l/sessions/s1', userId: 'u1'}],
      });

      const result = await service.listSessions({
        appName: '12345',
      });

      expect(result.sessions[0].state).toEqual({});
      expect(result.sessions[0].lastUpdateTime).toBeGreaterThan(0);
    });

    it('returns empty list if no sessions found in listSessions', async () => {
      mockClient.listInternal.mockResolvedValue({}); // No sessions!

      const result = await service.listSessions({
        appName: '12345',
      });

      expect(result.sessions).toEqual([]);
    });

    it('parses sessionState and updateTime in listSessions', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'u1',
            sessionState: {foo: 'bar'},
            updateTime: '2026-04-09T13:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
      });

      expect(result.sessions[0].state).toEqual({foo: 'bar'});
      expect(result.sessions[0].lastUpdateTime).toBe(
        new Date('2026-04-09T13:00:00Z').getTime(),
      );
    });

    it('returns pagination metadata with page=1 and totalPages=1 for non-empty result', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {name: 'projects/p/locations/l/sessions/s1', userId: 'testUser'},
          {name: 'projects/p/locations/l/sessions/s2', userId: 'testUser'},
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
      });

      expect(result.page).toBe(1);
      expect(result.limit).toBe(2);
      expect(result.totalItems).toBe(2);
      expect(result.totalPages).toBe(1);
    });

    it('returns pagination metadata with totalPages=0 for empty result', async () => {
      mockClient.listInternal.mockResolvedValue({});

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
      });

      expect(result.sessions).toEqual([]);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(0);
      expect(result.totalItems).toBe(0);
      expect(result.totalPages).toBe(0);
    });

    it('aggregates multi-page API responses into a single result with correct metadata', async () => {
      mockClient.listInternal
        .mockResolvedValueOnce({
          sessions: [
            {name: 'projects/p/locations/l/sessions/s1', userId: 'testUser'},
          ],
          nextPageToken: 'token-page-2',
        })
        .mockResolvedValueOnce({
          sessions: [
            {name: 'projects/p/locations/l/sessions/s2', userId: 'testUser'},
            {name: 'projects/p/locations/l/sessions/s3', userId: 'testUser'},
          ],
        });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
      });

      expect(result.sessions).toHaveLength(3);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(3);
      expect(result.totalItems).toBe(3);
      expect(result.totalPages).toBe(1);
    });

    it('passes pageToken and preserves user_id filter across paginated listSessions requests in order', async () => {
      mockClient.listInternal
        .mockResolvedValueOnce({
          sessions: [
            {
              name: 'projects/p/locations/l/sessions/page-1',
              userId: 'pagedUser',
            },
          ],
          nextPageToken: 'next-page-token',
        })
        .mockResolvedValueOnce({
          sessions: [
            {
              name: 'projects/p/locations/l/sessions/page-2',
              userId: 'pagedUser',
            },
          ],
        });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'pagedUser',
      });

      expect(mockClient.listInternal).toHaveBeenCalledTimes(2);
      expect(mockClient.listInternal).toHaveBeenNthCalledWith(1, {
        name: 'reasoningEngines/12345',
        config: {filter: 'user_id="pagedUser"'},
      });
      expect(mockClient.listInternal).toHaveBeenNthCalledWith(2, {
        name: 'reasoningEngines/12345',
        config: {filter: 'user_id="pagedUser"', pageToken: 'next-page-token'},
      });
      expect(result.sessions.map((session) => session.id)).toEqual([
        'page-1',
        'page-2',
      ]);
    });

    it('order asc sorts sessions by lastUpdateTime ascending', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'testUser',
            updateTime: '2026-01-03T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            updateTime: '2026-01-01T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'testUser',
            updateTime: '2026-01-02T00:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
        order: 'asc',
      });

      expect(result.sessions.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    });

    it('order desc sorts sessions by lastUpdateTime descending', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            updateTime: '2026-01-01T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'testUser',
            updateTime: '2026-01-03T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'testUser',
            updateTime: '2026-01-02T00:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
        order: 'desc',
      });

      expect(result.sessions.map((s) => s.id)).toEqual(['s3', 's2', 's1']);
    });

    it('limit returns correct slice and metadata', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            updateTime: '2026-01-01T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'testUser',
            updateTime: '2026-01-02T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'testUser',
            updateTime: '2026-01-03T00:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
        limit: 2,
        order: 'asc',
      });

      expect(result.sessions.map((s) => s.id)).toEqual(['s1', 's2']);
      expect(result.totalItems).toBe(3);
      expect(result.totalPages).toBe(2);
      expect(result.page).toBe(1);
      expect(result.limit).toBe(2);
    });

    it('page + limit returns correct slice', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            updateTime: '2026-01-01T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'testUser',
            updateTime: '2026-01-02T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'testUser',
            updateTime: '2026-01-03T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s4',
            userId: 'testUser',
            updateTime: '2026-01-04T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s5',
            userId: 'testUser',
            updateTime: '2026-01-05T00:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
        page: 2,
        limit: 2,
        order: 'asc',
      });

      expect(result.sessions.map((s) => s.id)).toEqual(['s3', 's4']);
      expect(result.page).toBe(2);
      expect(result.limit).toBe(2);
      expect(result.totalItems).toBe(5);
      expect(result.totalPages).toBe(3);
    });

    it('offset skips sessions correctly', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            updateTime: '2026-01-01T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s2',
            userId: 'testUser',
            updateTime: '2026-01-02T00:00:00Z',
          },
          {
            name: 'projects/p/locations/l/sessions/s3',
            userId: 'testUser',
            updateTime: '2026-01-03T00:00:00Z',
          },
        ],
      });

      const result = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
        limit: 2,
        offset: 1,
        order: 'asc',
      });

      expect(result.sessions.map((s) => s.id)).toEqual(['s2', 's3']);
    });

    it('sends an empty user_id filter when userId is an empty string', async () => {
      mockClient.listInternal.mockResolvedValue({sessions: []});

      await service.listSessions({
        appName: '12345',
        userId: '',
      });

      expect(mockClient.listInternal).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345',
        config: {filter: 'user_id=""'},
      });
    });
  });

  describe('deleteSession', () => {
    it('deletes an existing session', async () => {
      await service.deleteSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'delete-session',
      });

      expect(mockClient.delete).toHaveBeenCalledWith({
        name: `reasoningEngines/12345/sessions/delete-session`,
      });
    });

    it('does not delete a session that belongs to another user', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/victim-session',
        userId: 'victimUser',
        sessionState: {},
        updateTime: new Date().toISOString(),
      });
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(
        service.deleteSession({
          appName: '12345',
          userId: 'attackerUser',
          sessionId: 'victim-session',
        }),
      ).rejects.toThrow(
        'Session victim-session does not belong to user attackerUser',
      );

      expect(mockClient.delete).not.toHaveBeenCalled();
      loggerSpy.mockRestore();
    });

    it("does not delete another user's session when userId is omitted", async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/victim-session',
        userId: 'victimUser',
        sessionState: {},
        updateTime: new Date().toISOString(),
      });
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(
        service.deleteSession({
          appName: '12345',
          userId: undefined as unknown as string,
          sessionId: 'victim-session',
        }),
      ).rejects.toThrow('does not belong to user');

      expect(mockClient.delete).not.toHaveBeenCalled();
      loggerSpy.mockRestore();
    });

    it('does not call delete when the session does not exist', async () => {
      mockClient.get.mockRejectedValue({code: 5});

      await service.deleteSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'missing-session',
      });

      expect(mockClient.delete).not.toHaveBeenCalled();
    });

    it('logs and rethrows when sessions.delete rejects with an Error', async () => {
      const deleteError = new Error('Delete RPC failed');
      mockClient.delete.mockRejectedValueOnce(deleteError);
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(
        service.deleteSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'delete-session',
        }),
      ).rejects.toThrow('Delete RPC failed');

      expect(loggerSpy).toHaveBeenCalledWith(
        'Error deleting session delete-session: Delete RPC failed',
      );
      loggerSpy.mockRestore();
    });

    it('logs the formatted message and rethrows when sessions.delete rejects with a non-Error object', async () => {
      const plainRejection = {code: 13, message: 'Internal backend failure'};
      mockClient.delete.mockRejectedValueOnce(plainRejection);
      const loggerSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(
        service.deleteSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'delete-session',
        }),
      ).rejects.toEqual(plainRejection);

      expect(loggerSpy).toHaveBeenCalledWith(
        'Error deleting session delete-session: Internal backend failure',
      );
      loggerSpy.mockRestore();
    });
  });

  describe('appendEvent', () => {
    it('appends event to session and falls back on empty invocationId/author', async () => {
      const session = createSession({
        id: 'append-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: Date.now(),
      });

      const event = createEvent({
        timestamp: 1620000000000,
        author: undefined,
        invocationId: '',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });

      const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
      await service.appendEvent({session, event});
      dateSpy.mockRestore();

      expect(session.events).toHaveLength(1);
      expect(session.events[0]).toEqual(event);
      expect(session.lastUpdateTime).toBe(event.timestamp);

      expect(mockClient.events.append).toHaveBeenCalledWith({
        name: 'reasoningEngines/12345/sessions/append-session',
        author: 'user',
        invocationId: 'inv-1700000000000',
        timestamp: new Date(1620000000000).toISOString(),
        config: {
          content: {role: 'model', parts: [{text: 'hello'}]},
          actions: {
            artifactDelta: {},
            requestedAuthConfigs: {},
            requestedToolConfirmations: {},
            stateDelta: {},
          },
          errorCode: undefined,
          errorMessage: undefined,
          eventMetadata: {
            partial: undefined,
            turnComplete: undefined,
            interrupted: undefined,
            branch: undefined,
            customMetadata: undefined,
            longRunningToolIds: [],
            groundingMetadata: undefined,
          },
          rawEvent: expect.any(Object),
        },
      });
    });

    it('appends compaction metadata if event is compacted', async () => {
      const session = createSession({
        id: 's1',
        appName: '12345',
        userId: 'u1',
        events: [],
      });
      const event = createEvent({
        timestamp: Date.now(),
        content: {role: 'model', parts: []},
      });
      const eventWithCompaction = event as unknown as {
        isCompacted: boolean;
        startTime: number;
        endTime: number;
        compactedContent: object;
      };
      eventWithCompaction.isCompacted = true;
      eventWithCompaction.startTime = 1000;
      eventWithCompaction.endTime = 2000;
      eventWithCompaction.compactedContent = {role: 'user', parts: []};

      await service.appendEvent({session, event});

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            eventMetadata: expect.objectContaining({
              customMetadata: expect.objectContaining({
                _compaction: expect.any(Object),
              }),
            }),
          }),
        }),
      );
    });

    it('appends usage metadata if present', async () => {
      const session = createSession({
        id: 's1',
        appName: '12345',
        userId: 'u1',
        events: [],
      });
      const event = createEvent({
        timestamp: Date.now(),
        content: {role: 'model', parts: []},
      });
      const eventWithUsage = event as unknown as {
        usageMetadata: object;
      };
      eventWithUsage.usageMetadata = {promptTokens: 10};

      await service.appendEvent({session, event});

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            eventMetadata: expect.objectContaining({
              customMetadata: expect.objectContaining({
                _usage_metadata: {promptTokens: 10},
              }),
            }),
          }),
        }),
      );
    });

    it('passes provided author and invocationId from Event', async () => {
      const session = createSession({
        id: 'append-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: Date.now(),
      });

      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent-bot',
        invocationId: 'inv-explicit-id',
        content: {role: 'model', parts: [{text: 'hello'}]},
      });

      await service.appendEvent({session, event});

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          author: 'agent-bot',
          invocationId: 'inv-explicit-id',
        }),
      );
    });

    it('handles event without actions in appendEvent', async () => {
      const session = createSession({
        id: 's1',
        appName: '12345',
        userId: 'u1',
        events: [],
      });
      const event = createEvent({
        timestamp: Date.now(),
        content: {role: 'model', parts: []},
      });
      delete (event as unknown as {actions?: object}).actions;

      await service.appendEvent({session, event});

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            actions: undefined,
          }),
        }),
      );
    });

    describe('agent transfer action', () => {
      const transferSession = () =>
        createSession({
          id: 'transfer-session',
          appName: '12345',
          userId: 'testUser',
          events: [],
          lastUpdateTime: Date.now(),
        });

      it('sends the transfer under the name the API defines', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'router',
          invocationId: 'inv-1',
          actions: {transferToAgent: 'billing_agent'},
        });

        await service.appendEvent({session: transferSession(), event});

        const sent = mockClient.events.append.mock.calls.at(-1)![0];
        expect(sent.config.actions.transferAgent).toBe('billing_agent');
        expect(sent.config.actions.transferToAgent).toBeUndefined();
      });

      it('round-trips the transfer when rawEvent is absent', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'router',
          invocationId: 'inv-1',
          actions: {transferToAgent: 'billing_agent'},
        });

        await service.appendEvent({session: transferSession(), event});
        const sent = mockClient.events.append.mock.calls.at(-1)![0];
        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            {
              name: 'reasoningEngines/12345/sessions/transfer-session/events/e1',
              author: sent.author,
              invocationId: sent.invocationId,
              timestamp: sent.timestamp,
              content: sent.config.content,
              actions: sent.config.actions,
              eventMetadata: sent.config.eventMetadata,
            },
          ],
        });

        const session = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'transfer-session',
        });

        expect(session!.events[0].actions.transferToAgent).toBe(
          'billing_agent',
        );
      });

      it('does not mutate the caller event', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'router',
          invocationId: 'inv-1',
          actions: {transferToAgent: 'billing_agent'},
        });

        await service.appendEvent({session: transferSession(), event});

        expect(event.actions.transferToAgent).toBe('billing_agent');
        expect('transferAgent' in event.actions).toBe(false);
      });

      it('adds no transfer key when the event has none', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'agent',
          invocationId: 'inv-1',
          content: {role: 'model', parts: [{text: 'hi'}]},
        });

        await service.appendEvent({session: transferSession(), event});

        const sent = mockClient.events.append.mock.calls.at(-1)![0];
        expect('transferAgent' in sent.config.actions).toBe(false);
      });
    });

    describe('unsupported fields and fallback', () => {
      const appendSession = () =>
        createSession({
          id: 'append-session',
          appName: '12345',
          userId: 'testUser',
          events: [],
          lastUpdateTime: Date.now(),
        });

      /** The request config captured by the first appendEvent call. */
      const appendedConfig = () =>
        mockClient.events.append.mock.calls[0][0].config;

      it('strips partMetadata from content and rawEvent without mutating the event', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          content: {
            role: 'user',
            parts: [
              {text: 'hello', partMetadata: {source: 'portal'}},
              {text: 'world', partMetadata: {source: 'portal'}},
            ],
          },
        });

        await service.appendEvent({session: appendSession(), event});

        const config = appendedConfig();
        expect(config.content).toEqual({
          role: 'user',
          parts: [{text: 'hello'}, {text: 'world'}],
        });
        expect(config.rawEvent?.content).toEqual({
          role: 'user',
          parts: [{text: 'hello'}, {text: 'world'}],
        });
        expect(event.content?.parts?.[0].partMetadata).toEqual({
          source: 'portal',
        });
      });

      it('handles content without parts', async () => {
        const event = createEvent({
          timestamp: 1620000000000,
          content: {role: 'user'},
        });

        await service.appendEvent({session: appendSession(), event});

        expect(appendedConfig().content).toEqual({role: 'user'});
      });

      it('handles an event without content', async () => {
        const event = createEvent({timestamp: 1620000000000});
        delete event.content;

        await service.appendEvent({session: appendSession(), event});

        const config = appendedConfig();
        expect(config.content).toBeUndefined();
        expect(config.rawEvent).not.toHaveProperty('content');
      });

      it('retries without rawEvent when the API rejects it with 400', async () => {
        const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        // The retry reuses the request object, so record what each attempt
        // actually carried instead of inspecting it afterwards.
        const sentRawEvent: boolean[] = [];
        mockClient.events.append
          .mockImplementationOnce(async (params) => {
            sentRawEvent.push(params.config?.rawEvent !== undefined);
            throw new ApiError({message: 'Unknown name', status: 400});
          })
          .mockImplementationOnce(async (params) => {
            sentRawEvent.push(params.config?.rawEvent !== undefined);
            return {};
          });
        const event = createEvent({
          timestamp: 1620000000000,
          content: {role: 'user', parts: [{text: 'hello'}]},
        });

        await service.appendEvent({session: appendSession(), event});

        expect(sentRawEvent).toEqual([true, false]);
        // Reusing the request is what keeps the retry's invocation id and
        // timestamp identical to the first attempt's.
        const [first, second] = mockClient.events.append.mock.calls;
        expect(second[0]).toBe(first[0]);
        loggerSpy.mockRestore();
      });

      it.each([
        ['a server error', new ApiError({message: 'try later', status: 503})],
        ['a network error', new Error('socket hang up')],
      ])('rethrows %s without re-appending', async (_label, failure) => {
        mockClient.events.append.mockRejectedValueOnce(failure);
        const event = createEvent({
          timestamp: 1620000000000,
          content: {role: 'user', parts: [{text: 'hello'}]},
        });

        await expect(
          service.appendEvent({session: appendSession(), event}),
        ).rejects.toBe(failure);
        expect(mockClient.events.append).toHaveBeenCalledTimes(1);
      });
    });

    it('skips partial events without updating lastUpdateTime, state, events, or calling the API', async () => {
      const session = createSession({
        id: 'partial-session',
        appName: '12345',
        userId: 'testUser',
        state: {existing: 'value'},
        events: [],
        lastUpdateTime: 1000,
      });
      const partialEvent = createEvent({
        invocationId: 'inv-partial',
        author: 'model',
        timestamp: 2000,
        partial: true,
        content: {role: 'model', parts: [{text: 'streaming chunk'}]},
        actions: {
          stateDelta: {
            newKey: 'newValue',
            [`${State.TEMP_PREFIX}scratch`]: 'ephemeral',
          },
        },
      });

      const returned = await service.appendEvent({
        session,
        event: partialEvent,
      });

      expect(returned).toBe(partialEvent);
      expect(mockClient.events.append).not.toHaveBeenCalled();
      expect(session.lastUpdateTime).toBe(1000);
      expect(session.events).toEqual([]);
      expect(session.state).toEqual({existing: 'value'});
      expect(Object.hasOwn(session.state, `${State.TEMP_PREFIX}scratch`)).toBe(
        false,
      );
    });

    it('retains temp state while leaving persisted state, events, and lastUpdateTime unchanged on remote failure, then commits once on retry', async () => {
      const session = createSession({
        id: 'retry-session',
        appName: '12345',
        userId: 'testUser',
        state: {existing: 'value'},
        events: [],
        lastUpdateTime: 1000,
      });
      const event = createEvent({
        id: 'evt-retry-1',
        invocationId: 'inv-retry',
        author: 'model',
        timestamp: 2000,
        actions: {
          stateDelta: {
            normalKey: 'persisted',
            [`${State.TEMP_PREFIX}scratch`]: 'ephemeral',
          },
        },
      });
      mockClient.events.append
        .mockRejectedValueOnce(new Error('network failure'))
        .mockResolvedValueOnce({});

      await expect(service.appendEvent({session, event})).rejects.toThrow(
        'network failure',
      );

      expect(session.state).toEqual({
        existing: 'value',
        [`${State.TEMP_PREFIX}scratch`]: 'ephemeral',
      });
      expect(session.events).toEqual([]);
      expect(session.lastUpdateTime).toBe(1000);
      expect(event.actions.stateDelta).toEqual({normalKey: 'persisted'});

      await service.appendEvent({session, event});

      expect(mockClient.events.append).toHaveBeenCalledTimes(2);
      expect(session.state).toEqual({
        existing: 'value',
        [`${State.TEMP_PREFIX}scratch`]: 'ephemeral',
        normalKey: 'persisted',
      });
      expect(session.events).toEqual([event]);
      expect(session.lastUpdateTime).toBe(2000);
    });

    it('preserves write-order stamps across temp application, trimming, and post-RPC commit', async () => {
      const session = createSession({
        id: 'stamp-session',
        appName: '12345',
        userId: 'testUser',
        state: {},
        events: [],
        lastUpdateTime: 1000,
      });
      const olderDelta: Record<string, unknown> = {};
      const olderState = new State(session.state, olderDelta);
      olderState.set('attempts', 1);
      olderState.set(`${State.TEMP_PREFIX}scratch`, 'oldTemp');

      const newerDelta: Record<string, unknown> = {};
      const newerState = new State(session.state, newerDelta);
      newerState.set('attempts', 2);
      newerState.set(`${State.TEMP_PREFIX}scratch`, 'newTemp');

      const olderEvent = createEvent({
        id: 'evt-older-stamp',
        invocationId: 'inv-stamp',
        author: 'model',
        timestamp: 2000,
        actions: {stateDelta: olderDelta},
      });
      await service.appendEvent({session, event: olderEvent});

      expect(session.state['attempts']).toBe(2);
      expect(session.state[`${State.TEMP_PREFIX}scratch`]).toBe('newTemp');
    });

    it('handles events whose actions omit requestedAuthConfigs at runtime', async () => {
      const session = createSession({
        id: 'missing-auth-configs-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: 1000,
      });
      const event = createEvent({
        id: 'evt-no-auth-prop',
        invocationId: 'inv-no-auth-prop',
        author: 'model',
        timestamp: 2000,
      });
      Reflect.deleteProperty(event.actions, 'requestedAuthConfigs');

      await service.appendEvent({session, event});

      const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
      expect(sent?.config.actions).toBeDefined();
      expect('requestedAuthConfigs' in (sent?.config.actions ?? {})).toBe(
        false,
      );
    });

    it.each([
      ['via rawEvent', false],
      ['via 400 fallback without rawEvent', true],
    ])(
      'round-trips full event fields and normalizes requestedAuthConfigs %s',
      async (_label, simulate400Fallback) => {
        const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          if (simulate400Fallback) {
            mockClient.events.append
              .mockRejectedValueOnce(
                new ApiError({message: 'Unknown name rawEvent', status: 400}),
              )
              .mockResolvedValueOnce({});
          }

          const session = createSession({
            id: 'roundtrip-session',
            appName: '12345',
            userId: 'testUser',
            events: [],
            lastUpdateTime: 1000,
          });
          const authConfig: AuthConfig = {
            authScheme: {
              type: AuthSchemeType.OAUTH2,
              flows: {
                implicit: {
                  authorizationUrl: 'https://example.com/auth',
                  scopes: {},
                },
              },
            },
            rawAuthCredential: undefined,
            credentialKey: 'cred-test-auth',
          };
          const eventToAppend = createEvent({
            id: 'evt-roundtrip-1',
            invocationId: 'newInvocation',
            author: 'model',
            timestamp: 1734005533000,
            content: {role: 'model', parts: [{text: 'new content'}]},
            actions: {
              transferToAgent: 'anotherAgent',
              stateDelta: {newKey: 'newValue'},
              skipSummarization: true,
              requestedAuthConfigs: {
                testAuth: authConfig,
              },
            },
            errorCode: '1',
            errorMessage: 'test error',
            branch: 'testBranch',
            customMetadata: {custom: 'data'},
            longRunningToolIds: ['tool-2'],
          });

          await service.appendEvent({session, event: eventToAppend});

          expect(mockClient.events.append).toHaveBeenCalledTimes(
            simulate400Fallback ? 2 : 1,
          );
          const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
          if (simulate400Fallback) {
            expect(sent?.config.rawEvent).toBeUndefined();
          } else {
            expect(sent?.config.rawEvent).toBeDefined();
          }
          const sentAuthConfig =
            sent?.config.actions.requestedAuthConfigs['testAuth'];
          expect(sentAuthConfig).toEqual({
            authScheme: {
              type: AuthSchemeType.OAUTH2,
              flows: {
                implicit: {
                  authorizationUrl: 'https://example.com/auth',
                  scopes: {},
                },
              },
            },
            credentialKey: 'cred-test-auth',
          });
          expect(Object.hasOwn(sentAuthConfig, 'rawAuthCredential')).toBe(
            false,
          );
          expect(Object.hasOwn(authConfig, 'rawAuthCredential')).toBe(true);

          const storedApiEvent: unknown = JSON.parse(
            JSON.stringify({
              name: 'projects/p/locations/l/reasoningEngines/12345/sessions/roundtrip-session/events/server-1000',
              author: sent?.author,
              invocationId: sent?.invocationId,
              timestamp: sent?.timestamp,
              content: sent?.config.content,
              actions: sent?.config.actions,
              eventMetadata: sent?.config.eventMetadata,
              errorCode: sent?.config.errorCode,
              errorMessage: sent?.config.errorMessage,
              ...(simulate400Fallback ? {} : {rawEvent: sent?.config.rawEvent}),
            }),
          );
          mockClient.events.listInternal.mockResolvedValue({
            sessionEvents: [storedApiEvent],
          });

          const retrievedSession = await service.getSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: 'roundtrip-session',
          });

          expect(retrievedSession?.events).toHaveLength(1);
          const restored = retrievedSession?.events[0];
          expect(restored?.id).toBe(
            simulate400Fallback ? 'server-1000' : 'evt-roundtrip-1',
          );
          expect(restored?.invocationId).toBe('newInvocation');
          expect(restored?.author).toBe('model');
          expect(restored?.timestamp).toBe(1734005533000);
          expect(restored?.content).toEqual({
            role: 'model',
            parts: [{text: 'new content'}],
          });
          expect(restored?.actions.transferToAgent).toBe('anotherAgent');
          expect(restored?.actions.stateDelta).toEqual({newKey: 'newValue'});
          expect(restored?.actions.skipSummarization).toBe(true);
          expect(restored?.actions.requestedAuthConfigs).toEqual({
            testAuth: {
              authScheme: {
                type: AuthSchemeType.OAUTH2,
                flows: {
                  implicit: {
                    authorizationUrl: 'https://example.com/auth',
                    scopes: {},
                  },
                },
              },
              credentialKey: 'cred-test-auth',
            },
          });
          expect(restored?.errorCode).toBe('1');
          expect(restored?.errorMessage).toBe('test error');
          expect(restored?.branch).toBe('testBranch');
          expect(restored?.customMetadata).toEqual({custom: 'data'});
          expect(restored?.longRunningToolIds).toEqual(['tool-2']);
        } finally {
          loggerSpy.mockRestore();
        }
      },
    );
  });

  describe('workflow event fields', () => {
    const appendSession = () =>
      createSession({
        id: 'wf-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: Date.now(),
      });

    /**
     * Replays an API event the way the real service sees it: the request is
     * serialized on the wire, so anything that survives only by object
     * identity (a `Date`, `Map` or `Set` inside `output`) must not survive
     * here either.
     */
    const overTheWire = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value)) as T;

    const readBackWithoutRawEvent = async () => {
      const sent = mockClient.events.append.mock.calls.at(-1)![0];
      const apiEvent = overTheWire({
        name: 'reasoningEngines/12345/sessions/wf-session/events/e1',
        author: sent.author,
        invocationId: sent.invocationId,
        timestamp: sent.timestamp,
        content: sent.config.content,
        actions: sent.config.actions,
        eventMetadata: sent.config.eventMetadata,
      });
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [apiEvent],
      });
      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'wf-session',
      });
      return {apiEvent, event: session!.events[0]};
    };

    it('writes workflow fields into customMetadata', async () => {
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'reviewer',
        invocationId: 'inv-1',
        output: {score: 7},
        route: 'approved',
        nodeInfo: {path: 'wf.reviewer', messageAsOutput: true},
        isolationScope: 'wf:evt_1',
        actions: {agentState: {input: 'draft'}, endOfAgent: true},
      });

      await service.appendEvent({session: appendSession(), event});

      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            eventMetadata: expect.objectContaining({
              customMetadata: expect.objectContaining({
                _workflow: {
                  output: {score: 7},
                  route: 'approved',
                  nodeInfo: {path: 'wf.reviewer', messageAsOutput: true},
                  isolationScope: 'wf:evt_1',
                  agentState: {input: 'draft'},
                  endOfAgent: true,
                },
              }),
            }),
          }),
        }),
      );
    });

    it('writes no workflow metadata for a plain event', async () => {
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-1',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });

      await service.appendEvent({session: appendSession(), event});

      const sent = mockClient.events.append.mock.calls.at(-1)![0];
      expect(sent.config.eventMetadata.customMetadata).toBeUndefined();
    });

    it('restores workflow fields when rawEvent is absent', async () => {
      const original = createEvent({
        timestamp: 1620000000000,
        author: 'reviewer',
        invocationId: 'inv-1',
        output: {score: 7},
        route: 'approved',
        nodeInfo: {path: 'wf.reviewer', outputFor: ['wf.reviewer']},
        isolationScope: 'wf:evt_1',
        actions: {agentState: {input: 'draft'}, endOfAgent: true},
      });

      await service.appendEvent({session: appendSession(), event: original});
      const {event} = await readBackWithoutRawEvent();

      expect(event.output).toEqual({score: 7});
      expect(event.route).toBe('approved');
      expect(event.nodeInfo).toEqual({
        path: 'wf.reviewer',
        outputFor: ['wf.reviewer'],
      });
      expect(event.isolationScope).toBe('wf:evt_1');
      expect(event.actions.agentState).toEqual({input: 'draft'});
      expect(event.actions.endOfAgent).toBe(true);
    });

    it('round-trips a falsy output rather than dropping it', async () => {
      for (const output of [false, 0, '', null]) {
        mockClient.events.append.mockClear();
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'gate',
          invocationId: 'inv-1',
          nodeInfo: {path: 'wf.gate'},
          output,
        });

        await service.appendEvent({session: appendSession(), event});
        const {event: readBack} = await readBackWithoutRawEvent();

        expect(readBack.output).toBe(output);
      }
    });

    it('keeps the workflow key out of user-visible customMetadata', async () => {
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'reviewer',
        invocationId: 'inv-1',
        output: 'done',
        nodeInfo: {path: 'wf.reviewer'},
        customMetadata: {tenant: 'acme'},
      });

      await service.appendEvent({session: appendSession(), event});
      const {apiEvent, event: readBack} = await readBackWithoutRawEvent();

      expect(readBack.customMetadata).toEqual({tenant: 'acme'});
      expect(readBack.output).toBe('done');
      expect(
        (apiEvent.eventMetadata.customMetadata as Record<string, unknown>)
          ._workflow,
      ).toBeDefined();
    });

    it('lets a resumed workflow rehydrate from reconstructed events', async () => {
      const completed = createEvent({
        timestamp: 1620000000000,
        author: 'fetch',
        invocationId: 'inv-1',
        nodeInfo: {path: 'wf.fetch'},
        output: 'A(x)',
      });
      const paused = createEvent({
        timestamp: 1620000001000,
        author: 'gate',
        invocationId: 'inv-1',
        nodeInfo: {path: 'wf.gate'},
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'adk_request_input', id: 'gate-1'}}],
        },
        longRunningToolIds: ['gate-1'],
        actions: {agentState: {input: 'A(x)'}},
      });

      const apiEvents = [];
      for (const event of [completed, paused]) {
        mockClient.events.append.mockClear();
        await service.appendEvent({session: appendSession(), event});
        const sent = mockClient.events.append.mock.calls.at(-1)![0];
        apiEvents.push(
          overTheWire({
            name: `reasoningEngines/12345/sessions/wf-session/events/${apiEvents.length}`,
            author: sent.author,
            invocationId: sent.invocationId,
            timestamp: sent.timestamp,
            content: sent.config.content,
            actions: sent.config.actions,
            eventMetadata: sent.config.eventMetadata,
          }),
        );
      }
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: apiEvents,
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'wf-session',
      });

      const states = reconstructNodeStates(session!.events, 'wf');
      expect(states.get('fetch')?.output).toBe('A(x)');
      expect(isFastForwardable(states.get('fetch')!)).toBe(true);
      expect([...states.get('gate')!.interruptIds]).toEqual(['gate-1']);
      expect(states.get('gate')?.input).toBe('A(x)');
    });
  });

  describe('cacheMetadata and cacheCreationTokenCount persistence', () => {
    const cacheSession = () =>
      createSession({
        id: 'cache-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: Date.now(),
      });

    const overTheWire = <T>(value: T): T =>
      JSON.parse(JSON.stringify(value)) as T;

    const readBack = async (options: {includeRawEvent: boolean}) => {
      const sent = mockClient.events.append.mock.calls.at(-1)![0];
      const apiEvent = overTheWire({
        name: 'reasoningEngines/12345/sessions/cache-session/events/e1',
        author: sent.author,
        invocationId: sent.invocationId,
        timestamp: sent.timestamp,
        content: sent.config.content,
        actions: sent.config.actions,
        eventMetadata: sent.config.eventMetadata,
        ...(options.includeRawEvent ? {rawEvent: sent.config.rawEvent} : {}),
      });
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [apiEvent],
      });
      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'cache-session',
      });
      return {sent, apiEvent, event: session!.events[0]};
    };

    it('writes snake_case cacheMetadata and cacheCreationTokenCount without mutating caller objects', async () => {
      const cacheMetadata = createCacheMetadata({
        cacheName: 'projects/123/locations/us-central1/cachedContents/456',
        expireTime: 2000,
        fingerprint: 'fp-active',
        invocationsUsed: 0,
        contentsCount: 0,
        createdAt: 1000,
      });
      const customMetadata = {tenant: 'acme'};
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-1',
        cacheMetadata,
        cacheCreationTokenCount: 1500,
        customMetadata,
      });

      await service.appendEvent({session: cacheSession(), event});

      const sent = mockClient.events.append.mock.calls.at(-1)![0];
      expect(sent.config.rawEvent.cacheMetadata).toEqual({
        cache_name: 'projects/123/locations/us-central1/cachedContents/456',
        expire_time: 2000,
        fingerprint: 'fp-active',
        invocations_used: 0,
        contents_count: 0,
        created_at: 1000,
      });
      expect(sent.config.rawEvent.cacheCreationTokenCount).toBe(1500);
      expect(sent.config.eventMetadata.customMetadata).toEqual({
        tenant: 'acme',
        _cache_metadata: {
          cache_name: 'projects/123/locations/us-central1/cachedContents/456',
          expire_time: 2000,
          fingerprint: 'fp-active',
          invocations_used: 0,
          contents_count: 0,
          created_at: 1000,
        },
        _cache_creation_token_count: 1500,
      });
      expect(event.cacheMetadata).toEqual({
        cacheName: 'projects/123/locations/us-central1/cachedContents/456',
        expireTime: 2000,
        fingerprint: 'fp-active',
        invocationsUsed: 0,
        contentsCount: 0,
        createdAt: 1000,
      });
      expect(Object.isFrozen(event.cacheMetadata)).toBe(true);
      expect(event.customMetadata).toEqual({tenant: 'acme'});
    });

    it('preserves zero cacheCreationTokenCount in rawEvent and customMetadata', async () => {
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-1',
        cacheMetadata: createCacheMetadata({
          fingerprint: 'fp-zero',
          contentsCount: 2,
        }),
        cacheCreationTokenCount: 0,
      });

      await service.appendEvent({session: cacheSession(), event});

      const {sent, event: fromRaw} = await readBack({includeRawEvent: true});
      expect(sent.config.rawEvent.cacheCreationTokenCount).toBe(0);
      expect(
        sent.config.eventMetadata.customMetadata._cache_creation_token_count,
      ).toBe(0);
      expect(fromRaw.cacheCreationTokenCount).toBe(0);
      expect(fromRaw.cacheMetadata).toEqual({
        fingerprint: 'fp-zero',
        contentsCount: 2,
      });
    });

    it('omits cache customMetadata keys when cacheMetadata and cacheCreationTokenCount are undefined', async () => {
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-1',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });

      await service.appendEvent({session: cacheSession(), event});

      const sent = mockClient.events.append.mock.calls.at(-1)![0];
      expect(sent.config.eventMetadata.customMetadata).toBeUndefined();
      expect('cacheMetadata' in sent.config.rawEvent).toBe(false);
      expect('cacheCreationTokenCount' in sent.config.rawEvent).toBe(false);
    });

    it.each([
      {
        label: 'snake_case active cacheMetadata',
        rawCacheMetadata: {
          cache_name: 'projects/123/locations/us-central1/cachedContents/456',
          expire_time: 2000,
          fingerprint: 'fp-active',
          invocations_used: 0,
          contents_count: 3,
          created_at: 1000,
        },
        cacheCreationTokenCount: 1500,
        expectedCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: 2000,
          fingerprint: 'fp-active',
          invocationsUsed: 0,
          contentsCount: 3,
          createdAt: 1000,
        },
      },
      {
        label: 'snake_case fingerprint-only cacheMetadata with null optionals',
        rawCacheMetadata: {
          cache_name: null,
          expire_time: null,
          fingerprint: 'fp-nulls',
          invocations_used: null,
          contents_count: 0,
          created_at: null,
        },
        cacheCreationTokenCount: 0,
        expectedCacheMetadata: {
          fingerprint: 'fp-nulls',
          contentsCount: 0,
        },
      },
      {
        label: 'camelCase cacheMetadata in rawEvent',
        rawCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/789',
          expireTime: 3000,
          fingerprint: 'fp-camel',
          invocationsUsed: 2,
          contentsCount: 4,
        },
        cacheCreationTokenCount: 250,
        expectedCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/789',
          expireTime: 3000,
          fingerprint: 'fp-camel',
          invocationsUsed: 2,
          contentsCount: 4,
        },
      },
    ])(
      'normalizes $label on rawEvent read',
      async ({
        rawCacheMetadata,
        cacheCreationTokenCount,
        expectedCacheMetadata,
      }) => {
        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            {
              name: 'reasoningEngines/12345/sessions/cache-session/events/e1',
              author: 'agent',
              invocationId: 'inv-1',
              timestamp: '2026-04-09T13:00:00Z',
              rawEvent: {
                id: 'e1',
                invocationId: 'inv-1',
                author: 'agent',
                actions: {
                  stateDelta: {},
                  artifactDelta: {},
                  requestedAuthConfigs: {},
                  requestedToolConfirmations: {},
                },
                timestamp: 1620000000000,
                cacheMetadata: rawCacheMetadata,
                cacheCreationTokenCount,
              },
            },
          ],
        });

        const session = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'cache-session',
        });

        expect(session?.events[0].cacheMetadata).toEqual(expectedCacheMetadata);
        expect(session?.events[0].cacheCreationTokenCount).toBe(
          cacheCreationTokenCount,
        );
      },
    );

    it('restores active, fingerprint-only, and zero-count cache fields across 400 rawEvent fallback', async () => {
      const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        mockClient.events.append
          .mockRejectedValueOnce(
            new ApiError({message: 'Unknown name rawEvent', status: 400}),
          )
          .mockResolvedValueOnce({});

        const activeMetadata = createCacheMetadata({
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: 2000,
          fingerprint: 'fp-active',
          invocationsUsed: 2,
          contentsCount: 5,
        });
        await service.appendEvent({
          session: cacheSession(),
          event: createEvent({
            timestamp: 1620000000000,
            author: 'agent',
            invocationId: 'inv-1',
            cacheMetadata: activeMetadata,
            cacheCreationTokenCount: 0,
            customMetadata: {tenant: 'acme'},
          }),
        });

        const {event: restoredActive} = await readBack({
          includeRawEvent: false,
        });
        expect(restoredActive.cacheMetadata).toEqual({
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: 2000,
          fingerprint: 'fp-active',
          invocationsUsed: 2,
          contentsCount: 5,
        });
        expect(restoredActive.cacheCreationTokenCount).toBe(0);
        expect(restoredActive.customMetadata).toEqual({tenant: 'acme'});

        mockClient.events.append.mockResolvedValue({});
        await service.appendEvent({
          session: cacheSession(),
          event: createEvent({
            timestamp: 1620000001000,
            author: 'agent',
            invocationId: 'inv-2',
            cacheMetadata: createCacheMetadata({
              fingerprint: 'fp-only',
              contentsCount: 1,
            }),
            cacheCreationTokenCount: 1500,
          }),
        });

        const {event: restoredFingerprint} = await readBack({
          includeRawEvent: false,
        });
        expect(restoredFingerprint.cacheMetadata).toEqual({
          fingerprint: 'fp-only',
          contentsCount: 1,
        });
        expect(restoredFingerprint.cacheCreationTokenCount).toBe(1500);
        expect(restoredFingerprint.customMetadata).toBeUndefined();
      } finally {
        loggerSpy.mockRestore();
      }
    });

    it('drops invalid _cache_creation_token_count and collapses empty customMetadata without mutating API response', async () => {
      const apiCustomMetadata = {
        _cache_metadata: {
          fingerprint: 'fp-1',
          contents_count: 2,
          cache_name: null,
          expire_time: null,
          invocations_used: null,
        },
        _cache_creation_token_count: 'not-a-number',
      };
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'reasoningEngines/12345/sessions/cache-session/events/e1',
            author: 'agent',
            invocationId: 'inv-1',
            timestamp: '2026-04-09T13:00:00Z',
            eventMetadata: {customMetadata: apiCustomMetadata},
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'cache-session',
      });

      const restored = session!.events[0];
      expect(restored.cacheMetadata).toEqual({
        fingerprint: 'fp-1',
        contentsCount: 2,
      });
      expect(Object.isFrozen(restored.cacheMetadata)).toBe(true);
      expect(restored.cacheCreationTokenCount).toBeUndefined();
      expect(restored.customMetadata).toBeUndefined();
      expect(apiCustomMetadata._cache_creation_token_count).toBe(
        'not-a-number',
      );
    });

    it('drops non-finite and invalid cacheCreationTokenCount in appendEvent', async () => {
      for (const badCount of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5]) {
        await service.appendEvent({
          session: cacheSession(),
          event: createEvent({
            timestamp: 1620000000000,
            author: 'agent',
            invocationId: 'inv-bad-count',
            cacheCreationTokenCount: badCount,
          }),
        });

        const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
        expect(sent?.config.eventMetadata.customMetadata).toBeUndefined();
        expect('cacheCreationTokenCount' in (sent?.config.rawEvent ?? {})).toBe(
          false,
        );
      }
    });

    it.each([
      ['null', null],
      ['string', '100'],
      ['negative integer', -1],
      ['float', 1.5],
      ['boolean', true],
    ])(
      'drops invalid persisted cacheCreationTokenCount (%s) on both rawEvent and fallback paths',
      async (_label, badCount) => {
        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            {
              name: 'reasoningEngines/12345/sessions/cache-session/events/e-raw',
              author: 'agent',
              invocationId: 'inv-1',
              timestamp: '2026-04-09T13:00:00Z',
              rawEvent: {
                id: 'e-raw',
                invocationId: 'inv-1',
                author: 'agent',
                actions: {
                  stateDelta: {},
                  artifactDelta: {},
                  requestedAuthConfigs: {},
                  requestedToolConfirmations: {},
                },
                timestamp: 1620000000000,
                cacheCreationTokenCount: badCount,
              },
            },
            {
              name: 'reasoningEngines/12345/sessions/cache-session/events/e-fallback',
              author: 'agent',
              invocationId: 'inv-2',
              timestamp: '2026-04-09T13:00:01Z',
              eventMetadata: {
                customMetadata: {_cache_creation_token_count: badCount},
              },
            },
          ],
        });

        const session = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'cache-session',
        });

        expect(session?.events[0].cacheCreationTokenCount).toBeUndefined();
        expect('cacheCreationTokenCount' in (session?.events[0] ?? {})).toBe(
          false,
        );
        expect(session?.events[1].cacheCreationTokenCount).toBeUndefined();
        expect('cacheCreationTokenCount' in (session?.events[1] ?? {})).toBe(
          false,
        );
        expect(session?.events[1].customMetadata).toBeUndefined();
      },
    );

    it('handles runtime null cacheMetadata and cacheCreationTokenCount in appendEvent without throwing', async () => {
      const deserializedEvent = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-null',
        content: {role: 'model', parts: [{text: 'hi'}]},
      });
      Object.assign(deserializedEvent, {
        cacheMetadata: null,
        cacheCreationTokenCount: null,
      });

      await service.appendEvent({
        session: cacheSession(),
        event: deserializedEvent,
      });

      const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
      expect(sent).toBeDefined();
      expect(sent.config.eventMetadata.customMetadata).toBeUndefined();
      expect('cacheMetadata' in sent.config.rawEvent).toBe(false);
      expect('cacheCreationTokenCount' in sent.config.rawEvent).toBe(false);
    });

    it('strips explicit null optional fields when normalizing cacheMetadata in appendEvent', async () => {
      const runtimeCacheMetadata = {
        cacheName: null,
        expireTime: null,
        invocationsUsed: null,
        createdAt: null,
        fingerprint: 'fp-null-optionals',
        contentsCount: 2,
      };
      const event = createEvent({
        timestamp: 1620000000000,
        author: 'agent',
        invocationId: 'inv-null-optionals',
      });
      Object.assign(event, {cacheMetadata: runtimeCacheMetadata});

      await service.appendEvent({session: cacheSession(), event});

      const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
      expect(sent?.config.eventMetadata.customMetadata).toEqual({
        _cache_metadata: {
          fingerprint: 'fp-null-optionals',
          contents_count: 2,
        },
      });
      expect(sent?.config.rawEvent.cacheMetadata).toEqual({
        fingerprint: 'fp-null-optionals',
        contents_count: 2,
      });
      expect(runtimeCacheMetadata.cacheName).toBeNull();
    });

    it.each([
      {
        label: 'NaN expireTime',
        badCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: Number.NaN,
          invocationsUsed: 1,
          fingerprint: 'fp-bad',
          contentsCount: 2,
        },
      },
      {
        label: 'Infinity expireTime',
        badCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: Number.POSITIVE_INFINITY,
          invocationsUsed: 1,
          fingerprint: 'fp-bad',
          contentsCount: 2,
        },
      },
      {
        label: 'partial active fields missing invocationsUsed',
        badCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: 2000,
          fingerprint: 'fp-bad',
          contentsCount: 2,
        },
      },
      {
        label: 'negative contentsCount',
        badCacheMetadata: {
          fingerprint: 'fp-bad',
          contentsCount: -1,
        },
      },
      {
        label: 'fractional contentsCount',
        badCacheMetadata: {
          fingerprint: 'fp-bad',
          contentsCount: 1.5,
        },
      },
      {
        label: 'active cacheName with null optional fields',
        badCacheMetadata: {
          cacheName: 'projects/123/locations/us-central1/cachedContents/456',
          expireTime: null,
          invocationsUsed: null,
          fingerprint: 'fp-bad',
          contentsCount: 2,
        },
      },
    ])(
      'drops malformed runtime cacheMetadata ($label) in appendEvent',
      async ({badCacheMetadata}) => {
        const event = createEvent({
          timestamp: 1620000000000,
          author: 'agent',
          invocationId: 'inv-bad-cache',
        });
        Object.assign(event, {cacheMetadata: badCacheMetadata});

        await service.appendEvent({session: cacheSession(), event});

        const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
        expect(sent?.config.eventMetadata.customMetadata).toBeUndefined();
        expect('cacheMetadata' in (sent?.config.rawEvent ?? {})).toBe(false);
      },
    );

    it.each([
      {
        label: 'partial active fields missing invocationsUsed',
        badCacheMetadata: {
          cache_name: 'projects/123/locations/us-central1/cachedContents/456',
          expire_time: 2000,
          fingerprint: 'fp-bad',
          contents_count: 2,
        },
      },
      {
        label: 'whitespace-only cacheName',
        badCacheMetadata: {
          cache_name: '   ',
          expire_time: 2000,
          invocations_used: 1,
          fingerprint: 'fp-bad',
          contents_count: 2,
        },
      },
      {
        label: 'negative invocationsUsed',
        badCacheMetadata: {
          cache_name: 'projects/123/locations/us-central1/cachedContents/456',
          expire_time: 2000,
          invocations_used: -1,
          fingerprint: 'fp-bad',
          contents_count: 2,
        },
      },
      {
        label: 'fractional contentsCount',
        badCacheMetadata: {
          fingerprint: 'fp-bad',
          contents_count: 1.5,
        },
      },
      {
        label: 'wrong-typed optional active fields',
        badCacheMetadata: {
          cache_name: 123,
          expire_time: 'later',
          invocations_used: 'once',
          fingerprint: 'fp-bad',
          contents_count: 2,
        },
      },
    ])(
      'drops malformed persisted cacheMetadata ($label) on both rawEvent and fallback paths',
      async ({badCacheMetadata}) => {
        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            {
              name: 'reasoningEngines/12345/sessions/cache-session/events/e-raw',
              author: 'agent',
              invocationId: 'inv-1',
              timestamp: '2026-04-09T13:00:00Z',
              rawEvent: {
                id: 'e-raw',
                invocationId: 'inv-1',
                author: 'agent',
                actions: {
                  stateDelta: {},
                  artifactDelta: {},
                  requestedAuthConfigs: {},
                  requestedToolConfirmations: {},
                },
                timestamp: 1620000000000,
                cacheMetadata: badCacheMetadata,
              },
            },
            {
              name: 'reasoningEngines/12345/sessions/cache-session/events/e-fallback',
              author: 'agent',
              invocationId: 'inv-2',
              timestamp: '2026-04-09T13:00:01Z',
              eventMetadata: {
                customMetadata: {_cache_metadata: badCacheMetadata},
              },
            },
          ],
        });

        const session = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'cache-session',
        });

        expect(session?.events[0].cacheMetadata).toBeUndefined();
        expect('cacheMetadata' in (session?.events[0] ?? {})).toBe(false);
        expect(session?.events[1].cacheMetadata).toBeUndefined();
        expect(session?.events[1].customMetadata).toBeUndefined();
      },
    );
  });

  describe('actions.compaction persistence', () => {
    interface SentAppendParams {
      author?: string;
      invocationId?: string;
      timestamp?: string;
      config?: {
        actions?: unknown;
        eventMetadata?: unknown;
        rawEvent?: unknown;
      };
    }

    const compactionSession = () =>
      createSession({
        id: 'compaction-session',
        appName: '12345',
        userId: 'testUser',
        events: [],
        lastUpdateTime: Date.now(),
      });

    const toStoredApiEvent = ({
      sent,
      eventId,
      includeRawEvent = false,
    }: {
      sent: SentAppendParams | undefined;
      eventId: string;
      includeRawEvent?: boolean;
    }): unknown =>
      JSON.parse(
        JSON.stringify({
          name: `projects/p/locations/l/reasoningEngines/12345/sessions/compaction-session/events/${eventId}`,
          author: sent?.author,
          invocationId: sent?.invocationId,
          timestamp: sent?.timestamp,
          actions: sent?.config?.actions,
          eventMetadata: sent?.config?.eventMetadata,
          ...(includeRawEvent ? {rawEvent: sent?.config?.rawEvent} : {}),
        }),
      );

    it('strips compaction from API actions and preserves EventCompaction across 400 fallback without rawEvent', async () => {
      const loggerSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        mockClient.events.append
          .mockRejectedValueOnce(
            new ApiError({message: 'Unknown name rawEvent', status: 400}),
          )
          .mockResolvedValueOnce({});

        const slidingSummary = createCompactedEvent({
          id: 'evt-sliding-summary',
          author: 'user',
          invocationId: 'inv-compact',
          timestamp: 2500,
          startTime: 1000,
          endTime: 2000,
          compactedContent: 'Sliding window summary',
          actions: createEventActions({
            compaction: {
              startTimestamp: 1000,
              endTimestamp: 2000,
              compactedContent: {
                role: 'model',
                parts: [{text: 'Sliding window summary'}],
              },
            },
          }),
        });

        await service.appendEvent({
          session: compactionSession(),
          event: slidingSummary,
        });

        expect(mockClient.events.append).toHaveBeenCalledTimes(2);
        const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
        expect(sent?.config.rawEvent).toBeUndefined();
        expect('compaction' in (sent?.config.actions ?? {})).toBe(false);
        expect(sent?.config.eventMetadata.customMetadata).toEqual({
          _compaction: {
            startTimestamp: 1,
            endTimestamp: 2,
            compactedContent: {
              role: 'model',
              parts: [{text: 'Sliding window summary'}],
            },
          },
        });

        mockClient.events.listInternal.mockResolvedValue({
          sessionEvents: [
            toStoredApiEvent({sent, eventId: 'server-compact-1'}),
          ],
        });

        const retrieved = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: 'compaction-session',
        });

        const restored = retrieved?.events[0];
        expect(retrieved?.events).toHaveLength(1);
        expect(restored?.actions.compaction).toEqual({
          startTimestamp: 1000,
          endTimestamp: 2000,
          compactedContent: {
            role: 'model',
            parts: [{text: 'Sliding window summary'}],
          },
        });
        expect(restored && isCompactedEvent(restored)).toBe(false);
        expect(restored?.customMetadata).toBeUndefined();
      } finally {
        loggerSpy.mockRestore();
      }
    });

    it('persists actions.compaction-only events with millisecond bounds across rawEvent and structured fallback', async () => {
      const actionOnly = createEvent({
        id: 'evt-action-only',
        author: 'user',
        invocationId: 'inv-action-only',
        timestamp: 1700000000290,
        actions: createEventActions({
          compaction: {
            startTimestamp: 1001,
            endTimestamp: 1700000000290,
            compactedContent: {
              role: 'model',
              parts: [{text: 'Action-only summary'}],
            },
          },
        }),
      });

      await service.appendEvent({
        session: compactionSession(),
        event: actionOnly,
      });

      const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
      expect('compaction' in (sent?.config.actions ?? {})).toBe(false);
      const expectedWireCompaction = {
        startTimestamp: 1.001,
        endTimestamp: 1700000000.29,
        compactedContent: {
          role: 'model',
          parts: [{text: 'Action-only summary'}],
        },
      };
      expect(sent?.config.rawEvent?.actions?.compaction).toEqual(
        expectedWireCompaction,
      );
      expect(sent?.config.eventMetadata.customMetadata).toEqual({
        _compaction: expectedWireCompaction,
      });
      expect(actionOnly.actions.compaction?.startTimestamp).toBe(1001);
      expect(actionOnly.actions.compaction?.endTimestamp).toBe(1700000000290);

      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          toStoredApiEvent({sent, eventId: 'e-raw', includeRawEvent: true}),
          toStoredApiEvent({sent, eventId: 'e-structured'}),
        ],
      });

      const retrieved = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'compaction-session',
      });

      const events = retrieved?.events ?? [];
      expect(events).toHaveLength(2);
      expect(events[0]?.actions.compaction).toEqual(
        actionOnly.actions.compaction,
      );
      expect(events[1]?.actions.compaction).toEqual(
        actionOnly.actions.compaction,
      );
      expect(isCompactedEvent(events[1])).toBe(false);
    });

    it('restores legacy startTime/endTime _compaction payloads as CompactedEvent without actions.compaction', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/e-legacy-str',
            invocationId: 'inv-legacy-str',
            author: 'user',
            timestamp: '2026-04-09T13:01:00Z',
            eventMetadata: {
              customMetadata: {
                _compaction: {
                  startTime: 300,
                  endTime: 400,
                  compactedContent: 'Legacy string summary',
                },
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/e-legacy-content',
            invocationId: 'inv-legacy-content',
            author: 'user',
            timestamp: '2026-04-09T13:02:00Z',
            eventMetadata: {
              customMetadata: {
                _compaction: {
                  startTime: 500,
                  endTime: 600,
                  compactedContent: {
                    role: 'user',
                    parts: [
                      {thought: true, text: 'hidden'},
                      {text: 'Legacy content summary'},
                    ],
                  },
                },
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/e-legacy-invalid',
            invocationId: 'inv-legacy-invalid',
            author: 'user',
            timestamp: '2026-04-09T13:03:00Z',
            eventMetadata: {
              customMetadata: {
                _compaction: {
                  startTime: 700,
                  endTime: 800,
                  compactedContent: {unexpected: true},
                },
              },
            },
          },
        ],
      });

      const retrieved = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'compaction-session',
      });

      expect(retrieved?.events).toHaveLength(3);
      const stringEvent = retrieved?.events[0];
      if (!stringEvent || !isCompactedEvent(stringEvent)) {
        expect.unreachable('Expected stringEvent to be a CompactedEvent');
      }
      expect(stringEvent.actions.compaction).toBeUndefined();
      expect(stringEvent.startTime).toBe(300);
      expect(stringEvent.endTime).toBe(400);
      expect(stringEvent.compactedContent).toBe('Legacy string summary');

      const contentEvent = retrieved?.events[1];
      if (!contentEvent || !isCompactedEvent(contentEvent)) {
        expect.unreachable('Expected contentEvent to be a CompactedEvent');
      }
      expect(contentEvent.actions.compaction).toBeUndefined();
      expect(contentEvent.startTime).toBe(500);
      expect(contentEvent.endTime).toBe(600);
      expect(contentEvent.compactedContent).toBe('Legacy content summary');

      const invalidEvent = retrieved?.events[2];
      if (!invalidEvent) {
        expect.unreachable('Expected invalidEvent to be restored');
      }
      expect(invalidEvent.actions.compaction).toBeUndefined();
      expect(isCompactedEvent(invalidEvent)).toBe(false);
    });

    it('normalizes second-scale rawEvent and snake_case _compaction payloads into milliseconds and drops non-finite bounds', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/e-raw-seconds',
            invocationId: 'inv-raw-seconds',
            author: 'user',
            timestamp: '2023-11-14T22:13:20.123456Z',
            rawEvent: {
              id: 'e-raw-seconds',
              invocationId: 'inv-raw-seconds',
              author: 'user',
              actions: {
                compaction: {
                  startTimestamp: 1700000000.123456,
                  endTimestamp: 1700000100.1237,
                  compactedContent: {
                    role: 'model',
                    parts: [{text: 'Raw seconds summary'}],
                  },
                },
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/e-snake-seconds',
            invocationId: 'inv-snake-seconds',
            author: 'user',
            timestamp: '2023-11-14T22:13:20.123700Z',
            eventMetadata: {
              customMetadata: {
                _compaction: {
                  start_timestamp: 1700000000.123456,
                  end_timestamp: 1700000100.1237,
                  compacted_content: {
                    role: 'model',
                    parts: [
                      {text: 'Snake seconds summary'},
                      {
                        function_call: {
                          id: 'fc-snake-1',
                          name: 'lookupItem',
                          args: {keep_key: 1},
                        },
                      },
                      {
                        tool_call: {id: 'st-1', args: {search_queries: ['a']}},
                      },
                      {
                        tool_response: {
                          id: 'st-1',
                          response: {search_suggestions: 'b'},
                        },
                      },
                      {text: 'c', part_metadata: {source_file: 'a.pdf'}},
                    ],
                  },
                },
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/e-raw-nonfinite',
            invocationId: 'inv-raw-nonfinite',
            author: 'user',
            timestamp: '2023-11-14T22:13:21Z',
            rawEvent: {
              id: 'e-raw-nonfinite',
              invocationId: 'inv-raw-nonfinite',
              author: 'user',
              actions: {
                compaction: {
                  startTimestamp: 1e308,
                  endTimestamp: 1700000100,
                  compactedContent: {
                    role: 'model',
                    parts: [{text: 'Overflowing seconds'}],
                  },
                },
              },
            },
          },
          {
            name: 'projects/p/locations/l/sessions/s/events/e-structured-nonfinite',
            invocationId: 'inv-structured-nonfinite',
            author: 'user',
            timestamp: '2023-11-14T22:13:22Z',
            eventMetadata: {
              customMetadata: {
                _compaction: {
                  startTimestamp: 1700000000,
                  endTimestamp: Number.POSITIVE_INFINITY,
                  compactedContent: {
                    role: 'model',
                    parts: [{text: 'Invalid non-finite'}],
                  },
                },
              },
            },
          },
        ],
      });

      const retrieved = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'compaction-session',
      });

      const events = retrieved?.events ?? [];
      const expectedStartMs = new Date('2023-11-14T22:13:20.123456Z').getTime();
      expect(events).toHaveLength(4);
      expect(events[0]?.timestamp).toBe(expectedStartMs);
      expect(events[0]?.actions.compaction).toEqual({
        startTimestamp: expectedStartMs,
        endTimestamp: 1700000100123,
        compactedContent: {
          role: 'model',
          parts: [{text: 'Raw seconds summary'}],
        },
      });
      expect(events[1]?.actions.compaction).toEqual({
        startTimestamp: expectedStartMs,
        endTimestamp: 1700000100123,
        compactedContent: {
          role: 'model',
          parts: [
            {text: 'Snake seconds summary'},
            {
              functionCall: {
                id: 'fc-snake-1',
                name: 'lookupItem',
                args: {keep_key: 1},
              },
            },
            {toolCall: {id: 'st-1', args: {search_queries: ['a']}}},
            {
              toolResponse: {
                id: 'st-1',
                response: {search_suggestions: 'b'},
              },
            },
            {text: 'c', partMetadata: {source_file: 'a.pdf'}},
          ],
        },
      });
      expect(events[1]?.customMetadata).toBeUndefined();
      expect(events[2]?.actions.compaction).toBeUndefined();
      expect(events[3]?.actions.compaction).toBeUndefined();
      expect(events[3]?.customMetadata).toBeUndefined();
      expect(events[3] && isCompactedEvent(events[3])).toBe(false);
    });

    it('drops non-finite actions.compaction bounds on appendEvent without writing _compaction', async () => {
      const nonFiniteCompaction = createEvent({
        id: 'evt-nonfinite-append',
        author: 'user',
        invocationId: 'inv-nonfinite-append',
        timestamp: 2500,
        actions: createEventActions({
          compaction: {
            startTimestamp: Number.POSITIVE_INFINITY,
            endTimestamp: 2000,
            compactedContent: {role: 'model', parts: [{text: 'Summary'}]},
          },
        }),
      });

      await service.appendEvent({
        session: compactionSession(),
        event: nonFiniteCompaction,
      });

      const sent = mockClient.events.append.mock.calls.at(-1)?.[0];
      expect(sent?.config.eventMetadata.customMetadata).toBeUndefined();
      expect(sent?.config.rawEvent?.actions?.compaction).toBeUndefined();
    });
  });

  describe('legacy read path', () => {
    it('restores transferToAgent from a legacy transferToAgent key', async () => {
      // Sessions written by earlier adk-js versions stored ADK's own
      // `transferToAgent` key rather than the API's `transferAgent`.
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'reasoningEngines/12345/sessions/s/events/e1',
            author: 'model',
            actions: {transferToAgent: 'legacy-specialist'},
          },
        ],
      });

      const session = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

      expect(session?.events).toHaveLength(1);
      expect(session!.events[0].actions.transferToAgent).toBe(
        'legacy-specialist',
      );
    });
  });

  describe('null-prototype state', () => {
    // Reverting the fix lets a `__proto__` state key land on `Object.prototype`
    // and leak into the ~1500 lines of tests that run afterwards. Clearing the
    // keys around every test makes a revert fail here instead.
    const POLLUTED_KEYS = ['isAdmin'];

    const clearPollution = () => {
      for (const key of POLLUTED_KEYS) {
        delete (Object.prototype as Record<string, unknown>)[key];
      }
    };

    beforeEach(clearPollution);
    afterEach(clearPollution);

    // A `'__proto__': value` pair in an object literal invokes the prototype
    // setter instead of creating an own key, so it cannot express what the API
    // actually returns. `JSON.parse` is what the transport does to the response
    // body, and it does produce an own `__proto__` key.
    const parseBody = (json: string): Record<string, unknown> =>
      JSON.parse(json) as Record<string, unknown>;

    const getTestSession = () =>
      service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: 'my-session-id',
      });

    it('createSession returns state with a null prototype', async () => {
      mockClient.createInternal.mockResolvedValueOnce({
        done: true,
        response: {
          name: 'projects/p/locations/l/sessions/test-id',
          sessionState: parseBody('{"persona":"pirate"}'),
        },
      });

      const session = await service.createSession({
        appName: '12345',
        userId: 'testUser',
      });

      expect(Object.getPrototypeOf(session.state)).toBeNull();
      expect(session.state['persona']).toBe('pirate');
    });

    it('createSession returns a null-prototype state when the API returns none', async () => {
      mockClient.createInternal.mockResolvedValueOnce({
        done: true,
        response: {name: 'projects/p/locations/l/sessions/test-id'},
      });

      const session = await service.createSession({
        appName: '12345',
        userId: 'testUser',
      });

      // Pins the `state: params.state || {}` fallback in `createSession`, which
      // would otherwise hand back a prototype-rooted map.
      expect(Object.getPrototypeOf(session.state)).toBeNull();
      expect(Object.keys(session.state)).toEqual([]);
    });

    it('getSession returns state with a null prototype', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
        sessionState: parseBody('{"persona":"pirate"}'),
      });

      const session = await getTestSession();

      expect(Object.getPrototypeOf(session!.state)).toBeNull();
      expect(session!.state['persona']).toBe('pirate');
    });

    it('getSession state does not resolve inherited members', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
        sessionState: parseBody('{"persona":"pirate"}'),
      });

      const session = await getTestSession();

      // The map has a null prototype, so inherited names are not keys.
      expect('toString' in session!.state).toBe(false);
      expect('constructor' in session!.state).toBe(false);
      expect('persona' in session!.state).toBe(true);
    });

    it('getSession keeps a __proto__ state key as an own property', async () => {
      mockClient.get.mockResolvedValue({
        name: 'reasoningEngines/12345/sessions/my-session-id',
        userId: 'testUser',
        sessionState: parseBody('{"__proto__": {"isAdmin": true}}'),
      });

      const session = await getTestSession();

      expect(Object.getPrototypeOf(session!.state)).toBeNull();
      expect(session!.state['__proto__']).toEqual({isAdmin: true});
      expect(({} as Record<string, unknown>)['isAdmin']).toBeUndefined();
    });

    it('listSessions returns state with a null prototype for every session', async () => {
      mockClient.listInternal.mockResolvedValue({
        sessions: [
          {
            name: 'projects/p/locations/l/sessions/s1',
            userId: 'testUser',
            sessionState: parseBody('{"a":1}'),
          },
          {name: 'projects/p/locations/l/sessions/s2', userId: 'testUser'},
        ],
      });

      const response = await service.listSessions({
        appName: '12345',
        userId: 'testUser',
      });

      expect(Object.getPrototypeOf(response.sessions[0].state)).toBeNull();
      expect(response.sessions[0].state['a']).toBe(1);
      expect(Object.getPrototypeOf(response.sessions[1].state)).toBeNull();
    });

    it('getSession returns event state deltas with a null prototype', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/e1',
            invocationId: 'inv-1',
            author: 'user',
            actions: {stateDelta: parseBody('{"k":"v"}')},
          },
        ],
      });

      const session = await getTestSession();

      const stateDelta = session!.events[0].actions.stateDelta;
      expect(Object.getPrototypeOf(stateDelta)).toBeNull();
      expect(stateDelta['k']).toBe('v');
    });

    it('getSession returns a null-prototype state delta when the event carries none', async () => {
      mockClient.events.listInternal.mockResolvedValue({
        sessionEvents: [
          {
            name: 'projects/p/locations/l/sessions/s/events/e1',
            invocationId: 'inv-1',
            author: 'user',
          },
        ],
      });

      const session = await getTestSession();

      expect(
        Object.getPrototypeOf(session!.events[0].actions.stateDelta),
      ).toBeNull();
    });
  });

  describe('resource name and identifier validation', () => {
    it.each([
      'projects/p/locations/l/reasoningEngines/123',
      '../other',
      'id?x=1',
      'id#frag',
      'id:action',
      'id.dot',
      '',
    ])('rejects invalid agentEngineId %j in constructor', (badEngineId) => {
      expect(
        () =>
          new VertexAiSessionService({
            sessions: mockClient as unknown as Sessions,
            agentEngineId: badEngineId,
          }),
      ).toThrow(InputValidationError);
      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it('rejects invalid projectId and location in constructor before creating Client', () => {
      expect(
        () =>
          new VertexAiSessionService({
            projectId: '../bad-project',
            location: 'us-central1',
          }),
      ).toThrow(InputValidationError);

      expect(
        () =>
          new VertexAiSessionService({
            projectId: 'valid-project',
            location: 'evil.example#',
          }),
      ).toThrow(InputValidationError);

      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it.each([
      'projects/a?b/locations/c\\d/reasoningEngines/123',
      'projects/a[b/locations/us-central1/reasoningEngines/123',
      'projects/../locations/us-central1/reasoningEngines/123',
      '1'.repeat(129),
    ])(
      'rejects regex-range bypass or invalid appName %j with InputValidationError',
      async (badAppName) => {
        await expect(
          service.createSession({appName: badAppName, userId: 'testUser'}),
        ).rejects.toThrow(InputValidationError);
        expect(mockClient.createInternal).not.toHaveBeenCalled();
      },
    );

    it('rejects non-string appName values including Symbol and null-prototype objects with InputValidationError', async () => {
      const nullProto = Object.create(null);
      for (const badAppName of [Symbol('app'), nullProto, null, 123]) {
        await expect(
          service.createSession({
            appName: badAppName as unknown as string,
            userId: 'testUser',
          }),
        ).rejects.toThrow(InputValidationError);
      }
      expect(mockClient.createInternal).not.toHaveBeenCalled();
    });

    it.each([
      '../other',
      'foo?bar',
      'foo#bar',
      'foo:bar',
      '..',
      '.',
      '',
      's'.repeat(257),
    ])(
      'rejects invalid sessionId %j in getSession, deleteSession, and appendEvent without API calls or state mutation',
      async (badSessionId) => {
        const loggerSpy = vi
          .spyOn(logger, 'error')
          .mockImplementation(() => {});
        try {
          await expect(
            service.getSession({
              appName: '12345',
              userId: 'testUser',
              sessionId: badSessionId,
            }),
          ).rejects.toThrow(InputValidationError);
          expect(mockClient.get).not.toHaveBeenCalled();
          expect(mockClient.events.listInternal).not.toHaveBeenCalled();
          expect(loggerSpy).not.toHaveBeenCalled();

          await expect(
            service.deleteSession({
              appName: '12345',
              userId: 'testUser',
              sessionId: badSessionId,
            }),
          ).rejects.toThrow(InputValidationError);
          expect(mockClient.delete).not.toHaveBeenCalled();

          const session = createSession({
            id: badSessionId,
            appName: '12345',
            userId: 'testUser',
            state: {},
            events: [],
            lastUpdateTime: 100,
          });
          const event = createEvent({
            invocationId: 'inv-1',
            author: 'user',
            timestamp: 999,
          });
          await expect(service.appendEvent({session, event})).rejects.toThrow(
            InputValidationError,
          );
          expect(mockClient.events.append).not.toHaveBeenCalled();
          expect(session.events).toHaveLength(0);
          expect(session.lastUpdateTime).toBe(100);
        } finally {
          loggerSpy.mockRestore();
        }
      },
    );

    it.each(['../operations/1', 'ops?x=1', 'ops#frag', 'ops:cancel', ''])(
      'rejects malicious LRO operationName %j before polling getSessionOperationInternal',
      async (badOperationName) => {
        mockClient.createInternal.mockResolvedValueOnce({
          name: badOperationName,
          done: false,
        });

        await expect(
          service.createSession({appName: '12345', userId: 'testUser'}),
        ).rejects.toThrow(InputValidationError);
        expect(mockClient.getSessionOperationInternal).not.toHaveBeenCalled();
      },
    );

    it('enforces configured projectId and location on full appName resource names', async () => {
      const scopedService = new VertexAiSessionService({
        projectId: 'my-project',
        location: 'us-central1',
        sessions: mockClient as unknown as Sessions,
      });

      await expect(
        scopedService.createSession({
          appName:
            'projects/my-project/locations/europe-west4/reasoningEngines/999',
          userId: 'testUser',
        }),
      ).rejects.toThrow(InputValidationError);

      await expect(
        scopedService.createSession({
          appName:
            'projects/other-project/locations/us-central1/reasoningEngines/999',
          userId: 'testUser',
        }),
      ).rejects.toThrow(InputValidationError);
      expect(mockClient.createInternal).not.toHaveBeenCalled();

      // Numeric project number is permitted when configured projectId is a string ID.
      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/op-1',
        done: true,
        response: {
          name: 'projects/123456789/locations/us-central1/reasoningEngines/999/sessions/sess-1',
          sessionState: {},
        },
      });
      await scopedService.createSession({
        appName:
          'projects/123456789/locations/us-central1/reasoningEngines/999',
        userId: 'testUser',
      });
      expect(mockClient.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({name: 'reasoningEngines/999'}),
      );

      // Numeric configured projectId rejects a non-matching string project ID.
      const numericService = new VertexAiSessionService({
        projectId: '123456789',
        location: 'us-central1',
        sessions: mockClient as unknown as Sessions,
      });
      await expect(
        numericService.createSession({
          appName:
            'projects/my-project/locations/us-central1/reasoningEngines/999',
          userId: 'testUser',
        }),
      ).rejects.toThrow(InputValidationError);
    });

    it('truncates, escapes control chars, and guards throwing getters when formatting invalid appName errors', async () => {
      const longControlName = `bad\r\n\u001b[31m\u202e${'a'.repeat(100)}`;
      let caught: unknown;
      try {
        await service.createSession({
          appName: longControlName,
          userId: 'testUser',
        });
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      const msg = (caught as Error).message;
      expect(msg).not.toContain('\r');
      expect(msg).not.toContain('\n');
      expect(msg).not.toContain('\u001b');
      expect(msg).not.toContain('\u202e');
      expect(msg).toContain('...');
      expect(msg).not.toContain('a'.repeat(80));

      const hostileObject = {};
      Object.defineProperty(hostileObject, 'constructor', {
        get() {
          throw new Error('getter exploded');
        },
      });
      await expect(
        service.createSession({
          appName: hostileObject as unknown as string,
          userId: 'testUser',
        }),
      ).rejects.toThrow(InputValidationError);
    });

    it.each([
      '../other',
      'foo?bar',
      'foo#bar',
      'foo:bar',
      '..',
      '.',
      '',
      's'.repeat(257),
    ])(
      'rejects invalid caller-supplied sessionId %j in createSession without calling createInternal',
      async (badSessionId) => {
        await expect(
          service.createSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: badSessionId,
          }),
        ).rejects.toThrow(InputValidationError);
        expect(mockClient.createInternal).not.toHaveBeenCalled();
      },
    );

    it('accepts 256-character sessionId across createSession, getSession, deleteSession, and appendEvent', async () => {
      const longSessionId = 's'.repeat(256);
      mockClient.createInternal.mockResolvedValueOnce({
        done: true,
        response: {
          name: `projects/p/locations/l/sessions/${longSessionId}`,
          sessionState: {},
        },
      });
      const created = await service.createSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: longSessionId,
      });
      expect(created.id).toBe(longSessionId);

      const fetched = await service.getSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: longSessionId,
      });
      expect(fetched?.id).toBe(longSessionId);

      await service.deleteSession({
        appName: '12345',
        userId: 'testUser',
        sessionId: longSessionId,
      });
      expect(mockClient.delete).toHaveBeenCalledWith({
        name: `reasoningEngines/12345/sessions/${longSessionId}`,
      });

      const session = createSession({
        id: longSessionId,
        appName: '12345',
        userId: 'testUser',
        state: {},
      });
      await service.appendEvent({
        session,
        event: createEvent({
          invocationId: 'inv-long-session',
          author: 'user',
        }),
      });
      expect(mockClient.events.append).toHaveBeenCalledWith(
        expect.objectContaining({
          name: `reasoningEngines/12345/sessions/${longSessionId}`,
        }),
      );
    });

    it('rejects createSession LRO error, missing response name, and invalid response session id', async () => {
      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/err-op',
        done: true,
        error: {code: 7, message: 'session quota exceeded'},
      });
      await expect(
        service.createSession({appName: '12345', userId: 'testUser'}),
      ).rejects.toThrow('session quota exceeded');

      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/err-op-json',
        done: true,
        error: {code: 7, reason: 'QUOTA_EXCEEDED'},
      });
      await expect(
        service.createSession({appName: '12345', userId: 'testUser'}),
      ).rejects.toThrow('{"code":7,"reason":"QUOTA_EXCEEDED"}');

      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/missing-name',
        done: true,
        response: {},
      });
      await expect(
        service.createSession({appName: '12345', userId: 'testUser'}),
      ).rejects.toThrow(InputValidationError);

      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/bad-response-name',
        done: true,
        response: {name: 'projects/p/locations/l/sessions/bad?x=1'},
      });
      await expect(
        service.createSession({appName: '12345', userId: 'testUser'}),
      ).rejects.toThrow(InputValidationError);

      mockClient.createInternal.mockResolvedValueOnce({
        name: 'operations/too-long-response-name',
        done: true,
        response: {
          name: `projects/p/locations/l/sessions/${'s'.repeat(257)}`,
        },
      });
      await expect(
        service.createSession({appName: '12345', userId: 'testUser'}),
      ).rejects.toThrow(InputValidationError);
    });

    it('enforces project, location, and operations suffix when createSession LRO operationName starts with projects/', async () => {
      const scopedService = new VertexAiSessionService({
        projectId: 'my-project',
        location: 'us-central1',
        sessions: mockClient as unknown as Sessions,
      });

      for (const badOp of [
        'projects/other-project/locations/us-central1/operations/op-1',
        'projects/my-project/locations/europe-west4/operations/op-1',
        'projects/my-project/locations/us-central1/sessions/sess-1',
        'projects/my-project/locations/us-central1/operations',
      ]) {
        mockClient.createInternal.mockResolvedValueOnce({
          name: badOp,
          done: false,
        });
        await expect(
          scopedService.createSession({appName: '12345', userId: 'testUser'}),
        ).rejects.toThrow(InputValidationError);
      }
      expect(mockClient.getSessionOperationInternal).not.toHaveBeenCalled();

      vi.useFakeTimers();
      try {
        mockClient.createInternal.mockResolvedValueOnce({
          name: 'projects/123456789/locations/us-central1/reasoningEngines/12345/operations/op-1',
          done: false,
        });
        const promise = scopedService.createSession({
          appName: '12345',
          userId: 'testUser',
        });
        await vi.runAllTimersAsync();
        const created = await promise;
        expect(created.id).toBe('test-id');
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects non-conforming relative LRO paths and cross-engine LRO operationNames before polling', async () => {
      const scopedService = new VertexAiSessionService({
        projectId: 'my-project',
        location: 'us-central1',
        sessions: mockClient as unknown as Sessions,
      });

      for (const badOp of [
        'operation-123',
        'operations/a/b',
        'locations/us-central1/operations/op-1',
        'reasoningEngines/12345/operations/op-1',
        'projects/my-project/locations/us-central1/reasoningEngines/operations/op-1',
        'projects/my-project/locations/us-central1/reasoningEngines/99999/operations/op-1',
        'projects/my-project/locations/us-central1/endpoints/99999/operations/op-1',
        'projects/my-project/locations/us-central1/foo/operations/op-1',
        'projects/my-project/locations/us-central1/foo/reasoningEngines/99999/operations/op-1',
        'projects/my-project/locations/us-central1/reasoningEngines/12345/extra/operations/op-1',
      ]) {
        mockClient.createInternal.mockResolvedValueOnce({
          name: badOp,
          done: false,
        });
        await expect(
          scopedService.createSession({appName: '12345', userId: 'testUser'}),
        ).rejects.toThrow(InputValidationError);
      }
      expect(mockClient.getSessionOperationInternal).not.toHaveBeenCalled();

      vi.useFakeTimers();
      try {
        for (const validOp of [
          'operations/op-1.2_3',
          'projects/my-project/locations/us-central1/operations/op-1',
          'projects/my-project/locations/us-central1/reasoningEngines/12345/operations/op-1',
          'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/s1/operations/op-1',
        ]) {
          mockClient.createInternal.mockResolvedValueOnce({
            name: validOp,
            done: false,
          });
          const promise = scopedService.createSession({
            appName: '12345',
            userId: 'testUser',
          });
          await vi.runAllTimersAsync();
          const created = await promise;
          expect(created.id).toBe('test-id');
        }
      } finally {
        vi.useRealTimers();
      }
      expect(mockClient.getSessionOperationInternal).toHaveBeenCalledTimes(4);
    });

    it('rejects explicit empty projectId or location even when env vars are set', () => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
      vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'us-central1');

      expect(
        () =>
          new VertexAiSessionService({projectId: '', location: 'us-central1'}),
      ).toThrow(InputValidationError);
      expect(
        () =>
          new VertexAiSessionService({projectId: 'my-project', location: ''}),
      ).toThrow(InputValidationError);
      expect(
        () =>
          new VertexAiSessionService({
            projectId: '',
            sessions: mockClient as unknown as Sessions,
          }),
      ).toThrow(InputValidationError);
      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it.each(['_session-1', '-session_2', 'sess_3-abc'])(
      'accepts session ID %j with leading underscores or hyphens across lifecycle operations',
      async (validSessionId) => {
        mockClient.createInternal.mockResolvedValueOnce({
          done: true,
          response: {
            name: `projects/p/locations/l/sessions/${validSessionId}`,
            sessionState: {},
          },
        });
        const created = await service.createSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: validSessionId,
        });
        expect(created.id).toBe(validSessionId);
        expect(mockClient.createInternal).toHaveBeenLastCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({sessionId: validSessionId}),
          }),
        );

        const fetched = await service.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: validSessionId,
        });
        expect(fetched?.id).toBe(validSessionId);
        expect(mockClient.get).toHaveBeenLastCalledWith({
          name: `reasoningEngines/12345/sessions/${validSessionId}`,
        });

        await service.deleteSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: validSessionId,
        });
        expect(mockClient.delete).toHaveBeenLastCalledWith({
          name: `reasoningEngines/12345/sessions/${validSessionId}`,
        });

        const session = createSession({
          id: validSessionId,
          appName: '12345',
          userId: 'testUser',
          state: {},
        });
        await service.appendEvent({
          session,
          event: createEvent({
            invocationId: 'inv-underscore',
            author: 'user',
          }),
        });
        expect(mockClient.events.append).toHaveBeenLastCalledWith(
          expect.objectContaining({
            name: `reasoningEngines/12345/sessions/${validSessionId}`,
          }),
        );
      },
    );

    function createScopedService(): VertexAiSessionService {
      return new VertexAiSessionService({
        projectId: 'my-project',
        location: 'us-central1',
        sessions: mockClient as unknown as Sessions,
      });
    }

    it.each(['_session-1', '-session_2'])(
      'polls session-scoped createSession operation names for session ID %j',
      async (validSessionId) => {
        const scopedService = createScopedService();
        const operationName = `projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/${validSessionId}/operations/op-1`;
        mockClient.createInternal.mockResolvedValueOnce({
          name: operationName,
          done: false,
        });
        mockClient.getSessionOperationInternal.mockResolvedValueOnce({
          done: true,
          response: {
            name: `projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/${validSessionId}`,
            sessionState: {},
          },
        });

        vi.useFakeTimers();
        try {
          const promise = scopedService.createSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: validSessionId,
          });
          await vi.runAllTimersAsync();
          const created = await promise;
          expect(created.id).toBe(validSessionId);
        } finally {
          vi.useRealTimers();
        }
        expect(mockClient.getSessionOperationInternal).toHaveBeenLastCalledWith(
          {operationName},
        );
      },
    );

    it.each([
      'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/_sess-1',
      'projects/my-project/locations/us-central1/sessions/_sess-1',
      'reasoningEngines/12345/sessions/_sess-1',
    ])(
      'extracts the short session ID from full resource name %s in createSession, getSession, and deleteSession',
      async (fullSessionName) => {
        const scopedService = createScopedService();
        mockClient.createInternal.mockResolvedValueOnce({
          done: true,
          response: {
            name: 'projects/my-project/locations/us-central1/reasoningEngines/12345/sessions/_sess-1',
            sessionState: {},
          },
        });

        const created = await scopedService.createSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: fullSessionName,
        });
        expect(created.id).toBe('_sess-1');
        expect(mockClient.createInternal).toHaveBeenLastCalledWith(
          expect.objectContaining({
            config: expect.objectContaining({sessionId: '_sess-1'}),
          }),
        );

        const fetched = await scopedService.getSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: fullSessionName,
        });
        expect(fetched?.id).toBe('_sess-1');
        expect(mockClient.get).toHaveBeenLastCalledWith({
          name: 'reasoningEngines/12345/sessions/_sess-1',
        });

        await scopedService.deleteSession({
          appName: '12345',
          userId: 'testUser',
          sessionId: fullSessionName,
        });
        expect(mockClient.delete).toHaveBeenLastCalledWith({
          name: 'reasoningEngines/12345/sessions/_sess-1',
        });
      },
    );

    it.each([
      'invalid/id',
      'projects/my-project/locations/us-central1/reasoningEngines/99999/sessions/sess-1',
      'reasoningEngines/99999/sessions/sess-1',
      'projects/other-project/locations/us-central1/reasoningEngines/12345/sessions/sess-1',
      'projects/my-project/locations/europe-west4/reasoningEngines/12345/sessions/sess-1',
      'projects/my-project/locations/us-central1/endpoints/12345/sessions/sess-1',
      'projects/../locations/us-central1/sessions/sess-1',
      'projects/my-project/locations/us-central1/sessions/bad?x=1',
      'projects/my-project/locations/us-central1/sessions/',
    ])(
      'rejects mismatched or malformed session resource name %j before calling API',
      async (badSessionName) => {
        const scopedService = createScopedService();

        await expect(
          scopedService.createSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: badSessionName,
          }),
        ).rejects.toThrow(InputValidationError);
        await expect(
          scopedService.getSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: badSessionName,
          }),
        ).rejects.toThrow(InputValidationError);
        await expect(
          scopedService.deleteSession({
            appName: '12345',
            userId: 'testUser',
            sessionId: badSessionName,
          }),
        ).rejects.toThrow(InputValidationError);

        expect(mockClient.createInternal).not.toHaveBeenCalled();
        expect(mockClient.get).not.toHaveBeenCalled();
        expect(mockClient.delete).not.toHaveBeenCalled();
      },
    );
  });
});

describe('VertexAiSessionService environment defaults', () => {
  beforeEach(() => {
    vi.stubEnv('GOOGLE_GENAI_USE_ENTERPRISE', undefined);
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'env-location');
  });

  it('builds the client from GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION', () => {
    new VertexAiSessionService({});

    expect(clientConstructor).toHaveBeenCalledWith({
      project: 'env-project',
      location: 'env-location',
    });
  });

  it('prefers explicit options over the environment', () => {
    new VertexAiSessionService({
      projectId: 'test-project',
      location: 'us-central1',
    });

    expect(clientConstructor).toHaveBeenCalledWith({
      project: 'test-project',
      location: 'us-central1',
    });
  });

  it('fills only the option that was not passed', () => {
    new VertexAiSessionService({projectId: 'test-project'});

    expect(clientConstructor).toHaveBeenCalledWith({
      project: 'test-project',
      location: 'env-location',
    });
  });

  it.each(['GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_PROJECT'])(
    'still throws when %s is unset',
    (unset) => {
      vi.stubEnv(unset, undefined);

      expect(() => new VertexAiSessionService({})).toThrow(
        'Project ID and Location are required.',
      );
      expect(clientConstructor).not.toHaveBeenCalled();
    },
  );

  it('keeps the express-mode error for an explicit expressModeApiKey', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');

    expect(
      () => new VertexAiSessionService({expressModeApiKey: 'test-api-key'}),
    ).toThrow('Vertex AI Express Mode');
    expect(clientConstructor).not.toHaveBeenCalled();
  });
});
