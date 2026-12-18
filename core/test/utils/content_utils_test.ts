/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Content, Part} from '@google/genai';
import {describe, expect, it} from 'vitest';

import {
  isAudioPart,
  isGenAiPart,
  isLiveArtifactPart,
  LIVE_ARTIFACT_PATH_SEGMENT,
  withoutLiveMediaParts,
} from '../../src/utils/content_utils.js';

const SAVED_AUDIO_PART: Part = {
  fileData: {
    fileUri: `artifact://live-app/user-1/session-1${LIVE_ARTIFACT_PATH_SEGMENT}adk_live_audio_storage_input_audio_1700000000000.pcm#0`,
    mimeType: 'audio/pcm',
  },
};
const INLINE_AUDIO_PART: Part = {
  inlineData: {data: 'AQID', mimeType: 'audio/pcm;rate=24000'},
};
const INLINE_IMAGE_PART: Part = {
  inlineData: {data: 'AQID', mimeType: 'image/png'},
};

describe('isAudioPart', () => {
  it.each([
    {name: 'inline audio', part: INLINE_AUDIO_PART},
    {
      name: 'a file reference to audio',
      part: {
        fileData: {fileUri: 'gs://bucket/voice.wav', mimeType: 'audio/wav'},
      },
    },
    {
      name: 'audio whose MIME type is in upper case',
      part: {inlineData: {data: 'AQID', mimeType: 'AUDIO/PCM'}},
    },
  ])('returns true for $name', ({part}) => {
    expect(isAudioPart(part)).toBe(true);
  });

  it.each([
    {name: 'an inline image', part: INLINE_IMAGE_PART},
    {
      name: 'a file reference to a video',
      part: {
        fileData: {fileUri: 'gs://bucket/clip.mp4', mimeType: 'video/mp4'},
      },
    },
    {name: 'text', part: {text: 'audio/pcm'}},
    {
      name: 'inline data without a MIME type',
      part: {inlineData: {data: 'AQID'}},
    },
  ])('returns false for $name', ({part}) => {
    expect(isAudioPart(part)).toBe(false);
  });

  it.each([
    {
      name: 'inline data',
      payload: '{"inlineData": {"data": "AQID", "mimeType": 42}}',
    },
    {
      name: 'a file reference',
      payload:
        '{"fileData": {"fileUri": "gs://bucket/voice.wav", "mimeType": ["audio/wav"]}}',
    },
  ])(
    'returns false for $name from JSON whose MIME type is not a string',
    ({payload}) => {
      const part: Part = JSON.parse(payload);

      expect(isAudioPart(part)).toBe(false);
    },
  );
});

describe('isLiveArtifactPart', () => {
  it('returns true for a reference to an artifact that a live session saved', () => {
    expect(isLiveArtifactPart(SAVED_AUDIO_PART)).toBe(true);
  });

  it.each([
    {
      name: 'an artifact that the user saved',
      part: {
        fileData: {
          fileUri: 'artifact://live-app/user-1/session-1/report.pdf#0',
          mimeType: 'application/pdf',
        },
      },
    },
    {
      name: 'a file outside the artifact service',
      part: {
        fileData: {
          fileUri: `gs://bucket${LIVE_ARTIFACT_PATH_SEGMENT}voice.pcm`,
          mimeType: 'audio/pcm',
        },
      },
    },
    {name: 'a file reference without a URI', part: {fileData: {}}},
    {
      name: 'text',
      part: {text: `artifact://a/b/c${LIVE_ARTIFACT_PATH_SEGMENT}d`},
    },
  ])('returns false for $name', ({part}) => {
    expect(isLiveArtifactPart(part)).toBe(false);
  });

  it('returns false for a file reference from JSON whose URI is not a string', () => {
    const part: Part = JSON.parse('{"fileData": {"fileUri": 42}}');

    expect(isLiveArtifactPart(part)).toBe(false);
  });
});

describe('withoutLiveMediaParts', () => {
  it('removes audio parts and references to saved live artifacts, and keeps the other parts', () => {
    const content: Content = {
      role: 'user',
      parts: [
        {text: 'Look at this.'},
        INLINE_AUDIO_PART,
        INLINE_IMAGE_PART,
        SAVED_AUDIO_PART,
      ],
    };

    expect(withoutLiveMediaParts(content)).toEqual({
      role: 'user',
      parts: [{text: 'Look at this.'}, INLINE_IMAGE_PART],
    });
    expect(content.parts).toHaveLength(4);
  });

  it('returns the same content when it has no part to remove', () => {
    const content: Content = {
      role: 'model',
      parts: [{text: 'It is sunny.'}, INLINE_IMAGE_PART],
    };

    expect(withoutLiveMediaParts(content)).toBe(content);
  });

  it.each([
    {
      name: 'every part is removed',
      content: {role: 'user', parts: [INLINE_AUDIO_PART, SAVED_AUDIO_PART]},
    },
    {
      name: 'the content has an empty part list',
      content: {role: 'user', parts: []},
    },
    {name: 'the content has no part list', content: {role: 'user'}},
  ])('returns undefined when $name', ({content}) => {
    expect(withoutLiveMediaParts(content)).toBeUndefined();
  });
});

describe('isGenAiPart', () => {
  it('returns true for valid Part shapes and false for non-Part values', () => {
    expect(isGenAiPart({text: 'hello'})).toBe(true);
    expect(isGenAiPart(INLINE_IMAGE_PART)).toBe(true);
    expect(isGenAiPart({thought: true})).toBe(true);
    expect(isGenAiPart({mediaProcessing: 'STATIC'})).toBe(true);

    for (const invalid of [
      null,
      [],
      {},
      new Date(),
      {text: undefined},
      {text: 'x', extra: 1},
      {text: 123},
      {inlineData: 'bad'},
      {mediaProcessing: {}},
    ]) {
      expect(isGenAiPart(invalid)).toBe(false);
    }
  });
});
