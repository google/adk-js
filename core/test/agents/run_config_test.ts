/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it, vi} from 'vitest';
import {createRunConfig, StreamingMode} from '../../src/agents/run_config.js';
import {logger} from '../../src/utils/logger.js';

describe('StreamingMode', () => {
  it('has NONE, SSE, and BIDI values', () => {
    expect(StreamingMode.NONE).toBe('none');
    expect(StreamingMode.SSE).toBe('sse');
    expect(StreamingMode.BIDI).toBe('bidi');
  });
});

describe('createRunConfig', () => {
  it('creates a RunConfig with all default values', () => {
    const config = createRunConfig();
    expect(config.saveInputBlobsAsArtifacts).toBe(false);
    expect(config.supportCfc).toBe(false);
    expect(config.enableAffectiveDialog).toBe(false);
    expect(config.streamingMode).toBe(StreamingMode.NONE);
    expect(config.maxLlmCalls).toBe(500);
    expect(config.pauseOnToolCalls).toBe(false);
  });

  it('overrides defaults with provided params', () => {
    const config = createRunConfig({
      saveInputBlobsAsArtifacts: true,
      supportCfc: true,
      streamingMode: StreamingMode.SSE,
      pauseOnToolCalls: true,
    });
    expect(config.saveInputBlobsAsArtifacts).toBe(true);
    expect(config.supportCfc).toBe(true);
    expect(config.streamingMode).toBe(StreamingMode.SSE);
    expect(config.pauseOnToolCalls).toBe(true);
  });

  it('uses provided maxLlmCalls when specified', () => {
    const config = createRunConfig({maxLlmCalls: 100});
    expect(config.maxLlmCalls).toBe(100);
  });

  it('throws when streamingMode is StreamingMode.BIDI', () => {
    expect(() => createRunConfig({streamingMode: StreamingMode.BIDI})).toThrow(
      'StreamingMode.BIDI is not supported; use StreamingMode.SSE.',
    );
  });

  it('logs a warning when maxLlmCalls is 0', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const config = createRunConfig({maxLlmCalls: 0});
    expect(config.maxLlmCalls).toBe(0);
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it('logs a warning when maxLlmCalls is negative', () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const config = createRunConfig({maxLlmCalls: -1});
    expect(config.maxLlmCalls).toBe(-1);
    expect(warnSpy).toHaveBeenCalledOnce();
    warnSpy.mockRestore();
  });

  it('uses the default when maxLlmCalls is explicitly undefined', () => {
    const config = createRunConfig({maxLlmCalls: undefined});
    expect(config.maxLlmCalls).toBe(500);
  });

  it('throws when maxLlmCalls exceeds Number.MAX_SAFE_INTEGER', () => {
    expect(() =>
      createRunConfig({maxLlmCalls: Number.MAX_SAFE_INTEGER + 1}),
    ).toThrow();
  });

  describe('inputAudioTranscription', () => {
    it('defaults inputAudioTranscription to undefined', () => {
      const config = createRunConfig();
      expect(config.inputAudioTranscription).toBeUndefined();
    });

    it('preserves a custom inputAudioTranscription configuration', () => {
      const inputAudioTranscription = {};
      const config = createRunConfig({inputAudioTranscription});
      expect(config.inputAudioTranscription).toBe(inputAudioTranscription);
    });
  });

  it('preserves all live audio, VAD, affective dialog, and proactivity configurations', () => {
    const outputAudioTranscription = {};
    const inputAudioTranscription = {};
    const realtimeInputConfig = {
      automaticActivityDetection: {disabled: false},
    };
    const proactivity = {proactiveAudio: true};
    const sessionResumption = {transparent: true};
    const config = createRunConfig({
      outputAudioTranscription,
      inputAudioTranscription,
      realtimeInputConfig,
      enableAffectiveDialog: true,
      proactivity,
      sessionResumption,
    });

    expect(config.outputAudioTranscription).toBe(outputAudioTranscription);
    expect(config.inputAudioTranscription).toBe(inputAudioTranscription);
    expect(config.realtimeInputConfig).toBe(realtimeInputConfig);
    expect(
      config.realtimeInputConfig?.automaticActivityDetection?.disabled,
    ).toBe(false);
    expect(config.enableAffectiveDialog).toBe(true);
    expect(config.proactivity).toBe(proactivity);
    expect(config.sessionResumption).toEqual({transparent: true});
  });

  it('defaults saveLiveBlob to false and keeps an explicit true', () => {
    expect(createRunConfig().saveLiveBlob).toBe(false);
    expect(createRunConfig({saveLiveBlob: true}).saveLiveBlob).toBe(true);
  });
});
