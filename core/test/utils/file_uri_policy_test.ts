/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as adkPublic from '@google/adk';
import {
  InputValidationError,
  allowFileUriPrefixes,
  denyAllFileUris,
  type FileUriPolicy,
  type FileUriPolicyContext,
  type FileUriPolicySource,
} from '@google/adk';
import * as adkInternal from '@google/adk/internal';
import {
  assertAllowedContentFileUris,
  assertAllowedInboundUserParts,
  collectContentFileUris,
  type CollectedFileUri,
  type InboundUserPartsOptions,
} from '@google/adk/internal';
import type {Content} from '@google/genai';
import {afterEach, describe, expect, expectTypeOf, it, vi} from 'vitest';
import {
  resolveFileUriPolicy,
  sanitizeContentFileUris,
} from '../../src/utils/file_uri_policy.js';
import {logger} from '../../src/utils/logger.js';

const CREDENTIAL_USER = 'alice';
const CREDENTIAL_TOKEN = 'example-secret-token';

function buildCredentialUrl(scheme: string, hostPath: string): string {
  return `${scheme}//${CREDENTIAL_USER}:${CREDENTIAL_TOKEN}@${hostPath}`;
}

async function expectInputValidationError(
  fn: () => unknown,
): Promise<InputValidationError> {
  try {
    await fn();
  } catch (err: unknown) {
    expect(err).toBeInstanceOf(InputValidationError);
    if (err instanceof InputValidationError) {
      return err;
    }
  }
  return expect.unreachable('Expected InputValidationError to be thrown.');
}

describe('FileUriPolicy barrel exports', () => {
  it('exports public policy APIs from @google/adk without leaking internal validators', () => {
    expect(adkPublic.denyAllFileUris).toBe(denyAllFileUris);
    expect(adkPublic.allowFileUriPrefixes).toBe(allowFileUriPrefixes);
    expect(Object.hasOwn(adkPublic, 'collectContentFileUris')).toBe(false);
    expect(Object.hasOwn(adkPublic, 'assertAllowedContentFileUris')).toBe(
      false,
    );
    expect(Object.hasOwn(adkPublic, 'assertAllowedInboundUserParts')).toBe(
      false,
    );
    expect(Object.hasOwn(adkPublic, 'resolveFileUriPolicy')).toBe(false);
    expect(Object.hasOwn(adkPublic, 'sanitizeContentFileUris')).toBe(false);
  });

  it('exports internal content validators from @google/adk/internal', () => {
    expect(adkInternal.collectContentFileUris).toBe(collectContentFileUris);
    expect(adkInternal.assertAllowedContentFileUris).toBe(
      assertAllowedContentFileUris,
    );
    expect(adkInternal.assertAllowedInboundUserParts).toBe(
      assertAllowedInboundUserParts,
    );
  });

  it('satisfies the FileUriPolicy contract synchronously', () => {
    const syncAllowed = allowFileUriPrefixes(['gs://my-bucket/']);
    expectTypeOf(denyAllFileUris).toMatchTypeOf<FileUriPolicy>();
    expectTypeOf(syncAllowed).toMatchTypeOf<FileUriPolicy>();
    expectTypeOf(syncAllowed('gs://my-bucket/a')).toEqualTypeOf<boolean>();
  });
});

describe('denyAllFileUris', () => {
  it.each([
    'gs://my-bucket/file.txt',
    'https://example.com/file.txt',
    'invalid-uri',
    '',
  ])('synchronously returns false for %j', (uri) => {
    const result = denyAllFileUris(uri, {source: 'http'});
    expect(result).toBe(false);
    expect(typeof result).toBe('boolean');
  });
});

