/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {Modality} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  createRunConfig,
  type RunConfig,
  StreamingMode,
} from '../../src/agents/run_config.js';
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

  describe('audio transcription defaults', () => {
    it('defaults inputAudioTranscription and outputAudioTranscription to empty objects', () => {
      const config = createRunConfig();
      expect(config.inputAudioTranscription).toEqual({});
      expect(config.outputAudioTranscription).toEqual({});
    });

    it('creates distinct audio transcription config instances per call', () => {
      const config1 = createRunConfig();
      const config2 = createRunConfig();

      expect(config1.outputAudioTranscription).toEqual({});
      expect(config2.outputAudioTranscription).toEqual({});
      expect(config1.outputAudioTranscription).not.toBe(
        config2.outputAudioTranscription,
      );

      expect(config1.inputAudioTranscription).toEqual({});
      expect(config2.inputAudioTranscription).toEqual({});
      expect(config1.inputAudioTranscription).not.toBe(
        config2.inputAudioTranscription,
      );
    });

    it('honors explicit undefined overrides for audio transcription configs', () => {
      const config = createRunConfig({
        inputAudioTranscription: undefined,
        outputAudioTranscription: undefined,
      });
      expect(config.inputAudioTranscription).toBeUndefined();
      expect(config.outputAudioTranscription).toBeUndefined();
    });

    it('normalizes runtime null overrides to undefined for audio transcription configs', () => {
      const jsonNullOverrides: Partial<RunConfig> = JSON.parse(
        '{"inputAudioTranscription": null, "outputAudioTranscription": null}',
      );
      const config = createRunConfig(jsonNullOverrides);
      expect(config.inputAudioTranscription).toBeUndefined();
      expect(config.outputAudioTranscription).toBeUndefined();
      expect('inputAudioTranscription' in config).toBe(true);
      expect('outputAudioTranscription' in config).toBe(true);
    });

    it('omits default outputAudioTranscription when supportCfc is true or responseModalities excludes AUDIO', () => {
      const cfcConfig = createRunConfig({supportCfc: true});
      expect(cfcConfig.outputAudioTranscription).toBeUndefined();
      expect(cfcConfig.inputAudioTranscription).toEqual({});

      const textOnlyConfig = createRunConfig({
        responseModalities: [Modality.TEXT],
      });
      expect(textOnlyConfig.outputAudioTranscription).toBeUndefined();
      expect(textOnlyConfig.inputAudioTranscription).toEqual({});
    });

    it('preserves explicit outputAudioTranscription even when supportCfc is true or responseModalities excludes AUDIO', () => {
      const cfcExplicit = {};
      const cfcConfig = createRunConfig({
        supportCfc: true,
        outputAudioTranscription: cfcExplicit,
      });
      expect(cfcConfig.outputAudioTranscription).toBe(cfcExplicit);

      const textExplicit = {};
      const textOnlyConfig = createRunConfig({
        responseModalities: [Modality.TEXT],
        outputAudioTranscription: textExplicit,
      });
      expect(textOnlyConfig.outputAudioTranscription).toBe(textExplicit);
    });

    it('drops defaulted outputAudioTranscription when spread with supportCfc or TEXT modality and restores default when AUDIO is re-enabled', () => {
      const base = createRunConfig();
      expect(base.outputAudioTranscription).toEqual({});

      const cfcFromBase = createRunConfig({...base, supportCfc: true});
      expect(cfcFromBase.outputAudioTranscription).toBeUndefined();
      expect('outputAudioTranscription' in cfcFromBase).toBe(false);

      const textFromBase = createRunConfig({
        ...base,
        responseModalities: [Modality.TEXT],
      });
      expect(textFromBase.outputAudioTranscription).toBeUndefined();
      expect('outputAudioTranscription' in textFromBase).toBe(false);
      expect(base.outputAudioTranscription).toEqual({});

      const reEnabledAudio = createRunConfig({
        ...textFromBase,
        responseModalities: [Modality.AUDIO],
      });
      expect(reEnabledAudio.outputAudioTranscription).toEqual({});
      expect(reEnabledAudio.outputAudioTranscription).not.toBe(
        base.outputAudioTranscription,
      );

      const optedOut = createRunConfig({outputAudioTranscription: undefined});
      const textOptedOut = createRunConfig({
        ...optedOut,
        responseModalities: [Modality.TEXT],
      });
      expect('outputAudioTranscription' in textOptedOut).toBe(true);
      expect(
        createRunConfig({
          ...textOptedOut,
          responseModalities: [Modality.AUDIO],
        }).outputAudioTranscription,
      ).toBeUndefined();

      expect(
        createRunConfig({responseModalities: []}).outputAudioTranscription,
      ).toEqual({});
      expect(
        createRunConfig({
          responseModalities: [Modality.TEXT, Modality.AUDIO],
        }).outputAudioTranscription,
      ).toEqual({});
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

  it('defaults contextWindowCompression to undefined and preserves a configured value', () => {
    expect(createRunConfig().contextWindowCompression).toBeUndefined();

    const contextWindowCompression = {
      triggerTokens: '1000',
      slidingWindow: {targetTokens: '500'},
    };
    const config = createRunConfig({contextWindowCompression});

    expect(config.contextWindowCompression).toEqual(contextWindowCompression);
  });

  it('defaults customMetadata to undefined and preserves a configured value', () => {
    expect(createRunConfig().customMetadata).toBeUndefined();

    const customMetadata = {
      requestSource: 'web',
      nested: {priority: 1},
    };
    expect(createRunConfig({customMetadata}).customMetadata).toEqual(
      customMetadata,
    );
  });
});
