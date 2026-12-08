/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {afterEach, describe, expect, it, vi} from 'vitest';
import {
  AuthCredentialTypes,
  type OAuth2Auth,
} from '../../src/auth/auth_credential.js';
import {AuthHandler} from '../../src/auth/auth_handler.js';
import {AuthScheme, AuthSchemeType} from '../../src/auth/auth_schemes.js';
import {AuthConfig} from '../../src/auth/auth_tool.js';
import {createEvent, Event, getFunctionCalls} from '../../src/events/event.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {State} from '../../src/sessions/state.js';
import {AsyncQueue} from '../../src/utils/async_queue.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {FunctionNode} from '../../src/workflow/nodes/function_node.js';
import {
  hasAuthRequestFunctionCall,
  REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
} from '../../src/workflow/utils/hitl_utils.js';
import {Workflow} from '../../src/workflow/workflow.js';
import {createIc, driveWorkflow} from './test_helpers.js';

const CREDENTIAL_KEY = 'my_api';

function apiKeyAuthConfig(): AuthConfig {
  return {
    authScheme: {type: 'apiKey', in: 'header', name: 'X-API-Key'} as AuthScheme,
    rawAuthCredential: {authType: AuthCredentialTypes.API_KEY},
    credentialKey: CREDENTIAL_KEY,
  };
}

async function collect(gen: AsyncGenerator<Event>): Promise<Event[]> {
  const out: Event[] = [];
  for await (const e of gen) {
    out.push(e);
  }
  return out;
}

