/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {AuthCredentialTypes} from '../../src/auth/auth_credential.js';
import {AuthHandler} from '../../src/auth/auth_handler.js';
import {AuthScheme} from '../../src/auth/auth_schemes.js';
import {AuthConfig} from '../../src/auth/auth_tool.js';
import {Event} from '../../src/events/event.js';
import {Runner} from '../../src/runner/runner.js';
import {InMemorySessionService} from '../../src/sessions/in_memory_session_service.js';
import {tempInternalStateKey} from '../../src/sessions/internal_state.js';
import {State} from '../../src/sessions/state.js';
import {AsyncQueue} from '../../src/utils/async_queue.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {FunctionNode} from '../../src/workflow/nodes/function_node.js';
import {hasAuthRequestFunctionCall} from '../../src/workflow/utils/hitl_utils.js';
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