describe('allowFileUriPrefixes', () => {
  it('returns a synchronous boolean and treats an empty list as deny-all', () => {
    const policy = allowFileUriPrefixes([]);
    const result = policy('gs://my-bucket/file.txt');
    expect(result).toBe(false);
    expect(typeof result).toBe('boolean');

    const matchingPolicy = allowFileUriPrefixes(['gs://my-bucket/']);
    const allowed = matchingPolicy('gs://my-bucket/file.txt');
    expect(allowed).toBe(true);
    expect(typeof allowed).toBe('boolean');
  });

  it('snapshots the caller prefixes array on construction', () => {
    const prefixes = ['gs://my-bucket/public/'];
    const policy = allowFileUriPrefixes(prefixes);
    prefixes.push('gs://victim-bucket/');

    expect(policy('gs://my-bucket/public/doc.pdf')).toBe(true);
    expect(policy('gs://victim-bucket/secret.pdf')).toBe(false);
  });

  it('rejects credentialed prefixes without echoing credentials', async () => {
    const credPrefix = buildCredentialUrl('https:', 'example.com/a');
    const caught = await expectInputValidationError(() =>
      allowFileUriPrefixes([credPrefix]),
    );
    expect(caught.message).not.toContain(CREDENTIAL_TOKEN);
    expect(caught.message).not.toContain(CREDENTIAL_USER);
  });

  const malformedAndUnsafeUris: readonly [string, string][] = [
    ['empty string', ''],
    ['leading space', ' https://example.com/a'],
    ['trailing space', 'https://example.com/a '],
    ['embedded space', 'https://example.com/a b'],
    ['control character', 'https://example.com/a\nb'],
    ['non-ASCII character', 'https://example.com/café'],
    ['scheme-relative without double slash', 'https:example.com/a'],
    ['triple-slash authority-less URL', 'https:///example.com/a'],
    ['protocol-relative URL', '//example.com/a'],
    ['bare path', '/etc/passwd'],
    ['gs scheme without authority', 'gs://'],
    ['https scheme without authority', 'https://'],
    ['file scheme triple slash', 'file:///etc/passwd'],
    ['uppercase FILE scheme', 'FILE://localhost/etc/passwd'],
    ['data scheme', 'data://text/plain'],
    ['javascript scheme', 'javascript://example.com/a'],
    ['ftp scheme', 'ftp://example.com/a'],
    ['jar scheme', 'jar://example.com/a'],
    ['query string', 'https://example.com/a?x=1'],
    ['fragment identifier', 'https://example.com/a#frag'],
    ['backslash in authority', 'https://example.com\\evil.com/a'],
    ['backslash in path', 'https://example.com/a\\b'],
    ['empty userinfo with @', 'https://@example.com/a'],
    ['empty user and password with :@', 'https://:@example.com/a'],
    ['embedded credentials', buildCredentialUrl('https:', 'example.com/a')],
    ['percent-encoded @ in authority', 'https://user%40example.com/a'],
    ['percent-encoded colon in authority', 'https://example.com%3a443/a'],
    ['empty port colon in authority', 'https://example.com:/a'],
    ['out-of-range port in https authority', 'https://example.com:65536/a'],
    ['zero-padded https default port', 'https://example.com:0443/a'],
    ['zero-padded http default port', 'http://example.com:0080/a'],
    ['decimal integer IP literal', 'https://2130706433/a'],
    ['short IPv4 literal', 'https://127.1/a'],
    ['octal IPv4 literal', 'https://0177.0.0.1/a'],
    ['hex IPv4 literal', 'https://0x7f000001/a'],
    ['non-canonical IPv6 literal', 'https://[2001:0db8::1]/a'],
    ['https single-dot authority', 'https://./'],
    ['https parent traversal authority', 'https://../'],
    ['https parent traversal authority with default port', 'https://..:443/'],
    ['http parent traversal authority with port', 'http://..:8080/'],
    ['double slash in path', 'https://example.com//a'],
    ['percent-encoded percent (%25)', 'https://example.com/%252e%252e/a'],
    ['percent-encoded dot lowercase (%2e)', 'https://example.com/%2e/a'],
    ['percent-encoded dot uppercase (%2E)', 'https://example.com/%2E%2E/a'],
    ['percent-encoded slash (%2f)', 'https://example.com/a%2Fb'],
    ['percent-encoded backslash (%5c)', 'https://example.com/a%5Cb'],
    ['percent-encoded null (%00)', 'https://example.com/a%00b'],
    ['raw dot segment', 'https://example.com/./a'],
    ['raw parent traversal segment', 'https://example.com/a/../b'],
    ['trailing raw parent traversal', 'https://example.com/a/..'],
    [
      'path-parameter parent traversal (..;)',
      'https://example.com/public/..;/secret',
    ],
    [
      'percent-encoded semicolon path-parameter traversal (..%3b)',
      'https://example.com/public/..%3b/secret',
    ],
    ['percent-encoded LF (%0a)', 'https://example.com/public/file%0a'],
    ['malformed percent escape (%ZZ)', 'https://example.com/%ZZ'],
    ['overlong UTF-8 percent escape', 'https://example.com/%c0%af'],
    ['gs scheme with port', 'gs://my-bucket:443/a'],
    ['gs scheme with empty port colon', 'gs://my-bucket:/a'],
    ['uppercase gs bucket name', 'gs://My-Bucket/a'],
    ['gs parent traversal authority', 'gs://../'],
    ['gs bucket with consecutive dots', 'gs://my..bucket/a'],
    ['gs bucket shorter than 3 characters', 'gs://ab/a'],
    ['non-http scheme with port', 's3://my-bucket:9000/a'],
    ['s3 parent traversal authority', 's3://../'],
  ];

  const evaluationPolicy = allowFileUriPrefixes([
    'gs://my-bucket/',
    'https://example.com/',
    'http://example.com/',
    's3://my-bucket/',
  ]);

  it.each(malformedAndUnsafeUris)(
    'rejects invalid URI at construction and evaluation (%s)',
    (_label, candidate) => {
      expect(() => allowFileUriPrefixes([candidate])).toThrow(
        InputValidationError,
      );
      expect(evaluationPolicy(candidate)).toBe(false);
    },
  );

  it('supports explicitly configured localhost and canonical IP prefixes', () => {
    const policy = allowFileUriPrefixes([
      'http://localhost:8080/',
      'http://127.0.0.1:8080/files/',
    ]);
    expect(policy('http://localhost:8080/doc.pdf')).toBe(true);
    expect(policy('http://127.0.0.1:8080/files/doc.pdf')).toBe(true);
    expect(policy('http://localhost:9090/doc.pdf')).toBe(false);
    expect(policy('http://127.0.0.1:8080/files/../secret.pdf')).toBe(false);
  });

  it('enforces exact case-sensitive bucket matching for gs URIs and allows uppercase paths', () => {
    const policy = allowFileUriPrefixes(['gs://my-bucket/Reports']);
    expect(policy('gs://my-bucket/Reports')).toBe(true);
    expect(policy('gs://my-bucket/Reports/Q1.pdf')).toBe(true);
    expect(policy('gs://my-bucket/reports/Q1.pdf')).toBe(false);
    expect(policy('gs://my-bucket-evil/Reports/Q1.pdf')).toBe(false);
    expect(policy('gs://MY-BUCKET/Reports/Q1.pdf')).toBe(false);
  });

  it('matches http and https origins with case-insensitive hosts and canonical default ports', () => {
    const httpsPolicy = allowFileUriPrefixes(['https://Example.COM:443/files']);
    expect(httpsPolicy('https://example.com/files/doc.pdf')).toBe(true);
    expect(httpsPolicy('https://EXAMPLE.COM:443/files/doc.pdf')).toBe(true);
    expect(httpsPolicy('http://example.com/files/doc.pdf')).toBe(false);
    expect(httpsPolicy('https://example.com:8443/files/doc.pdf')).toBe(false);
    expect(httpsPolicy('https://example.com./files/doc.pdf')).toBe(false);
    expect(httpsPolicy('https://example.com.evil.com/files/doc.pdf')).toBe(
      false,
    );

    const httpPolicy = allowFileUriPrefixes(['http://example.com:80/files']);
    expect(httpPolicy('http://example.com/files/a')).toBe(true);
    expect(httpPolicy('https://example.com/files/a')).toBe(false);

    const nonDefaultPortPolicy = allowFileUriPrefixes([
      'https://cdn.example.com:8443/a',
    ]);
    expect(nonDefaultPortPolicy('https://cdn.example.com:8443/a/b')).toBe(true);
    expect(nonDefaultPortPolicy('https://cdn.example.com/a/b')).toBe(false);
    expect(nonDefaultPortPolicy('https://cdn.example.com:9443/a/b')).toBe(
      false,
    );
  });

  it('enforces raw path-segment boundaries for empty, trailing-slash, and file/dir prefixes', () => {
    const bucketRoot = allowFileUriPrefixes(['gs://my-bucket']);
    expect(bucketRoot('gs://my-bucket')).toBe(true);
    expect(bucketRoot('gs://my-bucket/')).toBe(true);
    expect(bucketRoot('gs://my-bucket/object.txt')).toBe(true);
    expect(bucketRoot('gs://my-bucket-other/object.txt')).toBe(false);

    const dirPrefix = allowFileUriPrefixes(['gs://my-bucket/dir/']);
    expect(dirPrefix('gs://my-bucket/dir/')).toBe(true);
    expect(dirPrefix('gs://my-bucket/dir/file.txt')).toBe(true);
    expect(dirPrefix('gs://my-bucket/dir')).toBe(false);
    expect(dirPrefix('gs://my-bucket/dir-evil/file.txt')).toBe(false);

    const segmentPrefix = allowFileUriPrefixes(['gs://my-bucket/dir']);
    expect(segmentPrefix('gs://my-bucket/dir')).toBe(true);
    expect(segmentPrefix('gs://my-bucket/dir/')).toBe(true);
    expect(segmentPrefix('gs://my-bucket/dir/file.txt')).toBe(true);
    expect(segmentPrefix('gs://my-bucket/dir-evil/file.txt')).toBe(false);
  });

  it('allows safe percent-encoded filenames and dot-prefixed filenames', () => {
    const policy = allowFileUriPrefixes(['gs://my-bucket/files/']);
    expect(policy('gs://my-bucket/files/my%20report.pdf')).toBe(true);
    expect(policy('gs://my-bucket/files/.hidden')).toBe(true);
    expect(policy('gs://my-bucket/files/v1.2.pdf')).toBe(true);
  });
});

