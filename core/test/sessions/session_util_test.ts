/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {afterEach, describe, expect, it} from 'vitest';
import {
  extractStateDelta,
  type ExtractedStateDelta,
} from '../../src/sessions/session_util.js';

const PROBE_KEYS = ['polluted', 'appPolluted', 'userPolluted', 'isAdmin'];

function clearPrototypePollution(): void {
  for (const key of PROBE_KEYS) {
    Reflect.deleteProperty(Object.prototype, key);
  }
}

describe('extractStateDelta', () => {
  afterEach(clearPrototypePollution);

  it('returns empty app, user, and session buckets for undefined and empty objects', () => {
    const emptyFromUndefined: ExtractedStateDelta =
      extractStateDelta(undefined);
    const emptyFromObject: ExtractedStateDelta = extractStateDelta({});

    expect(emptyFromUndefined).toEqual({app: {}, user: {}, session: {}});
    expect(emptyFromObject).toEqual({app: {}, user: {}, session: {}});
  });

  it('routes app:, user:, temp:, and unprefixed keys into the expected scopes', () => {
    const input = {
      'app:theme': 'dark',
      'user:locale': 'en-US',
      'temp:scratch': 'ephemeral',
      step: 2,
      nested: {count: 1},
    };
    const snapshot = structuredClone(input);

    const extracted = extractStateDelta(input);

    expect(extracted).toEqual({
      app: {theme: 'dark'},
      user: {locale: 'en-US'},
      session: {step: 2, nested: {count: 1}},
    });
    expect(input).toEqual(snapshot);
  });

  it('stores __proto__, constructor, and prototype as safe own properties without polluting Object.prototype', () => {
    const input: Record<string, unknown> = JSON.parse(
      '{"__proto__":{"isAdmin":true},"app:__proto__":{"appPolluted":true},"user:__proto__":{"userPolluted":true},"temp:__proto__":{"polluted":true},"constructor":"ctor","prototype":"proto","app:constructor":"appCtor","user:prototype":"userProto"}',
    );

    const extracted = extractStateDelta(input);

    for (const bucket of [extracted.app, extracted.user, extracted.session]) {
      expect(Object.getPrototypeOf(bucket)).toBe(Object.prototype);
      expect(Reflect.get(bucket, 'hasOwnProperty')).toBe(
        Object.prototype.hasOwnProperty,
      );
      expect(Object.hasOwn(bucket, '__proto__')).toBe(true);
    }

    expect(extracted.app['__proto__']).toEqual({appPolluted: true});
    expect(extracted.app['constructor']).toBe('appCtor');
    expect(extracted.user['__proto__']).toEqual({userPolluted: true});
    expect(extracted.user['prototype']).toBe('userProto');
    expect(extracted.session['__proto__']).toEqual({isAdmin: true});
    expect(extracted.session['constructor']).toBe('ctor');
    expect(extracted.session['prototype']).toBe('proto');
    expect(Object.hasOwn(extracted.session, 'temp:__proto__')).toBe(false);
    expect(Reflect.get({}, 'isAdmin')).toBeUndefined();
    expect(Reflect.get({}, 'appPolluted')).toBeUndefined();
    expect(Reflect.get({}, 'userPolluted')).toBeUndefined();
    expect(Reflect.get({}, 'polluted')).toBeUndefined();
  });
});
