/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type BaseAgent,
  Context,
  createEvent,
  INTERNAL_METADATA_PREFIX,
  type InvocationContext,
} from '@google/adk';
import {internalStateKey, tempInternalStateKey} from '@google/adk/internal';
import {describe, expect, it, vi} from 'vitest';
import {
  resolveModelName,
  snakeCaseSchema,
  strictAncestorNodePaths,
} from '../../src/bigquery_analytics/callback_support.js';
import {resolveLoggerConfig} from '../../src/bigquery_analytics/config.js';
import {HybridContentParser} from '../../src/bigquery_analytics/content_parser.js';
import {
  buildEventRow,
  nodeRunIds,
  parseContent,
  type RowSettings,
  scopeOf,
} from '../../src/bigquery_analytics/event_row.js';
import {TraceManager} from '../../src/bigquery_analytics/trace_manager.js';
import {
  type ContentPart,
  type JsonValue,
} from '../../src/bigquery_analytics/types.js';

function settings(): RowSettings {
  return {
    config: resolveLoggerConfig(),
    deniedColumns: new Set(),
    customMetadata: {exact: new Set(), prefixes: []},
    traces: new TraceManager(),
  };
}

function contextWith(fields: Partial<InvocationContext> = {}): Context {
  const invocationContext = {
    invocationId: 'inv',
    session: {id: 's', appName: 'app', userId: 'u', state: {}, events: []},
    ...fields,
  } as unknown as InvocationContext;
  return new Context({invocationContext});
}

const PREPARED = {
  timestamp: new Date(0),
  content: null,
  errorMessage: null,
  isTruncated: false,
  formatterFailed: false,
};

const PARSED = {
  content: null,
  parts: [],
  isTruncated: false,
  parseFailed: false,
};

describe('node paths', () => {
  it.each([
    ['wf@one.child@two', {run_id: 'two', parent_run_id: 'one'}],
    ['wf@one.child', {run_id: '', parent_run_id: 'one'}],
    ['wf@1.dyn@2.static', {run_id: '', parent_run_id: '2'}],
    ['wf@1.a@2.b@3', {run_id: '3', parent_run_id: '2'}],
    ['wf.step', {run_id: '', parent_run_id: null}],
    ['wf@1', {run_id: '1', parent_run_id: null}],
    ['', {run_id: '', parent_run_id: null}],
  ])('parses run ids from %s', (path, expected) => {
    expect(nodeRunIds(path)).toEqual(expected);
  });

  it('lists strict ancestors from the root', () => {
    expect(strictAncestorNodePaths('wf@1.a@2.b')).toEqual(['wf@1', 'wf@1.a@2']);
    expect(strictAncestorNodePaths('wf')).toEqual([]);
  });

  it('classifies a dot-separated isolation scope as a node run', () => {
    const row = buildEventRow({
      eventType: 'NODE_OUTPUT',
      context: contextWith(),
      eventData: {
        sourceEvent: {
          ...createEvent({author: 'b'}),
          isolationScope: 'wf@1.b@2',
        },
      },
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: settings(),
    });
    const adk = (row.attributes as {adk: {scope: unknown}}).adk;
    expect(adk.scope).toEqual({id: 'wf@1.b@2', kind: 'node_run'});
  });
});