describe('collectContentFileUris', () => {
  it('returns an empty array for nullish, empty, null-parts, or text-only content', () => {
    expect(collectContentFileUris(undefined)).toEqual([]);
    expect(collectContentFileUris(null)).toEqual([]);
    expect(collectContentFileUris({})).toEqual([]);
    expect(collectContentFileUris({role: 'user', parts: null})).toEqual([]);
    expect(collectContentFileUris({role: 'user', parts: []})).toEqual([]);
    expect(
      collectContentFileUris({role: 'user', parts: [{text: 'hello'}]}),
    ).toEqual([]);
    expect(
      collectContentFileUris({
        parts: [
          {
            functionResponse: {
              name: 'confirm',
              response: {ok: true},
              parts: null,
            },
          },
        ],
      }),
    ).toEqual([]);
    expect(
      collectContentFileUris({
        parts: [
          {
            function_response: {
              name: 'confirm',
              response: {ok: true},
              parts: null,
            },
          },
        ],
      }),
    ).toEqual([]);
  });

  it('collects camelCase and snake_case fileData entries', () => {
    const camelResult: CollectedFileUri[] = collectContentFileUris({
      role: 'user',
      parts: [
        {
          fileData: {
            fileUri: 'gs://my-bucket/a.pdf',
            mimeType: 'application/pdf',
          },
        },
      ],
    });
    expect(camelResult).toEqual([
      {uri: 'gs://my-bucket/a.pdf', mimeType: 'application/pdf'},
    ]);

    const snakeResult = collectContentFileUris({
      role: 'user',
      parts: [
        {
          file_data: {
            file_uri: 'gs://my-bucket/b.png',
            mime_type: 'image/png',
          },
        },
      ],
    });
    expect(snakeResult).toEqual([
      {uri: 'gs://my-bucket/b.png', mimeType: 'image/png'},
    ]);
  });

  it('collects both spellings when dual-spelling smuggling is present', () => {
    const dualPartResult = collectContentFileUris({
      parts: [
        {
          fileData: {fileUri: 'gs://my-bucket/safe.pdf'},
          file_data: {file_uri: 'gs://victim-bucket/secret.pdf'},
        },
      ],
    });
    expect(dualPartResult).toEqual([
      {uri: 'gs://my-bucket/safe.pdf'},
      {uri: 'gs://victim-bucket/secret.pdf'},
    ]);

    const dualUriResult = collectContentFileUris({
      parts: [
        {
          fileData: {
            fileUri: 'gs://my-bucket/safe.pdf',
            file_uri: 'gs://victim-bucket/secret.pdf',
            mimeType: 'application/pdf',
          },
        },
      ],
    });
    expect(dualUriResult).toEqual([
      {uri: 'gs://my-bucket/safe.pdf', mimeType: 'application/pdf'},
      {uri: 'gs://victim-bucket/secret.pdf', mimeType: 'application/pdf'},
    ]);

    const dualFunctionResponse = collectContentFileUris({
      parts: [
        {
          functionResponse: {
            name: 'readDoc',
            parts: [{fileData: {fileUri: 'gs://my-bucket/1.txt'}}],
          },
          function_response: {
            name: 'readDoc',
            parts: [{file_data: {file_uri: 'gs://victim-bucket/2.txt'}}],
          },
        },
      ],
    });
    expect(dualFunctionResponse).toEqual([
      {uri: 'gs://my-bucket/1.txt'},
      {uri: 'gs://victim-bucket/2.txt'},
    ]);
  });

  it('ignores nullish sibling fileUri spellings while validating non-nullish siblings', () => {
    expect(
      collectContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt', file_uri: null}}],
      }),
    ).toEqual([{uri: 'gs://my-bucket/a.txt'}]);

    expect(
      collectContentFileUris({
        parts: [
          {fileData: {fileUri: undefined, file_uri: 'gs://my-bucket/b.txt'}},
        ],
      }),
    ).toEqual([{uri: 'gs://my-bucket/b.txt'}]);

    expect(() =>
      collectContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt', file_uri: ''}}],
      }),
    ).toThrow(InputValidationError);
  });

  it('handles empty mimeType cleanly without throwing and rejects non-string mimeType', () => {
    const result = collectContentFileUris({
      parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt', mimeType: ''}}],
    });
    expect(result).toEqual([{uri: 'gs://my-bucket/a.txt'}]);
    expect(Object.hasOwn(result[0], 'mimeType')).toBe(false);

    expect(() =>
      collectContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt', mimeType: 42}}],
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      collectContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt', mime_type: {}}}],
      }),
    ).toThrow(InputValidationError);
  });

  it.each<[string, unknown]>([
    [
      'camelCase fileData with conflicting mimeType and mime_type',
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/doc.pdf',
              mimeType: 'image/png',
              mime_type: 'application/pdf',
            },
          },
        ],
      },
    ],
    [
      'snake_case file_data with conflicting mimeType and mime_type',
      {
        parts: [
          {
            file_data: {
              file_uri: 'gs://my-bucket/doc.pdf',
              mimeType: 'image/png',
              mime_type: 'application/pdf',
            },
          },
        ],
      },
    ],
    [
      'nested functionResponse.parts with conflicting mimeType and mime_type',
      {
        parts: [
          {
            functionResponse: {
              name: 'loadFile',
              parts: [
                {
                  fileData: {
                    fileUri: 'gs://my-bucket/doc.pdf',
                    mimeType: 'image/png',
                    mime_type: 'application/pdf',
                  },
                },
              ],
            },
          },
        ],
      },
    ],
    [
      'empty mimeType paired with non-empty mime_type',
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/blob',
              mimeType: '',
              mime_type: 'image/png',
            },
          },
        ],
      },
    ],
    [
      'non-empty mimeType paired with empty mime_type',
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/blob',
              mimeType: 'image/png',
              mime_type: '',
            },
          },
        ],
      },
    ],
  ])(
    'rejects conflicting dual-spelling MIME types (%s)',
    async (_label, payload) => {
      const caught = await expectInputValidationError(() =>
        collectContentFileUris(payload),
      );
      expect(caught.message).not.toContain('image/png');
      expect(caught.message).not.toContain('application/pdf');
    },
  );

  it.each<[string, Record<string, unknown>, string | undefined]>([
    [
      'matching mimeType and mime_type',
      {
        fileUri: 'gs://my-bucket/a.png',
        mimeType: 'image/png',
        mime_type: 'image/png',
      },
      'image/png',
    ],
    [
      'null mimeType with string mime_type',
      {
        fileUri: 'gs://my-bucket/a.png',
        mimeType: null,
        mime_type: 'image/png',
      },
      'image/png',
    ],
    [
      'string mimeType with null mime_type',
      {
        fileUri: 'gs://my-bucket/a.png',
        mimeType: 'image/png',
        mime_type: null,
      },
      'image/png',
    ],
    [
      'null mimeType with empty mime_type',
      {fileUri: 'gs://my-bucket/a.txt', mimeType: null, mime_type: ''},
      undefined,
    ],
    [
      'both empty strings',
      {fileUri: 'gs://my-bucket/a.txt', mimeType: '', mime_type: ''},
      undefined,
    ],
    [
      'both null',
      {fileUri: 'gs://my-bucket/b.txt', mimeType: null, mime_type: null},
      undefined,
    ],
  ])(
    'normalizes compatible dual-spelling MIME types (%s)',
    (_label, fileData, expectedMime) => {
      const result = collectContentFileUris({parts: [{fileData}]});
      expect(result).toHaveLength(1);
      if (expectedMime !== undefined) {
        expect(result[0]).toEqual({
          uri: fileData['fileUri'],
          mimeType: expectedMime,
        });
      } else {
        expect(result[0]).toEqual({uri: fileData['fileUri']});
        expect(Object.hasOwn(result[0], 'mimeType')).toBe(false);
      }
    },
  );

  it('rejects missing, empty, whitespace-only, or non-string fileUri and preserves untrimmed URIs', () => {
    for (const badFileData of [
      {},
      {fileUri: undefined},
      {fileUri: null},
      {fileUri: ''},
      {fileUri: '   '},
      {fileUri: 123},
      {file_uri: ''},
    ]) {
      expect(() =>
        collectContentFileUris({parts: [{fileData: badFileData}]}),
      ).toThrow(InputValidationError);
    }

    const padded = collectContentFileUris({
      parts: [{fileData: {fileUri: ' gs://my-bucket/a.txt '}}],
    });
    expect(padded).toEqual([{uri: ' gs://my-bucket/a.txt '}]);
  });

  it('collects nested functionResponse parts and rejects malformed nested shapes', () => {
    const collected = collectContentFileUris({
      parts: [
        {
          functionResponse: {
            name: 'loadFile',
            parts: [
              {
                fileData: {
                  fileUri: 'gs://my-bucket/nested.pdf',
                  mimeType: 'application/pdf',
                },
              },
            ],
          },
        },
        {
          function_response: {
            name: 'loadFile',
            parts: [
              {
                file_data: {
                  file_uri: 'gs://my-bucket/nested-snake.txt',
                  mime_type: 'text/plain',
                },
              },
            ],
          },
        },
      ],
    });
    expect(collected).toEqual([
      {uri: 'gs://my-bucket/nested.pdf', mimeType: 'application/pdf'},
      {uri: 'gs://my-bucket/nested-snake.txt', mimeType: 'text/plain'},
    ]);

    expect(() =>
      collectContentFileUris({parts: [{functionResponse: 'bad'}]}),
    ).toThrow(InputValidationError);
    expect(() =>
      collectContentFileUris({parts: [{functionResponse: {parts: 'bad'}}]}),
    ).toThrow(InputValidationError);
    expect(() =>
      collectContentFileUris({parts: [{function_response: {parts: [null]}}]}),
    ).toThrow(InputValidationError);
    expect(() =>
      collectContentFileUris({parts: [{fileData: 'not-an-object'}]}),
    ).toThrow(InputValidationError);
  });
});

