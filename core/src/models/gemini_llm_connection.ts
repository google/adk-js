/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  Blob,
  Content,
  FunctionResponse,
  LiveServerMessage,
  Session,
} from '@google/genai';

import {withoutLiveMediaParts} from '../utils/content_utils.js';
import {LiveResponseAggregator} from '../utils/live_connection_utils.js';
import {isLevelEnabled, logger, LogLevel} from '../utils/logger.js';
import {isGemini3xLive, isGeminiLiveTranslate} from '../utils/model_name.js';
import {stringifyWithRedactedInlineData} from '../utils/redact_inline_data.js';

import {BaseLlmConnection} from './base_llm_connection.js';
import {LlmResponse} from './llm_response.js';

/** The Gemini model connection. */
export class GeminiLlmConnection implements BaseLlmConnection {
  private messageIterator?: AsyncIterator<LiveServerMessage>;

  constructor(
    private readonly geminiSession: Session,
    private readonly modelVersion?: string,
    private readonly messageQueue?: AsyncIterable<LiveServerMessage>,
  ) {}

  /**
   * Sends the conversation history to the gemini model.
   *
   * You call this method right after setting up the model connection.
   * The model will respond if the last content is from user, otherwise it will
   * wait for new user input before responding.
   *
   * @param history The conversation history to send to the model.
   */
  async sendHistory(history: Content[]): Promise<void> {
    // Audio parts and the references to the artifacts that a live session
    // saved are removed first: the audio is already transcribed, the Live API
    // does not accept audio as client content, and the model cannot resolve an
    // `artifact://` reference. A content is sent when a part remains, so
    // inline image and video parts are replayed.
    const contents = history
      .map(withoutLiveMediaParts)
      .filter((content): content is Content => content !== undefined);

    if (contents.length > 0) {
      if (isLevelEnabled(LogLevel.DEBUG)) {
        logger.debug(
          'Sending history to live connection:',
          stringifyWithRedactedInlineData(contents),
        );
      }
      const isGemini3x = isGemini3xLive(this.modelVersion);
      this.geminiSession.sendClientContent({
        turns: contents,
        turnComplete: isGemini3x
          ? true
          : contents[contents.length - 1].role === 'user',
      });
    } else {
      logger.info('no content is sent');
    }
  }

  /**
   * Sends a user content to the gemini model.
   *
   * The model will respond immediately upon receiving the content.
   * If you send function responses, all parts in the content should be function
   * responses.
   *
   * @param content The content to send to the model.
   */
  async sendContent(content: Content): Promise<void> {
    if (!content.parts) {
      throw new Error('Content must have parts.');
    }
    if (content.parts[0].functionResponse) {
      // All parts have to be function responses.
      const functionResponses = content.parts
        .map((part) => part.functionResponse)
        .filter((fr): fr is FunctionResponse => !!fr);
      if (isLevelEnabled(LogLevel.DEBUG)) {
        logger.debug(
          'Sending LLM function response:',
          stringifyWithRedactedInlineData(functionResponses),
        );
      }
      this.geminiSession.sendToolResponse({
        functionResponses,
      });
    } else {
      if (isLevelEnabled(LogLevel.DEBUG)) {
        logger.debug(
          'Sending LLM new content:',
          stringifyWithRedactedInlineData(content),
        );
      }
      const isGemini3x = isGemini3xLive(this.modelVersion);
      if (isGemini3x && content.parts.length === 1 && content.parts[0].text) {
        logger.debug('Using sendRealtimeInput for Gemini 3.x text input');
        this.geminiSession.sendRealtimeInput({text: content.parts[0].text});
      } else {
        this.geminiSession.sendClientContent({
          turns: [content],
          turnComplete: true,
        });
      }
    }
  }

  /**
   * Sends a chunk of audio or a frame of video to the model in realtime.
   *
   * @param blob The blob to send to the model.
   */
  async sendRealtime(blob: Blob): Promise<void> {
    // The blob is binary and can be very large, so omit its payload from logs.
    logger.debug('Sending LLM Blob.');
    const isGemini3x = isGemini3xLive(this.modelVersion);
    const isNativeAudio = this.modelVersion?.includes('native-audio');
    const isLiveTranslate = isGeminiLiveTranslate(this.modelVersion);

    // Live Translate is excluded from the conversational 3+ routing above but
    // still sends audio/video over the realtime path (adk-python parity:
    // `if self._is_gemini_3_or_newer_live or self._is_gemini_live_translate:`).
    if (isGemini3x || isNativeAudio || isLiveTranslate) {
      if (blob.mimeType?.startsWith('audio/')) {
        this.geminiSession.sendRealtimeInput({audio: blob});
      } else if (blob.mimeType?.startsWith('image/')) {
        this.geminiSession.sendRealtimeInput({video: blob});
      } else {
        logger.warn(
          'Blob not sent. Unknown or empty mime type for sendRealtimeInput:',
          blob.mimeType,
        );
      }
    } else {
      this.geminiSession.sendRealtimeInput({media: blob});
    }
  }

  /**
   * Sends an activity start signal to the model.
   */
  async sendActivityStart(): Promise<void> {
    logger.debug('Sending LLM activity start signal.');
    this.geminiSession.sendRealtimeInput({activityStart: {}});
  }

  /**
   * Sends an activity end signal to the model.
   */
  async sendActivityEnd(): Promise<void> {
    logger.debug('Sending LLM activity end signal.');
    this.geminiSession.sendRealtimeInput({activityEnd: {}});
  }

  /**
   * Receives the model responses for one model turn.
   *
   * The generator ends after the message that completes the turn has been
   * processed, or when the server closes the connection. Call `receive()`
   * again to read the next turn; it continues from the next server message.
   *
   * @returns A generator of the LlmResponses of one model turn.
   */
  async *receive(): AsyncGenerator<LlmResponse, void, void> {
    if (!this.messageQueue) {
      throw new Error('Message queue is not initialized.');
    }
    // Iterate with `next()` rather than `for await` so that leaving after a
    // turn does not call `return()` and close a generator-backed source.
    this.messageIterator ??= this.messageQueue[Symbol.asyncIterator]();

    const aggregator = new LiveResponseAggregator(this.modelVersion);

    while (true) {
      const next = await this.messageIterator.next();
      if (next.done) {
        break;
      }
      const message = next.value;
      logger.debug('Got LLM Live message:', message);

      for (const response of aggregator.processMessage(message)) {
        yield response;
      }
      if (message.serverContent?.turnComplete) {
        return;
      }
    }

    for (const response of aggregator.close()) {
      yield response;
    }
  }

  /**
   * Closes the llm server connection.
   */
  async close(): Promise<void> {
    this.geminiSession.close();
  }
}