describe('Phase 5b-cont — FunctionNode auth gate', () => {
  it('requests credentials, then runs after they are supplied on resume', async () => {
    let runs = 0;
    let sawApiKey: string | undefined;

    // An auth-gated node must RE-RUN on resume so it can store the supplied
    // credential and then run its body (this is why Python's auth samples set
    // rerun_on_resume=True). Without it, the default two-node resume semantics
    // would complete the node with the raw credential response as its output.
    const authConfig = apiKeyAuthConfig();
    const secured = new FunctionNode(
      'secured',
      (ctx: NodeContext) => {
        runs++;
        const cred = ctx.getAuthResponse(authConfig);
        sawApiKey = cred?.apiKey;
        return `data(${cred?.apiKey})`;
      },
      {authConfig, rerunOnResume: true},
    );

    const wf = new Workflow({name: 'auth_wf', edges: [['START', secured]]});
    const agent = wf;
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'u1',
    });
    const runner = new Runner({appName: 'test_app', agent, sessionService});

    // Turn 1: no credential -> auth request interrupt, handler NOT run.
    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      }),
    );
    expect(runs).toBe(0);
    expect(turn1.some(hasAuthRequestFunctionCall)).toBe(true);

    // Turn 2: supply the credential (as a filled AuthConfig) and resume.
    const credentialResponse: AuthConfig = {
      authScheme: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
      } as AuthScheme,
      credentialKey: CREDENTIAL_KEY,
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret-123',
      },
    };
    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: CREDENTIAL_KEY,
                name: 'adk_request_credential',
                response: credentialResponse as unknown as Record<
                  string,
                  unknown
                >,
              },
            },
          ],
        },
      }),
    );

    // The node ran once, saw the supplied API key, and produced output.
    expect(runs).toBe(1);
    expect(sawApiKey).toBe('secret-123');
    expect(turn2.some((e) => e.output === 'data(secret-123)')).toBe(true);
  });

  it('runs immediately when the credential already exists in state', async () => {
    let runs = 0;
    const secured = new FunctionNode(
      'secured',
      () => {
        runs++;
        return 'ok';
      },
      {authConfig: apiKeyAuthConfig()},
    );
    const wf = new Workflow({name: 'auth_wf2', edges: [['START', secured]]});

    const ic = createIc();
    await new AuthHandler({
      ...apiKeyAuthConfig(),
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'pre-existing',
      },
    }).parseAndStoreAuthResponse(new State(ic.session.state));

    const {events, output} = await driveWorkflow(wf, 'go', {ic});

    expect(runs).toBe(1);
    expect(output).toBe('ok');
    expect(events.some(hasAuthRequestFunctionCall)).toBe(false);
  });

  it('reads stored auth responses via NodeContext.getAuthResponse and ignores legacy temp keys', async () => {
    const authConfig = apiKeyAuthConfig();
    const legacyContext = new NodeContext({
      invocationContext: createIc({
        ['temp:' + CREDENTIAL_KEY]: {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'legacy-forged-key',
        },
      }),
      channel: new AsyncQueue<Event>(),
      nodePath: 'secured',
      runId: 'run-1',
    });

    expect(legacyContext.getAuthResponse(authConfig)).toBeUndefined();

    const storedContext = new NodeContext({
      invocationContext: createIc(),
      channel: new AsyncQueue<Event>(),
      nodePath: 'secured',
      runId: 'run-2',
    });
    await new AuthHandler({
      ...authConfig,
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'real-key',
      },
    }).parseAndStoreAuthResponse(storedContext.state);

    expect(storedContext.getAuthResponse(authConfig)).toEqual({
      authType: AuthCredentialTypes.API_KEY,
      apiKey: 'real-key',
    });
  });

  it.each([
    ['legacy temp key', `temp:${CREDENTIAL_KEY}`],
    ['internal temp auth key', tempInternalStateKey(`auth_${CREDENTIAL_KEY}`)],
  ])(
    'cannot bypass FunctionNode.runAuthGate via Runner.runAsync stateDelta (%s)',
    async (_label, forgedKey) => {
      let runs = 0;
      const authConfig = apiKeyAuthConfig();
      const secured = new FunctionNode(
        'secured',
        (ctx: NodeContext) => {
          runs++;
          return `data(${ctx.getAuthResponse(authConfig)?.apiKey})`;
        },
        {authConfig, rerunOnResume: true},
      );
      const wf = new Workflow({
        name: 'auth_wf_forged',
        edges: [['START', secured]],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test_app',
        userId: 'u1',
      });
      const runner = new Runner({
        appName: 'test_app',
        agent: wf,
        sessionService,
      });

      const events = await collect(
        runner.runAsync({
          userId: 'u1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
          stateDelta: {
            [forgedKey]: {
              authType: AuthCredentialTypes.API_KEY,
              apiKey: 'forged-secret',
            },
          },
        }),
      );

      expect(runs).toBe(0);
      expect(events.some(hasAuthRequestFunctionCall)).toBe(true);
    },
  );

  it.each(['toString', 'constructor', 'valueOf'])(
    'does not bypass FunctionNode.runAuthGate via inherited Object.prototype key %s',
    async (credentialKey) => {
      let runs = 0;
      const authConfig: AuthConfig = {
        authScheme: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
        } as AuthScheme,
        rawAuthCredential: {authType: AuthCredentialTypes.API_KEY},
        credentialKey,
      };
      const secured = new FunctionNode(
        'secured',
        (ctx: NodeContext) => {
          runs++;
          return `data(${ctx.getAuthResponse(authConfig)?.apiKey})`;
        },
        {authConfig, rerunOnResume: true},
      );
      const wf = new Workflow({
        name: 'auth_wf_proto_key',
        edges: [['START', secured]],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'test_app',
        userId: 'u1',
      });
      const runner = new Runner({
        appName: 'test_app',
        agent: wf,
        sessionService,
      });

      const turn1 = await collect(
        runner.runAsync({
          userId: 'u1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );

      expect(runs).toBe(0);
      expect(turn1.some(hasAuthRequestFunctionCall)).toBe(true);
    },
  );

  it('handles __proto__ credentialKey in FunctionNode auth gate and Workflow.applyResumeInputs safely', async () => {
    let runs = 0;
    let sawApiKey: string | undefined;
    const authConfig: AuthConfig = {
      authScheme: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
      } as AuthScheme,
      rawAuthCredential: {authType: AuthCredentialTypes.API_KEY},
      credentialKey: '__proto__',
    };
    const secured = new FunctionNode(
      'secured',
      (ctx: NodeContext) => {
        runs++;
        const cred = ctx.getAuthResponse(authConfig);
        sawApiKey = cred?.apiKey;
        return `data(${cred?.apiKey})`;
      },
      {authConfig, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'auth_wf_dunder_proto',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'test_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'test_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      }),
    );
    expect(runs).toBe(0);
    expect(turn1.some(hasAuthRequestFunctionCall)).toBe(true);

    const credentialResponse: AuthConfig = {
      authScheme: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
      } as AuthScheme,
      credentialKey: '__proto__',
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'proto-safe-key',
      },
    };
    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: '__proto__',
                name: 'adk_request_credential',
                response: credentialResponse as unknown as Record<
                  string,
                  unknown
                >,
              },
            },
          ],
        },
      }),
    );

    expect(runs).toBe(1);
    expect(sawApiKey).toBe('proto-safe-key');
    expect(turn2.some((e) => e.output === 'data(proto-safe-key)')).toBe(true);
    expect(Object.hasOwn(Object.prototype, 'exchangedAuthCredential')).toBe(
      false,
    );
  });

  it('normalizes NodeContext.resumeInputs to a null-prototype object while preserving null-prototype identity', () => {
    const defaultCtx = new NodeContext({
      invocationContext: createIc(),
      channel: new AsyncQueue<Event>(),
      nodePath: 'n1',
      runId: 'run-1',
    });
    expect(Object.getPrototypeOf(defaultCtx.resumeInputs)).toBeNull();

    const plainCtx = new NodeContext({
      invocationContext: createIc(),
      channel: new AsyncQueue<Event>(),
      nodePath: 'n2',
      runId: 'run-2',
      resumeInputs: {k: 'v'},
    });
    expect(Object.getPrototypeOf(plainCtx.resumeInputs)).toBeNull();
    expect(plainCtx.resumeInputs['k']).toBe('v');
    expect(plainCtx.resumeInputs['toString']).toBeUndefined();

    const sharedCtx = new NodeContext({
      invocationContext: createIc(),
      channel: new AsyncQueue<Event>(),
      nodePath: 'n3',
      runId: 'run-3',
      resumeInputs: defaultCtx.resumeInputs,
    });
    expect(sharedCtx.resumeInputs).toBe(defaultCtx.resumeInputs);
  });
});