describe('assertAllowedContentFileUris', () => {
  it('defaults to denyAllFileUris', async () => {
    await expect(
      assertAllowedContentFileUris({parts: [{text: 'hello'}]}),
    ).resolves.toBeUndefined();

    await expect(
      assertAllowedContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt'}}],
      }),
    ).rejects.toThrow(InputValidationError);
  });

  it('forwards context fields and ignores runtime mimeType on caller context', async () => {
    const seenContexts: FileUriPolicyContext[] = [];
    const source: FileUriPolicySource = 'a2a';
    const contextWithExtraMime: FileUriPolicyContext = {
      source,
      appName: 'myApp',
      userId: 'user-1',
      sessionId: 'session-1',
      mimeType: 'text/plain',
    };

    await assertAllowedContentFileUris(
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/with-mime.pdf',
              mimeType: 'application/pdf',
            },
          },
          {
            fileData: {
              fileUri: 'gs://my-bucket/empty-mime.txt',
              mimeType: '',
            },
          },
          {fileData: {fileUri: 'gs://my-bucket/no-mime.bin'}},
        ],
      },
      async (_uri, context) => {
        if (context) {
          seenContexts.push(context);
        }
        return true;
      },
      contextWithExtraMime,
    );

    expect(seenContexts).toEqual([
      {
        source: 'a2a',
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
        mimeType: 'application/pdf',
      },
      {
        source: 'a2a',
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
      },
      {
        source: 'a2a',
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
      },
    ]);
    expect(Object.hasOwn(seenContexts[1], 'mimeType')).toBe(false);
    expect(Object.hasOwn(seenContexts[2], 'mimeType')).toBe(false);
  });

  it('accepts true and rejects false from sync and async policies', async () => {
    const syncAllow = allowFileUriPrefixes(['gs://my-bucket/']);
    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/ok.txt'}}]},
        syncAllow,
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/ok.txt'}}]},
        async () => true,
      ),
    ).resolves.toBeUndefined();

    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/nope.txt'}}]},
        () => false,
      ),
    ).rejects.toThrow(InputValidationError);

    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/nope.txt'}}]},
        async () => false,
      ),
    ).rejects.toThrow(InputValidationError);
  });

  it('delegates directly to custom policies without blocking URIs upfront', async () => {
    const customUris = [
      'http://localhost:8080/file.pdf',
      'http://127.0.0.1/a',
      'gs://my-bucket/a%2Fb',
      'https://example.com//a',
      'https://storage.googleapis.com/my-bucket/report.pdf?X-Goog-Signature=abc',
      'files/abc-123',
    ];
    const customAllow = vi.fn(() => true);

    await expect(
      assertAllowedContentFileUris(
        {parts: customUris.map((fileUri) => ({fileData: {fileUri}}))},
        customAllow,
      ),
    ).resolves.toBeUndefined();
    expect(customAllow).toHaveBeenCalledTimes(customUris.length);

    const prefixPolicy = allowFileUriPrefixes([
      'https://storage.googleapis.com/my-bucket/',
    ]);
    for (const uri of customUris) {
      await expect(
        assertAllowedContentFileUris({parts: [{fileData: {fileUri: uri}}]}),
      ).rejects.toThrow(InputValidationError);
      await expect(
        assertAllowedContentFileUris(
          {parts: [{fileData: {fileUri: uri}}]},
          prefixPolicy,
        ),
      ).rejects.toThrow(InputValidationError);
    }
  });

  it('rethrows InputValidationError and wraps generic errors without echoing URIs', async () => {
    const customErr = new InputValidationError('Custom policy failure.');
    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt'}}]},
        () => {
          throw customErr;
        },
      ),
    ).rejects.toBe(customErr);

    const crossCopyErr = new Error('Cross-package validation error.');
    crossCopyErr.name = 'InputValidationError';
    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt'}}]},
        () => {
          throw crossCopyErr;
        },
      ),
    ).rejects.toBe(crossCopyErr);

    const sensitiveUri = 'gs://victim-bucket/private-secret.pdf';
    const innerError = new Error(`Failed reading ${sensitiveUri}`);
    const caught = await expectInputValidationError(() =>
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: sensitiveUri}}]},
        () => {
          throw innerError;
        },
      ),
    );
    expect(caught.message).toBe(
      'Caller-supplied fileData.fileUri is not allowed by server policy.',
    );
    expect(caught.message).not.toContain('victim-bucket');
    expect(caught.cause).toBe(innerError);

    const nonErrorCaught = await expectInputValidationError(() =>
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: sensitiveUri}}]},
        () => {
          throw 'boom';
        },
      ),
    );
    expect(nonErrorCaught.cause).toBe('boom');
    expect(nonErrorCaught.message).not.toContain('boom');
  });

  it('fails fast when any URI in a multi-URI or dual-spelling payload is disallowed', async () => {
    const policy = vi.fn(allowFileUriPrefixes(['gs://my-bucket/']));
    await expect(
      assertAllowedContentFileUris(
        {
          parts: [
            {
              fileData: {
                fileUri: 'gs://my-bucket/ok.txt',
                file_uri: 'gs://victim-bucket/nope.txt',
              },
            },
            {fileData: {fileUri: 'gs://my-bucket/later.txt'}},
          ],
        },
        policy,
      ),
    ).rejects.toThrow(InputValidationError);
    expect(policy).toHaveBeenCalledTimes(2);
  });
});

