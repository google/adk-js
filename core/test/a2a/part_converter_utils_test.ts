/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  DataPart as A2ADataPart,
  FilePart as A2AFilePart,
  Part as A2APart,
  TextPart as A2ATextPart,
  Message,
} from '@a2a-js/sdk';
import {
  type A2APartToGenAIPartConverter,
  type GenAIPartToA2APartConverter,
  toA2APart as rootToA2APart,
  toGenAIPart as rootToGenAIPart,
} from '@google/adk';
import {Part as GenAIPart, Language, Outcome} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';
import {
  type A2APartToGenAIPartConverter as SubpathA2AToGenAIConverter,
  type GenAIPartToA2APartConverter as SubpathGenAIToA2AConverter,
  toA2APart as subpathToA2APart,
  toGenAIPart as subpathToGenAIPart,
} from '../../src/a2a/index.js';
import {
  toA2ADataPart,
  toA2AFilePart,
  toA2APart,
  toA2AParts,
  toA2ATextPart,
  toGenAIContent,
  toGenAIPart,
  toGenAIPartData,
  toGenAIPartFile,
  toGenAIParts,
  toGenAIPartText,
} from '../../src/a2a/part_converter_utils.js';

describe('part_converter_utils', () => {
  describe('toA2ATextPart', () => {
    it('converts basic text part', () => {
      const genAiPart: GenAIPart = {text: 'hello world'};
      const expected: A2APart = {kind: 'text', text: 'hello world'};
      expect(toA2ATextPart(genAiPart)).toEqual(expected);
    });

    it('converts thought text part', () => {
      const genAiPart = {text: 'thinking...', thought: true};
      const expected: A2APart = {
        kind: 'text',
        text: 'thinking...',
        metadata: {'adk_thought': true},
      };
      expect(toA2ATextPart(genAiPart)).toEqual(expected);
    });
  });

  describe('toA2AFilePart', () => {
    it('converts fileData part', () => {
      const genAiPart: GenAIPart = {
        fileData: {mimeType: 'image/jpeg', fileUri: 'gs://bucket/image.jpg'},
      };
      const expected: A2APart = {
        kind: 'file',
        file: {uri: 'gs://bucket/image.jpg', mimeType: 'image/jpeg'},
        metadata: {},
      };
      expect(toA2AFilePart(genAiPart)).toEqual(expected);
    });

    it('converts inlineData part', () => {
      const genAiPart: GenAIPart = {
        inlineData: {mimeType: 'image/png', data: 'base64data'},
      };
      const expected: A2APart = {
        kind: 'file',
        file: {bytes: 'base64data', mimeType: 'image/png'},
        metadata: {},
      };
      expect(toA2AFilePart(genAiPart)).toEqual(expected);
    });

    it('converts fileData part with videoMetadata', () => {
      const genAiPart: GenAIPart = {
        fileData: {mimeType: 'video/mp4', fileUri: 'gs://bucket/video.mp4'},
        videoMetadata: {
          startOffset: '0s',
          endOffset: '10s',
        },
      };
      const expected: A2APart = {
        kind: 'file',
        file: {uri: 'gs://bucket/video.mp4', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            startOffset: '0s',
            endOffset: '10s',
          },
        },
      };
      expect(toA2AFilePart(genAiPart)).toEqual(expected);
    });

    it('converts inlineData part with videoMetadata', () => {
      const genAiPart: GenAIPart = {
        inlineData: {mimeType: 'video/mp4', data: 'base64video'},
        videoMetadata: {
          fps: 30,
        },
      };
      const expected: A2APart = {
        kind: 'file',
        file: {bytes: 'base64video', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            fps: 30,
          },
        },
      };
      expect(toA2AFilePart(genAiPart)).toEqual(expected);
    });

    it('throws on invalid file part', () => {
      expect(() => toA2AFilePart({text: 'not file'})).toThrow(
        'Not a file part',
      );
    });
  });

  describe('toA2ADataPart', () => {
    it('converts functionCall', () => {
      const genAiPart: GenAIPart = {
        functionCall: {
          id: 'function_call_id',
          name: 'getWeather',
          args: {location: 'London'},
        },
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          id: 'function_call_id',
          name: 'getWeather',
          args: {location: 'London'},
        },
        metadata: {'adk_type': 'function_call'},
      };
      expect(toA2ADataPart(genAiPart)).toEqual(expected);
    });

    it('adds long_running metadata to functionCall if ID matches', () => {
      const genAiPart: GenAIPart = {
        functionCall: {
          id: 'function_call_id',
          name: 'getWeather',
          args: {location: 'London'},
        },
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          id: 'function_call_id',
          name: 'getWeather',
          args: {location: 'London'},
        },
        metadata: {'adk_type': 'function_call', 'adk_is_long_running': true},
      };
      expect(toA2ADataPart(genAiPart, ['function_call_id'])).toEqual(expected);
    });

    it('does not mark functionCall as long-running when ID does not match', () => {
      const genAiPart: GenAIPart = {
        functionCall: {
          id: 'tool-456',
          name: 'getWeather',
          args: {location: 'London'},
        },
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          id: 'tool-456',
          name: 'getWeather',
          args: {location: 'London'},
        },
        metadata: {'adk_type': 'function_call'},
      };
      expect(toA2ADataPart(genAiPart, ['tool-123'])).toEqual(expected);
    });

    it('converts functionResponse', () => {
      const genAiPart: GenAIPart = {
        functionResponse: {
          id: 'function_response_id',
          name: 'getWeather',
          response: {temp: 20},
        },
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          id: 'function_response_id',
          name: 'getWeather',
          response: {temp: 20},
        },
        metadata: {'adk_type': 'function_response'},
      };
      expect(toA2ADataPart(genAiPart)).toEqual(expected);
    });

    it('adds long_running metadata to functionResponse if ID matches', () => {
      const genAiPart: GenAIPart = {
        functionResponse: {
          id: 'function_response_id',
          name: 'getWeather',
          response: {temp: 20},
        },
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          id: 'function_response_id',
          name: 'getWeather',
          response: {temp: 20},
        },
        metadata: {
          'adk_type': 'function_response',
          'adk_is_long_running': true,
        },
      };
      expect(toA2ADataPart(genAiPart, ['function_response_id'])).toEqual(
        expected,
      );
    });

    it('converts executableCode', () => {
      const genAiPart: GenAIPart = {
        executableCode: {code: 'print("hello")', language: Language.PYTHON},
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          code: 'print("hello")',
          language: Language.PYTHON,
        },
        metadata: {'adk_type': 'executable_code'},
      };
      expect(toA2ADataPart(genAiPart)).toEqual(expected);
    });

    it('converts codeExecutionResult', () => {
      const genAiPart: GenAIPart = {
        codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: 'hello'},
      };
      const expected: A2APart = {
        kind: 'data',
        data: {
          outcome: Outcome.OUTCOME_OK,
          output: 'hello',
        },
        metadata: {'adk_type': 'code_execution_result'},
      };
      expect(toA2ADataPart(genAiPart)).toEqual(expected);
    });

    it('returns empty data part on unknown data part type', () => {
      const result = toA2ADataPart({text: 'text'});
      expect(result).toEqual({
        kind: 'data',
        data: {},
        metadata: {},
      });
    });
  });

  describe('toA2APart', () => {
    it('delegates text part', () => {
      const genAiPart: GenAIPart = {text: 'hello'};
      expect(toA2APart(genAiPart)).toEqual({kind: 'text', text: 'hello'});
    });

    it('preserves empty text part as text rather than falling through to data', () => {
      const genAiPart: GenAIPart = {text: ''};
      expect(toA2APart(genAiPart)).toEqual({kind: 'text', text: ''});
    });

    it('delegates fileData part', () => {
      const genAiPart: GenAIPart = {
        fileData: {mimeType: 'image/jpeg', fileUri: 'gs://foo'},
      };
      expect(toA2APart(genAiPart)).toEqual({
        kind: 'file',
        file: {uri: 'gs://foo', mimeType: 'image/jpeg'},
        metadata: {},
      });
    });

    it('delegates inlineData part', () => {
      const genAiPart: GenAIPart = {
        inlineData: {mimeType: 'image/jpeg', data: 'xyz'},
      };
      expect(toA2APart(genAiPart)).toEqual({
        kind: 'file',
        file: {bytes: 'xyz', mimeType: 'image/jpeg'},
        metadata: {},
      });
    });

    it('delegates data part', () => {
      const genAiPart: GenAIPart = {
        functionCall: {id: 'foo', name: 'getWeather', args: {}},
      };
      expect(toA2APart(genAiPart)).toEqual({
        kind: 'data',
        data: {id: 'foo', name: 'getWeather', args: {}},
        metadata: {'adk_type': 'function_call'},
      });
    });
  });

  describe('toA2AParts', () => {
    it('maps an array of parts', () => {
      const genAiParts: GenAIPart[] = [
        {text: 'hello'},
        {
          functionCall: {
            id: 'long_running_function_call_id',
            name: 'getWeather',
            args: {},
          },
        },
      ];
      const expected: A2APart[] = [
        {kind: 'text', text: 'hello'},
        {
          kind: 'data',
          data: {
            id: 'long_running_function_call_id',
            name: 'getWeather',
            args: {},
          },
          metadata: {'adk_type': 'function_call', 'adk_is_long_running': true},
        },
      ];
      expect(toA2AParts(genAiParts, ['long_running_function_call_id'])).toEqual(
        expected,
      );
    });

    it('supports a custom GenAIPartToA2APartConverter returning single, multiple, or undefined parts', () => {
      const customConverter = vi.fn<GenAIPartToA2APartConverter>((part) => {
        if (part.text === 'skip') {
          return undefined;
        }
        if (part.text === 'expand') {
          return [
            {kind: 'text', text: 'expanded-1'},
            {kind: 'text', text: 'expanded-2'},
          ];
        }
        return {kind: 'text', text: `custom:${part.text ?? ''}`};
      });
      const subpathConverter: SubpathGenAIToA2AConverter = customConverter;

      const result = toA2AParts(
        [{text: 'one'}, {text: 'skip'}, {text: 'expand'}],
        [],
        subpathConverter,
      );

      expect(result).toEqual([
        {kind: 'text', text: 'custom:one'},
        {kind: 'text', text: 'expanded-1'},
        {kind: 'text', text: 'expanded-2'},
      ]);
      expect(customConverter).toHaveBeenCalledTimes(3);
      expect(customConverter).toHaveBeenNthCalledWith(1, {text: 'one'});
    });

    it('marks matching custom functionCall and functionResponse data parts as long-running without mutating them', () => {
      const frozenCallData = Object.freeze({
        id: 'call-1',
        name: 'approve',
        args: {},
      });
      const frozenCallMeta = Object.freeze({adk_type: 'function_call'});
      const frozenCallPart: A2APart = Object.freeze({
        kind: 'data',
        data: frozenCallData,
        metadata: frozenCallMeta,
      });
      const frozenResponsePart: A2APart = Object.freeze({
        kind: 'data',
        data: Object.freeze({
          id: 'call-2',
          name: 'approve',
          response: Object.freeze({ok: true}),
        }),
        metadata: Object.freeze({adk_type: 'function_response'}),
      });
      const nonMatchingCallPart: A2APart = Object.freeze({
        kind: 'data',
        data: Object.freeze({id: 'call-3', name: 'other', args: {}}),
        metadata: Object.freeze({adk_type: 'function_call'}),
      });
      const emptyIdCallPart: A2APart = Object.freeze({
        kind: 'data',
        data: Object.freeze({id: '', name: 'emptyId', args: {}}),
        metadata: Object.freeze({adk_type: 'function_call'}),
      });
      const nonFunctionDataPart: A2APart = Object.freeze({
        kind: 'data',
        data: Object.freeze({id: 'call-1'}),
        metadata: Object.freeze({adk_type: 'executable_code'}),
      });

      const customConverter: GenAIPartToA2APartConverter = (part) => {
        if (part.text === 'pair') {
          return [frozenCallPart, frozenResponsePart];
        }
        return [nonMatchingCallPart, emptyIdCallPart, nonFunctionDataPart];
      };

      const result = toA2AParts(
        [{text: 'pair'}, {text: 'other'}],
        ['call-1', 'call-2', ''],
        customConverter,
      );

      expect(result).toEqual([
        {
          kind: 'data',
          data: {id: 'call-1', name: 'approve', args: {}},
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
        {
          kind: 'data',
          data: {id: 'call-2', name: 'approve', response: {ok: true}},
          metadata: {adk_type: 'function_response', adk_is_long_running: true},
        },
        {
          kind: 'data',
          data: {id: 'call-3', name: 'other', args: {}},
          metadata: {adk_type: 'function_call'},
        },
        {
          kind: 'data',
          data: {id: '', name: 'emptyId', args: {}},
          metadata: {adk_type: 'function_call'},
        },
        {
          kind: 'data',
          data: {id: 'call-1'},
          metadata: {adk_type: 'executable_code'},
        },
      ]);
      expect(frozenCallPart.metadata).toEqual({adk_type: 'function_call'});
    });

    it('does not invoke custom GenAIPartToA2APartConverter when input parts are empty', () => {
      const customConverter = vi.fn<GenAIPartToA2APartConverter>();

      expect(toA2AParts([], [], customConverter)).toEqual([]);
      expect(customConverter).not.toHaveBeenCalled();
    });

    it('exports toA2APart publicly so custom converters can delegate unhandled parts', () => {
      expect(rootToA2APart).toBe(toA2APart);
      expect(subpathToA2APart).toBe(toA2APart);

      const customConverter: GenAIPartToA2APartConverter = (part) => {
        if (part.text) {
          return {kind: 'text', text: `custom:${part.text}`};
        }
        return rootToA2APart(part);
      };

      const result = toA2AParts(
        [{text: 'hi'}, {functionCall: {id: 'lr-1', name: 'approve', args: {}}}],
        ['lr-1'],
        customConverter,
      );

      expect(result).toEqual([
        {kind: 'text', text: 'custom:hi'},
        {
          kind: 'data',
          data: {id: 'lr-1', name: 'approve', args: {}},
          metadata: {adk_type: 'function_call', adk_is_long_running: true},
        },
      ]);
    });
  });

  // Now the backward conversions
  describe('toGenAIPartText', () => {
    it('converts to text part', () => {
      const a2aPart: A2ATextPart = {kind: 'text', text: 'hello'};
      const expected: GenAIPart = {text: 'hello', thought: false};
      expect(toGenAIPartText(a2aPart)).toEqual(expected);
    });

    it('converts empty text part', () => {
      const a2aPart: A2ATextPart = {kind: 'text', text: ''};
      const expected: GenAIPart = {text: '', thought: false};
      expect(toGenAIPart(a2aPart)).toEqual(expected);
    });

    it('converts thought text part', () => {
      const a2aPart: A2ATextPart = {
        kind: 'text',
        text: 'thinking...',
        metadata: {'adk_thought': true},
      };
      const expected: GenAIPart = {text: 'thinking...', thought: true};
      expect(toGenAIPartText(a2aPart)).toEqual(expected);
    });
  });

  describe('toGenAIPartFile', () => {
    it('converts from file with bytes', () => {
      const a2aPart: A2AFilePart = {
        kind: 'file',
        file: {bytes: 'data', mimeType: 'image/png'},
      };
      const expected: GenAIPart = {
        inlineData: {mimeType: 'image/png', data: 'data'},
      };
      expect(toGenAIPartFile(a2aPart)).toEqual(expected);
    });

    it('converts from file with uri', () => {
      const a2aPart: A2AFilePart = {
        kind: 'file',
        file: {uri: 'gs://bucket/file', mimeType: 'image/png'},
      };
      const expected: GenAIPart = {
        fileData: {mimeType: 'image/png', fileUri: 'gs://bucket/file'},
      };
      expect(toGenAIPartFile(a2aPart)).toEqual(expected);
    });

    it('converts from file with videoMetadata', () => {
      const a2aPart: A2AFilePart = {
        kind: 'file',
        file: {uri: 'gs://bucket/video.mp4', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            startOffset: '0s',
            endOffset: '10s',
          },
        },
      };
      const expected: GenAIPart = {
        fileData: {fileUri: 'gs://bucket/video.mp4', mimeType: 'video/mp4'},
        videoMetadata: {
          startOffset: '0s',
          endOffset: '10s',
        },
      };
      expect(toGenAIPartFile(a2aPart)).toEqual(expected);
    });

    it('converts from file with bytes and videoMetadata', () => {
      const a2aPart: A2AFilePart = {
        kind: 'file',
        file: {bytes: 'base64video', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            fps: 30,
          },
        },
      };
      const expected: GenAIPart = {
        inlineData: {data: 'base64video', mimeType: 'video/mp4'},
        videoMetadata: {
          fps: 30,
        },
      };
      expect(toGenAIPartFile(a2aPart)).toEqual(expected);
    });

    it('throws if neither uri nor bytes', () => {
      const a2aPart = {kind: 'file', file: {}} as unknown as A2AFilePart;
      expect(() => toGenAIPartFile(a2aPart)).toThrow(
        'Not a file part: {"kind":"file","file":{}}',
      );
    });
  });

  describe('toGenAIPartData', () => {
    it('converts functionCall', () => {
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: {id: 'function_call_id', name: 'foo', args: {}},
        metadata: {'adk_type': 'function_call'},
      };
      const expected: GenAIPart = {
        functionCall: {id: 'function_call_id', name: 'foo', args: {}},
      };
      expect(toGenAIPartData(a2aPart)).toEqual(expected);
    });

    it('converts functionResponse', () => {
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: {id: 'function_response_id', name: 'foo', response: {ok: true}},
        metadata: {'adk_type': 'function_response'},
      };
      const expected: GenAIPart = {
        functionResponse: {
          id: 'function_response_id',
          name: 'foo',
          response: {ok: true},
        },
      };
      expect(toGenAIPartData(a2aPart)).toEqual(expected);
    });

    it('converts executableCode', () => {
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: {
          code: 'print("hi")',
          language: Language.PYTHON,
        },
        metadata: {'adk_type': 'executable_code'},
      };
      const expected: GenAIPart = {
        executableCode: {code: 'print("hi")', language: Language.PYTHON},
      };
      expect(toGenAIPartData(a2aPart)).toEqual(expected);
    });

    it('converts codeExecutionResult', () => {
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: {
          outcome: Outcome.OUTCOME_OK,
          output: 'hi',
        },
        metadata: {'adk_type': 'code_execution_result'},
      };
      const expected: GenAIPart = {
        codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: 'hi'},
      };
      expect(toGenAIPartData(a2aPart)).toEqual(expected);
    });

    it('throws if no data in part', () => {
      const a2aPart = {
        kind: 'data',
      } as unknown as A2ADataPart;
      expect(() => toGenAIPartData(a2aPart)).toThrow('No data in part');
    });

    it('falls back to stringified text if type is unknown', () => {
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: {customData: 123},
      };
      const expected: GenAIPart = {
        text: '{"customData":123}',
      };
      expect(toGenAIPartData(a2aPart)).toEqual(expected);
    });

    it('serializes data part to JSON text when metadata has no adk_type', () => {
      const data = {key: 'value', number: 123};
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data,
        metadata: {other: 'metadata'},
      };
      expect(toGenAIPartData(a2aPart)).toEqual({
        text: JSON.stringify(data),
      });
    });

    it('serializes data part to JSON text when metadata is empty', () => {
      const data = {key: 'value'};
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data,
        metadata: {},
      };
      expect(toGenAIPartData(a2aPart)).toEqual({
        text: JSON.stringify(data),
      });
    });

    it('serializes data part with nested arrays, booleans, null, and unicode to JSON text', () => {
      const complexData = {
        nested: {
          array: [1, 2, {inner: 'value'}],
          boolean: true,
          nullValue: null,
        },
        unicode: 'Hello 世界 🌍',
      };
      const a2aPart: A2ADataPart = {
        kind: 'data',
        data: complexData,
      };
      expect(toGenAIPartData(a2aPart)).toEqual({
        text: JSON.stringify(complexData),
      });
    });
  });

  describe('toGenAIPart', () => {
    it('delegates text', () => {
      const a2aPart: A2APart = {kind: 'text', text: 'hi'};
      expect(toGenAIPart(a2aPart)).toEqual({text: 'hi', thought: false});
    });

    it('delegates file', () => {
      const a2aPart: A2APart = {
        kind: 'file',
        file: {uri: 'gs://hi', mimeType: 'text/plain'},
      };
      expect(toGenAIPart(a2aPart)).toEqual({
        fileData: {fileUri: 'gs://hi', mimeType: 'text/plain'},
      });
    });

    it('delegates data', () => {
      const a2aPart: A2APart = {
        kind: 'data',
        data: {name: 'foo', args: {}},
        metadata: {'adk_type': 'function_call'},
      };
      expect(toGenAIPart(a2aPart)).toEqual({
        functionCall: {name: 'foo', args: {}},
      });
    });

    it('throws on unknown kind', () => {
      const a2aPart = {kind: 'unknown'} as unknown as A2APart;
      expect(() => toGenAIPart(a2aPart)).toThrow('Unknown part kind');
    });
  });

  describe('toGenAIParts', () => {
    it('maps array of parts', () => {
      const a2aParts: A2APart[] = [
        {kind: 'text', text: 'hi'},
        {
          kind: 'data',
          data: {name: 'foo', args: {}},
          metadata: {'adk_type': 'function_call'},
        },
      ];
      const expected: GenAIPart[] = [
        {text: 'hi', thought: false},
        {functionCall: {name: 'foo', args: {}}},
      ];
      expect(toGenAIParts(a2aParts)).toEqual(expected);
    });

    it('supports a custom A2APartToGenAIPartConverter returning single, multiple, or undefined parts', () => {
      const customConverter: A2APartToGenAIPartConverter = vi.fn((part) => {
        if (part.kind === 'text' && part.text === 'skip') {
          return undefined;
        }
        if (part.kind === 'text' && part.text === 'expand') {
          return [{text: 'first'}, {text: 'second'}];
        }
        return {text: 'converted'};
      });
      const subpathConverter: SubpathA2AToGenAIConverter = customConverter;

      const result = toGenAIParts(
        [
          {kind: 'text', text: 'one'},
          {kind: 'text', text: 'skip'},
          {kind: 'text', text: 'expand'},
        ],
        subpathConverter,
      );

      expect(result).toEqual([
        {text: 'converted'},
        {text: 'first'},
        {text: 'second'},
      ]);
      expect(customConverter).toHaveBeenCalledTimes(3);
    });

    it('does not invoke custom A2APartToGenAIPartConverter when input parts are empty', () => {
      const customConverter = vi.fn<A2APartToGenAIPartConverter>();

      expect(toGenAIParts([], customConverter)).toEqual([]);
      expect(customConverter).not.toHaveBeenCalled();
    });

    it('exports toGenAIPart publicly so custom converters can delegate unhandled parts', () => {
      expect(rootToGenAIPart).toBe(toGenAIPart);
      expect(subpathToGenAIPart).toBe(toGenAIPart);

      const customConverter: A2APartToGenAIPartConverter = (part) => {
        if (part.kind === 'data' && 'custom' in part.data) {
          return {text: `custom:${String(part.data['custom'])}`};
        }
        return rootToGenAIPart(part);
      };

      const result = toGenAIParts(
        [
          {kind: 'data', data: {custom: 'tag'}},
          {kind: 'text', text: 'standard'},
        ],
        customConverter,
      );

      expect(result).toEqual([
        {text: 'custom:tag'},
        {text: 'standard', thought: false},
      ]);
    });
  });

  describe('toGenAIContent', () => {
    it('preserves user and model roles from A2A message', () => {
      const userMessage: Message = {
        kind: 'message',
        messageId: 'msg-user',
        role: 'user',
        parts: [{kind: 'text', text: 'hi'}],
      };
      const agentMessage: Message = {
        kind: 'message',
        messageId: 'msg-agent',
        role: 'agent',
        parts: [{kind: 'text', text: 'hello'}],
      };

      expect(toGenAIContent(userMessage)).toEqual({
        role: 'user',
        parts: [{text: 'hi', thought: false}],
      });
      expect(toGenAIContent(agentMessage)).toEqual({
        role: 'model',
        parts: [{text: 'hello', thought: false}],
      });
    });

    it('forwards custom A2APartToGenAIPartConverter and flattens or skips parts', () => {
      const customConverter: A2APartToGenAIPartConverter = (part) => {
        if (part.kind === 'text' && part.text === 'drop') {
          return undefined;
        }
        if (part.kind === 'text' && part.text === 'split') {
          return [{text: 'a'}, {text: 'b'}];
        }
        return {text: 'kept'};
      };
      const message: Message = {
        kind: 'message',
        messageId: 'msg-custom',
        role: 'user',
        parts: [
          {kind: 'text', text: 'drop'},
          {kind: 'text', text: 'split'},
          {kind: 'text', text: 'keep'},
        ],
      };

      expect(toGenAIContent(message, customConverter)).toEqual({
        role: 'user',
        parts: [{text: 'a'}, {text: 'b'}, {text: 'kept'}],
      });
    });

    it('returns empty parts without calling custom converter when message parts are empty', () => {
      const customConverter = vi.fn<A2APartToGenAIPartConverter>();
      const message: Message = {
        kind: 'message',
        messageId: 'msg-empty',
        role: 'agent',
        parts: [],
      };

      expect(toGenAIContent(message, customConverter)).toEqual({
        role: 'model',
        parts: [],
      });
      expect(customConverter).not.toHaveBeenCalled();
    });

    it('returns empty parts when custom converter skips all message parts', () => {
      const message: Message = {
        kind: 'message',
        messageId: 'msg-all-skipped',
        role: 'user',
        parts: [{kind: 'text', text: 'skip-me'}],
      };

      expect(toGenAIContent(message, () => undefined)).toEqual({
        role: 'user',
        parts: [],
      });
    });

    it('preserves signature-only parts in toGenAIContent without throwing', () => {
      const message: Message = {
        kind: 'message',
        messageId: 'msg-sig-only',
        role: 'agent',
        parts: [
          {
            kind: 'data',
            data: {},
            metadata: {
              adk_type: 'thought_signature',
              adk_thought_signature: 'opaque-signature-only',
            },
          },
        ],
      };

      expect(toGenAIContent(message)).toEqual({
        role: 'model',
        parts: [{thoughtSignature: 'opaque-signature-only'}],
      });
    });
  });

  describe('end-to-end conversion', () => {
    it('toA2APart(toGenAIPart(part)) equals part for text', () => {
      const a2aPart: A2APart = {kind: 'text', text: 'hello'};
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for thought text', () => {
      const a2aPart: A2APart = {
        kind: 'text',
        text: 'thinking...',
        metadata: {'adk_thought': true},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for file base64', () => {
      const a2aPart: A2APart = {
        kind: 'file',
        file: {bytes: 'base64data', mimeType: 'image/png'},
        metadata: {},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for file uri', () => {
      const a2aPart: A2APart = {
        kind: 'file',
        file: {uri: 'gs://bucket/image.jpg', mimeType: 'image/jpeg'},
        metadata: {},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for file with videoMetadata', () => {
      const a2aPart: A2APart = {
        kind: 'file',
        file: {uri: 'gs://bucket/video.mp4', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            startOffset: '0s',
            endOffset: '10s',
          },
        },
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for file base64 with videoMetadata', () => {
      const a2aPart: A2APart = {
        kind: 'file',
        file: {bytes: 'base64video', mimeType: 'video/mp4'},
        metadata: {
          'adk_video_metadata': {
            fps: 30,
          },
        },
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for functionCall', () => {
      const a2aPart: A2APart = {
        kind: 'data',
        data: {name: 'getWeather', args: {location: 'London'}},
        metadata: {'adk_type': 'function_call'},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for functionResponse', () => {
      const a2aPart: A2APart = {
        kind: 'data',
        data: {name: 'getWeather', response: {temp: 20}},
        metadata: {'adk_type': 'function_response'},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for executableCode', () => {
      const a2aPart: A2APart = {
        kind: 'data',
        data: {
          code: 'print("hello")',
          language: Language.PYTHON,
        },
        metadata: {'adk_type': 'executable_code'},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('toA2APart(toGenAIPart(part)) equals part for codeExecutionResult', () => {
      const a2aPart: A2APart = {
        kind: 'data',
        data: {
          outcome: Outcome.OUTCOME_OK,
          output: 'hello',
        },
        metadata: {'adk_type': 'code_execution_result'},
      };
      expect(toA2APart(toGenAIPart(a2aPart))).toEqual(a2aPart);
    });

    it('preserves thoughtSignature across GenAI -> A2A -> GenAI round trips for all part types', () => {
      const cases: Array<{input: GenAIPart; expectedRoundTrip: GenAIPart}> = [
        {
          input: {
            functionCall: {id: 'call-1', name: 'lookup', args: {key: 'x'}},
            thoughtSignature: 'opaque-signature-call',
          },
          expectedRoundTrip: {
            functionCall: {id: 'call-1', name: 'lookup', args: {key: 'x'}},
            thoughtSignature: 'opaque-signature-call',
          },
        },
        {
          input: {
            functionResponse: {id: 'call-1', name: 'lookup', response: {ok: 1}},
            thoughtSignature: 'opaque-signature-response',
          },
          expectedRoundTrip: {
            functionResponse: {id: 'call-1', name: 'lookup', response: {ok: 1}},
            thoughtSignature: 'opaque-signature-response',
          },
        },
        {
          input: {
            executableCode: {code: 'print(1)', language: Language.PYTHON},
            thoughtSignature: 'opaque-signature-code',
          },
          expectedRoundTrip: {
            executableCode: {code: 'print(1)', language: Language.PYTHON},
            thoughtSignature: 'opaque-signature-code',
          },
        },
        {
          input: {
            codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: '1'},
            thoughtSignature: 'opaque-signature-result',
          },
          expectedRoundTrip: {
            codeExecutionResult: {outcome: Outcome.OUTCOME_OK, output: '1'},
            thoughtSignature: 'opaque-signature-result',
          },
        },
        {
          input: {
            text: 'thinking summary',
            thoughtSignature: 'opaque-signature-text',
          },
          expectedRoundTrip: {
            text: 'thinking summary',
            thought: false,
            thoughtSignature: 'opaque-signature-text',
          },
        },
        {
          input: {
            text: 'internal reasoning',
            thought: true,
            thoughtSignature: 'opaque-signature-thought-text',
          },
          expectedRoundTrip: {
            text: 'internal reasoning',
            thought: true,
            thoughtSignature: 'opaque-signature-thought-text',
          },
        },
        {
          input: {
            text: '',
            thoughtSignature: 'opaque-signature-empty-text',
          },
          expectedRoundTrip: {
            text: '',
            thought: false,
            thoughtSignature: 'opaque-signature-empty-text',
          },
        },
        {
          input: {
            fileData: {
              fileUri: 'gs://bucket/video.mp4',
              mimeType: 'video/mp4',
            },
            videoMetadata: {fps: 24},
            thoughtSignature: 'opaque-signature-file-uri',
          },
          expectedRoundTrip: {
            fileData: {
              fileUri: 'gs://bucket/video.mp4',
              mimeType: 'video/mp4',
            },
            videoMetadata: {fps: 24},
            thoughtSignature: 'opaque-signature-file-uri',
          },
        },
        {
          input: {
            inlineData: {data: 'aGVsbG8=', mimeType: 'image/png'},
            thoughtSignature: 'opaque-signature-inline',
          },
          expectedRoundTrip: {
            inlineData: {data: 'aGVsbG8=', mimeType: 'image/png'},
            thoughtSignature: 'opaque-signature-inline',
          },
        },
        {
          input: {
            thoughtSignature: 'opaque-signature-only',
          },
          expectedRoundTrip: {
            thoughtSignature: 'opaque-signature-only',
          },
        },
        {
          input: {
            thought: true,
            thoughtSignature: 'opaque-signature-thought-only',
          },
          expectedRoundTrip: {
            thought: true,
            thoughtSignature: 'opaque-signature-thought-only',
          },
        },
      ];

      for (const {input, expectedRoundTrip} of cases) {
        const wire = toA2APart(input);
        expect(wire.metadata?.['adk_thought_signature']).toBe(
          input.thoughtSignature,
        );
        expect(toGenAIPart(wire)).toEqual(expectedRoundTrip);
        expect(toA2APart(toGenAIPart(wire))).toEqual(wire);
      }
    });

    it('preserves thoughtSignature alongside long-running metadata on functionCall', () => {
      const part: GenAIPart = {
        functionCall: {id: 'lr-1', name: 'approve', args: {}},
        thoughtSignature: 'sig-lr',
      };
      const wire = toA2APart(part, ['lr-1']);
      expect(wire).toEqual({
        kind: 'data',
        data: {id: 'lr-1', name: 'approve', args: {}},
        metadata: {
          adk_type: 'function_call',
          adk_is_long_running: true,
          adk_thought_signature: 'sig-lr',
        },
      });
      expect(toGenAIPart(wire)).toEqual(part);
    });

    it('ignores non-string or empty adk_thought_signature metadata values', () => {
      for (const badValue of ['', 123, true, {nested: 'sig'}, null]) {
        expect(
          toGenAIPart({
            kind: 'text',
            text: 'hello',
            metadata: {adk_thought_signature: badValue},
          }),
        ).toEqual({text: 'hello', thought: false});

        expect(
          toGenAIPart({
            kind: 'data',
            data: {id: 'c1', name: 'fn', args: {}},
            metadata: {
              adk_type: 'function_call',
              adk_thought_signature: badValue,
            },
          }),
        ).toEqual({functionCall: {id: 'c1', name: 'fn', args: {}}});

        expect(
          toGenAIPart({
            kind: 'data',
            data: {},
            metadata: {
              adk_type: 'thought_signature',
              adk_thought_signature: badValue,
            },
          }),
        ).toEqual({text: '{}'});
      }
    });
  });
});