describe('buildEventRow', () => {
  it('labels a runner event with its author, and a user event with the agent', () => {
    const context = contextWith({agent: {name: 'root'} as BaseAgent});
    const build = (author: string) =>
      buildEventRow({
        eventType: 'STATE_DELTA',
        context,
        eventData: {sourceEvent: createEvent({author})},
        ids: {traceId: null, spanId: null, parentSpanId: null},
        prepared: PREPARED,
        parsed: PARSED,
        contentPartsPersisted: true,
        settings: settings(),
      }).agent;
    expect(build('sub_agent')).toBe('sub_agent');
    expect(build('user')).toBe('root');
  });

  it('writes a row when the session is missing', () => {
    const context = contextWith();
    (context.invocationContext as {session: unknown}).session = undefined;
    const row = buildEventRow({
      eventType: 'LLM_REQUEST',
      context,
      eventData: {},
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: settings(),
    });
    expect(row.user_id).toBeNull();
    expect(row.session_id).toBeNull();
  });

  it('scopes a runner event by its own branch when the context has none', () => {
    const event = createEvent({author: 'a', branch: 'root.a'});
    expect(scopeOf(contextWith(), event).branch).toBe('root.a');
    expect(scopeOf(contextWith({branch: 'root.b'}), event).branch).toBe(
      'root.b',
    );
  });

  it('omits ADK-internal keys from session_metadata.state and omits state when only internal keys exist', () => {
    const mixedContext = contextWith({
      session: {
        id: 's-mixed',
        appName: 'app',
        userId: 'u',
        state: {
          keep: 'visible',
          [internalStateKey('token')]: 'secret-1',
          [`app:${internalStateKey('app')}`]: 'secret-2',
          [tempInternalStateKey('temp')]: 'secret-3',
        },
        events: [],
        lastUpdateTime: 0,
      },
    });
    const baseSettings = settings();
    const rowWithMixed = buildEventRow({
      eventType: 'LLM_REQUEST',
      context: mixedContext,
      eventData: {},
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: {
        ...baseSettings,
        config: {...baseSettings.config, logSessionMetadata: true},
      },
    });
    const mixedSessionMeta = (
      rowWithMixed.attributes as {session_metadata: Record<string, unknown>}
    ).session_metadata;
    expect(mixedSessionMeta['state']).toEqual({keep: 'visible'});

    const internalOnlyContext = contextWith({
      session: {
        id: 's-internal-only',
        appName: 'app',
        userId: 'u',
        state: {
          [internalStateKey('only')]: 'secret',
        },
        events: [],
        lastUpdateTime: 0,
      },
    });
    const rowWithInternalOnly = buildEventRow({
      eventType: 'LLM_REQUEST',
      context: internalOnlyContext,
      eventData: {},
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: {
        ...baseSettings,
        config: {...baseSettings.config, logSessionMetadata: true},
      },
    });
    const internalOnlyMeta = (
      rowWithInternalOnly.attributes as {
        session_metadata: Record<string, unknown>;
      }
    ).session_metadata;
    expect(internalOnlyMeta).not.toHaveProperty('state');
  });

  it('strips ADK-internal customMetadata keys even under * and _* wildcard allowlists', () => {
    const baseSettings = settings();
    const row = buildEventRow({
      eventType: 'LLM_RESPONSE',
      context: contextWith(),
      eventData: {
        customMetadata: {
          tenant: 'acme',
          _appTag: 'keep-me',
          [`${INTERNAL_METADATA_PREFIX}restored_event`]: true,
          [`${INTERNAL_METADATA_PREFIX}token`]: 'secret',
        },
      },
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: {
        ...baseSettings,
        customMetadata: {
          exact: new Set(),
          prefixes: ['', '_'],
        },
      },
    });
    const attributes = row.attributes as {
      custom_metadata?: Record<string, unknown>;
    };
    expect(attributes.custom_metadata).toEqual({
      tenant: 'acme',
      _appTag: 'keep-me',
    });
  });

  it('strips __adk_internal_* state keys holding credential payloads from session_metadata.state via publicState', () => {
    const context = contextWith({
      session: {
        id: 's',
        appName: 'app',
        userId: 'u',
        state: {
          publicKey: 'visible',
          __adk_internal_cred_oauth: {
            authType: 'oauth2',
            oauth2: {
              accessToken: 'secret-access-token',
              refreshToken: 'secret-refresh-token',
              clientSecret: 'secret-client-secret',
            },
          },
          __adk_internal_bigquery_token_cache: JSON.stringify({
            token: 'bq-secret-token',
          }),
          'temp:__adk_internal_auth_k': {
            authType: 'apiKey',
            apiKey: 'secret-api-key',
          },
        },
        events: [],
        lastUpdateTime: 0,
      },
    });

    const row = buildEventRow({
      eventType: 'LLM_RESPONSE',
      context,
      eventData: {},
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: settings(),
    });

    const sessionMeta = (
      row.attributes as {session_metadata?: {state?: Record<string, unknown>}}
    ).session_metadata;
    expect(sessionMeta?.state).toEqual({publicKey: 'visible'});
    const serialized = JSON.stringify(row);
    expect(serialized).not.toContain('secret-access-token');
    expect(serialized).not.toContain('secret-refresh-token');
    expect(serialized).not.toContain('secret-client-secret');
    expect(serialized).not.toContain('bq-secret-token');
    expect(serialized).not.toContain('secret-api-key');
  });

  it('omits session_metadata.state when session state contains only internal credential keys', () => {
    const context = contextWith({
      session: {
        id: 's',
        appName: 'app',
        userId: 'u',
        state: {
          __adk_internal_cred_only: {
            authType: 'apiKey',
            apiKey: 'secret-only-key',
          },
        },
        events: [],
        lastUpdateTime: 0,
      },
    });

    const row = buildEventRow({
      eventType: 'LLM_RESPONSE',
      context,
      eventData: {},
      ids: {traceId: null, spanId: null, parentSpanId: null},
      prepared: PREPARED,
      parsed: PARSED,
      contentPartsPersisted: true,
      settings: settings(),
    });

    const sessionMeta = (
      row.attributes as {session_metadata?: Record<string, unknown>}
    ).session_metadata;
    expect(sessionMeta).toBeDefined();
    expect(sessionMeta).not.toHaveProperty('state');
    expect(JSON.stringify(row)).not.toContain('secret-only-key');
  });
});

