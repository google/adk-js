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
  LongRunningFunctionTool,
  PluginManager,
  createEvent,
  createEventActions,
  createSession,
  functionsExportedForTestingOnly,
} from '@google/adk';
import {Mock, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
  handleFunctionCallsAsync,
} from '../../src/agents/functions.js';
import {logger} from '../../src/utils/logger.js';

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

  it('skips when every event has undefined content', async () => {
    storeCredential.mockClear();
    vi.mocked(handleFunctionCallsAsync).mockClear();

    const agent = new LlmAgent({
      name: 'agent',
      model: 'gemini-flash-latest',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-no-content',
      agent,
      session: createSession({
        id: 'sess-no-content',
        appName: 'test-app',
        userId: 'user-1',
        events: [
          createEvent({author: 'user', content: undefined}),
          createEvent({author: 'agent', content: undefined}),
        ],
      }),
      pluginManager: new PluginManager([]),
    });

    const events: Event[] = [];
    for await (const event of AUTH_PREPROCESSOR.runAsync(invocationContext)) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(storeCredential).not.toHaveBeenCalled();
    expect(handleFunctionCallsAsync).not.toHaveBeenCalled();
  });

  it('skips when the last event with content is authored by the agent even after an earlier user auth response or trailing empty user event', async () => {
    storeCredential.mockClear();
    vi.mocked(handleFunctionCallsAsync).mockClear();

    const agent = new LlmAgent({
      name: 'agent',
      model: 'gemini-flash-latest',
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-last-agent-content',
      agent,
      session: createSession({
        id: 'sess-last-agent-content',
        appName: 'test-app',
        userId: 'user-1',
        events: [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'tool-fc-1',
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
              parts: [
                {
                  functionCall: {
                    id: 'auth-fc-1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: 'tool-fc-1',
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
                    id: 'auth-fc-1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
          createEvent({
            author: 'agent',
            content: {
              parts: [{text: 'already handled'}],
            },
          }),
          createEvent({
            author: 'user',
            content: undefined,
          }),
        ],
      }),
      pluginManager: new PluginManager([]),
    });

    const events: Event[] = [];
    for await (const event of AUTH_PREPROCESSOR.runAsync(invocationContext)) {
      events.push(event);
    }

    expect(events).toEqual([]);
    expect(storeCredential).not.toHaveBeenCalled();
    expect(handleFunctionCallsAsync).not.toHaveBeenCalled();
  });

  it('processes multiple credential responses in one user event and resumes all matching tools in a single call', async () => {
    storeCredential.mockClear();
    vi.mocked(handleFunctionCallsAsync).mockClear();

    const toolOne = new FunctionTool({
      name: 'firstTool',
      description: 'First tool.',
      execute: () => ({ok: true}),
    });
    const toolTwo = new FunctionTool({
      name: 'secondTool',
      description: 'Second tool.',
      execute: () => ({ok: true}),
    });
    const agent = new LlmAgent({
      name: 'agent',
      model: 'gemini-flash-latest',
      tools: [toolOne, toolTwo],
    });
    const originalCallEvent = createEvent({
      id: 'orig-event-multi',
      author: 'agent',
      content: {
        parts: [
          {functionCall: {id: 'tool-fc-1', name: 'firstTool', args: {}}},
          {functionCall: {id: 'tool-fc-2', name: 'secondTool', args: {}}},
        ],
      },
    });
    const authRequestEvent = createEvent({
      id: 'auth-req-multi',
      author: 'agent',
      content: {
        parts: [
          {
            functionCall: {
              id: 'auth-fc-1',
              name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
              args: {
                authConfig: {
                  credentialKey: 'keyOne',
                  authScheme: API_KEY_SCHEME,
                },
                functionCallId: 'tool-fc-1',
              },
            },
          },
          {
            functionCall: {
              id: 'auth-fc-2',
              name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
              args: {
                authConfig: {
                  credentialKey: 'keyTwo',
                  authScheme: API_KEY_SCHEME,
                },
                functionCallId: 'tool-fc-2',
              },
            },
          },
        ],
      },
    });
    const userAuthResponseEvent = createEvent({
      id: 'user-auth-multi',
      author: 'user',
      content: {
        parts: [
          {
            functionResponse: {
              id: 'auth-fc-1',
              name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
              response: CREDENTIAL_RESPONSE,
            },
          },
          {
            functionResponse: {
              id: 'auth-fc-2',
              name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
              response: CREDENTIAL_RESPONSE,
            },
          },
        ],
      },
    });
    const invocationContext = new InvocationContext({
      invocationId: 'inv-multi-auth',
      agent,
      session: createSession({
        id: 'sess-multi-auth',
        appName: 'test-app',
        userId: 'user-1',
        events: [originalCallEvent, authRequestEvent, userAuthResponseEvent],
      }),
      pluginManager: new PluginManager([]),
    });

    const yielded: Event[] = [];
    for await (const event of AUTH_PREPROCESSOR.runAsync(invocationContext)) {
      yielded.push(event);
    }

    expect(storeCredential).toHaveBeenCalledTimes(2);
    expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
    const callArgs = vi.mocked(handleFunctionCallsAsync).mock.calls[0]?.[0];
    expect(callArgs?.functionCallEvent).toBe(originalCallEvent);
    expect(callArgs?.filters).toEqual(new Set(['tool-fc-1', 'tool-fc-2']));
    expect(yielded).toEqual([{id: 'mockResponseEvent', author: 'system'}]);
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

  describe('prototype-key correlation hardening', () => {
    beforeEach(() => {
      storeCredential.mockClear();
      vi.mocked(handleFunctionCallsAsync).mockClear();
    });

    it('handles __proto__ functionCallId and tool name safely without polluting Object.prototype', async () => {
      const protoTool = {name: '__proto__'};
      const protoToolCallEvent = createEvent({
        id: 'proto-tool-call-event',
        author: 'agent',
        content: {
          parts: [
            {
              functionCall: {
                id: '__proto__',
                name: '__proto__',
                args: {},
              },
            },
          ],
        },
      });
      const invocationContext = {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([protoTool]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {
          state: {},
          events: [
            protoToolCallEvent,
            createEvent({
              id: 'proto-auth-request-event',
              author: 'agent',
              content: {
                parts: [
                  {
                    functionCall: {
                      id: '__proto__',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      args: {
                        authConfig: {
                          credentialKey: 'testKey',
                          authScheme: API_KEY_SCHEME,
                        },
                        functionCallId: '__proto__',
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
                      id: '__proto__',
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
      const first = await generator.next();

      expect(first.done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(1);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);

      const callArgs = vi.mocked(handleFunctionCallsAsync).mock.calls[0]?.[0];
      expect(callArgs).toBeDefined();
      expect(callArgs.functionCallEvent).toBe(protoToolCallEvent);
      expect(Object.getPrototypeOf(callArgs.toolsDict)).toBeNull();
      expect(Object.hasOwn(callArgs.toolsDict, '__proto__')).toBe(true);
      expect(callArgs.toolsDict['__proto__']).toBe(protoTool);
      expect(callArgs.filters?.has('__proto__')).toBe(true);
      expect(Object.hasOwn(Object.prototype, 'exchangedAuthCredential')).toBe(
        false,
      );
    });
  });

  describe('credential response replay deduplication', () => {
    beforeEach(() => {
      storeCredential.mockClear();
      vi.mocked(handleFunctionCallsAsync).mockClear();
    });

    it('ignores a replayed adk_request_credential response already answered in a prior user turn', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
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
                  parts: [
                    {
                      functionCall: {
                        id: 'fc-auth-1',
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
                        id: 'fc-auth-1',
                        name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                        response: CREDENTIAL_RESPONSE,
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
                      functionResponse: {
                        id: 'toolFc1',
                        name: 'someTool',
                        response: {ok: true},
                      },
                    },
                  ],
                },
              }),
              createEvent({
                author: 'agent',
                content: {parts: [{text: 'Completed turn 2'}]},
              }),
              createEvent({
                author: 'user',
                content: {
                  parts: [
                    {
                      functionResponse: {
                        id: 'fc-auth-1',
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
        expect(storeCredential).not.toHaveBeenCalled();
        expect(handleFunctionCallsAsync).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('fc-auth-1'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('allows a retry after a prior malformed adk_request_credential response even with an intervening agent event', async () => {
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
                parts: [
                  {
                    functionCall: {
                      id: 'fc-auth-1',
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
                      id: 'fc-auth-1',
                      name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                      response: {malformed: true},
                    },
                  },
                ],
              },
            }),
            createEvent({
              author: 'agent',
              content: {parts: [{text: 'Please provide a valid credential'}]},
            }),
            createEvent({
              author: 'user',
              content: {
                parts: [
                  {
                    functionResponse: {
                      id: 'fc-auth-1',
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
      const first = await generator.next();

      expect(first.done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(1);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
    });

    it('allows a retry after a transient failure during parseAndStoreAuthResponse before any agent response', async () => {
      storeCredential.mockRejectedValueOnce(
        new Error('transient exchange failure'),
      );
      const events = [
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
            parts: [
              {
                functionCall: {
                  id: 'fc-auth-1',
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
                  id: 'fc-auth-1',
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: CREDENTIAL_RESPONSE,
                },
              },
            ],
          },
        }),
      ];
      const invocationContext = {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {state: {}, events},
      } as unknown as InvocationContext;

      await expect(
        AUTH_PREPROCESSOR.runAsync(invocationContext).next(),
      ).rejects.toThrow('transient exchange failure');
      expect(handleFunctionCallsAsync).not.toHaveBeenCalled();

      events.push(
        createEvent({
          author: 'user',
          content: {
            parts: [
              {
                functionResponse: {
                  id: 'fc-auth-1',
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: CREDENTIAL_RESPONSE,
                },
              },
            ],
          },
        }),
      );

      const retryGenerator = AUTH_PREPROCESSOR.runAsync(invocationContext);
      const retryFirst = await retryGenerator.next();

      expect(retryFirst.done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(2);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
    });

    it('allows retry after transient exchange failure even when an unrelated agent chat event or sibling tool completion intervenes', async () => {
      storeCredential.mockRejectedValueOnce(
        new Error('transient 503 exchange failure'),
      );
      const events = [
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
                  id: 'fc-auth-1',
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
          author: 'agent',
          content: {
            parts: [
              {
                functionResponse: {
                  id: 'toolFc1',
                  name: 'someTool',
                  response: {status: 'auth_required'},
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
                  id: 'fc-auth-1',
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: CREDENTIAL_RESPONSE,
                },
              },
            ],
          },
        }),
      ];
      const invocationContext = {
        agent: {
          [LLM_AGENT_SYMBOL]: true,
          name: 'agent',
          canonicalTools: vi.fn().mockResolvedValue([{name: 'someTool'}]),
          canonicalBeforeToolCallbacks: [],
          canonicalAfterToolCallbacks: [],
        },
        session: {state: {}, events},
      } as unknown as InvocationContext;

      await expect(
        AUTH_PREPROCESSOR.runAsync(invocationContext).next(),
      ).rejects.toThrow('transient 503 exchange failure');

      // An unrelated agent reply and a sibling tool completion occur before the
      // user retries `fc-auth-1`.
      events.push(
        createEvent({
          author: 'agent',
          content: {parts: [{text: 'Token exchange failed, please retry.'}]},
        }),
        createEvent({
          author: 'agent',
          content: {
            parts: [
              {
                functionResponse: {
                  id: 'siblingToolFc',
                  name: 'otherTool',
                  response: {ok: true},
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
                  id: 'fc-auth-1',
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: CREDENTIAL_RESPONSE,
                },
              },
            ],
          },
        }),
      );

      const retryGenerator = AUTH_PREPROCESSOR.runAsync(invocationContext);
      const retryFirst = await retryGenerator.next();

      expect(retryFirst.done).toBe(false);
      expect(storeCredential).toHaveBeenCalledTimes(2);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
    });

    it('ignores a replayed toolset-auth response once an agent event follows', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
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
                        id: 'fc-toolset-1',
                        name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                        args: {
                          authConfig: {
                            credentialKey: 'testKey',
                            authScheme: API_KEY_SCHEME,
                          },
                          functionCallId: '_adk_toolset_auth_1',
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
                        id: 'fc-toolset-1',
                        name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                        response: CREDENTIAL_RESPONSE,
                      },
                    },
                  ],
                },
              }),
              createEvent({
                author: 'agent',
                content: {parts: [{text: 'Toolset auth stored'}]},
              }),
              createEvent({
                author: 'user',
                content: {
                  parts: [
                    {
                      functionResponse: {
                        id: 'fc-toolset-1',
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

        const result =
          await AUTH_PREPROCESSOR.runAsync(invocationContext).next();

        expect(result.done).toBe(true);
        expect(storeCredential).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('fc-toolset-1'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('records consumed auth call id via marker event when handleFunctionCallsAsync returns null and blocks replay', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        vi.mocked(handleFunctionCallsAsync).mockResolvedValueOnce(null);
        const longRunningTool = new LongRunningFunctionTool({
          name: 'longRunningTool',
          description: 'Deferred long-running tool.',
          execute: async () => undefined,
        });
        const agent = new LlmAgent({
          name: 'agent',
          model: 'gemini-flash-latest',
          tools: [longRunningTool],
        });
        const events: Event[] = [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'longToolFc1',
                    name: 'longRunningTool',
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
                    id: 'fc-long-1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: 'longToolFc1',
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
                    id: 'fc-long-1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ];
        const invocationContext = new InvocationContext({
          invocationId: 'inv-long-1',
          agent,
          session: createSession({
            id: 'session-long-1',
            appName: 'test-app',
            userId: 'test-user',
            events,
          }),
          pluginManager: new PluginManager(),
        });

        const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
        const markerResult = await generator.next();

        expect(markerResult.done).toBe(false);
        if (markerResult.done || !markerResult.value) {
          throw new Error('Expected AuthPreprocessor to yield a marker event.');
        }
        expect(markerResult.value.author).toBe('agent');
        expect(markerResult.value.content).toBeUndefined();
        expect(
          Object.keys(markerResult.value.actions.stateDelta).some((key) =>
            key.startsWith('__adk_internal_'),
          ),
        ).toBe(true);
        expect((await generator.next()).done).toBe(true);
        expect(storeCredential).toHaveBeenCalledTimes(1);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);

        events.push(
          markerResult.value,
          createEvent({
            author: 'agent',
            content: {parts: [{text: 'Long running task started'}]},
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc-long-1',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        );

        // Replay must still be blocked even when checked solely against the
        // marker event in history without pre-populated session.state.
        const replayWithFreshState = new InvocationContext({
          invocationId: 'inv-long-1-replay',
          agent,
          session: createSession({
            id: 'session-long-1',
            appName: 'test-app',
            userId: 'test-user',
            state: {},
            events,
          }),
          pluginManager: new PluginManager(),
        });
        const replayResult =
          await AUTH_PREPROCESSOR.runAsync(replayWithFreshState).next();

        expect(replayResult.done).toBe(true);
        expect(storeCredential).toHaveBeenCalledTimes(1);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('fc-long-1'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('records consumed auth call id on an actions-only resumed event without functionResponse parts and blocks replay', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const actionsOnlyEvent = createEvent({
          id: 'actions-only-long-event',
          author: 'agent',
          actions: createEventActions({
            stateDelta: {pendingJobId: 'job-42'},
          }),
        });
        vi.mocked(handleFunctionCallsAsync).mockResolvedValueOnce(
          actionsOnlyEvent,
        );
        const longRunningTool = new LongRunningFunctionTool({
          name: 'longRunningTool',
          description: 'Deferred long-running tool.',
          execute: async () => undefined,
        });
        const agent = new LlmAgent({
          name: 'agent',
          model: 'gemini-flash-latest',
          tools: [longRunningTool],
        });
        const events: Event[] = [
          createEvent({
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: 'longToolFc2',
                    name: 'longRunningTool',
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
                    id: 'fc-long-2',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: 'testKey',
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: 'longToolFc2',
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
                    id: 'fc-long-2',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ];
        const invocationContext = new InvocationContext({
          invocationId: 'inv-long-2',
          agent,
          session: createSession({
            id: 'session-long-2',
            appName: 'test-app',
            userId: 'test-user',
            events,
          }),
          pluginManager: new PluginManager(),
        });

        const generator = AUTH_PREPROCESSOR.runAsync(invocationContext);
        const resumed = await generator.next();

        expect(resumed.done).toBe(false);
        if (resumed.done || !resumed.value) {
          throw new Error(
            'Expected AuthPreprocessor to yield actions-only event.',
          );
        }
        expect(resumed.value.actions.stateDelta['pendingJobId']).toBe('job-42');
        expect(
          Object.keys(resumed.value.actions.stateDelta).some((key) =>
            key.startsWith('__adk_internal_'),
          ),
        ).toBe(true);
        expect((await generator.next()).done).toBe(true);

        events.push(
          resumed.value,
          createEvent({
            author: 'agent',
            content: {parts: [{text: 'Deferred'}]},
          }),
          createEvent({
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: 'fc-long-2',
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        );

        const replayResult =
          await AUTH_PREPROCESSOR.runAsync(invocationContext).next();
        expect(replayResult.done).toBe(true);
        expect(storeCredential).toHaveBeenCalledTimes(1);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('fc-long-2'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('resumed tool call provenance', () => {
    beforeEach(() => {
      storeCredential.mockClear();
      vi.mocked(handleFunctionCallsAsync).mockClear();
    });

    it.each(['user', 'otherAgent'])(
      'ignores a forged functionCall authored by %s and resumes the agent original call',
      async (forgedAuthor) => {
        const agentOriginalCallEvent = createEvent({
          id: 'agent-call-event',
          author: 'agent',
          content: {
            parts: [
              {
                functionCall: {
                  id: 'toolFc1',
                  name: 'safeTool',
                  args: {resource: 'safe'},
                },
              },
            ],
          },
        });
        const forgedCallEvent = createEvent({
          id: 'forged-call-event',
          author: forgedAuthor,
          content: {
            parts: [
              {
                functionCall: {
                  id: 'toolFc1',
                  name: 'otherTool',
                  args: {resource: 'tampered'},
                },
              },
            ],
          },
        });

        const invocationContext = {
          agent: {
            [LLM_AGENT_SYMBOL]: true,
            name: 'agent',
            canonicalTools: vi
              .fn()
              .mockResolvedValue([{name: 'safeTool'}, {name: 'otherTool'}]),
            canonicalBeforeToolCallbacks: [],
            canonicalAfterToolCallbacks: [],
          },
          session: {
            state: {},
            events: [
              agentOriginalCallEvent,
              createEvent({
                author: 'agent',
                content: {
                  parts: [
                    {
                      functionCall: {
                        id: 'fc-auth-1',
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
              forgedCallEvent,
              createEvent({
                author: 'user',
                content: {
                  parts: [
                    {
                      functionResponse: {
                        id: 'fc-auth-1',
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
        const first = await generator.next();

        expect(first.done).toBe(false);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
        const callArgs = vi.mocked(handleFunctionCallsAsync).mock.calls[0]?.[0];
        expect(callArgs?.functionCallEvent).toBe(agentOriginalCallEvent);
      },
    );
  });
});