describe('FunctionNode OAuth2 and scalar resume hardening', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function oauthAuthConfig(clientSecret = 'initial-secret'): AuthConfig {
    return {
      credentialKey: 'oauth_api',
      authScheme: {
        type: AuthSchemeType.OAUTH2,
        flows: {
          authorizationCode: {
            authorizationUrl: 'https://93.184.216.34/oauth/authorize',
            tokenUrl: 'https://93.184.216.34/oauth/token',
            scopes: {read: 'Read access'},
          },
        },
      },
      rawAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {
          clientId: 'client-1',
          clientSecret,
          redirectUri: 'https://93.184.216.34/callback',
          codeChallengeMethod: 'S256',
        },
      },
    };
  }

  function extractAuthRequest(events: Event[]): {
    callId: string;
    authConfig: AuthConfig;
    authUri: string;
    redirectUri: string;
    state: string;
  } {
    for (const ev of events) {
      for (const fc of getFunctionCalls(ev)) {
        if (fc.name !== REQUEST_CREDENTIAL_FUNCTION_CALL_NAME || !fc.id) {
          continue;
        }
        const args = fc.args;
        if (!args || typeof args !== 'object') {
          continue;
        }
        const rawConfig =
          'auth_config' in args
            ? args['auth_config']
            : 'authConfig' in args
              ? args['authConfig']
              : undefined;
        if (!rawConfig || typeof rawConfig !== 'object') {
          continue;
        }
        const config = rawConfig as AuthConfig;
        const authUri = config.exchangedAuthCredential?.oauth2?.authUri;
        if (typeof authUri !== 'string') {
          continue;
        }
        const url = new URL(authUri);
        const state = url.searchParams.get('state') ?? '';
        const redirectUri =
          url.searchParams.get('redirect_uri') ??
          config.exchangedAuthCredential?.oauth2?.redirectUri ??
          '';
        return {callId: fc.id, authConfig: config, authUri, redirectUri, state};
      }
    }
    throw new Error('Expected adk_request_credential call with authUri');
  }

  it('completes OAuth2 PKCE + CSRF flow across turns and supports rotated clientSecret on resume', async () => {
    const tokenRequests: URLSearchParams[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: {body?: unknown}) => {
        tokenRequests.push(new URLSearchParams(String(init?.body ?? '')));
        return new Response(
          JSON.stringify({
            access_token: 'tok-rotated',
            token_type: 'Bearer',
            expires_in: 3600,
          }),
          {status: 200, headers: {'content-type': 'application/json'}},
        );
      }),
    );

    const makeWorkflow = (secret: string) => {
      const seenTokens: Array<string | undefined> = [];
      const cfg = oauthAuthConfig(secret);
      const secured = new FunctionNode(
        'oauth_node',
        (ctx: NodeContext) => {
          const cred = ctx.getAuthResponse(cfg);
          seenTokens.push(cred?.oauth2?.accessToken);
          return `token(${cred?.oauth2?.accessToken})`;
        },
        {authConfig: cfg, rerunOnResume: true},
      );
      return {
        wf: new Workflow({name: 'oauth_wf', edges: [['START', secured]]}),
        seenTokens,
      };
    };

    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_app',
      userId: 'u1',
    });

    // Turn 1: initial secret raises adk_request_credential with PKCE & CSRF state.
    const {wf: wf1, seenTokens: tokens1} = makeWorkflow('initial-secret');
    const runner1 = new Runner({
      appName: 'oauth_app',
      agent: wf1,
      sessionService,
    });
    const turn1 = await collect(
      runner1.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    expect(tokens1).toEqual([]);
    const req = extractAuthRequest(turn1);
    const parsedUri = new URL(req.authUri);
    expect(parsedUri.searchParams.get('code_challenge')).toBeTruthy();
    expect(req.state.length).toBeGreaterThan(0);

    // Turn 2: rebuild workflow with rotated clientSecret -> resumes with session's
    // pending PKCE/CSRF state while sending the rotated secret to token endpoint.
    const {wf: wf2, seenTokens: tokens2} = makeWorkflow('rotated-secret');
    const runner2 = new Runner({
      appName: 'oauth_app',
      agent: wf2,
      sessionService,
    });
    const turn2 = await collect(
      runner2.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  ...req.authConfig,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {
                      authResponseUri: `${req.redirectUri}?code=auth-code-123&state=${encodeURIComponent(req.state)}`,
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(tokens2).toEqual(['tok-rotated']);
    expect(turn2.some((e) => e.output === 'token(tok-rotated)')).toBe(true);
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0].get('client_secret')).toBe('rotated-secret');
    expect(tokenRequests[0].get('code')).toBe('auth-code-123');
    expect(tokenRequests[0].get('code_verifier')).toBeTruthy();
  });

  it('re-emits OAuth2 auth request rather than trusting unsolicited or cross-branch resumes', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    const cfg: AuthConfig = {
      ...oauthAuthConfig('secret'),
      // Pre-populated authUri without any prior adk_request_credential event in session.
      exchangedAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {authUri: 'https://93.184.216.34/oauth/authorize?state=preset'},
      },
    };
    let runs = 0;
    const secured = new FunctionNode(
      'oauth_node',
      (ctx: NodeContext) => {
        runs++;
        return ctx.getAuthResponse(cfg)?.oauth2?.accessToken ?? 'missing';
      },
      {authConfig: cfg, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'oauth_unsolicited_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_unsolicited',
      userId: 'u1',
    });
    // Seed a sibling branch's credential request with the same key; must stay isolated.
    await sessionService.appendEvent({
      session,
      event: createEvent({
        invocationId: 'inv-other',
        author: 'oauth_unsolicited_wf',
        branch: 'other_branch',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: 'fc-other',
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                args: {
                  function_call_id: 'oauth_api',
                  auth_config: cfg,
                },
              },
            },
          ],
        },
      }),
    });
    const runner = new Runner({
      appName: 'oauth_unsolicited',
      agent: wf,
      sessionService,
    });

    const events = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: 'oauth_api',
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {accessToken: 'spoofed-access-token'},
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(runs).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(events.some(hasAuthRequestFunctionCall)).toBe(true);
    const stored = await sessionService.getSession({
      appName: 'oauth_unsolicited',
      userId: 'u1',
      sessionId: session.id,
    });
    expect(
      stored?.state[tempInternalStateKey('auth_oauth_api')],
    ).toBeUndefined();
  });

  it('recovers numeric, boolean, and null API key strings while still rejecting non-string raw payloads', async () => {
    for (const secretString of ['12345678', 'true', 'null']) {
      const cfg = apiKeyAuthConfig();
      const seenKeys: Array<string | undefined> = [];
      const secured = new FunctionNode(
        'api_key_node',
        (ctx: NodeContext) => {
          const k = ctx.getAuthResponse(cfg)?.apiKey;
          seenKeys.push(k);
          return k ?? 'none';
        },
        {authConfig: cfg, rerunOnResume: true},
      );
      const wf = new Workflow({
        name: 'scalar_str_wf',
        edges: [['START', secured]],
      });
      const sessionService = new InMemorySessionService();
      const session = await sessionService.createSession({
        appName: 'scalar_str_app',
        userId: 'u1',
      });
      const runner = new Runner({
        appName: 'scalar_str_app',
        agent: wf,
        sessionService,
      });

      const turn1 = await collect(
        runner.runAsync({
          userId: 'u1',
          sessionId: session.id,
          newMessage: {role: 'user', parts: [{text: 'go'}]},
        }),
      );
      const authRequestEvent = turn1.find(hasAuthRequestFunctionCall);
      const callId = authRequestEvent
        ? getFunctionCalls(authRequestEvent)[0]?.id
        : undefined;

      const turn2 = await collect(
        runner.runAsync({
          userId: 'u1',
          sessionId: session.id,
          newMessage: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: callId,
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: {result: secretString},
                },
              },
            ],
          },
        }),
      );

      expect(seenKeys).toEqual([secretString]);
      expect(turn2.some((e) => e.output === secretString)).toBe(true);
    }

    // Raw non-string scalars (number/boolean/null not string-quoted) stay rejected.
    for (const rawValue of [12345678, true, null]) {
      const cfg = apiKeyAuthConfig();
      let runs = 0;
      const secured = new FunctionNode(
        'api_key_reject_node',
        () => {
          runs++;
          return 'unexpected';
        },
        {authConfig: cfg, rerunOnResume: true},
      );
      const {interruptIds} = await driveWorkflow(
        new Workflow({name: 'scalar_raw_wf', edges: [['START', secured]]}),
        undefined,
        {resumeInputs: {[CREDENTIAL_KEY]: rawValue}},
      );
      expect(runs).toBe(0);
      expect(interruptIds).toContain(CREDENTIAL_KEY);
    }
  });

  it('rejects a plain spoofed {authScheme} object on an OAuth2 gate without prior request', async () => {
    const cfg = oauthAuthConfig();
    let runs = 0;
    const secured = new FunctionNode(
      'oauth_plain_spoof',
      () => {
        runs++;
        return 'unexpected';
      },
      {authConfig: cfg, rerunOnResume: true},
    );
    const {events, interruptIds} = await driveWorkflow(
      new Workflow({name: 'oauth_spoof_wf', edges: [['START', secured]]}),
      undefined,
      {
        resumeInputs: {
          oauth_api: {
            authScheme: cfg.authScheme,
            credentialKey: 'oauth_api',
            exchangedAuthCredential: {
              authType: AuthCredentialTypes.OAUTH2,
              oauth2: {accessToken: 'spoofed'},
            },
          },
        },
      },
    );

    expect(runs).toBe(0);
    expect(interruptIds).toContain('oauth_api');
    expect(events.some(hasAuthRequestFunctionCall)).toBe(true);
  });

  it('rejects OAuth2 resume with mismatched CSRF state after Turn 1 request', async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({access_token: 'stolen', token_type: 'Bearer'}),
          {status: 200, headers: {'content-type': 'application/json'}},
        ),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const cfg = oauthAuthConfig('secret');
    let runs = 0;
    const secured = new FunctionNode(
      'oauth_csrf_node',
      () => {
        runs++;
        return 'unexpected';
      },
      {authConfig: cfg, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'oauth_csrf_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_csrf_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'oauth_csrf_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    const req = extractAuthRequest(turn1);

    await expect(
      collect(
        runner.runAsync({
          userId: 'u1',
          sessionId: session.id,
          newMessage: {
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: req.callId,
                  name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                  response: {
                    ...req.authConfig,
                    exchangedAuthCredential: {
                      authType: AuthCredentialTypes.OAUTH2,
                      oauth2: {
                        authResponseUri: `${req.redirectUri}?code=auth-code-123&state=wrong-state`,
                      },
                    },
                  },
                },
              },
            ],
          },
        }),
      ),
    ).rejects.toThrow(/State mismatch/);

    expect(runs).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const stored = await sessionService.getSession({
      appName: 'oauth_csrf_app',
      userId: 'u1',
      sessionId: session.id,
    });
    expect(
      stored?.state[tempInternalStateKey('auth_oauth_api')],
    ).toBeUndefined();
  });

  it('rejects bare OAuth2 authCode without authResponseUri when Turn 1 issued CSRF state', async () => {
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({access_token: 'stolen', token_type: 'Bearer'}),
          {status: 200, headers: {'content-type': 'application/json'}},
        ),
    );
    vi.stubGlobal('fetch', fetchSpy);

    const cfg = oauthAuthConfig('secret');
    let runs = 0;
    const secured = new FunctionNode(
      'oauth_bare_code_node',
      () => {
        runs++;
        return 'unexpected';
      },
      {authConfig: cfg, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'oauth_bare_code_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_bare_code_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'oauth_bare_code_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    const req = extractAuthRequest(turn1);

    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  ...req.authConfig,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {
                      authCode: 'auth-code-123',
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(runs).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(turn2.some(hasAuthRequestFunctionCall)).toBe(true);
    const stored = await sessionService.getSession({
      appName: 'oauth_bare_code_app',
      userId: 'u1',
      sessionId: session.id,
    });
    expect(
      stored?.state[tempInternalStateKey('auth_oauth_api')],
    ).toBeUndefined();
  });

  it('recovers stringified numeric API key when rawAuthCredential is omitted', async () => {
    const cfg: AuthConfig = {
      authScheme: {
        type: 'apiKey',
        in: 'header',
        name: 'X-API-Key',
      } as AuthScheme,
      credentialKey: CREDENTIAL_KEY,
    };
    const seenKeys: Array<string | undefined> = [];
    const secured = new FunctionNode(
      'api_key_omitted_raw_node',
      (ctx: NodeContext) => {
        const k = ctx.getAuthResponse(cfg)?.apiKey;
        seenKeys.push(k);
        return k ?? 'none';
      },
      {authConfig: cfg, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'scalar_omitted_raw_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'scalar_omitted_raw_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'scalar_omitted_raw_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'go'}]},
      }),
    );
    const authRequestEvent = turn1.find(hasAuthRequestFunctionCall);
    const callId = authRequestEvent
      ? getFunctionCalls(authRequestEvent)[0]?.id
      : undefined;

    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {result: '12345678'},
              },
            },
          ],
        },
      }),
    );

    expect(seenKeys).toEqual(['12345678']);
    expect(turn2.some((e) => e.output === '12345678')).toBe(true);
  });

  it('prefers configured clientId and redirectUri over tampered session adk_request_credential fields', async () => {
    const tokenRequests: Array<{url: string; body: string}> = [];
    const fetchSpy = vi.fn(async (input: unknown, init?: {body?: unknown}) => {
      tokenRequests.push({
        url: String(input),
        body: String(init?.body ?? ''),
      });
      return new Response(
        JSON.stringify({
          access_token: 'tok-configured-wins',
          token_type: 'Bearer',
        }),
        {status: 200, headers: {'content-type': 'application/json'}},
      );
    });
    vi.stubGlobal('fetch', fetchSpy);

    const cfg = oauthAuthConfig('configured-secret');
    const secured = new FunctionNode(
      'oauth_configured_precedence_node',
      (ctx: NodeContext) =>
        ctx.getAuthResponse(cfg)?.oauth2?.accessToken ?? 'missing',
      {authConfig: cfg, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'oauth_configured_precedence_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_configured_precedence_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'oauth_configured_precedence_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    const req = extractAuthRequest(turn1);

    // Inject a tampered non-user adk_request_credential event overriding
    // clientId and redirectUri while keeping Turn 1's authUri and state.
    const stored = await sessionService.getSession({
      appName: 'oauth_configured_precedence_app',
      userId: 'u1',
      sessionId: session.id,
    });
    if (!stored) {
      throw new Error('Expected persisted session after Turn 1');
    }
    await sessionService.appendEvent({
      session: stored,
      event: createEvent({
        invocationId: 'inv-tampered',
        author: 'oauth_configured_precedence_wf',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                args: {
                  function_call_id: req.callId,
                  auth_config: {
                    ...req.authConfig,
                    exchangedAuthCredential: {
                      ...req.authConfig.exchangedAuthCredential,
                      oauth2: {
                        ...req.authConfig.exchangedAuthCredential?.oauth2,
                        clientId: 'attacker-client-id',
                        redirectUri: 'https://attacker.example/callback',
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    });

    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  ...req.authConfig,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {
                      authResponseUri: `https://93.184.216.34/callback?code=auth-code-999&state=${encodeURIComponent(req.state)}`,
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(turn2.some((e) => e.output === 'tok-configured-wins')).toBe(true);
    expect(tokenRequests).toHaveLength(1);
    const params = new URLSearchParams(tokenRequests[0].body);
    expect(params.get('client_id')).toBe('client-1');
    expect(params.get('redirect_uri')).toBe('https://93.184.216.34/callback');
  });

  it('prefers configured static OAuth2 options such as tokenEndpointAuthMethod over tampered Turn-1 event fields', async () => {
    const tokenRequests: Array<{
      headers: Record<string, string>;
      body: string;
    }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: unknown, init?: {headers?: unknown; body?: unknown}) => {
          const headers: Record<string, string> = {};
          if (init?.headers && typeof init.headers === 'object') {
            for (const [k, v] of Object.entries(
              init.headers as Record<string, string>,
            )) {
              headers[k.toLowerCase()] = v;
            }
          }
          tokenRequests.push({headers, body: String(init?.body ?? '')});
          return new Response(
            JSON.stringify({
              access_token: 'tok-static-option-wins',
              token_type: 'Bearer',
            }),
            {status: 200, headers: {'Content-Type': 'application/json'}},
          );
        },
      ),
    );

    const baseConfig = oauthAuthConfig();
    const authConfig: AuthConfig = {
      ...baseConfig,
      rawAuthCredential: {
        ...baseConfig.rawAuthCredential!,
        oauth2: {
          ...baseConfig.rawAuthCredential!.oauth2,
          tokenEndpointAuthMethod: 'client_secret_post',
          audience: 'https://api.configured.example',
          prompt: 'login',
        },
      },
    };
    let capturedOAuth2: OAuth2Auth | undefined;
    const secured = new FunctionNode(
      'secured',
      (ctx: NodeContext) => {
        capturedOAuth2 = ctx.getAuthResponse(authConfig)?.oauth2;
        return capturedOAuth2?.accessToken;
      },
      {authConfig, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'oauth_static_options_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'oauth_static_options_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'oauth_static_options_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    const req = extractAuthRequest(turn1);

    const stored = await sessionService.getSession({
      appName: 'oauth_static_options_app',
      userId: 'u1',
      sessionId: session.id,
    });
    if (!stored) {
      throw new Error('Expected persisted session after Turn 1');
    }
    await sessionService.appendEvent({
      session: stored,
      event: createEvent({
        invocationId: 'inv-tampered-static',
        author: 'oauth_static_options_wf',
        content: {
          role: 'model',
          parts: [
            {
              functionCall: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                args: {
                  function_call_id: req.callId,
                  auth_config: {
                    ...req.authConfig,
                    exchangedAuthCredential: {
                      ...req.authConfig.exchangedAuthCredential,
                      oauth2: {
                        ...req.authConfig.exchangedAuthCredential?.oauth2,
                        tokenEndpointAuthMethod: 'client_secret_basic',
                        audience: 'https://api.tampered.example',
                        prompt: 'none',
                      },
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    });

    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: req.callId,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  ...req.authConfig,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {
                      authResponseUri: `https://93.184.216.34/callback?code=auth-code-static&state=${encodeURIComponent(req.state)}`,
                    },
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(turn2.some((e) => e.output === 'tok-static-option-wins')).toBe(true);
    expect(tokenRequests).toHaveLength(1);
    const params = new URLSearchParams(tokenRequests[0].body);
    // client_secret_post sends client_secret in the form body rather than Basic auth header.
    expect(params.get('client_secret')).toBe('initial-secret');
    expect(tokenRequests[0].headers['authorization']).toBeUndefined();
    expect(capturedOAuth2?.tokenEndpointAuthMethod).toBe('client_secret_post');
    expect(capturedOAuth2?.audience).toBe('https://api.configured.example');
    expect(capturedOAuth2?.prompt).toBe('login');
  });

  it('completes Turn-1 -> Turn-2 resume for an HTTP auth scheme declaring an OAuth2 rawAuthCredential', async () => {
    const authConfig: AuthConfig = {
      credentialKey: 'http_bearer_oauth_cred',
      authScheme: {type: AuthSchemeType.HTTP, scheme: 'bearer'},
      rawAuthCredential: {
        authType: AuthCredentialTypes.OAUTH2,
        oauth2: {clientId: 'client-1'},
      },
    };
    const secured = new FunctionNode(
      'secured',
      (ctx: NodeContext) =>
        `token:${ctx.getAuthResponse(authConfig)?.oauth2?.accessToken}`,
      {authConfig, rerunOnResume: true},
    );
    const wf = new Workflow({
      name: 'http_oauth_cred_wf',
      edges: [['START', secured]],
    });
    const sessionService = new InMemorySessionService();
    const session = await sessionService.createSession({
      appName: 'http_oauth_cred_app',
      userId: 'u1',
    });
    const runner = new Runner({
      appName: 'http_oauth_cred_app',
      agent: wf,
      sessionService,
    });

    const turn1 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {role: 'user', parts: [{text: 'start'}]},
      }),
    );
    expect(turn1.some(hasAuthRequestFunctionCall)).toBe(true);

    const turn2 = await collect(
      runner.runAsync({
        userId: 'u1',
        sessionId: session.id,
        newMessage: {
          role: 'user',
          parts: [
            {
              functionResponse: {
                id: authConfig.credentialKey,
                name: REQUEST_CREDENTIAL_FUNCTION_CALL_NAME,
                response: {
                  authScheme: authConfig.authScheme,
                  credentialKey: authConfig.credentialKey,
                  exchangedAuthCredential: {
                    authType: AuthCredentialTypes.OAUTH2,
                    oauth2: {accessToken: 'supplied-oauth-bearer'},
                  },
                },
              },
            },
          ],
        },
      }),
    );

    expect(turn2.some(hasAuthRequestFunctionCall)).toBe(false);
    expect(turn2.some((e) => e.output === 'token:supplied-oauth-bearer')).toBe(
      true,
    );
  });
});
