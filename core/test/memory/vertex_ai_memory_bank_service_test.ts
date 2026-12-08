/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Client} from '@google-cloud/vertexai';
import {
  createEvent,
  createSession,
  Event,
  getLogger,
  InputValidationError,
  MemoryEntry,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  Session,
  VertexAiMemoryBankService,
  VertexAiMemoryBankServiceOptions,
} from '@google/adk';
import {Content, Language, Outcome, Part, ToolType} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

const TEST_PROJECT = 'test-project';
const TEST_LOCATION = 'us-central1';

const clientConstructor = vi.hoisted(() => vi.fn());

// The service imports Client from the package root, so the mock must target it.
vi.mock('@google-cloud/vertexai', () => ({
  Client: class {
    readonly agentEnginesInternal = {memories: {}};

    constructor(options: {project?: string; location?: string}) {
      clientConstructor(options);
    }
  },
}));

afterEach(() => {
  vi.unstubAllEnvs();
  clientConstructor.mockClear();
});

function sessionWithEvents(events: Event[]): Session {
  return createSession({
    id: 'test-session-id',
    appName: 'test-app',
    userId: 'test-user',
    events,
    lastUpdateTime: Date.now(),
  });
}

describe('VertexAiMemoryBankService', () => {
  let service: VertexAiMemoryBankService;
  let mockMemories: {
    createInternal: ReturnType<typeof vi.fn>;
    generateInternal: ReturnType<typeof vi.fn>;
    retrieveInternal: ReturnType<typeof vi.fn>;
    retrieveProfiles: ReturnType<typeof vi.fn>;
  };

  beforeEach(() => {
    mockMemories = {
      createInternal: vi
        .fn()
        .mockResolvedValue({name: 'operations/create-op', done: true}),
      generateInternal: vi
        .fn()
        .mockResolvedValue({name: 'operations/generate-op', done: true}),
      retrieveInternal: vi.fn().mockResolvedValue({
        retrievedMemories: [
          {
            memory: {
              fact: 'user likes blue',
              updateTime: '2026-04-21T12:00:00Z',
            },
            distance: 0.1,
          },
        ],
      }),
      retrieveProfiles: vi.fn().mockResolvedValue({
        profiles: {
          default: {
            schemaId: 'default',
            profile: {name: 'Alice', age: 30},
          },
          preferences: {
            schemaId: 'preferences',
            profile: {theme: 'dark'},
          },
        },
      }),
    };

    const mockClient = {
      agentEnginesInternal: {
        memories: mockMemories,
      },
    };

    service = new VertexAiMemoryBankService({
      agentEngineId: 'test-engine-id',
      client: mockClient as unknown as Client,
    });
  });

  it('initializes correctly', () => {
    expect(service).toBeDefined();
  });

  it('throws error if agentEngineId is missing', () => {
    expect(
      () =>
        new VertexAiMemoryBankService(
          {} as unknown as VertexAiMemoryBankServiceOptions,
        ),
    ).toThrow('agentEngineId is required for VertexAiMemoryBankService.');
  });

  it('rejects agentEngineId when it looks like a full path without constructing a Client', () => {
    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'projects/p/locations/l/reasoningEngines/456',
          projectId: TEST_PROJECT,
          location: TEST_LOCATION,
        }),
    ).toThrow(InputValidationError);
    expect(clientConstructor).not.toHaveBeenCalled();
  });

  it.each([
    '../other',
    'engine?x=1',
    'engine#frag',
    'engine:action',
    'engine.dot',
    'engine space',
    'a'.repeat(129),
  ])(
    'rejects invalid agentEngineId %j without constructing a Client',
    (badEngineId) => {
      expect(
        () =>
          new VertexAiMemoryBankService({
            agentEngineId: badEngineId,
            projectId: TEST_PROJECT,
            location: TEST_LOCATION,
          }),
      ).toThrow(InputValidationError);
      expect(clientConstructor).not.toHaveBeenCalled();
    },
  );

  it('rejects invalid projectId and location without constructing a Client', () => {
    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
          projectId: '../bad-project',
          location: TEST_LOCATION,
        }),
    ).toThrow(InputValidationError);

    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
          projectId: TEST_PROJECT,
          location: 'evil.example#',
        }),
    ).toThrow(InputValidationError);

    expect(clientConstructor).not.toHaveBeenCalled();
  });

  it('validates GOOGLE_CLOUD_PROJECT and GOOGLE_CLOUD_LOCATION env fallbacks before constructing a Client', () => {
    vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', undefined);
    vi.stubEnv('GOOGLE_API_KEY', undefined);
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '../bad-env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', TEST_LOCATION);

    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
        }),
    ).toThrow(InputValidationError);
    expect(clientConstructor).not.toHaveBeenCalled();

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', TEST_PROJECT);
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'evil.example#');

    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
        }),
    ).toThrow(InputValidationError);
    expect(clientConstructor).not.toHaveBeenCalled();

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'europe-west4');

    new VertexAiMemoryBankService({
      agentEngineId: 'test-engine-id',
    });
    expect(clientConstructor).toHaveBeenCalledWith({
      project: 'env-project',
      location: 'europe-west4',
    });
  });

  it('rejects explicit empty projectId or location even when env fallbacks are set', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-project');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'europe-west4');

    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
          projectId: '',
        }),
    ).toThrow(InputValidationError);

    expect(
      () =>
        new VertexAiMemoryBankService({
          agentEngineId: 'test-engine-id',
          location: '',
        }),
    ).toThrow(InputValidationError);

    expect(clientConstructor).not.toHaveBeenCalled();
  });

  describe('express mode', () => {
    beforeEach(() => {
      vi.stubEnv('GOOGLE_GENAI_USE_VERTEXAI', 'true');
      vi.stubEnv('GOOGLE_API_KEY', 'env-api-key');
    });

    it.each([
      ['an expressModeApiKey option', {expressModeApiKey: 'test-api-key'}],
      ['an API key from the environment', {}],
      ['an API key and only a project', {projectId: TEST_PROJECT}],
    ])('throws for %s instead of dropping the key', (_, options) => {
      expect(
        () =>
          new VertexAiMemoryBankService({
            agentEngineId: 'test-engine-id',
            ...options,
          }),
      ).toThrow('Vertex AI Express Mode');
      expect(clientConstructor).not.toHaveBeenCalled();
    });

    it('keeps using project and location when an API key is also in the environment', () => {
      new VertexAiMemoryBankService({
        agentEngineId: 'test-engine-id',
        projectId: TEST_PROJECT,
        location: TEST_LOCATION,
      });

      expect(clientConstructor).toHaveBeenCalledWith({
        project: TEST_PROJECT,
        location: TEST_LOCATION,
      });
    });

    it('never builds a client when one is injected', () => {
      new VertexAiMemoryBankService({
        agentEngineId: 'test-engine-id',
        client: {
          agentEnginesInternal: {memories: mockMemories},
        } as unknown as Client,
      });

      expect(clientConstructor).not.toHaveBeenCalled();
    });
  });

  describe('addSessionToMemory', () => {
    it('calls generateInternal with events', async () => {
      const session = createSession({
        id: 'test-session-id',
        appName: 'test-app',
        userId: 'test-user',
        events: [],
        lastUpdateTime: Date.now(),
      });
      session.events.push(
        createEvent({
          author: 'user',
          content: {parts: [{text: 'event 1'}]},
          timestamp: Date.now(),
        }),
      );

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'reasoningEngines/test-engine-id',
          scope: {app_name: 'test-app', user_id: 'test-user'},
          directContentsSource: {
            events: [{content: {parts: [{text: 'event 1'}]}}],
          },
        }),
      );
    });

    it('filters out events without text or data', async () => {
      const session = createSession({
        id: 'test-session-id',
        appName: 'test-app',
        userId: 'test-user',
        events: [],
        lastUpdateTime: Date.now(),
      });
      session.events.push(
        createEvent({
          author: 'user',
          content: {parts: []},
          timestamp: Date.now(),
        }),
      );

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).not.toHaveBeenCalled();
    });

    it.each<[string, Part]>([
      ['functionCall', {functionCall: {name: 'test_function', args: {}}}],
      [
        'functionResponse',
        {functionResponse: {name: 'test_function', response: {result: 'ok'}}},
      ],
      [
        'executableCode',
        {executableCode: {code: 'print(1)', language: Language.PYTHON}},
      ],
      [
        'codeExecutionResult',
        {codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: '1'}},
      ],
      [
        'toolCall',
        {
          toolCall: {
            id: 'tool-call-id',
            toolType: ToolType.GOOGLE_SEARCH_WEB,
            args: {query: 'adk'},
          },
        },
      ],
      [
        'toolResponse',
        {
          toolResponse: {
            id: 'tool-call-id',
            toolType: ToolType.GOOGLE_SEARCH_WEB,
            response: {result: 'ok'},
          },
        },
      ],
    ])('forwards an event whose only part is a %s', async (_, part) => {
      const session = sessionWithEvents([
        createEvent({
          author: 'agent',
          content: {parts: [part]},
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directContentsSource: {events: [{content: {parts: [part]}}]},
        }),
      );
    });

    it('keeps a text event and a function call event, and drops the event without content', async () => {
      const session = sessionWithEvents([
        createEvent({
          author: 'user',
          content: {parts: [{text: 'test_content'}]},
          timestamp: Date.now(),
        }),
        createEvent({author: 'user', timestamp: Date.now()}),
        createEvent({
          author: 'agent',
          content: {parts: [{functionCall: {name: 'test_function'}}]},
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directContentsSource: {
            events: [
              {content: {parts: [{text: 'test_content'}]}},
              {content: {parts: [{functionCall: {name: 'test_function'}}]}},
            ],
          },
        }),
      );
    });

    it('still filters out an event whose only part is a thought', async () => {
      const session = sessionWithEvents([
        createEvent({
          author: 'agent',
          content: {parts: [{thought: true}]},
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).not.toHaveBeenCalled();
    });

    it('skips an event whose only part is a thought with text', async () => {
      const session = sessionWithEvents([
        createEvent({
          author: 'agent',
          content: {
            role: 'model',
            parts: [
              {text: 'the user sounds anxious, keep it short', thought: true},
            ],
          },
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).not.toHaveBeenCalled();
    });

    it('strips thought parts from mixed events without mutating session events', async () => {
      const thoughtText = 'the user sounds anxious, keep the reply short';
      const mixedEvent = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [
            {text: thoughtText, thought: true},
            {text: 'Here is the answer.'},
          ],
        },
        timestamp: Date.now(),
      });
      const thoughtOnlyEvent = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{text: thoughtText, thought: true}],
        },
        timestamp: Date.now(),
      });
      const session = sessionWithEvents([mixedEvent, thoughtOnlyEvent]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).toHaveBeenCalledTimes(1);
      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directContentsSource: {
            events: [
              {
                content: {
                  role: 'model',
                  parts: [{text: 'Here is the answer.'}],
                },
              },
            ],
          },
        }),
      );
      expect(
        JSON.stringify(mockMemories.generateInternal.mock.calls),
      ).not.toContain(thoughtText);
      expect(mixedEvent.content?.parts).toEqual([
        {text: thoughtText, thought: true},
        {text: 'Here is the answer.'},
      ]);
    });

    it.each<[string, Part]>([
      [
        'credential functionCall',
        {
          functionCall: {
            name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
            args: {authConfig: {authScheme: {type: 'oauth2'}}},
          },
        },
      ],
      [
        'credential functionResponse',
        {
          functionResponse: {
            name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
            response: {accessToken: 'test-access-token'},
          },
        },
      ],
    ])('skips a standalone %s event', async (_, credentialPart) => {
      const session = sessionWithEvents([
        createEvent({
          author: 'agent',
          content: {parts: [credentialPart]},
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).not.toHaveBeenCalled();
    });

    it('skips credential-exchange events while retaining regular events', async () => {
      const credentialToken = 'test-access-token';
      const session = sessionWithEvents([
        createEvent({
          author: 'user',
          content: {parts: [{text: 'user question'}]},
          timestamp: Date.now(),
        }),
        createEvent({
          author: 'agent',
          content: {
            parts: [
              {
                functionCall: {
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  args: {authConfig: {authScheme: {type: 'oauth2'}}},
                },
              },
            ],
          },
          timestamp: Date.now(),
        }),
        createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: {accessToken: credentialToken},
                },
              },
            ],
          },
          timestamp: Date.now(),
        }),
      ]);

      await service.addSessionToMemory(session);

      expect(mockMemories.generateInternal).toHaveBeenCalledTimes(1);
      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directContentsSource: {
            events: [{content: {parts: [{text: 'user question'}]}}],
          },
        }),
      );
      expect(
        JSON.stringify(mockMemories.generateInternal.mock.calls),
      ).not.toContain(credentialToken);
    });
  });

  describe('addEventsToMemory', () => {
    it('calls generateInternal with provided events and metadata', async () => {
      const events = [
        {
          content: {parts: [{text: 'event 1'}]} as Content,
        } as Event,
      ];

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events,
        customMetadata: {ttl: '3600s'},
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            revisionTtl: '3600s',
          }),
        }),
      );
    });

    it('skips credential events and strips thought parts without mutating input events', async () => {
      const credentialToken = 'secret-oauth-token';
      const thoughtText = 'private model reasoning';
      const mixedEvent = createEvent({
        author: 'agent',
        content: {
          role: 'model',
          parts: [{text: thoughtText, thought: true}, {text: 'Visible reply.'}],
        },
        timestamp: Date.now(),
      });
      const events: Event[] = [
        mixedEvent,
        createEvent({
          author: 'agent',
          content: {
            role: 'model',
            parts: [{text: thoughtText, thought: true}],
          },
          timestamp: Date.now(),
        }),
        createEvent({
          author: 'user',
          content: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: {accessToken: credentialToken},
                },
              },
            ],
          },
          timestamp: Date.now(),
        }),
      ];

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events,
        customMetadata: {revisionTtl: '3600s'},
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledTimes(1);
      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directContentsSource: {
            events: [
              {
                content: {
                  role: 'model',
                  parts: [{text: 'Visible reply.'}],
                },
              },
            ],
          },
        }),
      );
      const serializedCalls = JSON.stringify(
        mockMemories.generateInternal.mock.calls,
      );
      expect(serializedCalls).not.toContain(thoughtText);
      expect(serializedCalls).not.toContain(credentialToken);
      expect(mixedEvent.content?.parts).toHaveLength(2);
    });
  });

  describe('addMemory', () => {
    it('calls createInternal by default', async () => {
      const memories = [
        {
          content: {parts: [{text: 'fact 1'}]} as Content,
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          fact: 'fact 1',
          scope: {app_name: 'test-app', user_id: 'test-user'},
        }),
      );
    });

    it('calls generateInternal if consolidation is enabled', async () => {
      const memories = [
        {
          content: {parts: [{text: 'fact 1'}]} as Content,
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {enable_consolidation: true},
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directMemoriesSource: {
            directMemories: [{fact: 'fact 1'}],
          },
        }),
      );
    });

    it('supports camelCase enableConsolidation and prefers it over enable_consolidation', async () => {
      const memories = [
        {
          content: {parts: [{text: 'fact 1'}]} as Content,
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {enableConsolidation: true},
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          directMemoriesSource: {
            directMemories: [{fact: 'fact 1'}],
          },
        }),
      );
      expect(
        mockMemories.generateInternal.mock.calls[0][0].config.metadata,
      ).toBeUndefined();

      mockMemories.generateInternal.mockClear();
      mockMemories.createInternal.mockClear();

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          enableConsolidation: false,
          enable_consolidation: true,
        },
      });

      expect(mockMemories.generateInternal).not.toHaveBeenCalled();
      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          fact: 'fact 1',
        }),
      );
      expect(
        mockMemories.createInternal.mock.calls[0][0].config.metadata,
      ).toBeUndefined();
    });

    it('forwards the entry id as memoryId', async () => {
      const memories: MemoryEntry[] = [
        {id: 'mem-123', content: {parts: [{text: 'fact one'}]}},
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({memoryId: 'mem-123'}),
        }),
      );
    });

    it('prefers a request-level memoryId over the entry id', async () => {
      const memories: MemoryEntry[] = [
        {id: 'from-entry', content: {parts: [{text: 'fact one'}]}},
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {memoryId: 'explicit'},
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({memoryId: 'explicit'}),
        }),
      );
    });

    it('prefers an entry customMetadata memoryId over the entry id', async () => {
      const memories: MemoryEntry[] = [
        {
          id: 'from-entry-id',
          content: {parts: [{text: 'fact one'}]},
          customMetadata: {memoryId: 'from-entry-metadata'},
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {memoryId: 'from-request'},
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({memoryId: 'from-entry-metadata'}),
        }),
      );
    });

    it('prefers entry customMetadata over the request-level value', async () => {
      const memories: MemoryEntry[] = [
        {
          content: {parts: [{text: 'fact one'}]},
          customMetadata: {sharedKey: 'from-entry'},
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {sharedKey: 'from-request'},
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: {sharedKey: {stringValue: 'from-entry'}},
          }),
        }),
      );
    });

    it('omits memoryId when the entry sets no id', async () => {
      const memories: MemoryEntry[] = [
        {content: {parts: [{text: 'fact one'}]}},
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
      });

      const config = mockMemories.createInternal.mock.calls[0][0].config;
      expect(config).not.toHaveProperty('memoryId');
      expect(config).toEqual({waitForCompletion: false});
    });

    it('throws error if memories list is empty', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [],
        }),
      ).rejects.toThrow('memories must contain at least one entry.');
    });

    it('throws error if memory does not include text', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [{content: {parts: []} as unknown as Content}],
        }),
      ).rejects.toThrow('memories[0] must include non-whitespace text.');
    });

    it('throws error if memory includes inlineData', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [
            {
              content: {
                parts: [{inlineData: {data: '...'}}] as unknown as Part[],
              } as Content,
            },
          ],
        }),
      ).rejects.toThrow(
        'must include text only; inlineData and fileData are not supported.',
      );
    });

    it('throws error if memory includes only whitespace text', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [{content: {parts: [{text: '   '}]} as Content}],
        }),
      ).rejects.toThrow('must include non-whitespace text.');
    });
  });

  describe('response logging', () => {
    it('logs the create memory response at debug', async () => {
      const debugSpy = vi
        .spyOn(getLogger(), 'debug')
        .mockImplementation(() => {});
      const infoSpy = vi
        .spyOn(getLogger(), 'info')
        .mockImplementation(() => {});

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories: [{content: {parts: [{text: 'fact 1'}]} as Content}],
      });

      expect(debugSpy).toHaveBeenCalledWith('Create memory response received.');
      expect(infoSpy).not.toHaveBeenCalled();
      debugSpy.mockRestore();
      infoSpy.mockRestore();
    });

    it('logs the generate direct memory response at debug', async () => {
      const debugSpy = vi
        .spyOn(getLogger(), 'debug')
        .mockImplementation(() => {});
      const infoSpy = vi
        .spyOn(getLogger(), 'info')
        .mockImplementation(() => {});

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories: [{content: {parts: [{text: 'fact 1'}]} as Content}],
        customMetadata: {enable_consolidation: true},
      });

      expect(debugSpy).toHaveBeenCalledWith(
        'Generate direct memory response received.',
      );
      expect(infoSpy).not.toHaveBeenCalled();
      debugSpy.mockRestore();
      infoSpy.mockRestore();
    });
  });

  describe('searchMemory', () => {
    it('calls retrieveInternal and returns mapped memories', async () => {
      const response = await service.searchMemory({
        appName: 'test-app',
        userId: 'test-user',
        query: 'find blue',
      });

      expect(mockMemories.retrieveInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'reasoningEngines/test-engine-id',
          scope: {app_name: 'test-app', user_id: 'test-user'},
          similaritySearchParams: {searchQuery: 'find blue'},
        }),
      );

      expect(response.memories).toHaveLength(1);
      expect(response.memories[0].content.parts?.[0].text).toBe(
        'user likes blue',
      );
    });

    it('returns empty memories when retrieveInternal returns no results', async () => {
      mockMemories.retrieveInternal.mockResolvedValueOnce({
        retrievedMemories: [],
      });

      const emptyArrayResponse = await service.searchMemory({
        appName: 'test-app',
        userId: 'test-user',
        query: 'query',
      });

      expect(mockMemories.retrieveInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'reasoningEngines/test-engine-id',
          scope: {app_name: 'test-app', user_id: 'test-user'},
          similaritySearchParams: {searchQuery: 'query'},
        }),
      );
      expect(emptyArrayResponse.memories).toEqual([]);

      mockMemories.retrieveInternal.mockResolvedValueOnce({});

      const omittedResponse = await service.searchMemory({
        appName: 'test-app',
        userId: 'test-user',
        query: 'query',
      });

      expect(omittedResponse.memories).toEqual([]);
    });
  });

  describe('retrieveProfiles', () => {
    it('calls memories.retrieveProfiles and returns profiles list', async () => {
      const debugSpy = vi
        .spyOn(getLogger(), 'debug')
        .mockImplementation(() => {});

      const profiles = await service.retrieveProfiles({
        appName: 'test-app',
        userId: 'test-user',
      });

      expect(mockMemories.retrieveProfiles).toHaveBeenCalledWith({
        name: 'reasoningEngines/test-engine-id',
        scope: {app_name: 'test-app', user_id: 'test-user'},
      });
      expect(profiles).toEqual([
        {
          schemaId: 'default',
          profile: {name: 'Alice', age: 30},
        },
        {
          schemaId: 'preferences',
          profile: {theme: 'dark'},
        },
      ]);
      expect(debugSpy).toHaveBeenCalledWith('Retrieved 2 memory profiles.');
      debugSpy.mockRestore();
    });

    it('returns empty list when no profiles are returned', async () => {
      const debugSpy = vi
        .spyOn(getLogger(), 'debug')
        .mockImplementation(() => {});
      mockMemories.retrieveProfiles.mockResolvedValueOnce({profiles: {}});

      const profiles = await service.retrieveProfiles({
        appName: 'test-app',
        userId: 'test-user',
      });

      expect(mockMemories.retrieveProfiles).toHaveBeenCalledWith({
        name: 'reasoningEngines/test-engine-id',
        scope: {app_name: 'test-app', user_id: 'test-user'},
      });
      expect(profiles).toEqual([]);
      expect(debugSpy).toHaveBeenCalledWith('Retrieved no memory profiles.');
      debugSpy.mockRestore();
    });

    it('returns empty list when response.profiles is undefined', async () => {
      const debugSpy = vi
        .spyOn(getLogger(), 'debug')
        .mockImplementation(() => {});
      mockMemories.retrieveProfiles.mockResolvedValueOnce({
        profiles: undefined,
      });

      const profiles = await service.retrieveProfiles({
        appName: 'test-app',
        userId: 'test-user',
      });

      expect(profiles).toEqual([]);
      expect(debugSpy).toHaveBeenCalledWith('Retrieved no memory profiles.');
      debugSpy.mockRestore();
    });
  });

  describe('metadata conversion', () => {
    it('converts various types in customMetadata', async () => {
      const events = [
        {
          content: {parts: [{text: 'event 1'}]} as Content,
        } as Event,
      ];

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events,
        customMetadata: {
          myBool: true,
          myNumber: 42,
          myString: 'hello',
          myDate: new Date('2026-04-21T12:00:00Z'),
          myObject: {foo: 'bar'},
          myNull: null,
        },
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: {
              myBool: {boolValue: true},
              myNumber: {doubleValue: 42},
              myString: {stringValue: 'hello'},
              myDate: {timestampValue: '2026-04-21T12:00:00.000Z'},
              myObject: {stringValue: '{"foo":"bar"}'},
            },
          }),
        }),
      );
    });

    it('throws error if enable_consolidation is not boolean', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [{content: {parts: [{text: 'fact'}]} as Content}],
          customMetadata: {enable_consolidation: 'true'}, // string instead of boolean
        }),
      ).rejects.toThrow(
        'customMetadata["enable_consolidation"] must be a boolean.',
      );
    });

    it('throws error if enableConsolidation is not boolean', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: [{content: {parts: [{text: 'fact'}]} as Content}],
          customMetadata: {enableConsolidation: 'true'},
        }),
      ).rejects.toThrow(
        'customMetadata["enableConsolidation"] must be a boolean.',
      );
    });

    it('passes through pre-formatted metadata values', async () => {
      const events = [
        {
          content: {parts: [{text: 'event 1'}]} as Content,
        } as Event,
      ];

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events,
        customMetadata: {
          myPreFormatted: {stringValue: 'already converted'},
        },
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: {
              myPreFormatted: {stringValue: 'already converted'},
            },
          }),
        }),
      );
    });

    it('returns false for consolidation if not provided but other metadata exists', async () => {
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {otherKey: 'value'},
      });
      // Should call createInternal, not generateInternal
      expect(mockMemories.createInternal).toHaveBeenCalled();
    });

    it('fallback to string conversion for unhandled types', async () => {
      const events = [
        {content: {parts: [{text: 'event 1'}]} as Content} as Event,
      ];
      const mySymbol = Symbol('test');

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events,
        customMetadata: {
          mySymbol: mySymbol,
        },
      });

      expect(mockMemories.generateInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: {
              mySymbol: {stringValue: 'Symbol(test)'},
            },
          }),
        }),
      );
    });

    it('extracts revision labels from customMetadata', async () => {
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          revisionLabels: {label1: 'value1', label2: 'value2'},
        },
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            revisionLabels: {label1: 'value1', label2: 'value2'},
          }),
        }),
      );
    });

    it('builds revision labels from memory entry author and timestamp', async () => {
      const memories = [
        {
          content: {parts: [{text: 'fact 1'}]} as Content,
          author: 'test-author',
          timestamp: '2026-04-21T12:00:00Z',
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            revisionLabels: {
              author: 'test-author',
              timestamp: '2026-04-21T12:00:00Z',
            },
          }),
        }),
      );
    });

    it('ignores non-string revision labels and logs warning', async () => {
      const loggerSpy = vi
        .spyOn(getLogger(), 'warn')
        .mockImplementation(() => {});
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          revisionLabels: {label1: 'value1', label2: 42 as unknown as string},
        },
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            revisionLabels: {label1: 'value1'},
          }),
        }),
      );
      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('Ignoring revision label label2'),
      );
      loggerSpy.mockRestore();
    });

    it('returns undefined if all revision labels are invalid', async () => {
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          revisionLabels: {label1: 42 as unknown as string},
        },
      });

      const calls = mockMemories.createInternal.mock.calls;
      expect(calls[0][0].config.revisionLabels).toBeUndefined();
    });

    it('merges customMetadata from memory entry', async () => {
      const memories = [
        {
          content: {parts: [{text: 'fact 1'}]} as Content,
          customMetadata: {entryKey: 'entryValue'},
        },
      ];

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {overrideKey: 'overrideValue'},
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: expect.objectContaining({
              entryKey: {stringValue: 'entryValue'},
              overrideKey: {stringValue: 'overrideValue'},
            }),
          }),
        }),
      );
    });

    it('warns and returns undefined if revisionLabels is not an object', async () => {
      const loggerSpy = vi
        .spyOn(getLogger(), 'warn')
        .mockImplementation(() => {});
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          revisionLabels: 'invalid' as unknown as Record<string, string>,
        },
      });

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining('because it is not an object'),
      );
      loggerSpy.mockRestore();
    });

    it('merges existing metadata with new metadata in create config', async () => {
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          metadata: {existingKey: {stringValue: 'existingValue'}},
          newKey: 'newValue',
        },
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            metadata: {
              existingKey: {stringValue: 'existingValue'},
              newKey: {stringValue: 'newValue'},
            },
          }),
        }),
      );
    });

    it('throws TypeError if memories is not an array in create', async () => {
      await expect(
        service.addMemory({
          appName: 'test-app',
          userId: 'test-user',
          memories: 'not an array' as unknown as MemoryEntry[],
        }),
      ).rejects.toThrow('memories must be a sequence of memory items.');
    });

    it('warns if metadata is not an object in create config', async () => {
      const loggerSpy = vi
        .spyOn(getLogger(), 'warn')
        .mockImplementation(() => {});
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          metadata: 'invalid' as unknown as Record<string, unknown>,
        },
      });

      expect(loggerSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Ignoring metadata because customMetadata["metadata"] is not an object',
        ),
      );
      loggerSpy.mockRestore();
    });

    it('passes known fields to create config', async () => {
      const memories = [{content: {parts: [{text: 'fact'}]} as Content}];
      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories,
        customMetadata: {
          displayName: 'my memory',
          description: 'my description',
        },
      });

      expect(mockMemories.createInternal).toHaveBeenCalledWith(
        expect.objectContaining({
          config: expect.objectContaining({
            displayName: 'my memory',
            description: 'my description',
          }),
        }),
      );
    });
  });

  describe('prototype pollution hardening', () => {
    it('prevents __proto__ pollution through addMemory create path (customMetadata, metadata, revisionLabels, memory.customMetadata)', async () => {
      const requestCustomMetadata = JSON.parse(
        '{"__proto__":{"polluted":true},"metadata":{"__proto__":{"polluted":true},"safe":"ok"},"revisionLabels":{"__proto__":"evil","env":"prod"}}',
      ) as Record<string, unknown>;
      const entryCustomMetadata = JSON.parse(
        '{"__proto__":{"entryPolluted":true},"entryKey":"val"}',
      ) as Record<string, unknown>;

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories: [
          {
            content: {parts: [{text: 'fact 1'}]},
            customMetadata: entryCustomMetadata,
          },
        ],
        customMetadata: requestCustomMetadata,
      });

      const config = mockMemories.createInternal.mock.calls[0][0]
        .config as Record<string, unknown>;
      expect(({} as {polluted?: boolean}).polluted).toBeUndefined();
      expect(({} as {entryPolluted?: boolean}).entryPolluted).toBeUndefined();
      expect(Object.getPrototypeOf(config)).toBe(Object.prototype);
      const metadata = config['metadata'] as Record<string, unknown>;
      expect(Object.getPrototypeOf(metadata)).toBe(Object.prototype);
      expect(Object.hasOwn(metadata, '__proto__')).toBe(true);
      expect(metadata['safe']).toEqual({stringValue: 'ok'});
      expect(metadata['entryKey']).toEqual({stringValue: 'val'});
      const revisionLabels = config['revisionLabels'] as Record<string, string>;
      expect(Object.getPrototypeOf(revisionLabels)).toBe(Object.prototype);
      expect(Object.hasOwn(revisionLabels, '__proto__')).toBe(true);
      expect(revisionLabels['env']).toBe('prod');
    });

    it('prevents __proto__ pollution through addMemory consolidation and addEventsToMemory paths', async () => {
      const poisonedConsolidation = JSON.parse(
        '{"enableConsolidation":true,"__proto__":{"polluted":true},"metadata":{"__proto__":{"nested":true},"k":"v"}}',
      ) as Record<string, unknown>;

      await service.addMemory({
        appName: 'test-app',
        userId: 'test-user',
        memories: [{content: {parts: [{text: 'fact 1'}]}}],
        customMetadata: poisonedConsolidation,
      });

      const consolidationConfig = mockMemories.generateInternal.mock.calls[0][0]
        .config as Record<string, unknown>;
      expect(({} as {polluted?: boolean}).polluted).toBeUndefined();
      expect(({} as {nested?: boolean}).nested).toBeUndefined();
      expect(Object.getPrototypeOf(consolidationConfig)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(consolidationConfig['metadata'])).toBe(
        Object.prototype,
      );

      mockMemories.generateInternal.mockClear();
      const poisonedEventsMetadata = JSON.parse(
        '{"__proto__":{"polluted":true},"metadata":{"__proto__":{"nested":true},"a":"b"}}',
      ) as Record<string, unknown>;

      await service.addEventsToMemory({
        appName: 'test-app',
        userId: 'test-user',
        events: [
          createEvent({
            author: 'user',
            content: {parts: [{text: 'event 1'}]},
            timestamp: Date.now(),
          }),
        ],
        customMetadata: poisonedEventsMetadata,
      });

      const eventsConfig = mockMemories.generateInternal.mock.calls[0][0]
        .config as Record<string, unknown>;
      expect(({} as {polluted?: boolean}).polluted).toBeUndefined();
      expect(({} as {nested?: boolean}).nested).toBeUndefined();
      expect(Object.getPrototypeOf(eventsConfig)).toBe(Object.prototype);
      expect(Object.getPrototypeOf(eventsConfig['metadata'])).toBe(
        Object.prototype,
      );
    });
  });
});