describe('parseContent', () => {
  it('returns the normalized parts', async () => {
    const part: ContentPart = {
      mime_type: null,
      uri: 'gs://bucket/object',
      object_ref: {
        uri: 'gs://bucket/object',
        version: null,
        authorizer: null,
        details: {
          access_token: 'PART-SECRET',
          size: 10n,
        } as unknown as JsonValue,
      },
      text: null,
      part_index: 0,
      part_attributes: null,
      storage_mode: 'GCS_REFERENCE',
    };
    const parser = {
      parse: async () => ({payload: null, parts: [part], isTruncated: false}),
    } as unknown as HybridContentParser;
    const parsed = await parseContent({
      eventType: 'USER_MESSAGE_RECEIVED',
      content: null,
      ids: {traceId: 't', spanId: 's', parentSpanId: null},
      parser,
      contentPartsPersisted: true,
      settings: settings(),
    });
    expect(parsed.parts[0]?.object_ref?.details).toEqual({
      access_token: '[REDACTED]',
      size: 10,
    });
  });

  it('still parses when content is denied but content_parts is persisted', async () => {
    const parser = new HybridContentParser({
      offloader: null,
      traceId: 't',
      spanId: 's',
    });
    const {parts} = await parseContent({
      eventType: 'USER_MESSAGE_RECEIVED',
      content: {role: 'user', parts: [{text: 'hello'}]},
      contentKind: 'content',
      ids: {traceId: 't', spanId: 's', parentSpanId: null},
      parser,
      contentPartsPersisted: true,
      settings: {...settings(), deniedColumns: new Set(['content'])},
    });
    expect(parts).toEqual([expect.objectContaining({text: 'hello'})]);
  });

  it('skips parsing when neither payload column is persisted', async () => {
    const parse = vi.fn();
    const parsed = await parseContent({
      eventType: 'USER_MESSAGE_RECEIVED',
      content: 'text',
      ids: {traceId: 't', spanId: 's', parentSpanId: null},
      parser: {parse} as unknown as HybridContentParser,
      contentPartsPersisted: false,
      settings: {...settings(), deniedColumns: new Set(['content'])},
    });
    expect(parse).not.toHaveBeenCalled();
    expect(parsed).toEqual({
      content: null,
      parts: [],
      isTruncated: false,
      parseFailed: false,
    });
  });
});

describe('callback support', () => {
  it('walks parentAgent when the agent has no model of its own', () => {
    const parent = {name: 'parent', model: 'gemini-2.5-flash'};
    const child = {name: 'child', parentAgent: parent} as unknown as BaseAgent;
    expect(resolveModelName(child)).toBe('gemini-2.5-flash');
  });

  it('snake-cases schema keywords but keeps value-bearing ones as written', () => {
    expect(
      snakeCaseSchema({
        type: 'OBJECT',
        maxItems: '2',
        JSONSchema: 'x',
        default: {myKey: 1},
        example: {otherKey: 2},
        enum: ['camelValue'],
        $defs: {myDef: {minLength: 1}},
        properties: {userId: {type: 'STRING', maxLength: '5'}},
      }),
    ).toEqual({
      type: 'OBJECT',
      max_items: '2',
      json_schema: 'x',
      default: {myKey: 1},
      example: {otherKey: 2},
      enum: ['camelValue'],
      $defs: {myDef: {minLength: 1}},
      properties: {userId: {type: 'STRING', max_length: '5'}},
    });
  });
});
