/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it, vi} from 'vitest';
import {AuthCredentialTypes} from '../../src/auth/auth_credential.js';
import {AuthConfig} from '../../src/auth/auth_tool.js';
import {createEvent, Event} from '../../src/events/event.js';
import {getDeltaWriteStamp} from '../../src/sessions/state_write_order.js';
import {AsyncQueue} from '../../src/utils/async_queue.js';
import {NodeContext} from '../../src/workflow/node_context.js';
import {FunctionNode} from '../../src/workflow/nodes/function_node.js';
import {REQUEST_CREDENTIAL_FUNCTION_CALL_NAME} from '../../src/workflow/utils/hitl_utils.js';
import {createIc, drainInBackground, driveNode} from './test_helpers.js';

describe('FunctionNode result handling', () => {
  it('yields one event per item from a generator handler', async () => {
    const node = new FunctionNode('gen', function* () {
      yield 'a';
      yield 'b';
    });
    const {events, output} = await driveNode(node);
    expect(events.map((e) => e.output)).toEqual(['a', 'b']);
    expect(output).toBe('b');
  });

  it('emits a genai Content result as the event content', async () => {
    const node = new FunctionNode('c', () => ({
      role: 'model',
      parts: [{text: 'hi'}],
    }));
    const {events} = await driveNode(node);
    expect(events.at(-1)?.content?.parts?.[0]?.text).toBe('hi');
  });

  it('skips a null result with no pending state', async () => {
    const node = new FunctionNode('n', () => null);
    const {events, output} = await driveNode(node);
    expect(events).toHaveLength(0);
    expect(output).toBeUndefined();
  });

  it('passes an explicitly returned Event through', async () => {
    const node = new FunctionNode('e', () => createEvent({output: 'x'}));
    const {output} = await driveNode(node);
    expect(output).toBe('x');
  });
});

describe('FunctionNode state delta attachment', () => {
  it('attaches each written key only once across a multi-event run', async () => {
    const node = new FunctionNode('w', function* (ctx) {
      ctx.state.set('k', 1);
      yield 'a';
      yield 'b';
    });
    const {events} = await driveNode(node);
    // First event carries the write; the second does not re-emit it.
    expect(events[0].actions.stateDelta).toEqual({k: 1});
    expect(events[1].actions.stateDelta).toEqual({});
  });

  it('lets a handler-set event delta win over the context delta', async () => {
    const node = new FunctionNode('w', function* (ctx) {
      ctx.state.set('k', 'ctx');
      yield createEvent({output: 'x', actions: {stateDelta: {k: 'handler'}}});
    });
    const {events} = await driveNode(node);
    expect(events.at(-1)?.actions.stateDelta.k).toBe('handler');
  });

  it('drains __proto__ state deltas into a plain object without mutating prototype', async () => {
    const node = new FunctionNode('protoDrain', function* (ctx) {
      Object.defineProperty(ctx.actions.stateDelta, '__proto__', {
        value: {polluted: true},
        enumerable: true,
        writable: true,
        configurable: true,
      });
      ctx.actions.stateDelta['safe'] = 'ok';
      yield 'done';
    });

    const {events} = await driveNode(node);

    const emittedDelta = events[0]?.actions.stateDelta;
    expect(emittedDelta).toBeDefined();
    if (!emittedDelta) {
      return;
    }
    expect(Object.getPrototypeOf(emittedDelta)).toBe(Object.prototype);
    expect(Reflect.get(emittedDelta, 'hasOwnProperty')).toBe(
      Object.prototype.hasOwnProperty,
    );
    expect(String(emittedDelta)).toBe('[object Object]');
    expect('polluted' in emittedDelta).toBe(false);
    expect('polluted' in Object.prototype).toBe(false);
    expect(Object.hasOwn(emittedDelta, '__proto__')).toBe(true);
    expect(emittedDelta['__proto__']).toEqual({polluted: true});
    expect(emittedDelta['safe']).toBe('ok');
  });

  it('merges context stateDelta and yielded event stateDelta into a plain object', async () => {
    const eventDelta: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"polluted":true},"fromEvent":"yes"}',
    );
    const node = new FunctionNode('protoMerge', function* (ctx) {
      ctx.state.set('fromCtx', 'ok');
      yield createEvent({output: 'x', actions: {stateDelta: eventDelta}});
    });

    const {events, ctx} = await driveNode(node);
    const mergedDelta = events.at(-1)?.actions.stateDelta;
    expect(mergedDelta).toBeDefined();
    if (!mergedDelta) {
      return;
    }
    expect(Object.getPrototypeOf(mergedDelta)).toBe(Object.prototype);
    expect(Reflect.get(mergedDelta, 'hasOwnProperty')).toBe(
      Object.prototype.hasOwnProperty,
    );
    expect(String(mergedDelta)).toBe('[object Object]');
    expect('polluted' in mergedDelta).toBe(false);
    expect('polluted' in Object.prototype).toBe(false);
    expect(Object.hasOwn(mergedDelta, '__proto__')).toBe(true);
    expect(mergedDelta['__proto__']).toEqual({polluted: true});
    expect(mergedDelta['fromCtx']).toBe('ok');
    expect(mergedDelta['fromEvent']).toBe('yes');
    expect(typeof getDeltaWriteStamp(mergedDelta, 'fromCtx')).toBe('number');
    expect(getDeltaWriteStamp(mergedDelta, 'fromEvent')).toBeUndefined();
    expect(Object.getPrototypeOf(ctx.session.state)).toBe(Object.prototype);
    expect('polluted' in ctx.session.state).toBe(false);
    expect(Object.hasOwn(ctx.session.state, '__proto__')).toBe(true);
    expect(ctx.session.state['__proto__']).toEqual({polluted: true});
    expect(Object.getPrototypeOf(ctx.actions.stateDelta)).toBe(
      Object.prototype,
    );
    expect('polluted' in ctx.actions.stateDelta).toBe(false);
  });

  it('drops the context write-order stamp when a yielded event overwrites the key without a stamp', async () => {
    const node = new FunctionNode('stampOverride', function* (ctx) {
      ctx.state.set('k', 'fromCtx');
      yield createEvent({
        output: 'x',
        actions: {stateDelta: {k: 'fromEvent'}},
      });
    });

    const {events} = await driveNode(node);
    const mergedDelta = events.at(-1)?.actions.stateDelta;
    expect(mergedDelta).toBeDefined();
    if (!mergedDelta) {
      return;
    }
    expect(mergedDelta['k']).toBe('fromEvent');
    expect(getDeltaWriteStamp(mergedDelta, 'k')).toBeUndefined();
  });
});