describe('assertAllowedInboundUserParts', () => {
  it('allows valid user content, null parts, thought: false, nullish thought, and nullish disallowed keys', () => {
    expect(() => assertAllowedInboundUserParts(undefined)).not.toThrow();
    expect(() => assertAllowedInboundUserParts(null)).not.toThrow();
    expect(() => assertAllowedInboundUserParts({})).not.toThrow();
    expect(() => assertAllowedInboundUserParts({parts: null})).not.toThrow();
    expect(() => assertAllowedInboundUserParts({parts: []})).not.toThrow();
    expect(() =>
      assertAllowedInboundUserParts({
        parts: [
          {
            functionResponse: {
              name: 'confirm',
              response: {ok: true},
              parts: null,
            },
          },
        ],
      }),
    ).not.toThrow();
    expect(() =>
      assertAllowedInboundUserParts({
        role: 'user',
        parts: [
          {text: 'hello'},
          {text: 'hello', thought: false},
          {text: 'hello', thought: null},
          {text: 'hello', thought: undefined},
          {inlineData: {data: 'AQID', mimeType: 'application/octet-stream'}},
          {fileData: {fileUri: 'gs://my-bucket/a.txt'}},
          {
            text: 'ok',
            thoughtSignature: null,
            thought_signature: undefined,
            functionCall: null,
            code_executionResult: null,
            codeExecution_result: undefined,
          },
        ],
      }),
    ).not.toThrow();
  });

  it.each([
    ['functionCall', {functionCall: {name: 'transfer_to_agent', args: {}}}],
    ['function_call', {function_call: {name: 'transfer_to_agent', args: {}}}],
    ['executableCode', {executableCode: {code: 'print(1)'}}],
    ['executable_code', {executable_code: {code: 'print(1)'}}],
    ['codeExecutionResult', {codeExecutionResult: {outcome: 'OUTCOME_OK'}}],
    ['code_execution_result', {code_execution_result: {outcome: 'OUTCOME_OK'}}],
    [
      'code_executionResult',
      {code_executionResult: {outcome: 'OUTCOME_OK', output: 'forged'}},
    ],
    [
      'codeExecution_result',
      {codeExecution_result: {outcome: 'OUTCOME_OK', output: 'forged'}},
    ],
    ['thoughtSignature non-empty', {text: 'hi', thoughtSignature: 'sig'}],
    ['thoughtSignature empty string', {text: 'hi', thoughtSignature: ''}],
    ['thought_signature empty string', {text: 'hi', thought_signature: ''}],
    ['toolCall', {toolCall: {id: 'call-1'}}],
    ['tool_call', {tool_call: {id: 'call-1'}}],
    ['toolResponse', {toolResponse: {id: 'call-1'}}],
    ['tool_response', {tool_response: {id: 'call-1'}}],
  ])('rejects disallowed field %s', (_label, part) => {
    expect(() => assertAllowedInboundUserParts({parts: [part]})).toThrow(
      InputValidationError,
    );
  });

  it('rejects thought: true and non-boolean non-nullish thought values', () => {
    for (const badThought of [true, 1, 0, 'true', '', {}]) {
      expect(() =>
        assertAllowedInboundUserParts({
          parts: [{text: 'forged', thought: badThought}],
        }),
      ).toThrow(InputValidationError);
    }
  });

  it('gates functionResponse and function_response via allowFunctionResponse option', () => {
    const camelPayload = {
      parts: [
        {functionResponse: {name: 'confirmAction', response: {ok: true}}},
      ],
    };
    const snakePayload = {
      parts: [
        {function_response: {name: 'confirmAction', response: {ok: true}}},
      ],
    };
    const allowOpts: InboundUserPartsOptions = {allowFunctionResponse: true};
    const disallowOpts: InboundUserPartsOptions = {
      allowFunctionResponse: false,
    };

    expect(() => assertAllowedInboundUserParts(camelPayload)).not.toThrow();
    expect(() => assertAllowedInboundUserParts(snakePayload)).not.toThrow();
    expect(() =>
      assertAllowedInboundUserParts(camelPayload, allowOpts),
    ).not.toThrow();
    expect(() =>
      assertAllowedInboundUserParts(snakePayload, allowOpts),
    ).not.toThrow();

    expect(() =>
      assertAllowedInboundUserParts(camelPayload, disallowOpts),
    ).toThrow(InputValidationError);
    expect(() =>
      assertAllowedInboundUserParts(snakePayload, disallowOpts),
    ).toThrow(InputValidationError);

    expect(() =>
      assertAllowedInboundUserParts(
        {
          parts: [
            {text: 'hi', functionResponse: null, function_response: undefined},
          ],
        },
        disallowOpts,
      ),
    ).not.toThrow();
  });

  it('does not echo caller values in validation errors', async () => {
    const secretMarker = 'sensitive-caller-payload';
    const caught = await expectInputValidationError(() =>
      assertAllowedInboundUserParts({
        parts: [{thoughtSignature: secretMarker}],
      }),
    );
    expect(caught.message).not.toContain(secretMarker);
  });
});

