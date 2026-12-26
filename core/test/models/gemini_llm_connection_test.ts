/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Blob,
  Content,
  GroundingMetadata,
  LiveServerGoAway,
  LiveServerMessage,
  LiveServerSessionResumptionUpdate,
  Session,
} from '@google/genai';
import {afterEach, beforeEach, describe, expect, it, Mocked, vi} from 'vitest';
import {GeminiLlmConnection} from '../../src/models/gemini_llm_connection.js';
import {AsyncQueue} from '../../src/utils/async_queue.js';
import {logger, LogLevel, setLogLevel} from '../../src/utils/logger.js';
import {liveServerMessage} from '../utils/live_server_message_test_utils.js';

describe('GeminiLlmConnection', () => {
  let mockSession: Mocked<Session>;
  let messageQueue: AsyncQueue<LiveServerMessage>;

  beforeEach(() => {
    mockSession = {
      sendClientContent: vi.fn(),
      sendToolResponse: vi.fn(),
      sendRealtimeInput: vi.fn(),
      close: vi.fn(),
    } as unknown as Mocked<Session>;
    messageQueue = new AsyncQueue<LiveServerMessage>();
  });

  describe('sendHistory', () => {
    it('should send history with turnComplete based on role for non-Gemini 3.x', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const history: Content[] = [
        {role: 'user', parts: [{text: 'hello'}]},
        {role: 'model', parts: [{text: 'hi'}]},
      ];

      await connection.sendHistory(history);

      expect(mockSession.sendClientContent).toHaveBeenCalledWith({
        turns: history,
        turnComplete: false, // last is model
      });
    });

    it('should send history with turnComplete=true for Gemini 3.x', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
      );
      const history: Content[] = [
        {role: 'user', parts: [{text: 'hello'}]},
        {role: 'model', parts: [{text: 'hi'}]},
      ];

      await connection.sendHistory(history);

      expect(mockSession.sendClientContent).toHaveBeenCalledWith({
        turns: history,
        turnComplete: true,
      });
    });

    it('should not send history if empty', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      await connection.sendHistory([]);
      expect(mockSession.sendClientContent).not.toHaveBeenCalled();
    });
  });

  describe('sendHistory with audio and saved live artifacts', () => {
    const savedAudioPart = {
      fileData: {
        fileUri:
          'artifact://live-app/user-1/session-1/_adk_live/adk_live_audio_storage_output_audio_1700000000000.pcm#0',
        mimeType: 'audio/pcm;rate=24000',
      },
    };
    const inlineAudioPart = {
      inlineData: {data: 'AQID', mimeType: 'audio/pcm;rate=16000'},
    };
    const inlineImagePart = {
      inlineData: {data: 'AQID', mimeType: 'image/png'},
    };

    it('removes the reference to saved live audio from a content that starts with text', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const history: Content[] = [
        {
          role: 'user',
          parts: [
            {text: 'For context:'},
            savedAudioPart,
            {text: '[greeterAgent] said: Welcome.'},
          ],
        },
      ];

      await connection.sendHistory(history);

      expect(mockSession.sendClientContent).toHaveBeenCalledExactlyOnceWith({
        turns: [
          {
            role: 'user',
            parts: [
              {text: 'For context:'},
              {text: '[greeterAgent] said: Welcome.'},
            ],
          },
        ],
        turnComplete: true,
      });
      expect(history[0].parts).toHaveLength(3);
    });

    it('sends the text of a content that starts with an audio part', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );

      await connection.sendHistory([
        {role: 'user', parts: [inlineAudioPart, {text: 'hello'}]},
        {role: 'model', parts: [{text: 'hi'}]},
      ]);

      expect(mockSession.sendClientContent).toHaveBeenCalledExactlyOnceWith({
        turns: [
          {role: 'user', parts: [{text: 'hello'}]},
          {role: 'model', parts: [{text: 'hi'}]},
        ],
        turnComplete: false,
      });
    });

    it('does not send a content that has only audio or saved live audio', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );

      await connection.sendHistory([
        {role: 'user', parts: [inlineAudioPart]},
        {role: 'model', parts: [savedAudioPart]},
      ]);

      expect(mockSession.sendClientContent).not.toHaveBeenCalled();
    });

    it('replays a content that has only an inline image', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const history: Content[] = [
        {role: 'user', parts: [inlineImagePart]},
        {role: 'model', parts: [{text: 'A red square.'}]},
      ];

      await connection.sendHistory(history);

      expect(mockSession.sendClientContent).toHaveBeenCalledExactlyOnceWith({
        turns: history,
        turnComplete: false,
      });
    });

    it('replays a content that starts with an inline image, without its audio and saved live audio', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );

      await connection.sendHistory([
        {
          role: 'user',
          parts: [
            inlineImagePart,
            inlineAudioPart,
            savedAudioPart,
            {text: 'What is in this image?'},
          ],
        },
      ]);

      expect(mockSession.sendClientContent).toHaveBeenCalledExactlyOnceWith({
        turns: [
          {
            role: 'user',
            parts: [inlineImagePart, {text: 'What is in this image?'}],
          },
        ],
        turnComplete: true,
      });
    });
  });

  describe('sendContent', () => {
    it('should send tool response if first part is functionResponse', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const content: Content = {
        parts: [
          {
            functionResponse: {
              name: 'tool_a',
              response: {result: 'ok'},
              id: '1',
            },
          },
        ],
      };

      await connection.sendContent(content);

      expect(mockSession.sendToolResponse).toHaveBeenCalledWith({
        functionResponses: [content.parts![0].functionResponse],
      });
    });

    it('should use sendRealtimeInput for Gemini 3.x single-part text', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
      );
      const content: Content = {
        parts: [{text: 'hello'}],
      };

      await connection.sendContent(content);

      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        text: 'hello',
      });
    });

    it('should use sendClientContent for Gemini 3.5 Live Translate text', async () => {
      // Live Translate is not a conversational 3.x Live model (adk-python
      // parity), so text must not be routed through sendRealtimeInput.
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.5-live-translate-preview',
      );
      const content: Content = {
        parts: [{text: 'hello'}],
      };

      await connection.sendContent(content);

      expect(mockSession.sendRealtimeInput).not.toHaveBeenCalledWith({
        text: 'hello',
      });
      expect(mockSession.sendClientContent).toHaveBeenCalledWith({
        turns: [content],
        turnComplete: true,
      });
    });

    it('should use sendClientContent for non-Gemini 3.x single-part text', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const content: Content = {
        parts: [{text: 'hello'}],
      };

      await connection.sendContent(content);

      expect(mockSession.sendClientContent).toHaveBeenCalledWith({
        turns: [content],
        turnComplete: true,
      });
    });

    it('should throw error if content has no parts', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      await expect(connection.sendContent({})).rejects.toThrow(
        'Content must have parts.',
      );
    });
  });

  describe('sendRealtime', () => {
    it('should use sendRealtimeInput with media for non-Gemini 3.x/non-Native-Audio', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const blob: Blob = {mimeType: 'audio/pcm', data: 'base64data'};

      await connection.sendRealtime(blob);

      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        media: blob,
      });
    });

    it('should use sendRealtimeInput with audio for Gemini 3.x audio', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
      );
      const blob: Blob = {mimeType: 'audio/pcm', data: 'base64data'};

      await connection.sendRealtime(blob);

      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        audio: blob,
      });
    });

    it('should use sendRealtimeInput with audio for Gemini 3.x Live ids without "-flash-live"', async () => {
      // Regression: these were not matched as 3.x, so their audio went to the
      // legacy media field and the model silently ignored it.
      for (const model of [
        'gemini-3.8-live',
        'gemini-3.8-live-extended-thinking',
        'gemini-3.5-transcribe-live',
        'gemini-3.5-live-translate-preview',
      ]) {
        mockSession.sendRealtimeInput.mockClear();
        const connection = new GeminiLlmConnection(mockSession, model);
        const blob: Blob = {
          mimeType: 'audio/pcm;rate=16000',
          data: 'base64data',
        };

        await connection.sendRealtime(blob);

        expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
          audio: blob,
        });
      }
    });

    it.each([
      'gemini-4-live',
      'gemini-flash-live-preview',
      'gemini-4-live-translate',
      'gemini-live-translate-preview',
    ])(
      'should use sendRealtimeInput with audio for Gemini 4+, unnumbered, and Live Translate model %s',
      async (model) => {
        const connection = new GeminiLlmConnection(mockSession, model);
        const blob: Blob = {
          mimeType: 'audio/pcm;rate=16000',
          data: 'base64data',
        };

        await connection.sendRealtime(blob);

        expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
          audio: blob,
        });
      },
    );

    it('should use sendRealtimeInput with video for Gemini 3.x image', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
      );
      const blob: Blob = {mimeType: 'image/jpeg', data: 'base64data'};

      await connection.sendRealtime(blob);

      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        video: blob,
      });
    });

    it('should use sendRealtimeInput with audio for Native Audio model audio', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash-preview-native-audio',
      );
      const blob: Blob = {mimeType: 'audio/pcm', data: 'base64data'};

      await connection.sendRealtime(blob);

      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        audio: blob,
      });
    });

    it('should warn and not send if unknown mime type for Gemini 3.x', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
      );
      const blob: Blob = {mimeType: 'text/plain', data: 'data'};

      await connection.sendRealtime(blob);

      expect(mockSession.sendRealtimeInput).not.toHaveBeenCalled();
    });
  });

  describe('debug logging', () => {
    const inlinePart = {
      inlineData: {data: 'secret-bytes', mimeType: 'image/png'},
    };

    afterEach(() => {
      setLogLevel(LogLevel.ERROR);
      vi.restoreAllMocks();
    });

    it.each([
      {
        name: 'sendHistory',
        prefix: 'Sending history to live connection:',
        send: (c: GeminiLlmConnection) =>
          c.sendHistory([{role: 'user', parts: [inlinePart]}]),
      },
      {
        name: 'sendContent',
        prefix: 'Sending LLM new content:',
        send: (c: GeminiLlmConnection) =>
          c.sendContent({role: 'user', parts: [inlinePart]}),
      },
      {
        name: 'sendContent functionResponse',
        prefix: 'Sending LLM function response:',
        send: (c: GeminiLlmConnection) =>
          c.sendContent({
            role: 'user',
            parts: [
              {
                functionResponse: {
                  id: 'call-1',
                  name: 'readImage',
                  response: {ok: true},
                  parts: [inlinePart],
                },
              },
            ],
          }),
      },
    ])(
      'redacts inlineData when logging $name at debug level',
      async ({prefix, send}) => {
        const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
        setLogLevel(LogLevel.DEBUG);
        await send(new GeminiLlmConnection(mockSession, 'gemini-2.5-flash'));
        expect(debugSpy).toHaveBeenCalledWith(prefix, expect.any(String));
        expect(debugSpy.mock.calls[0]?.[1]).toContain('image/png');
        expect(debugSpy.mock.calls[0]?.[1]).not.toContain('secret-bytes');
      },
    );

    it('omits binary blob payload when logging sendRealtime at debug level', async () => {
      const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      setLogLevel(LogLevel.DEBUG);
      await new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      ).sendRealtime({mimeType: 'audio/pcm', data: 'secret-audio-bytes'});
      expect(debugSpy).toHaveBeenCalledExactlyOnceWith('Sending LLM Blob.');
    });
  });

  describe('sendActivityStart', () => {
    it('should send activityStart client message', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      await connection.sendActivityStart();
      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        activityStart: {},
      });
    });
  });

  describe('sendActivityEnd', () => {
    it('should send activityEnd client message', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      await connection.sendActivityEnd();
      expect(mockSession.sendRealtimeInput).toHaveBeenCalledWith({
        activityEnd: {},
      });
    });
  });

  describe('close', () => {
    it('should close the session', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      await connection.close();
      expect(mockSession.close).toHaveBeenCalled();
    });
  });

  describe('receive', () => {
    it('should throw error if message queue is not provided', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
      );
      const generator = connection.receive();
      await expect(generator.next()).rejects.toThrow(
        'Message queue is not initialized.',
      );
    });

    it('should yield usage metadata', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      const usageMetadata = {
        promptTokenCount: 10,
        candidatesTokenCount: 20,
        totalTokenCount: 30,
      };
      messageQueue.push(liveServerMessage({usageMetadata}));
      messageQueue.close();

      const res = await generator.next();
      expect(res.value).toEqual({
        usageMetadata,
        modelVersion: 'gemini-2.5-flash',
      });
      expect((await generator.next()).done).toBe(true);
    });

    it('remaps usage metadata and yields server content from a single live message', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-flash-latest',
        messageQueue,
      );

      messageQueue.push(
        liveServerMessage({
          usageMetadata: {
            promptTokenCount: 10,
            responseTokenCount: 20,
            totalTokenCount: 30,
          },
          serverContent: {
            modelTurn: {
              role: 'model',
              parts: [{text: 'response text'}],
            },
            turnComplete: false,
            interrupted: false,
          },
        }),
      );
      messageQueue.close();

      const responses = [];
      for await (const resp of connection.receive()) {
        responses.push(resp);
      }

      expect(responses).toEqual([
        {
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 20,
            totalTokenCount: 30,
          },
          modelVersion: 'gemini-flash-latest',
        },
        {
          content: {
            role: 'model',
            parts: [{text: 'response text'}],
          },
          partial: true,
          interrupted: false,
          modelVersion: 'gemini-flash-latest',
        },
      ]);
    });

    it('should stream text and yield full response on turnComplete', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      // Chunk 1: partial text
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Hello'}],
            },
          },
        }),
      );

      // Chunk 2: partial text and turnComplete with interrupted and groundingMetadata
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: ' world!'}],
            },
            turnComplete: true,
            interrupted: false,
            groundingMetadata: {groundingChunks: []} as GroundingMetadata,
          },
        }),
      );

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Hello'}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        content: {parts: [{text: ' world!'}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
        interrupted: false,
      });

      // After turnComplete, it should flush the accumulated text first, including groundingMetadata
      const res3 = await generator.next();
      expect(res3.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Hello world!'}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
        groundingMetadata: {groundingChunks: []},
      });

      // Then it yields the turnComplete status with interrupted and groundingMetadata
      const res4 = await generator.next();
      expect(res4.value).toEqual({
        turnComplete: true,
        modelVersion: 'gemini-2.5-flash',
        interrupted: false,
        groundingMetadata: {groundingChunks: []},
      });

      messageQueue.close();
      expect((await generator.next()).done).toBe(true);
    });

    it('should flush text when transitioning between thought and non-thought', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      // Chunk 1: thought
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Thinking...', thought: true}],
            },
          },
        }),
      );

      // Chunk 2: transition to text
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Answer is 42.'}],
            },
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            turnComplete: true,
          },
        }),
      );

      const res1 = await generator.next(); // yields partial thought
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Thinking...', thought: true}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
      });

      const res2 = await generator.next(); // transitions, flushes 'Thinking...' as full thought
      expect(res2.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Thinking...', thought: true}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next(); // yields partial text 'Answer is 42.'
      expect(res3.value).toEqual({
        content: {parts: [{text: 'Answer is 42.'}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
      });

      const res4 = await generator.next(); // turnComplete flushes 'Answer is 42.' as full text
      expect(res4.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Answer is 42.'}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      const res5 = await generator.next(); // yields turnComplete
      expect(res5.value).toEqual({
        turnComplete: true,
        modelVersion: 'gemini-2.5-flash',
      });

      messageQueue.close();
      expect((await generator.next()).done).toBe(true);
    });

    it('should handle input transcription partial and finished', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            inputTranscription: {text: 'hello', finished: false},
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            inputTranscription: {text: ' world', finished: true},
          },
        }),
      );

      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        inputTranscription: {text: 'hello', finished: false},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        inputTranscription: {text: ' world', finished: false},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next();
      expect(res3.value).toEqual({
        inputTranscription: {text: 'hello world', finished: true},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should flush pending transcription on interrupted', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            inputTranscription: {text: 'hello', finished: false},
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            interrupted: true,
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next(); // partial transcription
      if (res1.done) {
        throw new Error('Expected a partial transcription response.');
      }
      expect(res1.value.inputTranscription).toEqual({
        text: 'hello',
        finished: false,
      });

      const res2 = await generator.next(); // flush transcription on interrupted
      expect(res2.value).toEqual({
        inputTranscription: {text: 'hello', finished: true},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next(); // interrupted status
      expect(res3.value).toEqual({
        interrupted: true,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should yield groundingMetadata on partial response if turnComplete is not true', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Partial text'}],
            },
            groundingMetadata: {
              groundingChunks: [
                {web: {uri: 'https://google.com', title: 'Google'}},
              ],
            } as GroundingMetadata,
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Partial text'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
        groundingMetadata: {
          groundingChunks: [
            {web: {uri: 'https://google.com', title: 'Google'}},
          ],
        },
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should yield standalone groundingMetadata when content is empty and turnComplete is not true', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            groundingMetadata: {
              groundingChunks: [
                {web: {uri: 'https://google.com', title: 'Google'}},
              ],
            } as GroundingMetadata,
            turnComplete: false,
            interrupted: false,
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        groundingMetadata: {
          groundingChunks: [
            {web: {uri: 'https://google.com', title: 'Google'}},
          ],
        },
        interrupted: false,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should flush accumulated text when receiving a non-text modelTurn part', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      // Push text part
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Hello'}],
            },
          },
        }),
      );

      // Push non-text part (e.g. functionCall inside modelTurn parts)
      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
            },
          },
        }),
      );
      messageQueue.close();

      // First yield: the partial response for 'Hello'
      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Hello'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      });

      // Second yield: should flush 'Hello' as a full text response
      const res2 = await generator.next();
      expect(res2.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Hello'}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      // Third yield: the modelTurn response with the functionCall
      const res3 = await generator.next();
      expect(res3.value).toEqual({
        content: {
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should buffer tool calls and yield at turnComplete for non-Gemini 3.x', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          toolCall: {
            functionCalls: [{name: 'tool_a', args: {x: 1}, id: '1'}],
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            turnComplete: true,
          },
        }),
      );

      // For non-Gemini 3.x, tool call is buffered.
      // So we don't get anything on toolCall message (except if there was text, but there isn't).
      // On turnComplete, it should yield the aggregated tool calls first, then turnComplete.
      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
        modelVersion: 'gemini-2.5-flash',
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        turnComplete: true,
        modelVersion: 'gemini-2.5-flash',
      });

      messageQueue.close();
      expect((await generator.next()).done).toBe(true);
    });

    it('should yield tool calls immediately for Gemini 3.x', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-3.1-flash-live',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          toolCall: {
            functionCalls: [{name: 'tool_a', args: {x: 1}, id: '1'}],
          },
        }),
      );

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
        modelVersion: 'gemini-3.1-flash-live',
      });

      messageQueue.close();
      expect((await generator.next()).done).toBe(true);
    });

    it('should yield session resumption update', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      const resumptionUpdate: LiveServerSessionResumptionUpdate = {
        resumable: true,
      };
      messageQueue.push(
        liveServerMessage({sessionResumptionUpdate: resumptionUpdate}),
      );
      messageQueue.close();

      const res = await generator.next();
      expect(res.value).toEqual({
        liveSessionResumptionUpdate: resumptionUpdate,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should yield go away', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      const goAway: LiveServerGoAway = {timeLeft: '10s'};
      messageQueue.push(liveServerMessage({goAway}));
      messageQueue.close();

      const res = await generator.next();
      expect(res.value).toEqual({
        goAway,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should yield pending tool calls on queue close', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          toolCall: {
            functionCalls: [{name: 'tool_a', args: {x: 1}, id: '1'}],
          },
        }),
      );
      messageQueue.close();

      const res = await generator.next();
      expect(res.value).toEqual({
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
        modelVersion: 'gemini-2.5-flash',
      });
      expect((await generator.next()).done).toBe(true);
    });

    it('should handle undefined modelVersion in isGemini3xFlashLive check', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        undefined,
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          toolCall: {
            functionCalls: [{name: 'tool_a', args: {x: 1}, id: '1'}],
          },
        }),
      );
      messageQueue.close();

      const res = await generator.next();
      expect(res.value).toEqual({
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should yield accumulated text on interrupted', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Hello'}],
            },
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            interrupted: true,
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Hello'}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Hello'}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).value).toEqual({
        interrupted: true,
        modelVersion: 'gemini-2.5-flash',
      });
      expect((await generator.next()).done).toBe(true);
    });

    it('should yield accumulated text on tool call', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            modelTurn: {
              parts: [{text: 'Hello'}],
            },
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          toolCall: {
            functionCalls: [{name: 'tool_a', args: {x: 1}, id: '1'}],
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        content: {parts: [{text: 'Hello'}]},
        modelVersion: 'gemini-2.5-flash',
        partial: true,
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        content: {
          role: 'model',
          parts: [{text: 'Hello'}],
        },
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next();
      expect(res3.value).toEqual({
        content: {
          role: 'model',
          parts: [{functionCall: {name: 'tool_a', args: {x: 1}, id: '1'}}],
        },
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should handle output transcription partial and finished', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            outputTranscription: {text: 'hello', finished: false},
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            outputTranscription: {text: ' world', finished: true},
          },
        }),
      );

      messageQueue.close();

      const res1 = await generator.next();
      expect(res1.value).toEqual({
        outputTranscription: {text: 'hello', finished: false},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        outputTranscription: {text: ' world', finished: false},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next();
      expect(res3.value).toEqual({
        outputTranscription: {text: 'hello world', finished: true},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it('should flush pending output transcription on interrupted', async () => {
      const connection = new GeminiLlmConnection(
        mockSession,
        'gemini-2.5-flash',
        messageQueue,
      );
      const generator = connection.receive();

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            outputTranscription: {text: 'hello', finished: false},
          },
        }),
      );

      messageQueue.push(
        liveServerMessage({
          serverContent: {
            interrupted: true,
          },
        }),
      );
      messageQueue.close();

      const res1 = await generator.next();
      if (res1.done) {
        throw new Error('Expected a partial transcription response.');
      }
      expect(res1.value.outputTranscription).toEqual({
        text: 'hello',
        finished: false,
      });

      const res2 = await generator.next();
      expect(res2.value).toEqual({
        outputTranscription: {text: 'hello', finished: true},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      });

      const res3 = await generator.next();
      expect(res3.value).toEqual({
        interrupted: true,
        modelVersion: 'gemini-2.5-flash',
      });

      expect((await generator.next()).done).toBe(true);
    });

    it.each([{generationComplete: true}, {turnComplete: true}])(
      'flushes pending input and output transcriptions on %o',
      async (signal) => {
        const connection = new GeminiLlmConnection(
          mockSession,
          'gemini-2.5-flash',
          messageQueue,
        );
        for (const serverContent of [
          {inputTranscription: {text: 'Hello', finished: false}},
          {outputTranscription: {text: 'How can', finished: false}},
          signal,
        ]) {
          messageQueue.push(liveServerMessage({serverContent}));
        }
        messageQueue.close();

        expect(await drain(connection.receive())).toEqual([
          {
            inputTranscription: {text: 'Hello', finished: false},
            partial: true,
            modelVersion: 'gemini-2.5-flash',
          },
          {
            outputTranscription: {text: 'How can', finished: false},
            partial: true,
            modelVersion: 'gemini-2.5-flash',
          },
          {
            inputTranscription: {text: 'Hello', finished: true},
            partial: false,
            modelVersion: 'gemini-2.5-flash',
          },
          {
            outputTranscription: {text: 'How can', finished: true},
            partial: false,
            modelVersion: 'gemini-2.5-flash',
          },
          ...(signal.turnComplete
            ? [{turnComplete: true, modelVersion: 'gemini-2.5-flash'}]
            : []),
        ]);
      },
    );
  });
});

