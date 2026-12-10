/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  InputValidationError,
  type Session,
  createEvent,
  createSession,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';

import {
  AdkApiClient,
  mergeAuthHeaders,
} from '../../src/server/adk_api_client.js';

/** Makes the mocked `fetch` resolve to an SSE response that yields no events. */
function mockEmptyStream(fetchMock: ReturnType<typeof vi.fn>): void {
  fetchMock.mockResolvedValue({
    ok: true,
    body: {
      getReader: () => ({read: async () => ({done: true, value: undefined})}),
    },
  });
}

describe('AdkApiClient', () => {
  const mockBackendUrl = 'http://localhost:3000';
  let client: AdkApiClient;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    client = new AdkApiClient({backendUrl: mockBackendUrl});
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('listApps', () => {
    it('should list apps successfully', async () => {
      const mockApps = ['app1', 'app2'];
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockApps,
      });

      const result = await client.listApps();

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/list-apps`,
        undefined,
      );
      expect(result).toEqual(mockApps);
    });

    it('should throw error on failure', async () => {
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        status: 500,
        json: async () => ({error: 'Internal Server Error'}),
      });

      await expect(client.listApps()).rejects.toThrow('Internal Server Error');
    });
  });

  describe('getSession', () => {
    it('should get session successfully', async () => {
      const mockSession = createSession({
        id: 'session1',
        appName: 'app1',
        userId: 'user1',
        state: {},
      });
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockSession,
      });

      const result = await client.getSession({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
      expect(result).toEqual(mockSession);
    });
  });

  describe('createSession', () => {
    it('should create session successfully without sessionId', async () => {
      const mockSession = createSession({
        id: 'session1',
        appName: 'app1',
        userId: 'user1',
        state: {key: 'value'},
      });
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockSession,
      });

      const result = await client.createSession({
        appName: 'app1',
        userId: 'user1',
        state: {key: 'value'},
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({state: {key: 'value'}}),
        },
      );
      expect(result).toEqual(mockSession);
    });

    it('should create session successfully with sessionId in the POST body', async () => {
      const mockSession = createSession({
        id: 'session1',
        appName: 'app1',
        userId: 'user1',
        state: {},
      });
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => mockSession,
      });

      const result = await client.createSession({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
      });

      expect(fetchMock).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({sessionId: 'session1', state: undefined}),
        },
      );
      expect(result).toEqual(mockSession);
    });

    it('should forward initial events in the request body when provided', async () => {
      const initialEvent = createEvent({
        author: 'user',
        invocationId: 'inv-1',
        content: {role: 'user', parts: [{text: 'hello'}]},
      });
      const mockSession = createSession({
        id: 'session1',
        appName: 'app1',
        userId: 'user1',
        state: {key: 'value'},
        events: [initialEvent],
      });
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockSession,
      });

      const result = await client.createSession({
        appName: 'app1',
        userId: 'user1',
        state: {key: 'value'},
        events: [initialEvent],
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            state: {key: 'value'},
            events: [initialEvent],
          }),
        },
      );
      expect(result).toEqual(mockSession);
    });

    it('should forward sessionId, state, and initial events in the request body when provided', async () => {
      const initialEvent = createEvent({
        author: 'user',
        invocationId: 'inv-1',
        content: {role: 'user', parts: [{text: 'hello'}]},
      });
      const mockSession = createSession({
        id: 'session1',
        appName: 'app1',
        userId: 'user1',
        state: {key: 'value'},
        events: [initialEvent],
      });
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => mockSession,
      });

      const result = await client.createSession({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        state: {key: 'value'},
        events: [initialEvent],
      });

      expect(fetchMock).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({
            sessionId: 'session1',
            state: {key: 'value'},
            events: [initialEvent],
          }),
        },
      );
      expect(result).toEqual(mockSession);
    });
  });

  describe('deleteSession', () => {
    it('should delete session successfully', async () => {
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => {},
      });

      await client.deleteSession({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1`,
        {
          method: 'DELETE',
          headers: {'Content-Type': 'application/json'},
        },
      );
    });

    it('should handle HTTP 204 No Content responses without parsing JSON', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        status: 204,
        json: async () => {
          throw new SyntaxError('Unexpected end of JSON input');
        },
      });

      await expect(
        client.deleteSession({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
        }),
      ).resolves.toBeUndefined();
    });
  });

  describe('listSessions', () => {
    it('should list sessions successfully (array response)', async () => {
      const mockSessions = [
        createSession({id: 's1', appName: 'a1', userId: 'u1', state: {}}),
      ];
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockSessions,
      });

      const result = await client.listSessions({
        appName: 'app1',
        userId: 'user1',
      });

      expect(result).toEqual(mockSessions);
    });

    it('should list sessions successfully (object response)', async () => {
      const mockSessions: Session[] = [
        createSession({id: 's1', appName: 'a1', userId: 'u1', state: {}}),
      ];
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => ({sessions: mockSessions}),
      });

      const result = await client.listSessions({
        appName: 'app1',
        userId: 'user1',
      });

      expect(result).toEqual(mockSessions);
    });
  });

  describe('listAllSessions', () => {
    it('should list all sessions across apps', async () => {
      const mockApps = ['app1', 'app2'];
      const mockSessionsApp1 = [
        {id: 's1', appName: 'app1', userId: 'user1', state: {}},
      ];
      const mockSessionsApp2 = [
        {id: 's2', appName: 'app2', userId: 'user1', state: {}},
      ];

      // Mock listApps call
      (global.fetch as unknown as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => mockApps,
        })
        // Mock listSessions call for app1
        .mockResolvedValueOnce({
          ok: true,
          json: async () => mockSessionsApp1,
        })
        // Mock listSessions call for app2
        .mockResolvedValueOnce({
          ok: true,
          json: async () => mockSessionsApp2,
        });

      const result = await client.listAllSessions({userId: 'user1'});

      expect(result).toHaveLength(2);
      expect(result).toEqual([...mockSessionsApp1, ...mockSessionsApp2]);
    });
  });

  describe('run', () => {
    it('should handle SSE stream successfully', async () => {
      const mockEvent1 = {type: 'event1'};
      const mockEvent2 = {type: 'event2'};
      const streamBody = `data: ${JSON.stringify(mockEvent1)}\n\ndata: ${JSON.stringify(mockEvent2)}\n\n`;

      const mockReader = {
        read: vi
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(streamBody),
          })
          .mockResolvedValueOnce({done: true, value: undefined}),
      };

      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        body: {
          getReader: () => mockReader,
        },
      });

      const events = [];
      for await (const event of client.runAsync({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        newMessage: {role: 'user', parts: [{text: 'hello'}]},
        streaming: true,
        stateDelta: {},
      })) {
        events.push(event);
      }

      expect(events).toEqual([mockEvent1, mockEvent2]);
    });

    it('should handle string message in run', async () => {
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => ({done: true, value: undefined}),
          }),
        },
      });

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: 'hello string',
          streaming: true,
          stateDelta: {},
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/run_sse'),
        expect.objectContaining({
          body: expect.stringContaining('"parts":[{"text":"hello string"}]'),
        }),
      );
    });

    it('should throw error on stream error', async () => {
      const errorMsg = 'Stream Error';
      const streamBody = `data: {"error": "${errorMsg}"}\n\n`;
      const mockReader = {
        read: vi
          .fn()
          .mockResolvedValueOnce({
            done: false,
            value: new TextEncoder().encode(streamBody),
          })
          .mockResolvedValueOnce({done: true, value: undefined}),
      };

      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        body: {
          getReader: () => mockReader,
        },
      });

      await expect(async () => {
        for await (const _ of client.runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
          streaming: true,
          stateDelta: {},
        })) {
          // do nothing
        }
      }).rejects.toThrow(errorMsg);
    });

    it('should omit streaming and stateDelta from the request body when they are omitted', async () => {
      mockEmptyStream(fetchMock);

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
        }),
      });
    });

    it('should include only the optional fields that are provided', async () => {
      mockEmptyStream(fetchMock);

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
          stateDelta: {counter: 1},
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          stateDelta: {counter: 1},
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
        }),
      });
    });

    it('should send explicit false for streaming when provided', async () => {
      mockEmptyStream(fetchMock);

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
          streaming: false,
          stateDelta: {},
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          streaming: false,
          stateDelta: {},
          newMessage: {role: 'user', parts: [{text: 'hello'}]},
        }),
      });
    });

    it('should forward invocationId and omit newMessage when resuming without a message', async () => {
      mockEmptyStream(fetchMock);

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          invocationId: 'inv-resume-1',
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          invocationId: 'inv-resume-1',
        }),
      });
    });

    it('should forward invocationId alongside converted string newMessage', async () => {
      mockEmptyStream(fetchMock);

      await client
        .runAsync({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          invocationId: 'inv-resume-2',
          newMessage: 'resume prompt',
        })
        .next();

      expect(global.fetch).toHaveBeenCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          invocationId: 'inv-resume-2',
          newMessage: {role: 'user', parts: [{text: 'resume prompt'}]},
        }),
      });
    });
  });

  describe('listArtifacts', () => {
    it('should list artifacts successfully', async () => {
      const mockArtifacts = [{filename: 'file1.txt'}];
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockArtifacts,
      });

      const result = await client.listArtifacts({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1/artifacts`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
      expect(result).toEqual(mockArtifacts);
    });
  });

  describe('loadArtifact', () => {
    it('should load artifact successfully', async () => {
      const mockContent = 'artifact content';
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockContent,
      });

      const result = await client.loadArtifact({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        artifactName: 'file1.txt',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1/artifacts/file1.txt`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
      expect(result).toEqual(mockContent);
    });

    it('should load artifact version successfully', async () => {
      const mockContent = 'artifact content v1';
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockContent,
      });

      const result = await client.loadArtifact({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        artifactName: 'file1.txt',
        version: 1,
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1/artifacts/file1.txt/versions/1`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
      expect(result).toEqual(mockContent);
    });
  });

  describe('listArtifactVersions', () => {
    it('should list artifact versions successfully', async () => {
      const mockVersions = [1, 2, 3];
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => mockVersions,
      });

      const result = await client.listArtifactVersions({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        artifactName: 'file1.txt',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1/artifacts/file1.txt/versions`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
      expect(result).toEqual(mockVersions);
    });
  });

  describe('deleteArtifact', () => {
    it('should delete artifact successfully', async () => {
      (global.fetch as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: true,
        json: async () => {},
      });

      await client.deleteArtifact({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        artifactName: 'file1.txt',
      });

      expect(global.fetch).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/user1/sessions/session1/artifacts/file1.txt`,
        {
          method: 'DELETE',
          headers: {'Content-Type': 'application/json'},
        },
      );
    });
  });

  describe('backendUrl validation', () => {
    it.each([
      '',
      '   ',
      'localhost:3000',
      'ftp://example.com',
      'javascript:alert(1)',
      'not a url',
      'https://example.com/api?foo=1',
      'https://example.com/api#frag',
      'https://example.com/api?',
      'https://example.com/api#',
      'https://example.com/api\r\n',
      'https://example.com\t/api',
      'https://example.com/\x00api',
      'https://example.com\\api',
      'https://example.com/a\\b',
    ])('rejects invalid backendUrl %j', (backendUrl) => {
      expect(() => new AdkApiClient({backendUrl})).toThrow(
        InputValidationError,
      );
    });

    it.each([
      {
        label: 'https URL with username and password',
        buildUrl: (pass: string) => `https://admin:${pass}` + '@example.com',
      },
      {
        label: 'https URL with username only',
        buildUrl: () => 'https://admin' + '@example.com',
      },
      {
        label: 'https URL with password only',
        buildUrl: (pass: string) => `https://:${pass}` + '@example.com',
      },
      {
        label: 'disallowed protocol with userinfo',
        buildUrl: (pass: string) => `ftp://admin:${pass}` + '@example.com',
      },
      {
        label: 'malformed host with userinfo',
        buildUrl: (pass: string) => `http://admin:${pass}` + '@invalid host',
      },
      {
        label: 'query string with userinfo',
        buildUrl: (pass: string) =>
          `https://admin:${pass}` + '@example.com/api?token=1',
      },
      {
        label: 'fragment with userinfo',
        buildUrl: (pass: string) =>
          `https://admin:${pass}` + '@example.com/api#frag',
      },
    ])(
      'never echoes embedded credentials when rejecting $label',
      ({buildUrl}) => {
        const secret = 's3cr3t-pass';
        let caught: unknown;
        try {
          new AdkApiClient({backendUrl: buildUrl(secret)});
        } catch (err: unknown) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(InputValidationError);
        const message = caught instanceof Error ? caught.message : '';
        expect(message).not.toContain(secret);
        expect(message).not.toContain('admin');
      },
    );

    it('strips trailing slashes from valid backendUrl values', async () => {
      const clientWithSlashes = new AdkApiClient({
        backendUrl: `https://example.com/api${'/'.repeat(5000)}`,
      });
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ['app1'],
      });

      await clientWithSlashes.listApps();

      expect(fetchMock).toHaveBeenCalledWith(
        'https://example.com/api/list-apps',
        undefined,
      );
    });
  });

  describe('URL segment validation and percent-encoding', () => {
    const invalidSegments = [
      '../evil',
      '..',
      '.',
      'a\\b',
      'a/b',
      '',
      '   ',
      ' .. ',
      ' . ',
      ' C:evil ',
    ];
    const invalidArtifactNames = [
      '../evil',
      '..',
      '.',
      'a\\b',
      '',
      '   ',
      ' .. ',
      ' . ',
      ' C:evil ',
      'a/../b',
      'a/./b',
      '/a/b',
      'a/b/',
      'a//b',
      'a/ .. /b',
      'a/C:evil',
      'user:..',
      'user:.',
      'user:',
      'user:   ',
      'user: .. ',
      'user: doc.txt',
      ' user:..',
      ' user:doc.txt',
      'user:user:..',
      'user:user:doc.txt',
      'user:/a',
      'user:\\a',
      'user:C:evil',
      'user:a\x00b',
    ];

    it.each(invalidSegments)(
      'rejects invalid segment %j before calling fetch across session and artifact methods',
      async (bad) => {
        await expect(
          client.getSession({appName: bad, userId: 'u1', sessionId: 's1'}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.getSession({appName: 'app1', userId: bad, sessionId: 's1'}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.getSession({appName: 'app1', userId: 'u1', sessionId: bad}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.createSession({appName: bad, userId: 'u1'}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.createSession({appName: 'app1', userId: 'u1', sessionId: bad}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.deleteSession({appName: 'app1', userId: 'u1', sessionId: bad}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.listSessions({appName: bad, userId: 'u1'}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.listAllSessions({userId: bad}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.listArtifacts({appName: 'app1', userId: bad, sessionId: 's1'}),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client
            .runAsync({
              appName: bad,
              userId: 'u1',
              sessionId: 's1',
              newMessage: 'hello',
            })
            .next(),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client
            .runAsync({
              appName: 'app1',
              userId: bad,
              sessionId: 's1',
              newMessage: 'hello',
            })
            .next(),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client
            .runAsync({
              appName: 'app1',
              userId: 'u1',
              sessionId: bad,
              newMessage: 'hello',
            })
            .next(),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it.each(invalidArtifactNames)(
      'rejects invalid artifactName %j before calling fetch',
      async (artifactName) => {
        await expect(
          client.loadArtifact({
            appName: 'app1',
            userId: 'u1',
            sessionId: 's1',
            artifactName,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.listArtifactVersions({
            appName: 'app1',
            userId: 'u1',
            sessionId: 's1',
            artifactName,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);
        await expect(
          client.deleteArtifact({
            appName: 'app1',
            userId: 'u1',
            sessionId: 's1',
            artifactName,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(fetchMock).not.toHaveBeenCalled();
      },
    );

    it('percent-encodes ? and # in path segments so query and hash stay empty', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () =>
          createSession({
            id: 'id#frag',
            appName: 'app?admin=1',
            userId: 'user#1',
            state: {},
          }),
      });

      await client.getSession({
        appName: 'app?admin=1',
        userId: 'user#1',
        sessionId: 'id?admin=1#frag',
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
      expect(calledUrl).toBe(
        `${mockBackendUrl}/apps/app%3Fadmin%3D1/users/user%231/sessions/id%3Fadmin%3D1%23frag`,
      );
      const parsed = new URL(calledUrl);
      expect(parsed.search).toBe('');
      expect(parsed.hash).toBe('');
    });

    it('allows and percent-encodes user:-prefixed artifactName', async () => {
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({text: 'ok'}),
      });

      await client.loadArtifact({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
        artifactName: 'user:file.txt',
        version: 0,
      });

      expect(fetchMock).toHaveBeenCalledWith(
        `${mockBackendUrl}/apps/app1/users/u1/sessions/s1/artifacts/user%3Afile.txt/versions/0`,
        {
          method: 'GET',
          headers: {'Content-Type': 'application/json'},
        },
      );
    });

    it.each([
      {artifactName: 'reports/q1.txt', encoded: 'reports%2Fq1.txt'},
      {artifactName: 'user:dir/file.txt', encoded: 'user%3Adir%2Ffile.txt'},
    ])(
      'allows and percent-encodes nested artifactName $artifactName across artifact methods',
      async ({artifactName, encoded}) => {
        fetchMock.mockResolvedValue({
          ok: true,
          json: async () => ({text: 'ok'}),
        });

        await client.loadArtifact({
          appName: 'app1',
          userId: 'u1',
          sessionId: 's1',
          artifactName,
        });
        await client.listArtifactVersions({
          appName: 'app1',
          userId: 'u1',
          sessionId: 's1',
          artifactName,
        });
        await client.deleteArtifact({
          appName: 'app1',
          userId: 'u1',
          sessionId: 's1',
          artifactName,
        });

        expect(fetchMock).toHaveBeenNthCalledWith(
          1,
          `${mockBackendUrl}/apps/app1/users/u1/sessions/s1/artifacts/${encoded}`,
          {method: 'GET', headers: {'Content-Type': 'application/json'}},
        );
        expect(fetchMock).toHaveBeenNthCalledWith(
          2,
          `${mockBackendUrl}/apps/app1/users/u1/sessions/s1/artifacts/${encoded}/versions`,
          {method: 'GET', headers: {'Content-Type': 'application/json'}},
        );
        expect(fetchMock).toHaveBeenNthCalledWith(
          3,
          `${mockBackendUrl}/apps/app1/users/u1/sessions/s1/artifacts/${encoded}`,
          {method: 'DELETE', headers: {'Content-Type': 'application/json'}},
        );
      },
    );

    it.each([
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
    ])(
      'rejects invalid artifact version %s before calling fetch',
      async (version) => {
        await expect(
          client.loadArtifact({
            appName: 'app1',
            userId: 'u1',
            sessionId: 's1',
            artifactName: 'file.txt',
            version,
          }),
        ).rejects.toBeInstanceOf(InputValidationError);

        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });

  describe('authToken and mergeAuthHeaders', () => {
    it.each(['', '   ', 'has space', 'bad\ntoken', 'café-token'])(
      'rejects invalid authToken %j without echoing it',
      (badToken) => {
        expect(
          () =>
            new AdkApiClient({backendUrl: mockBackendUrl, authToken: badToken}),
        ).toThrow(InputValidationError);
        try {
          new AdkApiClient({backendUrl: mockBackendUrl, authToken: badToken});
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : '';
          if (badToken.trim().length > 0) {
            expect(message).not.toContain(badToken.trim());
          }
        }
      },
    );

    it('rejects non-string authToken values', () => {
      expect(() =>
        Reflect.construct(AdkApiClient, [
          {backendUrl: mockBackendUrl, authToken: 123},
        ]),
      ).toThrow(InputValidationError);
    });

    it('attaches trimmed bearer token across HTTP methods and SSE runAsync', async () => {
      const authedClient = new AdkApiClient({
        backendUrl: mockBackendUrl,
        authToken: '  client-secret-token  ',
      });
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => [],
      });

      await authedClient.listApps();
      expect(fetchMock).toHaveBeenLastCalledWith(
        `${mockBackendUrl}/list-apps`,
        {
          headers: {Authorization: 'Bearer client-secret-token'},
        },
      );

      fetchMock.mockResolvedValue({
        ok: true,
        json: async () =>
          createSession({
            id: 's1',
            appName: 'app1',
            userId: 'u1',
            state: {},
          }),
      });
      await authedClient.getSession({
        appName: 'app1',
        userId: 'u1',
        sessionId: 's1',
      });
      expect(fetchMock).toHaveBeenLastCalledWith(
        `${mockBackendUrl}/apps/app1/users/u1/sessions/s1`,
        {
          method: 'GET',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer client-secret-token',
          },
        },
      );

      mockEmptyStream(fetchMock);
      await authedClient
        .runAsync({
          appName: 'app1',
          userId: 'u1',
          sessionId: 's1',
          newMessage: 'hello',
        })
        .next();
      expect(fetchMock).toHaveBeenLastCalledWith(`${mockBackendUrl}/run_sse`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer client-secret-token',
        },
        body: expect.any(String),
      });
    });

    it('merges Headers instances, tuple arrays, and plain records without mutating inputs', () => {
      expect(mergeAuthHeaders(undefined, 'tok-1')).toEqual({
        Authorization: 'Bearer tok-1',
      });

      const plainInput = {
        'Content-Type': 'application/json',
        authorization: 'Bearer stale',
        AUTHORIZATION: 'Bearer older',
        'X-Custom': 'val',
      };
      const plainSnapshot = {...plainInput};
      expect(mergeAuthHeaders(plainInput, 'tok-2')).toEqual({
        'Content-Type': 'application/json',
        'X-Custom': 'val',
        Authorization: 'Bearer tok-2',
      });
      expect(plainInput).toEqual(plainSnapshot);

      const headersInput = new Headers([
        ['Content-Type', 'application/json'],
        ['Authorization', 'Bearer stale'],
        ['X-Trace', 'a'],
        ['x-trace', 'b'],
      ]);
      expect(mergeAuthHeaders(headersInput, 'tok-3')).toEqual({
        'content-type': 'application/json',
        'x-trace': 'a, b',
        Authorization: 'Bearer tok-3',
      });
      expect(headersInput.get('authorization')).toBe('Bearer stale');

      const tupleInput: Array<[string, string]> = [
        ['Authorization', 'Bearer stale'],
        ['X-Tag', 'one'],
        ['x-tag', 'two'],
      ];
      expect(mergeAuthHeaders(tupleInput, 'tok-4')).toEqual({
        'X-Tag': 'one, two',
        Authorization: 'Bearer tok-4',
      });
      expect(tupleInput).toEqual([
        ['Authorization', 'Bearer stale'],
        ['X-Tag', 'one'],
        ['x-tag', 'two'],
      ]);
    });
  });
});
