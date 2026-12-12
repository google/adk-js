/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createEvent,
  createEventActions,
  createSession,
  InputValidationError,
  StreamingMode,
} from '@google/adk';
import * as yaml from 'js-yaml';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  getRecordedSessionPath,
  getRecordingsPath,
  loadRecordedSession,
  loadTestCase,
  saveRecordedSession,
} from '../../src/conformance/generated_file_utils.js';

const SESSION_CAMEL_YAML = [
  'id: streaming-session',
  'appName: appSse',
  'userId: user-1',
  'state: {}',
  'events: []',
].join('\n');

const SESSION_SNAKE_YAML = [
  'id: non-streaming-session',
  'app_name: appNone',
  'user_id: user-1',
  'state:',
  '  custom_key: keptValue',
  'events:',
  '  - author: modelAgent',
  '    invocation_id: inv-1',
  '    actions:',
  '      state_delta:',
  '        snake_user_key: 42',
  '    content:',
  '      role: model',
  '      parts:',
  '        - function_call:',
  '            id: call-1',
  '            name: rollDie',
  '            args:',
  '              num_sides: 6',
].join('\n');

describe('generated_file_utils', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'adk-gen-file-utils-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(tempDir, {recursive: true, force: true});
  });

  describe('path helpers', () => {
    it('selects session and recordings filenames by streaming mode', () => {
      expect(getRecordedSessionPath(tempDir, StreamingMode.NONE)).toBe(
        path.join(tempDir, 'generated-session.yaml'),
      );
      expect(getRecordedSessionPath(tempDir, StreamingMode.SSE)).toBe(
        path.join(tempDir, 'generated-session-sse.yaml'),
      );
      expect(getRecordingsPath(tempDir, StreamingMode.NONE)).toBe(
        path.join(tempDir, 'generated-recordings.yaml'),
      );
      expect(getRecordingsPath(tempDir, StreamingMode.SSE)).toBe(
        path.join(tempDir, 'generated-recordings-sse.yaml'),
      );
    });

    it('rejects StreamingMode.BIDI in path helpers', () => {
      expect(() => getRecordedSessionPath(tempDir, StreamingMode.BIDI)).toThrow(
        InputValidationError,
      );
      expect(() => getRecordingsPath(tempDir, StreamingMode.BIDI)).toThrow(
        InputValidationError,
      );
    });
  });

  describe('loadTestCase', () => {
    it('parses spec.yaml with defaults and preserves user keys in state and tool args', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: checks the dice agent',
          'agent: diceAgent',
          'user_messages:',
          '  - text: roll a die',
          '  - text: roll again',
          '    state_delta:',
          '      rolls_count: 1',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - function_call:',
          '            name: rollDie',
          '            args:',
          '              dice_sides: 8',
          '        - function_response:',
          '            name: rollDie',
          '            response:',
          '              rolled_value: 5',
        ].join('\n'),
        'utf-8',
      );

      const spec = await loadTestCase(tempDir);

      expect(spec.description).toBe('checks the dice agent');
      expect(spec.agent).toBe('diceAgent');
      expect(spec.initialState).toEqual({});
      expect(spec.userMessages).toHaveLength(3);
      expect(spec.userMessages?.[0]).toEqual({
        text: 'roll a die',
        content: undefined,
        stateDelta: undefined,
      });
      expect(spec.userMessages?.[1]).toEqual({
        text: 'roll again',
        content: undefined,
        stateDelta: {rolls_count: 1},
      });
      expect(spec.userMessages?.[2]?.content?.parts).toEqual([
        {functionCall: {name: 'rollDie', args: {dice_sides: 8}}},
        {functionResponse: {name: 'rollDie', response: {rolled_value: 5}}},
      ]);
    });

    it('parses camelCase spec.yaml and preserves initialState keys', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: camel spec',
          'agent: camelAgent',
          'initialState:',
          '  user_locale: en-US',
          'userMessages:',
          '  - text: ""',
        ].join('\n'),
        'utf-8',
      );

      const spec = await loadTestCase(tempDir);

      expect(spec.initialState).toEqual({user_locale: 'en-US'});
      expect(spec.userMessages?.[0]?.text).toBe('');
    });

    it('rejects unknown top-level keys in spec.yaml', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: d',
          'agent: a',
          'user_mesages:',
          '  - text: typo in key above',
        ].join('\n'),
        'utf-8',
      );

      await expect(loadTestCase(tempDir)).rejects.toThrow();
    });

    it('rejects __proto__ at top level without polluting Object.prototype', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: d',
          'agent: a',
          '__proto__:',
          '  pollutedProp: true',
        ].join('\n'),
        'utf-8',
      );

      await expect(loadTestCase(tempDir)).rejects.toThrow();
      expect(Object.hasOwn(Object.prototype, 'pollutedProp')).toBe(false);
    });

    it('rejects spec.yaml missing required agent or description fields', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        'description: no agent named\n',
        'utf-8',
      );
      await expect(loadTestCase(tempDir)).rejects.toThrow();

      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        'agent: onlyAgent\n',
        'utf-8',
      );
      await expect(loadTestCase(tempDir)).rejects.toThrow();
    });

    it('rejects null unknown keys and null elements in user_messages or parts while accepting nullable optional UserMessage fields', async () => {
      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        'description: d\nagent: a\nextra_null: null\n',
        'utf-8',
      );
      await expect(loadTestCase(tempDir)).rejects.toThrow();

      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        'description: d\nagent: a\nuser_messages:\n  - null\n',
        'utf-8',
      );
      await expect(loadTestCase(tempDir)).rejects.toThrow();

      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: d',
          'agent: a',
          'user_messages:',
          '  - content:',
          '      role: user',
          '      parts:',
          '        - null',
        ].join('\n'),
        'utf-8',
      );
      await expect(loadTestCase(tempDir)).rejects.toThrow();

      await fs.writeFile(
        path.join(tempDir, 'spec.yaml'),
        [
          'description: d',
          'agent: a',
          'user_messages:',
          '  - text: null',
          '    content: null',
          '    state_delta: null',
        ].join('\n'),
        'utf-8',
      );
      const spec = await loadTestCase(tempDir);
      expect(spec.userMessages).toEqual([{}]);
    });
  });

  describe('loadRecordedSession', () => {
    it('loads the file matching the requested streaming mode', async () => {
      await fs.writeFile(
        path.join(tempDir, 'generated-session.yaml'),
        SESSION_SNAKE_YAML,
        'utf-8',
      );
      await fs.writeFile(
        path.join(tempDir, 'generated-session-sse.yaml'),
        SESSION_CAMEL_YAML,
        'utf-8',
      );

      const noneSession = await loadRecordedSession(
        tempDir,
        StreamingMode.NONE,
      );
      const sseSession = await loadRecordedSession(tempDir, StreamingMode.SSE);

      expect(noneSession?.id).toBe('non-streaming-session');
      expect(noneSession?.appName).toBe('appNone');
      expect(noneSession?.state).toEqual({custom_key: 'keptValue'});
      expect(noneSession?.events[0]?.actions.stateDelta).toEqual({
        snake_user_key: 42,
      });
      expect(noneSession?.events[0]?.content?.parts?.[0]?.functionCall).toEqual(
        {
          id: 'call-1',
          name: 'rollDie',
          args: {num_sides: 6},
        },
      );

      expect(sseSession?.id).toBe('streaming-session');
      expect(sseSession?.appName).toBe('appSse');
    });

    it('returns undefined quietly when the recorded session file is absent', async () => {
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);

      await expect(
        loadRecordedSession(tempDir, StreamingMode.NONE),
      ).resolves.toBeUndefined();
      await expect(
        loadRecordedSession(tempDir, StreamingMode.SSE),
      ).resolves.toBeUndefined();
      expect(stderrSpy).not.toHaveBeenCalled();
    });

    it('returns undefined quietly when the recorded session file is empty', async () => {
      const stderrSpy = vi
        .spyOn(process.stderr, 'write')
        .mockImplementation(() => true);
      await fs.writeFile(
        path.join(tempDir, 'generated-session.yaml'),
        '   \n',
        'utf-8',
      );

      await expect(
        loadRecordedSession(tempDir, StreamingMode.NONE),
      ).resolves.toBeUndefined();
      expect(stderrSpy).not.toHaveBeenCalled();
    });

    it('logs a warning to stderr and returns undefined for malformed or incomplete session YAML', async () => {
      const stderrMessages: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrMessages.push(String(chunk));
        return true;
      });
      await fs.writeFile(
        path.join(tempDir, 'generated-session.yaml'),
        'id: only-an-id\nappName: app\n',
        'utf-8',
      );

      await expect(
        loadRecordedSession(tempDir, StreamingMode.NONE),
      ).resolves.toBeUndefined();
      expect(stderrMessages.join('')).toContain('Failed to parse session data');
    });

    it('rethrows non-ENOENT I/O errors when reading the session file', async () => {
      await fs.mkdir(path.join(tempDir, 'generated-session.yaml'));

      await expect(
        loadRecordedSession(tempDir, StreamingMode.NONE),
      ).rejects.toThrow(/EISDIR/);
    });

    it('rejects StreamingMode.BIDI', async () => {
      await expect(
        loadRecordedSession(tempDir, StreamingMode.BIDI),
      ).rejects.toThrow(/Unsupported streaming mode/);
    });

    it('warns and returns undefined on null events, null parts, or __proto__ in session YAML', async () => {
      const stderrMessages: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrMessages.push(String(chunk));
        return true;
      });

      const invalidPayloads = [
        'id: s1\napp_name: app\nuser_id: u1\nevents:\n  - null\n',
        'id: s1\napp_name: app\nuser_id: u1\nevents:\n  - author: a\n    content:\n      role: model\n      parts:\n        - null\n',
        'id: s1\napp_name: app\nuser_id: u1\n__proto__:\n  pollutedProp: true\n',
      ];
      for (const payload of invalidPayloads) {
        stderrMessages.length = 0;
        await fs.writeFile(
          path.join(tempDir, 'generated-session.yaml'),
          payload,
          'utf-8',
        );
        await expect(
          loadRecordedSession(tempDir, StreamingMode.NONE),
        ).resolves.toBeUndefined();
        expect(stderrMessages.join('')).toContain(
          'Failed to parse session data',
        );
      }
      expect(Object.hasOwn(Object.prototype, 'pollutedProp')).toBe(false);
    });

    it('warns and returns undefined when actions.rewind_before_invocation_id is not a string', async () => {
      const stderrMessages: string[] = [];
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
        stderrMessages.push(String(chunk));
        return true;
      });
      await fs.writeFile(
        path.join(tempDir, 'generated-session.yaml'),
        [
          'id: sess-invalid-rewind',
          'app_name: rewindApp',
          'user_id: user-1',
          'events:',
          '  - author: user',
          '    actions:',
          '      rewind_before_invocation_id: 123',
        ].join('\n'),
        'utf-8',
      );

      await expect(
        loadRecordedSession(tempDir, StreamingMode.NONE),
      ).resolves.toBeUndefined();
      expect(stderrMessages.join('')).toContain('Failed to parse session data');
    });
  });

  describe('saveRecordedSession', () => {
    it('strips _adk_recordings_config without mutating session and preserves UTF-8 and SSE filename', async () => {
      const originalEvent = createEvent({
        id: 'evt-1',
        author: 'agent',
        invocationId: 'inv-1',
        content: {
          role: 'model',
          parts: [{text: 'Café 🚀'}],
        },
        actions: createEventActions({
          stateDelta: {
            _adk_recordings_config: {dir: tempDir, user_message_index: 0},
            kept_user_key: 'stillHere',
          },
        }),
      });
      const originalSession = createSession({
        id: 'sess-1',
        appName: 'myApp',
        userId: 'user-1',
        state: {
          _adk_recordings_config: {dir: tempDir, user_message_index: 0},
          user_lang: 'fr-FR',
        },
        events: [originalEvent],
        lastUpdateTime: 1234,
      });

      const savedPath = await saveRecordedSession(
        tempDir,
        originalSession,
        StreamingMode.SSE,
      );

      expect(savedPath).toBe(path.join(tempDir, 'generated-session-sse.yaml'));
      expect(originalSession.state).toHaveProperty('_adk_recordings_config');
      expect(originalEvent.actions.stateDelta).toHaveProperty(
        '_adk_recordings_config',
      );

      const rawYaml = await fs.readFile(savedPath, 'utf-8');
      expect(rawYaml).toContain('Café 🚀');
      expect(rawYaml).not.toContain('_adk_recordings_config');

      const parsedRaw = yaml.load(rawYaml);
      expect(parsedRaw).toMatchObject({
        app_name: 'myApp',
        user_id: 'user-1',
      });

      const reloaded = await loadRecordedSession(tempDir, StreamingMode.SSE);
      expect(reloaded?.state).toEqual({user_lang: 'fr-FR'});
      expect(reloaded?.events[0]?.actions.stateDelta).toEqual({
        kept_user_key: 'stillHere',
      });
      expect(reloaded?.events[0]?.content?.parts?.[0]?.text).toBe('Café 🚀');
    });

    it('round-trips SDK nested metadata fields without mutating caller session', async () => {
      const originalSession = createSession({
        id: 'sess-nested',
        appName: 'nestedApp',
        userId: 'user-2',
        state: {nested_state: {raw_key: 1}},
        events: [
          createEvent({
            author: 'nestedAgent',
            invocationId: 'inv-nested',
            nodeInfo: {path: 'root.child', outputFor: ['root']},
            usageMetadata: {promptTokenCount: 10, candidatesTokenCount: 5},
            content: {
              role: 'model',
              parts: [
                {
                  inlineData: {mimeType: 'text/plain', data: 'aGk='},
                  thoughtSignature: 'sig-1',
                },
              ],
            },
          }),
        ],
      });

      const snapshot = JSON.stringify(originalSession);
      await saveRecordedSession(tempDir, originalSession, StreamingMode.NONE);
      expect(JSON.stringify(originalSession)).toBe(snapshot);

      const reloaded = await loadRecordedSession(tempDir, StreamingMode.NONE);
      expect(reloaded?.events[0]?.nodeInfo).toEqual({
        path: 'root.child',
        outputFor: ['root'],
      });
      expect(reloaded?.events[0]?.usageMetadata).toEqual({
        promptTokenCount: 10,
        candidatesTokenCount: 5,
      });
      expect(reloaded?.events[0]?.content?.parts?.[0]).toEqual({
        inlineData: {mimeType: 'text/plain', data: 'aGk='},
        thoughtSignature: 'sig-1',
      });
    });

    it('omits empty default session and event fields while preserving explicit null user state values', async () => {
      const session = createSession({
        id: 'sess-compact',
        appName: 'compactApp',
        userId: 'user-compact',
        state: {
          _adk_recordings_config: {dir: tempDir, user_message_index: 0},
          keptNull: null,
        },
        events: [
          createEvent({
            author: 'compactAgent',
            content: {role: 'model', parts: [{text: 'compact'}]},
          }),
        ],
      });

      const savedPath = await saveRecordedSession(
        tempDir,
        session,
        StreamingMode.NONE,
      );
      const rawYaml = await fs.readFile(savedPath, 'utf-8');
      const parsed = yaml.load(rawYaml);

      expect(parsed).toMatchObject({
        id: 'sess-compact',
        app_name: 'compactApp',
        user_id: 'user-compact',
        state: {keptNull: null},
        events: [
          {
            author: 'compactAgent',
            content: {role: 'model', parts: [{text: 'compact'}]},
          },
        ],
      });
      expect(parsed).not.toHaveProperty('last_update_time');
      expect(parsed).not.toHaveProperty('events.0.invocation_id');
      expect(parsed).not.toHaveProperty('events.0.long_running_tool_ids');
      expect(parsed).not.toHaveProperty('events.0.node_info');
      expect(parsed).not.toHaveProperty('events.0.actions');

      const emptySession = createSession({
        id: 'sess-empty',
        appName: 'compactApp',
        userId: 'user-compact',
        state: {_adk_recordings_config: {dir: tempDir, user_message_index: 0}},
      });
      const emptyPath = await saveRecordedSession(
        tempDir,
        emptySession,
        StreamingMode.SSE,
      );
      const parsedEmpty = yaml.load(await fs.readFile(emptyPath, 'utf-8'));
      expect(parsedEmpty).toEqual({
        id: 'sess-empty',
        app_name: 'compactApp',
        user_id: 'user-compact',
      });

      const reloaded = await loadRecordedSession(tempDir, StreamingMode.SSE);
      expect(reloaded?.state).toEqual({});
      expect(reloaded?.events).toEqual([]);
    });

    it('round-trips actions.rewindBeforeInvocationId as rewind_before_invocation_id', async () => {
      const originalSession = createSession({
        id: 'sess-rewind',
        appName: 'rewindApp',
        userId: 'user-1',
        events: [
          createEvent({
            id: 'evt-rewind',
            author: 'user',
            invocationId: 'inv-2',
            actions: createEventActions({
              rewindBeforeInvocationId: 'inv-1',
            }),
          }),
        ],
      });

      const savedPath = await saveRecordedSession(
        tempDir,
        originalSession,
        StreamingMode.NONE,
      );
      const rawYaml = await fs.readFile(savedPath, 'utf-8');
      expect(rawYaml).toContain('rewind_before_invocation_id: inv-1');

      const reloaded = await loadRecordedSession(tempDir, StreamingMode.NONE);
      expect(reloaded?.events[0]?.actions.rewindBeforeInvocationId).toBe(
        'inv-1',
      );
    });
  });
});
