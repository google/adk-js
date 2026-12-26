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

    baseContext.session.state = {};
    // A resumed tool that asks again reaches the client as a new request,
    // before the tool response, as in `LlmAgent`.
    vi.mocked(handleFunctionCallsAsync).mockResolvedValueOnce(
      functionResponseWithAuthRequest,
    );
    const events: Event[] = [];
    for await (const event of AUTH_PREPROCESSOR.runAsync(baseContext)) {
      events.push(event);
    }

    expect(events).toHaveLength(2);
    const repeatedFc = events[0].content?.parts?.[0]?.functionCall;
    expect(repeatedFc?.name).toBe(REQUEST_CREDENTIAL_FUNCTION_CALL_NAME);
    expect(repeatedFc?.id).not.toBe(requestFc?.id);
    expect(repeatedFc?.args).toEqual(requestFc?.args);
    expect(events[1]).toBe(functionResponseWithAuthRequest);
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

  describe('concurrent replay protection', () => {
    beforeEach(() => {
      storeCredential.mockClear();
      vi.mocked(handleFunctionCallsAsync).mockClear();
    });

    async function collectEvents(
      gen: AsyncGenerator<Event, void, void>,
    ): Promise<Event[]> {
      const collected: Event[] = [];
      for await (const event of gen) {
        collected.push(event);
      }
      return collected;
    }

    function createSingleAuthEvents(): Event[] {
      return [
        createEvent({
          id: 'orig-tool-event',
          author: 'agent',
          content: {
            parts: [
              {functionCall: {id: 'tool-fc-1', name: 'securedTool', args: {}}},
            ],
          },
        }),
        createEvent({
          id: 'auth-req-event',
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
          id: 'user-auth-resp-event',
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
      ];
    }

    it('prevents concurrent duplicate exchange and tool execution on a shared session reference', async () => {
      let releaseExchange: () => void = () => {};
      const exchangeGate = new Promise<void>((resolve) => {
        releaseExchange = resolve;
      });
      storeCredential.mockImplementationOnce(() => exchangeGate);

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const sharedSession = {
          state: {},
          events: createSingleAuthEvents(),
        };
        const makeContext = () =>
          ({
            agent: {
              [LLM_AGENT_SYMBOL]: true,
              name: 'agent',
              canonicalTools: vi
                .fn()
                .mockResolvedValue([{name: 'securedTool'}]),
              canonicalBeforeToolCallbacks: [],
              canonicalAfterToolCallbacks: [],
            },
            session: sharedSession,
          }) as unknown as InvocationContext;

        const firstRun = collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext()),
        );
        const secondRun = collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext()),
        );

        expect(storeCredential).toHaveBeenCalledTimes(1);

        releaseExchange();
        const [firstEvents, secondEvents] = await Promise.all([
          firstRun,
          secondRun,
        ]);

        expect(storeCredential).toHaveBeenCalledTimes(1);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
        expect(firstEvents).toHaveLength(1);
        expect(secondEvents).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('concurrent credential response'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('prevents concurrent duplicate exchange across cloned session instances with the same id', async () => {
      let releaseExchange: () => void = () => {};
      const exchangeGate = new Promise<void>((resolve) => {
        releaseExchange = resolve;
      });
      storeCredential.mockImplementationOnce(() => exchangeGate);

      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const agent = new LlmAgent({
          name: 'agent',
          model: 'gemini-flash-latest',
          tools: [
            new FunctionTool({
              name: 'securedTool',
              description: 'Secured tool.',
              execute: () => ({ok: true}),
            }),
          ],
        });
        const makeContext = (invocationId: string) =>
          new InvocationContext({
            invocationId,
            agent,
            session: createSession({
              id: 'sess-concurrent-cloned',
              appName: 'test-app',
              userId: 'user-1',
              events: createSingleAuthEvents(),
            }),
            pluginManager: new PluginManager([]),
          });

        const firstRun = collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-1')),
        );
        const secondRun = collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-2')),
        );

        expect(storeCredential).toHaveBeenCalledTimes(1);

        releaseExchange();
        const [firstEvents, secondEvents] = await Promise.all([
          firstRun,
          secondRun,
        ]);

        expect(storeCredential).toHaveBeenCalledTimes(1);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
        expect(firstEvents).toHaveLength(1);
        expect(secondEvents).toEqual([]);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('auth-fc-1'),
        );
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('releases the in-flight claim after a failed exchange so a subsequent retry succeeds', async () => {
      storeCredential
        .mockRejectedValueOnce(new Error('transient token endpoint error'))
        .mockResolvedValueOnce(undefined);

      const agent = new LlmAgent({
        name: 'agent',
        model: 'gemini-flash-latest',
        tools: [
          new FunctionTool({
            name: 'securedTool',
            description: 'Secured tool.',
            execute: () => ({ok: true}),
          }),
        ],
      });
      const session = createSession({
        id: 'sess-retry-after-failure',
        appName: 'test-app',
        userId: 'user-1',
        events: createSingleAuthEvents(),
      });
      const makeContext = (invocationId: string) =>
        new InvocationContext({
          invocationId,
          agent,
          session,
          pluginManager: new PluginManager([]),
        });

      await expect(
        collectEvents(AUTH_PREPROCESSOR.runAsync(makeContext('inv-fail'))),
      ).rejects.toThrow('transient token endpoint error');

      const retryEvents = await collectEvents(
        AUTH_PREPROCESSOR.runAsync(makeContext('inv-retry')),
      );

      expect(storeCredential).toHaveBeenCalledTimes(2);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
      expect(retryEvents).toHaveLength(1);
    });

    it('releases earlier in-flight claims if binding a subsequent response throws', async () => {
      const agent = new LlmAgent({
        name: 'agent',
        model: 'gemini-flash-latest',
        tools: [
          new FunctionTool({
            name: 'securedTool',
            description: 'Secured tool.',
            execute: () => ({ok: true}),
          }),
        ],
      });

      const throwingResponse: Record<string, unknown> = {};
      Object.defineProperty(throwingResponse, 'exchangedAuthCredential', {
        enumerable: true,
        get() {
          throw new Error('malformed response getter');
        },
      });

      const toolCallEvent = createEvent({
        id: 'tool-call-event',
        author: 'agent',
        content: {
          parts: [
            {functionCall: {id: 'tool-fc-1', name: 'securedTool', args: {}}},
            {functionCall: {id: 'tool-fc-2', name: 'securedTool', args: {}}},
          ],
        },
      });
      const authReqEvent = createEvent({
        id: 'auth-req-event',
        author: 'agent',
        content: {
          parts: [
            {
              functionCall: {
                id: 'auth-fc-1',
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                args: {
                  authConfig: {
                    credentialKey: 'testKey1',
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
                    credentialKey: 'testKey2',
                    authScheme: API_KEY_SCHEME,
                  },
                  functionCallId: 'tool-fc-2',
                },
              },
            },
          ],
        },
      });

      const throwingContext = new InvocationContext({
        invocationId: 'inv-bind-throw',
        agent,
        session: createSession({
          id: 'sess-bind-throw',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            toolCallEvent,
            authReqEvent,
            createEvent({
              id: 'user-auth-resp-throw',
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
                      response: throwingResponse,
                    },
                  },
                ],
              },
            }),
          ],
        }),
        pluginManager: new PluginManager([]),
      });

      await expect(
        collectEvents(AUTH_PREPROCESSOR.runAsync(throwingContext)),
      ).rejects.toThrow('malformed response getter');

      const retryContext = new InvocationContext({
        invocationId: 'inv-bind-retry',
        agent,
        session: createSession({
          id: 'sess-bind-throw',
          appName: 'test-app',
          userId: 'user-1',
          events: [
            toolCallEvent,
            authReqEvent,
            createEvent({
              id: 'user-auth-resp-retry',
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
          ],
        }),
        pluginManager: new PluginManager([]),
      });

      const retryEvents = await collectEvents(
        AUTH_PREPROCESSOR.runAsync(retryContext),
      );

      expect(storeCredential).toHaveBeenCalledTimes(1);
      expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(1);
      expect(retryEvents).toHaveLength(1);
    });

    it('expires stale in-flight claims after TTL when an async generator is abandoned before return', async () => {
      vi.useFakeTimers();
      try {
        const session = createSession({
          id: 'sess-abandoned-generator-ttl',
          appName: 'test-app',
          userId: 'user-1',
          events: createSingleAuthEvents(),
        });
        const agent = new LlmAgent({
          name: 'agent',
          model: 'gemini-flash-latest',
          tools: [
            new FunctionTool({
              name: 'securedTool',
              description: 'Secured tool.',
              execute: () => ({ok: true}),
            }),
          ],
        });
        const makeContext = (invocationId: string) =>
          new InvocationContext({
            invocationId,
            agent,
            session: createSession({
              id: session.id,
              appName: session.appName,
              userId: session.userId,
              events: createSingleAuthEvents(),
            }),
            pluginManager: new PluginManager([]),
          });

        // Pull only the yielded event and abandon without calling `.return()`.
        const abandoned = AUTH_PREPROCESSOR.runAsync(
          makeContext('inv-abandoned'),
        );
        const first = await abandoned.next();
        expect(first.done).toBe(false);

        const blockedDuringTtl = await collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-during-ttl')),
        );
        expect(blockedDuringTtl).toEqual([]);

        vi.advanceTimersByTime(5 * 60 * 1000 + 1);

        const afterTtl = await collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-after-ttl')),
        );
        expect(afterTtl).toHaveLength(1);
        expect(storeCredential).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('does not let a stale release evict a newer live WeakMap entry on sessions without an id', async () => {
      vi.useFakeTimers();
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const makeAuthEvents = (toolId: string, authId: string): Event[] => [
          createEvent({
            id: `tool-event-${authId}`,
            author: 'agent',
            content: {
              parts: [
                {functionCall: {id: toolId, name: 'securedTool', args: {}}},
              ],
            },
          }),
          createEvent({
            id: `auth-req-${authId}`,
            author: 'agent',
            content: {
              parts: [
                {
                  functionCall: {
                    id: authId,
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    args: {
                      authConfig: {
                        credentialKey: `key-${authId}`,
                        authScheme: API_KEY_SCHEME,
                      },
                      functionCallId: toolId,
                    },
                  },
                },
              ],
            },
          }),
          createEvent({
            id: `user-resp-${authId}`,
            author: 'user',
            content: {
              parts: [
                {
                  functionResponse: {
                    id: authId,
                    name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                    response: CREDENTIAL_RESPONSE,
                  },
                },
              ],
            },
          }),
        ];

        const agent = new LlmAgent({
          name: 'agent',
          model: 'gemini-flash-latest',
          tools: [
            new FunctionTool({
              name: 'securedTool',
              description: 'Secured tool.',
              execute: () => ({ok: true}),
            }),
          ],
        });
        // Use a real Session with an empty `id` to exercise the WeakMap path.
        const session = createSession({
          id: '',
          appName: 'test-app',
          userId: 'user-1',
          events: [],
        });
        const makeContext = (invocationId: string, events: Event[]) => {
          session.events = events;
          return new InvocationContext({
            invocationId,
            agent,
            session,
            pluginManager: new PluginManager([]),
          });
        };

        let releaseA: () => void = () => {};
        const gateA = new Promise<void>((resolve) => {
          releaseA = resolve;
        });
        let releaseC: () => void = () => {};
        const gateC = new Promise<void>((resolve) => {
          releaseC = resolve;
        });

        storeCredential
          .mockImplementationOnce(() => gateA)
          .mockResolvedValueOnce(undefined)
          .mockImplementationOnce(() => gateC);

        // 1. Request A claims (agent, auth-fc-1) in map1 and stalls.
        const runA = collectEvents(
          AUTH_PREPROCESSOR.runAsync(
            makeContext('inv-a', makeAuthEvents('tool-fc-1', 'auth-fc-1')),
          ),
        );
        expect(storeCredential).toHaveBeenCalledTimes(1);

        // 2. Request A stalls past IN_FLIGHT_CLAIM_TTL_MS.
        vi.advanceTimersByTime(5 * 60 * 1000 + 1);

        // 3. Request B sweeps expired auth-fc-1, finishes auth-fc-2, and deletes map1.
        const eventsB = await collectEvents(
          AUTH_PREPROCESSOR.runAsync(
            makeContext('inv-b', makeAuthEvents('tool-fc-2', 'auth-fc-2')),
          ),
        );
        expect(eventsB).toHaveLength(1);
        expect(storeCredential).toHaveBeenCalledTimes(2);

        // 4. Request C creates map2 with active claim auth-fc-3.
        const eventsForThree = makeAuthEvents('tool-fc-3', 'auth-fc-3');
        const runC = collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-c', eventsForThree)),
        );
        expect(storeCredential).toHaveBeenCalledTimes(3);

        // 5. Request A completes and runs its stale release() while C is in flight.
        releaseA();
        const eventsA = await runA;
        expect(eventsA).toHaveLength(1);

        // A concurrent duplicate Request D for auth-fc-3 must still be blocked by map2.
        const eventsD = await collectEvents(
          AUTH_PREPROCESSOR.runAsync(makeContext('inv-d', eventsForThree)),
        );
        expect(eventsD).toEqual([]);
        expect(storeCredential).toHaveBeenCalledTimes(3);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('concurrent credential response'),
        );

        releaseC();
        const eventsC = await runC;
        expect(eventsC).toHaveLength(1);
        expect(storeCredential).toHaveBeenCalledTimes(3);
        expect(handleFunctionCallsAsync).toHaveBeenCalledTimes(3);
      } finally {
        warnSpy.mockRestore();
        vi.useRealTimers();
      }
    });
  });
});