async function drain(
  generator: AsyncGenerator<unknown, void, void>,
): Promise<unknown[]> {
  const results: unknown[] = [];
  for await (const result of generator) {
    results.push(result);
  }
  return results;
}

describe('GeminiLlmConnection interrupted turns', () => {
  let session: Mocked<Session>;
  let queue: AsyncQueue<LiveServerMessage>;

  beforeEach(() => {
    session = {close: vi.fn()} as unknown as Mocked<Session>;
    queue = new AsyncQueue<LiveServerMessage>();
  });

  it('interrupted without modelTurn keeps the flag after the buffered text', async () => {
    const connection = new GeminiLlmConnection(
      session,
      'gemini-2.5-flash',
      queue,
    );
    queue.push(
      liveServerMessage({
        serverContent: {modelTurn: {parts: [{text: 'Partial answer'}]}},
      }),
    );
    queue.push(liveServerMessage({serverContent: {interrupted: true}}));
    queue.close();

    expect(await drain(connection.receive())).toEqual([
      {
        content: {parts: [{text: 'Partial answer'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      },
      {
        content: {role: 'model', parts: [{text: 'Partial answer'}]},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      },
      {interrupted: true, modelVersion: 'gemini-2.5-flash'},
    ]);
  });

  it('interrupted after buffered text yields the merged text then interrupted', async () => {
    const connection = new GeminiLlmConnection(
      session,
      'gemini-2.5-flash',
      queue,
    );
    queue.push(
      liveServerMessage({
        serverContent: {modelTurn: {parts: [{text: 'Partial'}]}},
      }),
    );
    queue.push(
      liveServerMessage({
        serverContent: {
          modelTurn: {parts: [{text: ' answer'}]},
          interrupted: true,
        },
      }),
    );
    queue.close();

    expect(await drain(connection.receive())).toEqual([
      {
        content: {parts: [{text: 'Partial'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      },
      {
        content: {parts: [{text: ' answer'}]},
        interrupted: true,
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      },
      {
        content: {role: 'model', parts: [{text: 'Partial answer'}]},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      },
      {interrupted: true, modelVersion: 'gemini-2.5-flash'},
    ]);
  });
});

describe('GeminiLlmConnection receive per turn', () => {
  let session: Mocked<Session>;
  let queue: AsyncQueue<LiveServerMessage>;

  beforeEach(() => {
    session = {close: vi.fn()} as unknown as Mocked<Session>;
    queue = new AsyncQueue<LiveServerMessage>();
  });

  it('receive ends after turnComplete and the next receive continues with the next turn', async () => {
    const connection = new GeminiLlmConnection(
      session,
      'gemini-2.5-flash',
      queue,
    );
    queue.push(
      liveServerMessage({
        serverContent: {modelTurn: {parts: [{text: 'First'}]}},
      }),
    );
    queue.push(liveServerMessage({serverContent: {turnComplete: true}}));
    queue.push(
      liveServerMessage({
        serverContent: {modelTurn: {parts: [{text: 'Second'}]}},
      }),
    );
    queue.push(liveServerMessage({serverContent: {turnComplete: true}}));

    expect(await drain(connection.receive())).toEqual([
      {
        content: {parts: [{text: 'First'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      },
      {
        content: {role: 'model', parts: [{text: 'First'}]},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      },
      {turnComplete: true, modelVersion: 'gemini-2.5-flash'},
    ]);
    expect(queue.size).toBe(2);

    expect(await drain(connection.receive())).toEqual([
      {
        content: {parts: [{text: 'Second'}]},
        partial: true,
        modelVersion: 'gemini-2.5-flash',
      },
      {
        content: {role: 'model', parts: [{text: 'Second'}]},
        partial: false,
        modelVersion: 'gemini-2.5-flash',
      },
      {turnComplete: true, modelVersion: 'gemini-2.5-flash'},
    ]);

    queue.close();
    expect(await drain(connection.receive())).toEqual([]);
  });

  it('delivers the rest of the turnComplete message before ending', async () => {
    const connection = new GeminiLlmConnection(
      session,
      'gemini-2.5-flash',
      queue,
    );
    queue.push(
      liveServerMessage({
        serverContent: {turnComplete: true},
        sessionResumptionUpdate: {newHandle: 'handle-1', resumable: true},
      }),
    );

    expect(await drain(connection.receive())).toEqual([
      {turnComplete: true, modelVersion: 'gemini-2.5-flash'},
      {
        liveSessionResumptionUpdate: {newHandle: 'handle-1', resumable: true},
        modelVersion: 'gemini-2.5-flash',
      },
    ]);
  });

  it('continues a generator-backed message source across receive calls', async () => {
    async function* messages(): AsyncGenerator<LiveServerMessage> {
      yield liveServerMessage({serverContent: {turnComplete: true}});
      yield liveServerMessage({serverContent: {turnComplete: true}});
    }
    const connection = new GeminiLlmConnection(
      session,
      'gemini-2.5-flash',
      messages(),
    );

    expect(await drain(connection.receive())).toHaveLength(1);
    expect(await drain(connection.receive())).toHaveLength(1);
    expect(await drain(connection.receive())).toEqual([]);
  });
});
