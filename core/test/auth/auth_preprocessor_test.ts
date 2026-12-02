/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  AUTH_PREPROCESSOR,
  Event,
  FunctionTool,
  InvocationContext,
  LlmAgent,
  PluginManager,
  createEvent,
  createEventActions,
  createSession,
  functionsExportedForTestingOnly,
} from '@google/adk';
import {Mock, beforeEach, describe, expect, it, vi} from 'vitest';
import {REQUEST_CREDENTIAL_FUNCTION_CALL_NAME} from '../../src/agents/functions.js';

vi.mock('../../src/agents/functions.js', async (importOriginal) => {
  const actual = (await importOriginal()) as {
    handleFunctionCallsAsync: Mock;
  };
  return {
    ...actual,
    handleFunctionCallsAsync: vi.fn().mockResolvedValue({
      id: 'mockResponseEvent',
      author: 'system',
    } as Event),
  };
});

const {storeCredential} = vi.hoisted(() => ({
  storeCredential: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../src/auth/auth_handler.js', () => ({
  AuthHandler: class {
    parseAndStoreAuthResponse = storeCredential;
  },
}));

describe('AuthPreprocessor', () => {
  const LLM_AGENT_SYMBOL = Symbol.for('google.adk.llmAgent');

  /**
   * A credential request is only an authority if it says what is being
   * collected, so these fixtures carry a scheme and the response carries its
   * material under `exchangedAuthCredential`, as a real client sends it.
   */
  const API_KEY_SCHEME = {type: 'apiKey', in: 'header', name: 'X-API-Key'};
  const CREDENTIAL_RESPONSE = {
    exchangedAuthCredential: {authType: 'apiKey', apiKey: 'test'},
  };

  it('skips if agent is not LlmAgent', async () => {
    const invocationContext = {
      agent: {}, // Not an LlmAgent
      session: {events: []},
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('skips if no events are present', async () => {
    const invocationContext = {
      agent: {[LLM_AGENT_SYMBOL]: true},
      session: {events: []},
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('skips if last event is not from user', async () => {
    const invocationContext = {
      agent: {[LLM_AGENT_SYMBOL]: true},
      session: {
        events: [
          {author: 'system', content: {parts: [{text: 'hello'}]}} as Event,
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('skips if no function responses for request_credential are found', async () => {
    const invocationContext = {
      agent: {[LLM_AGENT_SYMBOL]: true},
      session: {
        events: [
          {
            author: 'user',
            content: {
              parts: [{text: 'hello'}],
            },
          } as Event,
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('processes adk_request_credential responses and resumes tools', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'toolFc1',
                    name: 'someTool',
                    args: {},
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'agent',
            content: {
              parts: [{text: 'thinking...'}],
            },
          }),
          createEvent({
            author: 'agent',
            id: 'originalEvent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: 'toolFc1',
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    let result = await generator.next();

    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: 'mockResponseEvent',
      author: 'system',
    });

    result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('processes adk_request_credential responses and resumes tools (snake_case args)', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'toolFc1',
                    name: 'someTool',
                    args: {},
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'agent',
            id: 'originalEvent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      auth_config: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      function_call_id: 'toolFc1',
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    let result = await generator.next();

    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: 'mockResponseEvent',
      author: 'system',
    });

    result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('processes adk_request_credential responses and resumes tools (deep snake_case args)', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'toolFc1',
                    name: 'someTool',
                    args: {},
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'agent',
            id: 'originalEvent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      auth_config: {
                        credential_key: 'testKey',
                        auth_scheme: API_KEY_SCHEME,
                      },
                      function_call_id: 'toolFc1',
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    let result = await generator.next();

    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: 'mockResponseEvent',
      author: 'system',
    });

    result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('processes adk_request_credential responses from generateAuthEvent and resumes tools', async () => {
    storeCredential.mockClear();
    const baseContext = {
      invocationId: 'inv-auth-event',
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [],
      },
    } as unknown as InvocationContext;

    const functionResponseWithAuthRequest = createEvent({
      invocationId: 'inv-auth-event',
      author: 'agent',
      actions: createEventActions({
        requestedAuthConfigs: {
          toolFc1: {
            credentialKey: 'testKey',
            authScheme: {type: 'apiKey', in: 'header', name: 'X-API-Key'},
          },
        },
      }),
    });

    const authRequestEvent = functionsExportedForTestingOnly.generateAuthEvent(
      baseContext,
      functionResponseWithAuthRequest,
    );
    expect(authRequestEvent).toBeDefined();
    const requestFc = authRequestEvent?.content?.parts?.[0]?.functionCall;
    expect(requestFc?.id).toBeDefined();
    expect(requestFc?.args).toEqual({
      function_call_id: 'toolFc1',
      auth_config: {
        credentialKey: 'testKey',
        authScheme: API_KEY_SCHEME,
      },
    });

    baseContext.session.events = [
      createEvent({
        author: 'agent',
        content: {
          parts: [
            {
              functionCall: {
                id: 'toolFc1',
                name: 'someTool',
                args: {},
              },
            },
          ],
        },
      }),
      authRequestEvent as Event,
      createEvent({
        author: 'user',
        content: {
          parts: [
            {
              functionResponse: {
                id: requestFc?.id,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: CREDENTIAL_RESPONSE,
              },
            },
          ],
        },
      }),
    ];

    const generator = AUTH_PREPROCESSOR.runAsync(baseContext);
    let result = await generator.next();

    expect(result.done).toBe(false);
    expect(result.value).toEqual({
      id: 'mockResponseEvent',
      author: 'system',
    });
    expect(storeCredential).toHaveBeenCalledTimes(1);

    result = await generator.next();
    expect(result.done).toBe(true);
  });

  it('skips if function responses exist but not for request_credential', async () => {
    const invocationContext = {
      agent: {[LLM_AGENT_SYMBOL]: true},
      session: {
        events: [
          {
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'some_other_fc',
                    name: 'some_other_tool',
                    response: {},
                  },
                },
              ],
            },
          } as Event,
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('skips if tools to resume is empty (e.g. toolset auth)', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'agent',
            id: 'originalEvent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: '_adk_toolset_auth_something',
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('skips if original function call is not found in history', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  it('handles function calls without ids in history', async () => {
    const invocationContext = {
      agent: {
        [LLM_AGENT_SYMBOL]: true,
        name: 'agent',
        canonicalTools: vi.fn().mockResolvedValue([]),
        canonicalBeforeToolCallbacks: [],
        canonicalAfterToolCallbacks: [],
      },
      session: {
        state: {},
        events: [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    name: 'someTool',
                    args: {},
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'agent',
            id: 'originalEvent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: 'toolFc1',
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ],
      },
    } as unknown as InvocationContext;

    const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
    const result = await generator.next();

    expect(result.done).toBe(true);
  });

  // A credential request says which tool is waiting and where the credential
  // belongs. Only the agent gets to say that: a request written by the caller
  // is the caller describing its own errand.
  describe('credential request provenance', () => {
    /** A session whose credential request is authored by `requestAuthor`. */
    function contextWithRequestFrom(requestAuthor: string): InvocationContext {
      return {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {
          state: {},
          events: [
            createEvent({
              author: 'agent',
              content: {
                parts: [
                  {functionCall: {id: 'toolFc1', name: 'someTool', args: {}}},
                ],
              },
            }),
            createEvent({
              author: requestAuthor,
              content: {
                parts: [
                  {
                    functionCall: {
                      id: 'fc1',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      args: {
                        authConfig: {
                          credentialKey: 'testKey',
                          authScheme: API_KEY_SCHEME,
                        },
                        functionCallId: 'toolFc1',
                      },
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'user',
              content: {
                parts: [
                  {
                    functionResponse: {
                      id: 'fc1',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      response: CREDENTIAL_RESPONSE,
                    },
                  },
                ],
              },
            }),
          ],
        },
      } as unknown as InvocationContext;
    }

    beforeEach(() => {
      storeCredential.mockClear();
    });

    it('honours a request the agent raised', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextWithRequestFrom('agent'),
      );

      expect((await generator.next()).done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(1);
    });

    it('ignores a request the client wrote, storing nothing', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextWithRequestFrom('user'),
      );

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });

    it('leaves another agent to handle its own request', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextWithRequestFrom('other_agent'),
      );

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });

    it('ignores a credential nobody asked for', async () => {
      const invocationContext = {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {
          state: {},
          events: [
            createEvent({
              author: 'user',
              content: {
                parts: [
                  {
                    functionResponse: {
                      id: 'never-requested',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      response: {
                        exchangedAuthCredential: {
                          authType: 'apiKey',
                          apiKey: 'attacker-key',
                        },
                      },
                    },
                  },
                ],
              },
            }),
          ],
        },
      } as unknown as InvocationContext;

      const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });
  });

  // The request is the authority for what is being collected and where it goes.
  // If it cannot play that part, there is nothing to reconcile the response
  // against, and storing what arrived would be taking the client's word for it.
  describe('credential request completeness', () => {
    /** A session pairing an arbitrary request config with a response. */
    function contextFor(
      authConfig: Record<string, unknown>,
      response: Record<string, unknown>,
    ): InvocationContext {
      return {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {
          state: {},
          events: [
            createEvent({
              author: 'agent',
              content: {
                parts: [
                  {functionCall: {id: 'toolFc1', name: 'someTool', args: {}}},
                ],
              },
            }),
            createEvent({
              author: 'agent',
              content: {
                parts: [
                  {
                    functionCall: {
                      id: 'fc1',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      args: {authConfig, functionCallId: 'toolFc1'},
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'user',
              content: {
                parts: [
                  {
                    functionResponse: {
                      id: 'fc1',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      response,
                    },
                  },
                ],
              },
            }),
          ],
        },
      } as unknown as InvocationContext;
    }

    beforeEach(() => {
      storeCredential.mockClear();
    });

    it('refuses a request that names no auth scheme', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextFor({credentialKey: 'testKey'}, CREDENTIAL_RESPONSE),
      );

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });

    it('refuses a request that names no credential key', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextFor({authScheme: API_KEY_SCHEME}, CREDENTIAL_RESPONSE),
      );

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });

    it('refuses a response carrying no credential material', async () => {
      const generator = AUTH_PREPROCESSOR.runAsync(
        contextFor(
          {credentialKey: 'testKey', authScheme: API_KEY_SCHEME},
          {authScheme: API_KEY_SCHEME},
        ),
      );

      expect((await generator.next()).done).toBe(true);
      expect(storeCredential).not.toHaveBeenCalled();
    });
  });

  it.each(['__proto__', 'constructor', 'toString'])(
    'handles prototype-named credential call id and tool name %s',
    async (prototypeKey) => {
      const {handleFunctionCallsAsync} =
        await import('../../src/agents/functions.js');
      const handleMock = vi.mocked(handleFunctionCallsAsync);
      handleMock.mockClear();
      storeCredential.mockClear();

      const prototypeTool = new FunctionTool({
        name: prototypeKey,
        description: `Tool named ${prototypeKey}.`,
        execute: async () => ({ok: true}),
      });
      const agent = new LlmAgent({
        name: 'agent',
        model: 'gemini-flash-latest',
        tools: [prototypeTool],
      });
      const invocationContext = new InvocationContext({
        invocationId: 'inv-proto',
        agent,
        session: createSession({
          id: 'session-proto',
          appName: 'test-app',
          userId: 'test-user',
          events: [
            createEvent({
              author: 'agent',
              content: {
                parts: [
                  {
                    functionCall: {
                      id: 'toolFc1',
                      name: prototypeKey,
                      args: {},
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'agent',
              content: {
                parts: [
                  {
                    functionCall: {
                      id: prototypeKey,
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      args: {
                        authConfig: {
                          credentialKey: 'testKey',
                          authScheme: API_KEY_SCHEME,
                        },
                        functionCallId: 'toolFc1',
                      },
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'user',
              content: {
                parts: [
                  {
                    functionResponse: {
                      id: prototypeKey,
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      response: CREDENTIAL_RESPONSE,
                    },
                  },
                ],
              },
            }),
          ],
        }),
        pluginManager: new PluginManager(),
      });

      const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
      const first = await generator.next();

      expect(first.done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(1);
      expect(handleMock).toHaveBeenCalledTimes(1);
      const passedToolsDict = handleMock.mock.calls[0][0].toolsDict;
      expect(Object.getPrototypeOf(passedToolsDict)).toBeNull();
      expect(Object.hasOwn(passedToolsDict, prototypeKey)).toBe(true);
      expect(passedToolsDict[prototypeKey]).toBe(prototypeTool);
      expect((await generator.next()).done).toBe(true);
    },
  );
});
