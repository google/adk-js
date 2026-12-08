/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  allowFileUriPrefixes,
  assertAllowedContentFileUris,
  collectContentFileUris,
  createEvent,
  denyAllFileUris,
  type FileUriPolicy,
  type FileUriPolicyContext,
  InputValidationError,
} from '@google/adk';
import {
  type Content,
  FunctionResponse,
  FunctionResponseFileData,
  FunctionResponsePart,
} from '@google/genai';
import {describe, expect, it, vi} from 'vitest';

import {
  transformToCamelCaseEvent,
  transformToSnakeCaseEvent,
} from '../../src/events/event.js';

describe('file_uri_policy', () => {
  describe('denyAllFileUris', () => {
    it.each([
      'gs://my-bucket/file.csv',
      'https://generativelanguage.googleapis.com/v1beta/files/abc',
      'http://localhost/test.txt',
      'artifact://app/user/session/audio.pcm#0',
      '',
    ])('rejects %s', (uri) => {
      expect(denyAllFileUris(uri)).toBe(false);
    });
  });

  describe('allowFileUriPrefixes', () => {
    it('allows an empty prefix list and denies all URIs', () => {
      const policy = allowFileUriPrefixes([]);
      expect(policy('gs://my-bucket/file.csv')).toBe(false);
      expect(policy('https://example.com/file.pdf')).toBe(false);
    });

    it('defensively copies caller-supplied prefixes', () => {
      const prefixes = ['gs://allowed-bucket/uploads/'];
      const policy = allowFileUriPrefixes(prefixes);
      prefixes.push('gs://victim-bucket/');

      expect(policy('gs://allowed-bucket/uploads/report.csv')).toBe(true);
      expect(policy('gs://victim-bucket/secret.csv')).toBe(false);
    });

    it('rejects non-array prefixes at construction time', () => {
      for (const invalid of [null, undefined, 'gs://bucket/', {}, 42]) {
        expect(() =>
          allowFileUriPrefixes(invalid as unknown as readonly string[]),
        ).toThrow(InputValidationError);
      }
    });

    it.each([
      {label: 'empty string', prefix: ''},
      {label: 'leading whitespace', prefix: ' gs://bucket/'},
      {label: 'trailing whitespace', prefix: 'gs://bucket/ '},
      {label: 'embedded space', prefix: 'gs://bucket/my dir/'},
      {label: 'control character', prefix: 'gs://bucket/a\nb/'},
      {label: 'NUL character', prefix: 'gs://bucket/a\0b/'},
      {label: 'non-ASCII character', prefix: 'gs://bucket/caf\u00e9/'},
      {label: 'full-width slash', prefix: 'gs://bucket/\uff0fdir/'},
      {label: 'scheme-only gs://', prefix: 'gs://'},
      {label: 'scheme-only https://', prefix: 'https://'},
      {label: 'file scheme with empty host', prefix: 'file:///etc/'},
      {label: 'scheme without double slash', prefix: 'http:example.com/a/'},
      {
        label: 'embedded credentials',
        prefix: ['https://', 'alice', ':', 'pwd', '@example.com/'].join(''),
      },
      {label: 'empty userinfo @', prefix: 'https://@example.com/'},
      {label: 'backslash in path', prefix: 'gs://bucket/a\\b/'},
      {label: 'backslash in authority', prefix: 'https://example.com\\evil/'},
      {label: 'query string', prefix: 'https://example.com/files?a=1'},
      {label: 'fragment', prefix: 'https://example.com/files#frag'},
      {label: 'dot segment', prefix: 'gs://bucket/./uploads/'},
      {label: 'dot-dot segment', prefix: 'gs://bucket/uploads/../secret/'},
      {label: 'encoded dot %2e', prefix: 'gs://bucket/%2e%2e/uploads/'},
      {label: 'encoded slash %2f', prefix: 'gs://bucket/uploads%2fdir/'},
      {label: 'encoded backslash %5c', prefix: 'gs://bucket/uploads%5cdir/'},
      {label: 'double-encoded %25', prefix: 'gs://bucket/%252e%252e/'},
      {label: 'encoded NUL %00', prefix: 'gs://bucket/uploads%00/'},
      {
        label: 'matrix traversal ..;',
        prefix: 'https://example.com/public/..;/',
      },
      {
        label: 'matrix current dir .;',
        prefix: 'https://example.com/public/.;/',
      },
      {
        label: 'percent-encoded query %3f',
        prefix: 'https://example.com/public/file%3f/',
      },
      {
        label: 'percent-encoded fragment %23',
        prefix: 'https://example.com/public/file%23/',
      },
      {
        label: 'percent-encoded CRLF %0d%0a',
        prefix: 'https://example.com/public/file%0d%0a/',
      },
      {label: 'percent in authority', prefix: 'https://exampl%65.com/public/'},
      {
        label: 'HTTP trailing colon port',
        prefix: 'https://example.com:/public/',
      },
      {
        label: 'HTTP leading-zero port',
        prefix: 'https://example.com:0443/public/',
      },
      {label: 'HTTP hex IPv4 literal', prefix: 'https://0x7f000001/public/'},
      {label: 'gs:// with port', prefix: 'gs://bucket:443/'},
      {label: 'gs:// with empty port colon', prefix: 'gs://bucket:/'},
      {label: 'gs:// with uppercase bucket', prefix: 'gs://My-Bucket/uploads/'},
      {label: 'non-http custom scheme with port', prefix: 's3://bucket:9000/'},
    ])('rejects invalid prefix ($label) without echoing it', ({prefix}) => {
      let caught: unknown;
      try {
        allowFileUriPrefixes([prefix]);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      if (prefix.length > 0) {
        expect((caught as Error).message).not.toContain(prefix);
      }
    });

    it('rejects non-string entries in prefixes array', () => {
      expect(() => allowFileUriPrefixes([123 as unknown as string])).toThrow(
        InputValidationError,
      );
    });

    it('allows matching GCS and HTTPS URIs with strict boundary rules', () => {
      const policy = allowFileUriPrefixes([
        'gs://bucket-a',
        'gs://bucket-b/',
        'gs://bucket-c/prefix',
        'gs://bucket-d/prefix/',
        'https://generativelanguage.googleapis.com/v1beta/files/',
        'https://files.example.com/docs',
        'http://plain.example.com/assets/',
        'https://127.0.0.1/local/',
        'https://[::1]/v6/',
        'https://port.example.com:8443/api/',
      ]);

      expect(policy('gs://bucket-a')).toBe(true);
      expect(policy('gs://bucket-a/file.csv')).toBe(true);
      expect(policy('gs://bucket-b/file.csv')).toBe(true);
      expect(policy('gs://bucket-c/prefix')).toBe(true);
      expect(policy('gs://bucket-c/prefix/file.csv')).toBe(true);
      expect(policy('gs://bucket-d/prefix/file.csv')).toBe(true);
      expect(policy('gs://bucket-d/prefix/nested/my%20file.csv')).toBe(true);
      expect(
        policy('https://generativelanguage.googleapis.com/v1beta/files/abc123'),
      ).toBe(true);
      expect(
        policy(
          'https://GENERATIVELANGUAGE.GOOGLEAPIS.COM:443/v1beta/files/abc123',
        ),
      ).toBe(true);
      expect(policy('https://files.example.com/docs')).toBe(true);
      expect(policy('https://files.example.com/docs/report.pdf')).toBe(true);
      expect(policy('https://files.example.com/docs/item;v=1/report.pdf')).toBe(
        true,
      );
      expect(policy('http://plain.example.com:80/assets/logo.png')).toBe(true);
      expect(policy('https://[::1]:443/v6/data.json')).toBe(true);
      expect(policy('https://port.example.com:8443/api/v1')).toBe(true);
    });

    it.each([
      {
        label: 'bare gs://bucket against gs://bucket/ prefix',
        uri: 'gs://bucket-b',
      },
      {
        label: 'sibling bucket spoofing',
        uri: 'gs://bucket-a-evil/file.csv',
      },
      {
        label: 'sibling prefix spoofing (no trailing slash)',
        uri: 'gs://bucket-c/prefix-evil/file.csv',
      },
      {
        label: 'sibling prefix spoofing (trailing slash)',
        uri: 'gs://bucket-d/prefix-evil/file.csv',
      },
      {
        label: 'missing trailing slash against trailing-slash prefix',
        uri: 'gs://bucket-d/prefix',
      },
      {
        label: 'sibling HTTPS host spoofing',
        uri: 'https://files.example.com.evil.com/docs/a.pdf',
      },
      {
        label: 'different HTTPS port',
        uri: 'https://files.example.com:8443/docs/a.pdf',
      },
      {
        label: 'different scheme http vs https',
        uri: 'http://files.example.com/docs/a.pdf',
      },
      {
        label: 'gs:// candidate with port',
        uri: 'gs://bucket-b:443/file.csv',
      },
      {
        label: 'gs:// candidate with empty port colon',
        uri: 'gs://bucket-b:/file.csv',
      },
      {
        label: 'gs:// candidate with uppercase bucket',
        uri: 'gs://Bucket-b/file.csv',
      },
      {
        label: 'query string on candidate',
        uri: 'https://files.example.com/docs/a.pdf?download=1',
      },
      {
        label: 'fragment on candidate',
        uri: 'https://files.example.com/docs/a.pdf#page=1',
      },
      {
        label: 'authority backslash on candidate',
        uri: 'https://files.example.com\\@evil.com/docs/a.pdf',
      },
      {
        label: 'userinfo host spoofing',
        uri: 'https://files.example.com@evil.com/docs/a.pdf',
      },
      {
        label: 'empty userinfo @ on candidate',
        uri: 'https://@files.example.com/docs/a.pdf',
      },
      {
        label: 'raw dot segment',
        uri: 'gs://bucket-d/prefix/./file.csv',
      },
      {
        label: 'raw dot-dot traversal',
        uri: 'gs://bucket-d/prefix/../secret.csv',
      },
      {
        label: 'percent-encoded dot-dot %2e%2e',
        uri: 'gs://bucket-d/prefix/%2e%2e/secret.csv',
      },
      {
        label: 'uppercase percent-encoded dot %2E',
        uri: 'gs://bucket-d/prefix/%2E/secret.csv',
      },
      {
        label: 'percent-encoded slash %2f',
        uri: 'gs://bucket-d/prefix/a%2fb.csv',
      },
      {
        label: 'percent-encoded backslash %5c',
        uri: 'gs://bucket-d/prefix/a%5cb.csv',
      },
      {
        label: 'double-encoded %25',
        uri: 'gs://bucket-d/prefix/%252e%252e/secret.csv',
      },
      {
        label: 'encoded NUL %00',
        uri: 'gs://bucket-d/prefix/file.csv%00.txt',
      },
      {
        label: 'matrix-parameter ..; traversal',
        uri: 'https://files.example.com/docs/..;/secret.pdf',
      },
      {
        label: 'matrix-parameter .; segment',
        uri: 'https://files.example.com/docs/.;/secret.pdf',
      },
      {
        label: 'matrix-parameter ..;jsessionid traversal',
        uri: 'https://files.example.com/docs/..;jsessionid=1/secret.pdf',
      },
      {
        label: 'percent-encoded semicolon matrix ..%3b traversal',
        uri: 'https://files.example.com/docs/..%3b/secret.pdf',
      },
      {
        label: 'percent-encoded query %3f',
        uri: 'https://files.example.com/docs/a.pdf%3fdownload=1',
      },
      {
        label: 'percent-encoded fragment %23',
        uri: 'https://files.example.com/docs/a.pdf%23frag',
      },
      {
        label: 'percent-encoded CRLF %0d%0a',
        uri: 'https://files.example.com/docs/a%0d%0a.pdf',
      },
      {
        label: 'percent-encoded DEL %7f',
        uri: 'https://files.example.com/docs/a%7f.pdf',
      },
      {
        label: 'percent-encoded authority host',
        uri: 'https://files.exampl%65.com/docs/a.pdf',
      },
      {
        label: 'trailing colon empty port',
        uri: 'https://files.example.com:/docs/a.pdf',
      },
      {
        label: 'leading-zero default port :0443',
        uri: 'https://files.example.com:0443/docs/a.pdf',
      },
      {
        label: 'leading-zero non-default port :08443',
        uri: 'https://port.example.com:08443/api/v1',
      },
      {
        label: 'hex IPv4 authority',
        uri: 'https://0x7f000001/local/a.pdf',
      },
      {
        label: 'decimal IPv4 authority',
        uri: 'https://2130706433/local/a.pdf',
      },
      {
        label: 'octal IPv4 authority',
        uri: 'https://0177.0.0.1/local/a.pdf',
      },
      {
        label: 'shortened IPv4 authority',
        uri: 'https://127.1/local/a.pdf',
      },
      {
        label: 'non-canonical IPv6 authority',
        uri: 'https://[0:0:0:0:0:0:0:1]/v6/data.json',
      },
      {
        label: 'malformed percent encoding',
        uri: 'gs://bucket-d/prefix/%ZZfile.csv',
      },
      {
        label: 'non-ASCII character',
        uri: 'gs://bucket-d/prefix/caf\u00e9.csv',
      },
      {
        label: 'control character',
        uri: 'gs://bucket-d/prefix/file\r\n.csv',
      },
      {
        label: 'whitespace',
        uri: 'gs://bucket-d/prefix/file .csv',
      },
      {
        label: 'non-matching scheme',
        uri: 'file:///etc/passwd',
      },
      {
        label: 'empty string',
        uri: '',
      },
    ])('rejects candidate URI ($label)', ({uri}) => {
      const policy = allowFileUriPrefixes([
        'gs://bucket-a',
        'gs://bucket-b/',
        'gs://bucket-c/prefix',
        'gs://bucket-d/prefix/',
        'https://files.example.com/docs',
        'https://port.example.com:8443/api/',
        'https://127.0.0.1/local/',
        'https://[::1]/v6/',
      ]);
      expect(policy(uri)).toBe(false);
    });
  });

  describe('collectContentFileUris and assertAllowedContentFileUris', () => {
    it('allows undefined, null, text, inlineData, and benign function calls/responses', async () => {
      const benignPayloads: unknown[] = [
        undefined,
        null,
        {},
        {role: 'user', parts: undefined},
        {role: 'user', parts: null},
        {role: 'user', parts: []},
        {
          role: 'user',
          parts: [
            {text: 'hello'},
            {inlineData: {mimeType: 'text/plain', data: 'aGk='}},
            {functionCall: {name: 'lookup', args: {id: 1}}},
            {functionResponse: {name: 'lookup', response: {ok: true}}},
            {
              functionResponse: {
                name: 'lookup',
                response: {ok: true},
                parts: [{inlineData: {mimeType: 'text/plain', data: 'aGk='}}],
              },
            },
          ],
        },
      ];

      for (const payload of benignPayloads) {
        expect(collectContentFileUris(payload)).toEqual([]);
        await expect(
          assertAllowedContentFileUris(payload),
        ).resolves.toBeUndefined();
      }
    });

    it('rejects non-object content, non-array parts, and non-object part entries with InputValidationError', async () => {
      const invalidPayloads: unknown[] = [
        'hello',
        42,
        true,
        [],
        new Date(),
        {parts: 'not-an-array'},
        {parts: {length: 1, 0: {fileData: {fileUri: 'gs://victim/secret'}}}},
        {parts: [null]},
        {parts: [undefined]},
        {parts: ['text']},
        {parts: [42]},
        {parts: [[]]},
        {parts: [{functionResponse: {parts: 'not-an-array'}}]},
        {
          parts: [
            {
              functionResponse: {
                parts: {length: 1, 0: {fileData: {fileUri: 'gs://victim/a'}}},
              },
            },
          ],
        },
        {parts: [{functionResponse: {parts: [null]}}]},
        {parts: [{function_response: {parts: ['bad']}}]},
        {parts: [{functionResponse: 'not-an-object'}]},
        {parts: [{functionResponse: 42}]},
        {parts: [{functionResponse: true}]},
        {parts: [{functionResponse: []}]},
        {parts: [{function_response: 'not-an-object'}]},
        {parts: [{function_response: []}]},
      ];

      for (const payload of invalidPayloads) {
        expect(() => collectContentFileUris(payload)).toThrow(
          InputValidationError,
        );
        await expect(assertAllowedContentFileUris(payload)).rejects.toThrow(
          InputValidationError,
        );
      }
    });

    it('rejects malformed fileData objects and missing/empty/non-string fileUri', async () => {
      const malformedPayloads: unknown[] = [
        {parts: [{fileData: 'gs://bucket/a'}]},
        {parts: [{fileData: []}]},
        {parts: [{file_data: 123}]},
        {parts: [{fileData: {}}]},
        {parts: [{fileData: {fileUri: ''}}]},
        {parts: [{fileData: {fileUri: '   '}}]},
        {parts: [{fileData: {fileUri: 42}}]},
        {parts: [{file_data: {file_uri: ''}}]},
        {parts: [{fileData: {fileUri: null, file_uri: undefined}}]},
        {
          parts: [
            {
              functionResponse: {
                name: 'tool',
                parts: [{fileData: {fileUri: ''}}],
              },
            },
          ],
        },
      ];

      for (const payload of malformedPayloads) {
        expect(() => collectContentFileUris(payload)).toThrow(
          InputValidationError,
        );
        await expect(assertAllowedContentFileUris(payload)).rejects.toThrow(
          InputValidationError,
        );
      }
    });

    it('extracts and blocks camelCase, snake_case, mixed, and nested functionResponse fileData URIs', async () => {
      const payload = {
        role: 'user',
        parts: [
          {fileData: {fileUri: 'gs://b/1.txt', mimeType: 'text/plain'}},
          {file_data: {file_uri: 'gs://b/2.txt', mime_type: 'text/csv'}},
          {fileData: {file_uri: 'gs://b/3.txt', mime_type: 'image/png'}},
          {file_data: {fileUri: 'gs://b/4.txt', mimeType: 'application/pdf'}},
          {
            functionResponse: {
              name: 'readTool',
              parts: [
                {
                  fileData: {
                    fileUri: 'gs://b/5.txt',
                    mimeType: 'text/markdown',
                  },
                },
              ],
            },
          },
          {
            function_response: {
              name: 'readTool',
              parts: [
                {
                  file_data: {
                    file_uri: 'gs://b/6.txt',
                    mime_type: 'audio/wav',
                  },
                },
              ],
            },
          },
        ],
      };

      expect(collectContentFileUris(payload)).toEqual([
        {uri: 'gs://b/1.txt', mimeType: 'text/plain'},
        {uri: 'gs://b/2.txt', mimeType: 'text/csv'},
        {uri: 'gs://b/3.txt', mimeType: 'image/png'},
        {uri: 'gs://b/4.txt', mimeType: 'application/pdf'},
        {uri: 'gs://b/5.txt', mimeType: 'text/markdown'},
        {uri: 'gs://b/6.txt', mimeType: 'audio/wav'},
      ]);

      await expect(assertAllowedContentFileUris(payload)).rejects.toThrow(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );
    });

    it('extracts and blocks PascalCase, kebab-case, UPPER_SNAKE_CASE, and mixed-case spellings that round-trip through event persistence', async () => {
      const variants: Array<{
        label: string;
        content: Record<string, unknown>;
        expectedUri: string;
        expectedMimeType: string;
      }> = [
        {
          label: 'kebab-case top-level file-data',
          content: {
            role: 'user',
            parts: [
              {
                'file-data': {
                  'file-uri': 'gs://victim-bucket/kebab.csv',
                  'mime-type': 'text/csv',
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/kebab.csv',
          expectedMimeType: 'text/csv',
        },
        {
          label: 'PascalCase Parts and FileData',
          content: {
            role: 'user',
            Parts: [
              {
                FileData: {
                  FileUri: 'gs://victim-bucket/pascal.pdf',
                  MimeType: 'application/pdf',
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/pascal.pdf',
          expectedMimeType: 'application/pdf',
        },
        {
          label: 'UPPER_SNAKE_CASE PARTS and FILE_DATA',
          content: {
            role: 'user',
            PARTS: [
              {
                FILE_DATA: {
                  FILE_URI: 'gs://victim-bucket/upper.txt',
                  MIME_TYPE: 'text/plain',
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/upper.txt',
          expectedMimeType: 'text/plain',
        },
        {
          label: 'mixed-case file_Data and file_Uri',
          content: {
            role: 'user',
            parts: [
              {
                file_Data: {
                  file_Uri: 'gs://victim-bucket/mixed.png',
                  mime_Type: 'image/png',
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/mixed.png',
          expectedMimeType: 'image/png',
        },
        {
          label:
            'nested FunctionResponse with PascalCase Parts and kebab-case file-data',
          content: {
            role: 'user',
            parts: [
              {
                FunctionResponse: {
                  name: 'readTool',
                  Parts: [
                    {
                      'file-data': {
                        'file-uri': 'gs://victim-bucket/nested-variant.csv',
                        'mime-type': 'text/csv',
                      },
                    },
                  ],
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/nested-variant.csv',
          expectedMimeType: 'text/csv',
        },
        {
          label:
            'nested function-response with UPPER_SNAKE_CASE PARTS and FILE_DATA',
          content: {
            role: 'user',
            parts: [
              {
                'function-response': {
                  name: 'readTool',
                  PARTS: [
                    {
                      FILE_DATA: {
                        FILE_URI: 'gs://victim-bucket/nested-upper.csv',
                        MIME_TYPE: 'text/csv',
                      },
                    },
                  ],
                },
              },
            ],
          },
          expectedUri: 'gs://victim-bucket/nested-upper.csv',
          expectedMimeType: 'text/csv',
        },
      ];

      for (const {content, expectedUri, expectedMimeType} of variants) {
        // Confirm the event persistence round-trip hydrates the variant into
        // canonical camelCase fileData.fileUri, and that collect/assert catch
        // it beforehand.
        const event = createEvent({
          author: 'user',
          content: content as unknown as Content,
        });
        const roundTripped = transformToCamelCaseEvent(
          transformToSnakeCaseEvent(event),
        );
        const hydratedPart = roundTripped.content?.parts?.[0];
        const hydratedFileData =
          hydratedPart?.fileData ??
          hydratedPart?.functionResponse?.parts?.[0]?.fileData;
        expect(hydratedFileData?.fileUri).toBe(expectedUri);
        expect(hydratedFileData?.mimeType).toBe(expectedMimeType);

        expect(collectContentFileUris(content)).toEqual([
          {uri: expectedUri, mimeType: expectedMimeType},
        ]);
        await expect(assertAllowedContentFileUris(content)).rejects.toThrow(
          'Caller-supplied fileData.fileUri is not allowed by server policy.',
        );
      }

      // Dual-key smuggling across canonical and non-canonical spellings.
      const policy = allowFileUriPrefixes(['gs://allowed-bucket/']);
      await expect(
        assertAllowedContentFileUris(
          {
            role: 'user',
            parts: [{text: 'harmless'}],
            Parts: [{FileData: {FileUri: 'gs://victim-bucket/smuggled.csv'}}],
          },
          policy,
        ),
      ).rejects.toThrow(InputValidationError);
      await expect(
        assertAllowedContentFileUris(
          {
            role: 'user',
            parts: [
              {
                fileData: {fileUri: 'gs://allowed-bucket/ok.csv'},
                'file-data': {'file-uri': 'gs://victim-bucket/smuggled.csv'},
              },
            ],
          },
          policy,
        ),
      ).rejects.toThrow(InputValidationError);
    });

    it('validates nested fileData inside @google/genai FunctionResponse class instances', async () => {
      const benignFnResponse = new FunctionResponse();
      benignFnResponse.name = 'ping';
      benignFnResponse.response = {ok: true};
      expect(
        collectContentFileUris({parts: [{functionResponse: benignFnResponse}]}),
      ).toEqual([]);
      await expect(
        assertAllowedContentFileUris({
          parts: [{functionResponse: benignFnResponse}],
        }),
      ).resolves.toBeUndefined();

      const fnResponseWithPlainPart = new FunctionResponse();
      fnResponseWithPlainPart.name = 'readFile';
      fnResponseWithPlainPart.parts = [
        {
          fileData: {
            fileUri: 'gs://victim-bucket/secret.csv',
            mimeType: 'text/csv',
          },
        },
      ];
      expect(
        collectContentFileUris({
          parts: [{functionResponse: fnResponseWithPlainPart}],
        }),
      ).toEqual([{uri: 'gs://victim-bucket/secret.csv', mimeType: 'text/csv'}]);
      await expect(
        assertAllowedContentFileUris({
          parts: [{functionResponse: fnResponseWithPlainPart}],
        }),
      ).rejects.toThrow(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );

      const fnFileData = new FunctionResponseFileData();
      fnFileData.fileUri = 'gs://allowed-bucket/uploads/report.pdf';
      fnFileData.mimeType = 'application/pdf';
      const fnPart = new FunctionResponsePart();
      fnPart.fileData = fnFileData;
      const fnResponseWithClassParts = new FunctionResponse();
      fnResponseWithClassParts.name = 'loadDoc';
      fnResponseWithClassParts.parts = [fnPart];

      expect(
        collectContentFileUris({
          parts: [{functionResponse: fnResponseWithClassParts}],
        }),
      ).toEqual([
        {
          uri: 'gs://allowed-bucket/uploads/report.pdf',
          mimeType: 'application/pdf',
        },
      ]);
      await expect(
        assertAllowedContentFileUris({
          parts: [{functionResponse: fnResponseWithClassParts}],
        }),
      ).rejects.toThrow(InputValidationError);
      await expect(
        assertAllowedContentFileUris(
          {parts: [{functionResponse: fnResponseWithClassParts}]},
          allowFileUriPrefixes(['gs://allowed-bucket/uploads/']),
        ),
      ).resolves.toBeUndefined();
    });

    it('blocks dual-spelling smuggling while allowing nullish sibling spellings', async () => {
      const policy = allowFileUriPrefixes(['gs://allowed-bucket/']);

      const dualObjectSmuggling = {
        parts: [
          {
            fileData: {fileUri: 'gs://allowed-bucket/ok.txt'},
            file_data: {file_uri: 'gs://victim-bucket/secret.txt'},
          },
        ],
      };
      await expect(
        assertAllowedContentFileUris(dualObjectSmuggling, policy),
      ).rejects.toThrow(InputValidationError);

      const dualPropertySmuggling = {
        parts: [
          {
            fileData: {
              fileUri: 'gs://allowed-bucket/ok.txt',
              file_uri: 'gs://victim-bucket/secret.txt',
            },
          },
        ],
      };
      await expect(
        assertAllowedContentFileUris(dualPropertySmuggling, policy),
      ).rejects.toThrow(InputValidationError);

      const nullishSibling = {
        parts: [
          {
            fileData: {
              fileUri: 'gs://allowed-bucket/ok.txt',
              file_uri: undefined,
            },
          },
          {
            fileData: {
              fileUri: null,
              file_uri: 'gs://allowed-bucket/also-ok.txt',
            },
          },
        ],
      };
      await expect(
        assertAllowedContentFileUris(nullishSibling, policy),
      ).resolves.toBeUndefined();
    });

    it('rejects conflicting or non-string mimeType spellings while allowing matching or single nullish spellings', async () => {
      const seenMimeTypes: Array<string | undefined> = [];
      const mimeAwarePolicy: FileUriPolicy = (_uri, context) => {
        seenMimeTypes.push(context?.mimeType);
        return context?.mimeType === 'image/png';
      };

      const conflictingMimePayloads: unknown[] = [
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/report.pdf',
                mimeType: 'image/png',
                mime_type: 'application/pdf',
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/report.pdf',
                mimeType: 'image/png',
                'mime-type': 'application/pdf',
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/x',
                mimeType: null,
                mime_type: 'image/png',
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/x',
                mime_type: 'image/png',
                mimeType: null,
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/x',
                mimeType: undefined,
                mime_type: 'image/png',
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/x',
                mimeType: 123,
              },
            },
          ],
        },
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://allowed-bucket/x',
                mimeType: 'image/png',
                mime_type: ['application/pdf'],
              },
            },
          ],
        },
      ];

      for (const payload of conflictingMimePayloads) {
        expect(() => collectContentFileUris(payload)).toThrow(
          InputValidationError,
        );
        await expect(
          assertAllowedContentFileUris(payload, mimeAwarePolicy),
        ).rejects.toThrow(InputValidationError);
      }
      expect(seenMimeTypes).toEqual([]);

      await expect(
        assertAllowedContentFileUris(
          {
            parts: [
              {
                fileData: {
                  fileUri: 'gs://allowed-bucket/ok.png',
                  mimeType: 'image/png',
                  mime_type: 'image/png',
                },
              },
            ],
          },
          mimeAwarePolicy,
        ),
      ).resolves.toBeUndefined();
      expect(seenMimeTypes).toEqual(['image/png']);

      const allowAllPolicy: FileUriPolicy = (_uri, context) => {
        seenMimeTypes.push(context?.mimeType);
        return true;
      };
      await expect(
        assertAllowedContentFileUris(
          {
            parts: [
              {
                fileData: {
                  fileUri: 'gs://allowed-bucket/no-mime',
                  mimeType: null,
                },
              },
              {
                fileData: {
                  fileUri: 'gs://allowed-bucket/empty-mime',
                  mimeType: '',
                },
              },
            ],
          },
          allowAllPolicy,
        ),
      ).resolves.toBeUndefined();
      expect(seenMimeTypes).toEqual(['image/png', undefined, '']);
    });

    it('forwards context to custom sync and async policies', async () => {
      const calls: Array<{uri: string; context?: FileUriPolicyContext}> = [];
      const syncPolicy: FileUriPolicy = (uri, context) => {
        calls.push({uri, context});
        return uri === 'gs://allowed/a.csv';
      };

      const content = {
        role: 'user',
        parts: [
          {fileData: {fileUri: 'gs://allowed/a.csv', mimeType: 'text/csv'}},
        ],
      };
      await assertAllowedContentFileUris(content, syncPolicy, {
        source: 'http',
        appName: 'myApp',
        userId: 'alice',
        sessionId: 'sess-1',
      });

      expect(calls).toEqual([
        {
          uri: 'gs://allowed/a.csv',
          context: {
            source: 'http',
            appName: 'myApp',
            userId: 'alice',
            sessionId: 'sess-1',
            mimeType: 'text/csv',
          },
        },
      ]);

      const asyncPolicy = vi.fn(async (uri: string) => {
        await Promise.resolve();
        return uri.startsWith('gs://allowed/');
      });
      await expect(
        assertAllowedContentFileUris(content, asyncPolicy, {source: 'a2a'}),
      ).resolves.toBeUndefined();
      expect(asyncPolicy).toHaveBeenCalledWith('gs://allowed/a.csv', {
        source: 'a2a',
        mimeType: 'text/csv',
      });
    });

    it('fails closed on non-boolean truthy returns and generic errors, and propagates InputValidationError', async () => {
      const content = {
        parts: [{fileData: {fileUri: 'gs://secret-bucket/private.csv'}}],
      };

      const truthyPolicy = (() =>
        'yes' as unknown as boolean) satisfies FileUriPolicy;
      await expect(
        assertAllowedContentFileUris(content, truthyPolicy),
      ).rejects.toThrow(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );

      const throwingPolicy: FileUriPolicy = () => {
        throw new Error('internal secret db failure');
      };
      let caught: unknown;
      try {
        await assertAllowedContentFileUris(content, throwingPolicy);
      } catch (error: unknown) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      expect((caught as Error).message).toBe(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );
      expect((caught as Error).message).not.toContain('secret-bucket');
      expect((caught as Error).message).not.toContain('internal secret db');

      const customValidationPolicy: FileUriPolicy = () => {
        throw new InputValidationError('Custom bucket policy rejected file.');
      };
      await expect(
        assertAllowedContentFileUris(content, customValidationPolicy),
      ).rejects.toThrow('Custom bucket policy rejected file.');
    });

    it('ignores inherited prototype properties and rejects non-function policy', async () => {
      await expect(
        assertAllowedContentFileUris(
          {parts: [{text: 'hello'}]},
          'not-a-function' as unknown as FileUriPolicy,
        ),
      ).rejects.toThrow('Invalid fileUriPolicy: expected a function.');

      const protoDescriptor = Object.getOwnPropertyDescriptor(
        Object.prototype,
        'fileData',
      );
      Object.defineProperty(Object.prototype, 'fileData', {
        value: {fileUri: 'gs://inherited/bad'},
        configurable: true,
        writable: true,
      });
      try {
        expect(collectContentFileUris({parts: [{text: 'hi'}]})).toEqual([]);
      } finally {
        if (protoDescriptor) {
          Object.defineProperty(Object.prototype, 'fileData', protoDescriptor);
        } else {
          delete (Object.prototype as Record<string, unknown>)['fileData'];
        }
      }
    });
  });
});