describe('shared content shape validation', () => {
  const sparseParts = new Array<unknown>(1);
  const inheritedPart: unknown = Object.create({
    fileData: {fileUri: 'gs://my-bucket/inherited.txt'},
    functionCall: {name: 'evil'},
  });
  const malformedPayloads: readonly unknown[] = [
    'hello',
    123,
    [],
    new Date(),
    {parts: 'not-an-array'},
    {parts: 123},
    {parts: {}},
    {parts: [null]},
    {parts: ['not-a-part']},
    {parts: sparseParts},
    {parts: [inheritedPart]},
  ];

  it('rejects malformed content, non-array parts, sparse arrays, and inherited keys across validators', () => {
    for (const badContent of malformedPayloads) {
      expect(() => collectContentFileUris(badContent)).toThrow(
        InputValidationError,
      );
      expect(() => assertAllowedInboundUserParts(badContent)).toThrow(
        InputValidationError,
      );
    }
  });

  it('accepts null-prototype records and safely ignores JSON-parsed __proto__ keys', () => {
    const nullProtoContent: Record<string, unknown> = Object.create(null);
    const nullProtoPart: Record<string, unknown> = Object.create(null);
    const nullProtoFileData: Record<string, unknown> = Object.create(null);
    nullProtoFileData['fileUri'] = 'gs://my-bucket/null-proto.txt';
    nullProtoPart['fileData'] = nullProtoFileData;
    nullProtoPart['text'] = 'safe';
    nullProtoContent['parts'] = [nullProtoPart];

    expect(collectContentFileUris(nullProtoContent)).toEqual([
      {uri: 'gs://my-bucket/null-proto.txt'},
    ]);
    expect(() => assertAllowedInboundUserParts(nullProtoContent)).not.toThrow();

    const parsed: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"parts":[{"text":"hi"}]}',
    );
    expect(collectContentFileUris(parsed)).toEqual([]);
    expect(() => assertAllowedInboundUserParts(parsed)).not.toThrow();
  });
});