describe('FunctionNode auth gate', () => {
  const apiKeyConfig = (credentialKey = 'k'): AuthConfig => ({
    credentialKey,
    authScheme: {type: 'apiKey', name: credentialKey, in: 'header'},
    rawAuthCredential: {authType: AuthCredentialTypes.API_KEY},
  });

  it('interrupts with a credential request when none is available', async () => {
    const node = new FunctionNode('needsAuth', () => 'ran', {
      authConfig: apiKeyConfig(),
    });
    const {events, output} = await driveNode(node, 'x');

    // The handler never ran; a credential-request interrupt was emitted instead.
    expect(output).toBeUndefined();
    const fc = events.at(-1)?.content?.parts?.[0]?.functionCall;
    expect(fc?.name).toBe(REQUEST_CREDENTIAL_FUNCTION_CALL_NAME);
    expect(events.at(-1)?.longRunningToolIds).toContain('k');
  });

  it.each(['constructor', 'toString', '__proto__'])(
    'does not bypass auth gate using Object.prototype when credentialKey is %s',
    async (credentialKey) => {
      const handler = vi.fn(() => 'ran');
      const node = new FunctionNode('needsAuth', handler, {
        authConfig: apiKeyConfig(credentialKey),
      });

      const {events, output} = await driveNode(node, 'x');

      expect(handler).not.toHaveBeenCalled();
      expect(output).toBeUndefined();
      const fc = events.at(-1)?.content?.parts?.[0]?.functionCall;
      expect(fc?.name).toBe(REQUEST_CREDENTIAL_FUNCTION_CALL_NAME);
      expect(events.at(-1)?.longRunningToolIds).toContain(credentialKey);
    },
  );

  it('proceeds when the credential is supplied via resumeInputs', async () => {
    const node = new FunctionNode('needsAuth', () => 'ran', {
      authConfig: apiKeyConfig(),
    });
    const channel = new AsyncQueue<Event>();
    const root = new NodeContext({
      invocationContext: createIc(),
      channel,
      nodePath: '',
      runId: 'root',
      resumeInputs: {k: 'my-key'},
    });
    drainInBackground(channel);
    const child = await root.runNode(node, 'x', {useAsOutput: true});
    expect(child.output).toBe('ran');
  });
});