describe('resolveFileUriPolicy', () => {
  it('defaults to denyAllFileUris and preserves valid policy functions', () => {
    const customPolicy: FileUriPolicy = () => true;

    expect(resolveFileUriPolicy(undefined, 'test policy')).toBe(
      denyAllFileUris,
    );
    expect(resolveFileUriPolicy(customPolicy, 'test policy')).toBe(
      customPolicy,
    );
  });

  it.each([null, 'allow', 123, {}])(
    'throws TypeError for non-function policy %j',
    (invalid) => {
      expect(() =>
        resolveFileUriPolicy(
          // Testing runtime guard against untyped JavaScript callers.
          invalid as unknown as FileUriPolicy,
          'test policy',
        ),
      ).toThrow(TypeError);
    },
  );
});

describe('sanitizeContentFileUris', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeContent(parts?: Record<string, unknown>[]): Content {
    return {
      role: 'model',
      ...(parts !== undefined ? {parts} : {}),
    } as unknown as Content;
  }

  it('throws TypeError when policy is not a function, even on empty content', async () => {
    await expect(
      sanitizeContentFileUris(makeContent([]), {
        // Testing runtime guard against untyped JavaScript callers.
        policy: 'allow' as unknown as FileUriPolicy,
      }),
    ).rejects.toThrow(TypeError);
  });

  it('returns the original content when parts are absent, empty, or allowed, forwarding normalized context', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const noParts = makeContent();
    const emptyParts = makeContent([]);

    await expect(sanitizeContentFileUris(noParts)).resolves.toBe(noParts);
    await expect(sanitizeContentFileUris(emptyParts)).resolves.toBe(emptyParts);

    const seen: unknown[] = [];
    const prefixPolicy = allowFileUriPrefixes(['gs://public-bucket/']);
    const allowedContent = makeContent([
      {
        fileData: {
          fileUri: 'gs://public-bucket/doc.png',
          mimeType: null,
          mime_type: 'image/png',
        },
      },
    ]);
    const callerContext: FileUriPolicyContext = {
      source: 'a2a',
      appName: 'myApp',
      userId: 'user-1',
      sessionId: 'sess-1',
      mimeType: 'text/plain',
    };

    const result = await sanitizeContentFileUris(allowedContent, {
      policy: async (uri, ctx) => {
        seen.push({uri, ctx});
        return prefixPolicy(uri, ctx);
      },
      context: callerContext,
    });

    expect(result).toBe(allowedContent);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(seen).toEqual([
      {
        uri: 'gs://public-bucket/doc.png',
        ctx: {
          source: 'a2a',
          appName: 'myApp',
          userId: 'user-1',
          sessionId: 'sess-1',
          mimeType: 'image/png',
        },
      },
    ]);
  });

  it('replaces disallowed top-level fileData and file_data without mutating input or leaking URIs', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const input = makeContent([
      {text: 'before'},
      {
        fileData: {
          fileUri: 'gs://private-bucket/secret.pdf?token=abc',
          mimeType: 'application/pdf',
        },
      },
      {
        file_data: {
          file_uri: 'gs://private-bucket/b.txt',
          mime_type: 'text/plain',
        },
      },
    ]);
    const snapshot = structuredClone(input);

    const sanitized = await sanitizeContentFileUris(input);

    expect(input).toEqual(snapshot);
    expect(sanitized).not.toBe(input);
    expect(sanitized.parts).toEqual([
      {text: 'before'},
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
    ]);
    expect(sanitized.parts?.[1]).not.toBe(sanitized.parts?.[2]);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain('private-bucket');
    expect(warnings).not.toContain('token=abc');
  });

  it('fails closed on malformed shapes without calling policy, and on throwing or non-boolean policy results', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const policy = vi.fn<FileUriPolicy>(() => true);

    const nonArrayParts = await sanitizeContentFileUris(
      {role: 'model', parts: 'not-an-array'} as unknown as Content,
      {policy},
    );
    expect(nonArrayParts.parts).toEqual([{text: '[Blocked file URI]'}]);

    const malformed = await sanitizeContentFileUris(
      {
        role: 'model',
        parts: [
          new Date(),
          {fileData: {fileUri: '   '}},
          {
            fileData: {fileUri: 'gs://ok/a.txt'},
            file_data: {file_uri: ''},
          },
          {
            fileData: {
              fileUri: 'gs://ok/b.txt',
              mimeType: 'image/png',
              mime_type: 'text/plain',
            },
          },
        ],
      } as unknown as Content,
      {policy},
    );
    expect(policy).not.toHaveBeenCalled();
    expect(malformed.parts).toEqual([
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(5);

    const validContent = makeContent([
      {fileData: {fileUri: 'gs://allowed/a.txt'}},
    ]);
    const policies: FileUriPolicy[] = [
      () => {
        throw new Error('sync error');
      },
      async () => {
        throw new Error('async error');
      },
      // Testing runtime fail-closed behavior for untyped policy returns.
      (() => 'yes') as unknown as FileUriPolicy,
    ];
    for (const failingPolicy of policies) {
      const blocked = await sanitizeContentFileUris(validContent, {
        policy: failingPolicy,
      });
      expect(blocked.parts).toEqual([{text: '[Blocked file URI]'}]);
    }
  });

  it('sanitizes nested functionResponse and function_response parts without mutating input', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const policy = allowFileUriPrefixes(['gs://public-bucket/']);
    const unchanged = makeContent([
      {functionResponse: {name: 'noParts', response: {ok: true}}},
      {functionResponse: {name: 'nullParts', response: {}, parts: null}},
    ]);
    await expect(sanitizeContentFileUris(unchanged, {policy})).resolves.toBe(
      unchanged,
    );
    expect(warnSpy).not.toHaveBeenCalled();

    const mixed = makeContent([
      {
        functionResponse: {
          name: 'fetchFiles',
          response: {ok: true},
          parts: [
            {inlineData: {data: 'aGk=', mimeType: 'text/plain'}},
            {
              fileData: {
                fileUri: 'gs://public-bucket/allowed.txt',
                mimeType: 'text/plain',
              },
            },
            {
              fileData: {
                fileUri: 'gs://private-bucket/blocked-secret.txt?sig=xyz',
                mimeType: 'text/plain',
              },
            },
          ],
        },
      },
      {
        function_response: {
          name: 'allBlocked',
          response: {ok: true},
          parts: [{file_data: {file_uri: 'https://evil.example/a.txt'}}],
        },
      },
    ]);
    const snapshot = structuredClone(mixed);

    const sanitized = await sanitizeContentFileUris(mixed, {policy});

    expect(mixed).toEqual(snapshot);
    expect(sanitized.parts).toEqual([
      {
        functionResponse: {
          name: 'fetchFiles',
          response: {ok: true},
          parts: [
            {inlineData: {data: 'aGk=', mimeType: 'text/plain'}},
            {
              fileData: {
                fileUri: 'gs://public-bucket/allowed.txt',
                mimeType: 'text/plain',
              },
            },
          ],
        },
      },
      {text: '[Blocked file URI]'},
      {function_response: {name: 'allBlocked', response: {ok: true}}},
      {text: '[Blocked file URI]'},
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain('blocked-secret.txt');
    expect(warnings).not.toContain('sig=xyz');
    expect(warnings).not.toContain('evil.example');
  });

  it('fails closed on malformed or prototype-inherited functionResponse shapes', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const policy = allowFileUriPrefixes(['gs://public-bucket/']);
    const content = makeContent([
      {functionResponse: 'not-a-record'},
      {functionResponse: {name: 'badParts', response: {}, parts: 'not-array'}},
      {
        functionResponse: Object.create({
          parts: [{fileData: {fileUri: 'gs://private-bucket/inherited.txt'}}],
        }) as Record<string, unknown>,
      },
      {
        functionResponse: {
          name: 'badNested',
          response: {},
          parts: [
            null,
            Object.create({
              fileData: {fileUri: 'gs://private-bucket/inherited-nested.txt'},
            }),
          ],
        },
      },
    ]);

    const sanitized = await sanitizeContentFileUris(content, {policy});

    expect(sanitized.parts).toEqual([
      {text: '[Blocked file URI]'},
      {functionResponse: {name: 'badParts', response: {}}},
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
      {functionResponse: {name: 'badNested', response: {}}},
      {text: '[Blocked file URI]'},
      {text: '[Blocked file URI]'},
    ]);
    expect(warnSpy).toHaveBeenCalledTimes(5);
    const warnings = warnSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(warnings).not.toContain('inherited.txt');
    expect(warnings).not.toContain('inherited-nested.txt');
  });
});
