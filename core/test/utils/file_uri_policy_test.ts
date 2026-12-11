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
import {describe, expect, expectTypeOf, it, vi} from 'vitest';

const CREDENTIAL_USER = 'alice';
const CREDENTIAL_TOKEN = 'example-secret-token';

function buildCredentialUrl(scheme: string, hostPath: string): string {
  return `${scheme}//${CREDENTIAL_USER}:${CREDENTIAL_TOKEN}@${hostPath}`;
}

describe('file_uri_policy barrel exports', () => {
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

  it('rejects non-array prefixes and non-string entries without echoing credentials', () => {
    expect(() =>
      Reflect.apply(allowFileUriPrefixes, undefined, [null]),
    ).toThrow(InputValidationError);
    expect(() =>
      Reflect.apply(allowFileUriPrefixes, undefined, ['gs://my-bucket/']),
    ).toThrow(InputValidationError);
    expect(() =>
      Reflect.apply(allowFileUriPrefixes, undefined, [[123]]),
    ).toThrow(InputValidationError);

    const credPrefix = buildCredentialUrl('https:', 'example.com/a');
    let caught: unknown;
    try {
      allowFileUriPrefixes([credPrefix]);
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InputValidationError);
    if (caught instanceof Error) {
      expect(caught.message).not.toContain(CREDENTIAL_TOKEN);
      expect(caught.message).not.toContain(CREDENTIAL_USER);
    }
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
    ['file scheme with authority', 'file://localhost/etc/passwd'],
    ['uppercase FILE scheme', 'FILE://localhost/etc/passwd'],
    ['data scheme', 'data://text/plain'],
    ['javascript scheme', 'javascript://example.com/a'],
    ['ftp scheme', 'ftp://example.com/a'],
    ['jar scheme', 'jar://example.com/a'],
    ['ws scheme', 'ws://example.com/a'],
    ['ws scheme with short IPv4 literal', 'ws://127.1/'],
    ['wss scheme', 'wss://example.com/a'],
    ['gopher scheme', 'gopher://example.com/a'],
    ['vbscript scheme', 'vbscript://example.com/a'],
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
    ['zero port in https authority', 'https://example.com:0/a'],
    ['zero port in http authority', 'http://example.com:0/a'],
    ['out-of-range port in https authority', 'https://example.com:65536/a'],
    ['zero-padded https default port', 'https://example.com:0443/a'],
    ['zero-padded http default port', 'http://example.com:0080/a'],
    ['localhost authority', 'http://localhost/admin'],
    ['localhost with trailing dot', 'http://localhost./admin'],
    ['subdomain of localhost', 'http://foo.localhost/x'],
    [
      'uppercase subdomain of localhost with trailing dot',
      'http://FOO.LOCALHOST./x',
    ],
    ['metadata host', 'http://metadata/computeMetadata/v1/'],
    ['metadata.goog host', 'http://metadata.goog/computeMetadata/v1/'],
    ['subdomain of metadata.goog', 'http://sub.metadata.goog/x'],
    ['metadata.google host', 'http://metadata.google/computeMetadata/v1/'],
    [
      'metadata.google.internal host',
      'http://metadata.google.internal/computeMetadata/v1/',
    ],
    [
      'metadata.google.internal with trailing dot',
      'http://metadata.google.internal./computeMetadata/v1/',
    ],
    ['loopback IPv4 http', 'http://127.0.0.1/a'],
    ['loopback IPv4 https', 'https://127.0.0.1/a'],
    ['loopback IPv4 with trailing dot', 'https://127.0.0.1./a'],
    ['cloud metadata IPv4', 'http://169.254.169.254/computeMetadata/v1/'],
    ['public IPv4 literal', 'https://8.8.8.8/a'],
    ['hex-dotted IPv4 literal', 'http://0x7f.1/a'],
    ['decimal integer IP literal', 'https://2130706433/a'],
    ['short IPv4 literal', 'https://127.1/a'],
    ['octal IPv4 literal', 'https://0177.0.0.1/a'],
    ['hex IPv4 literal', 'https://0x7f000001/a'],
    ['loopback IPv6 literal', 'http://[::1]/a'],
    ['IPv6 literal', 'https://[2001:db8::1]/a'],
    ['IPv6 literal with default port', 'https://[2001:db8::1]:443/a'],
    ['non-canonical IPv6 literal', 'https://[2001:0db8::1]/a'],
    ['leading dot in hostname', 'https://.example.com/a'],
    ['consecutive dots in hostname', 'https://example..com/a'],
    ['double trailing dots in hostname', 'https://example.com../a'],
    ['invalid punctuation in hostname', 'https://bad!host/a'],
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
    ['path-parameter dot segment (.;)', 'https://example.com/public/.;/x'],
    ['gs path-parameter parent traversal (..;)', 'gs://my-bucket/public/..;/x'],
    ['gs query traversal', 'gs://my-bucket/inbox/?/../../secret'],
    ['gs dot-dot with query', 'gs://my-bucket/inbox/..?x'],
    ['gs fragment traversal', 'gs://my-bucket/inbox/#/../../secret'],
    [
      'percent-encoded semicolon path-parameter traversal (..%3b)',
      'https://example.com/public/..%3b/secret',
    ],
    [
      'percent-encoded question mark dot traversal (..%3f)',
      'https://example.com/public/..%3f/secret',
    ],
    [
      'percent-encoded hash dot traversal (..%23)',
      'https://example.com/public/..%23/secret',
    ],
    [
      'percent-encoded CRLF (%0d%0a)',
      'https://example.com/public/file%0d%0aX-Injected:1',
    ],
    ['percent-encoded LF (%0a)', 'https://example.com/public/file%0a'],
    ['percent-encoded CR (%0d)', 'https://example.com/public/file%0d'],
    ['percent-encoded DEL (%7f)', 'https://example.com/public/file%7f'],
    ['malformed percent escape (%ZZ)', 'https://example.com/%ZZ'],
    ['overlong UTF-8 percent escape', 'https://example.com/%c0%af'],
    ['gs scheme with port', 'gs://my-bucket:443/a'],
    ['gs scheme with empty port colon', 'gs://my-bucket:/a'],
    ['non-http scheme with port', 's3://my-bucket:9000/a'],
    ['s3 localhost authority', 's3://localhost/a'],
    ['s3 IPv4 authority', 's3://127.0.0.1/a'],
    ['s3 metadata authority', 's3://metadata.google.internal/a'],
    ['uppercase gs bucket name', 'gs://My-Bucket/a'],
    ['gs parent traversal authority', 'gs://../'],
    ['gs dot authority', 'gs://./'],
    ['gs bucket with disallowed quote character', 'gs://bad"bucket/'],
    ['gs bucket with consecutive dots', 'gs://my..bucket/a'],
    ['gs bucket shorter than 3 characters', 'gs://ab/a'],
    ['s3 parent traversal authority', 's3://../'],
  ];

  it.each(malformedAndUnsafeUris)(
    'rejects invalid prefix at construction (%s)',
    (_label, candidate) => {
      expect(() => allowFileUriPrefixes([candidate])).toThrow(
        InputValidationError,
      );
    },
  );

  it.each(malformedAndUnsafeUris)(
    'fails closed at evaluation (%s)',
    (_label, candidate) => {
      const policy = allowFileUriPrefixes([
        'gs://my-bucket/',
        'https://example.com/',
        'http://example.com/',
        's3://my-bucket/',
      ]);
      expect(policy(candidate)).toBe(false);
    },
  );

  it('returns false for non-string candidate URIs at evaluation', () => {
    const policy = allowFileUriPrefixes(['gs://my-bucket/']);
    expect(Reflect.apply(policy, undefined, [null])).toBe(false);
    expect(Reflect.apply(policy, undefined, [undefined])).toBe(false);
    expect(Reflect.apply(policy, undefined, [123])).toBe(false);
    expect(Reflect.apply(policy, undefined, [{}])).toBe(false);
  });

  it('enforces exact case-sensitive bucket matching for gs URIs and allows uppercase paths', () => {
    const policy = allowFileUriPrefixes(['gs://my-bucket/Reports']);
    expect(policy('gs://my-bucket/Reports')).toBe(true);
    expect(policy('gs://my-bucket/Reports/Q1.pdf')).toBe(true);
    expect(policy('gs://my-bucket/reports/Q1.pdf')).toBe(false);
    expect(policy('gs://my-bucket-evil/Reports/Q1.pdf')).toBe(false);
    expect(policy('gs://MY-BUCKET/Reports/Q1.pdf')).toBe(false);

    const numericBucketPolicy = allowFileUriPrefixes([
      'gs://123456/',
      'gs://0xbucket/',
    ]);
    expect(numericBucketPolicy('gs://123456/f.pdf')).toBe(true);
    expect(numericBucketPolicy('gs://0xbucket/f.pdf')).toBe(true);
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

    const maxPortPolicy = allowFileUriPrefixes([
      'https://cdn.example.com:65535/a',
    ]);
    expect(maxPortPolicy('https://cdn.example.com:65535/a/b')).toBe(true);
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

  it('rejects conflicting dual-spelling mimeType and mime_type values and accepts matching ones', () => {
    const conflictingInputs = [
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
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/blob',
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
              fileUri: 'gs://my-bucket/blob',
              mimeType: 'image/png',
              mime_type: null,
            },
          },
        ],
      },
      {
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/blob',
              mimeType: null,
              mime_type: '',
            },
          },
        ],
      },
    ];

    for (const payload of conflictingInputs) {
      let caught: unknown;
      try {
        collectContentFileUris(payload);
      } catch (err: unknown) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(InputValidationError);
      if (caught instanceof InputValidationError) {
        expect(caught.message).not.toContain('image/png');
        expect(caught.message).not.toContain('application/pdf');
      }
    }

    expect(
      collectContentFileUris({
        parts: [
          {
            fileData: {
              fileUri: 'gs://my-bucket/a.png',
              mimeType: 'image/png',
              mime_type: 'image/png',
            },
          },
        ],
      }),
    ).toEqual([{uri: 'gs://my-bucket/a.png', mimeType: 'image/png'}]);

    const emptyBoth = collectContentFileUris({
      parts: [
        {
          fileData: {
            fileUri: 'gs://my-bucket/a.txt',
            mimeType: '',
            mime_type: '',
          },
        },
      ],
    });
    expect(emptyBoth).toEqual([{uri: 'gs://my-bucket/a.txt'}]);
    expect(Object.hasOwn(emptyBoth[0], 'mimeType')).toBe(false);

    const nullBoth = collectContentFileUris({
      parts: [
        {
          fileData: {
            fileUri: 'gs://my-bucket/b.txt',
            mimeType: null,
            mime_type: null,
          },
        },
      ],
    });
    expect(nullBoth).toEqual([{uri: 'gs://my-bucket/b.txt'}]);
    expect(Object.hasOwn(nullBoth[0], 'mimeType')).toBe(false);
  });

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
  });

  it('rejects non-plain objects, non-array parts, sparse arrays, and inherited keys', () => {
    const sparseParts = new Array<unknown>(1);
    const inheritedPart = Object.create({
      fileData: {fileUri: 'gs://my-bucket/inherited.txt'},
    }) as Record<string, unknown>;

    for (const badContent of [
      'hello',
      123,
      [],
      new Date(),
      {parts: 'not-an-array'},
      {parts: 123},
      {parts: {}},
      {parts: ['not-a-part']},
      {parts: sparseParts},
      {parts: [inheritedPart]},
      {parts: [{fileData: 'not-an-object'}]},
    ]) {
      expect(() => collectContentFileUris(badContent)).toThrow(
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
    nullProtoContent['parts'] = [nullProtoPart];

    expect(collectContentFileUris(nullProtoContent)).toEqual([
      {uri: 'gs://my-bucket/null-proto.txt'},
    ]);

    const parsed: unknown = JSON.parse(
      '{"__proto__":{"polluted":true},"parts":[{"text":"hi"}]}',
    );
    expect(collectContentFileUris(parsed)).toEqual([]);
  });
});

describe('assertAllowedContentFileUris', () => {
  it('defaults to denyAllFileUris and rejects non-function policies up front', async () => {
    await expect(
      assertAllowedContentFileUris({parts: [{text: 'hello'}]}),
    ).resolves.toBeUndefined();

    await expect(
      assertAllowedContentFileUris({
        parts: [{fileData: {fileUri: 'gs://my-bucket/a.txt'}}],
      }),
    ).rejects.toThrow(InputValidationError);

    await expect(
      Reflect.apply(assertAllowedContentFileUris, undefined, [
        {parts: [{text: 'hello'}]},
        'not-a-function',
      ]),
    ).rejects.toThrow(InputValidationError);
  });

  it('forwards context fields and omits mimeType when absent or empty', async () => {
    const seenContexts: FileUriPolicyContext[] = [];
    const source: FileUriPolicySource = 'a2a';
    const policy: FileUriPolicy = async (_uri, context) => {
      if (context) {
        seenContexts.push(context);
      }
      return true;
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
        ],
      },
      policy,
      {
        source,
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
      },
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
    ]);
    expect(Object.hasOwn(seenContexts[1], 'mimeType')).toBe(false);
  });

  it('requires strict boolean true from sync and async policies', async () => {
    const syncAllow = allowFileUriPrefixes(['gs://my-bucket/']);
    await expect(
      assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: 'gs://my-bucket/ok.txt'}}]},
        syncAllow,
      ),
    ).resolves.toBeUndefined();

    for (const truthyValue of [1, 'true', {}, []]) {
      await expect(
        Reflect.apply(assertAllowedContentFileUris, undefined, [
          {parts: [{fileData: {fileUri: 'gs://my-bucket/ok.txt'}}]},
          () => truthyValue,
        ]),
      ).rejects.toThrow(InputValidationError);

      await expect(
        Reflect.apply(assertAllowedContentFileUris, undefined, [
          {parts: [{fileData: {fileUri: 'gs://my-bucket/ok.txt'}}]},
          async () => truthyValue,
        ]),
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
    let caught: unknown;
    try {
      await assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: sensitiveUri}}]},
        () => {
          throw innerError;
        },
      );
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InputValidationError);
    if (caught instanceof InputValidationError) {
      expect(caught.message).toBe(
        'Caller-supplied fileData.fileUri is not allowed by server policy.',
      );
      expect(caught.message).not.toContain('victim-bucket');
      expect(caught.cause).toBe(innerError);
    }

    let nonErrorCaught: unknown;
    try {
      await assertAllowedContentFileUris(
        {parts: [{fileData: {fileUri: sensitiveUri}}]},
        () => {
          throw 'boom';
        },
      );
    } catch (err: unknown) {
      nonErrorCaught = err;
    }
    expect(nonErrorCaught).toBeInstanceOf(InputValidationError);
    if (nonErrorCaught instanceof InputValidationError) {
      expect(nonErrorCaught.cause).toBe('boom');
      expect(nonErrorCaught.message).not.toContain('boom');
    }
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

  const neverSafeCandidateUris: readonly [string, string][] = [
    ['file scheme', 'file:///etc/passwd'],
    ['javascript authority URL', 'javascript://example.com/a'],
    ['javascript bare URI', 'javascript:alert(1)'],
    ['data URI', 'data:text/plain;base64,aGk='],
    ['ftp scheme', 'ftp://example.com/a'],
    ['jar scheme', 'jar://example.com/a'],
    ['gopher scheme', 'gopher://example.com/a'],
    ['vbscript scheme', 'vbscript://example.com/a'],
    ['ws scheme', 'ws://example.com/a'],
    ['wss scheme', 'wss://example.com/a'],
    [
      'raw path traversal in https URL',
      'https://files.example.com/alice/../bob/secret',
    ],
    [
      'percent-encoded path traversal in https URL',
      'https://files.example.com/alice/%2e%2e/bob/secret',
    ],
    [
      'path-parameter traversal in https URL',
      'https://files.example.com/alice/..;/bob/secret',
    ],
    [
      'path-parameter traversal with query string',
      'https://files.example.com/alice/..;v=1/bob/secret?sig=1',
    ],
    [
      'dot-dot segment before query string',
      'https://files.example.com/alice/..?sig=1',
    ],
    [
      'percent-encoded semicolon path-parameter traversal',
      'https://files.example.com/alice/..%3b/bob/secret',
    ],
    ['raw path traversal in gs URL', 'gs://my-bucket/a/../secret'],
    ['percent-encoded traversal in gs URL', 'gs://my-bucket/a/%2e%2e/secret'],
    ['double slash in path', 'https://example.com//a'],
    ['backslash in path', 'https://example.com/a\\b'],
    ['embedded credentials', buildCredentialUrl('https:', 'example.com/a')],
    ['empty userinfo with @', 'https://@example.com/a'],
    ['empty user and password with :@', 'https://:@example.com/a'],
    ['percent-encoded @ in authority', 'https://user%40example.com/a'],
    ['percent-encoded colon in authority', 'https://example.com%3a443/a'],
    ['empty port colon', 'https://example.com:/a'],
    ['port zero', 'https://example.com:0/a'],
    ['zero-padded default port', 'https://example.com:0443/a'],
    ['decimal integer IP literal', 'https://2130706433/a'],
    ['short IPv4 literal', 'https://127.1/a'],
    ['empty authority before query', 'https://?foo=bar'],
    ['localhost', 'http://localhost/admin'],
    ['localhost with trailing dot', 'http://localhost./admin'],
    ['subdomain of localhost', 'http://foo.localhost/x'],
    ['loopback IPv4', 'http://127.0.0.1/x'],
    ['cloud metadata IPv4', 'http://169.254.169.254/computeMetadata/v1/'],
    ['metadata host', 'http://metadata/computeMetadata/v1/'],
    ['metadata.goog host', 'http://metadata.goog/computeMetadata/v1/'],
    ['metadata.google host', 'http://metadata.google/computeMetadata/v1/'],
    [
      'metadata.google.internal host',
      'http://metadata.google.internal/computeMetadata/v1/',
    ],
    [
      'metadata.google.internal with trailing dot',
      'http://metadata.google.internal./computeMetadata/v1/',
    ],
    ['loopback IPv6', 'http://[::1]/x'],
    ['IPv6 literal', 'https://[2001:db8::1]/a'],
    ['public IPv4 literal', 'https://8.8.8.8/a'],
    ['leading whitespace', ' gs://my-bucket/a.txt '],
    ['embedded newline', 'https://example.com/a\nb'],
    ['encoded CRLF in path', 'https://example.com/a%0d%0a'],
    ['encoded null byte in path', 'https://example.com/a%00'],
    ['malformed percent escape in path', 'https://example.com/a/%ZZ'],
    ['fragment identifier', 'https://example.com/a#frag'],
    ['query and fragment identifier', 'https://example.com/a?x=1#frag'],
    ['backslash in query string', 'https://example.com/a?x=1\\b'],
    ['encoded null byte in query string', 'https://example.com/a?x=%00'],
    ['encoded CRLF in query string', 'https://example.com/a?x=%0d%0a'],
    ['malformed percent escape in query string', 'https://example.com/a?x=%ZZ'],
    ['query string on gs URI', 'gs://my-bucket/a?x=1'],
    ['gs query traversal', 'gs://my-bucket/inbox/?/../../secret'],
    ['provider file ID traversal', 'files/../abc'],
    ['provider file ID nested slash', 'files/abc/def'],
    ['openai file ID traversal', 'file-../abc'],
    ['provider file ID missing id', 'files/'],
    ['provider file ID uppercase', 'files/UPPER'],
    ['relative path', 'relative/path'],
    ['absolute path without scheme', '/etc/passwd'],
  ];

  it.each(neverSafeCandidateUris)(
    'rejects never-safe URI before invoking an always-true policy (%s)',
    async (_label, unsafeUri) => {
      const alwaysAllow = vi.fn(() => true);
      let caught: unknown;
      try {
        await assertAllowedContentFileUris(
          {parts: [{fileData: {fileUri: unsafeUri}}]},
          alwaysAllow,
        );
      } catch (err: unknown) {
        caught = err;
      }

      expect(alwaysAllow).not.toHaveBeenCalled();
      expect(caught).toBeInstanceOf(InputValidationError);
      if (caught instanceof InputValidationError) {
        expect(caught.message).toBe(
          'Caller-supplied fileData.fileUri is not allowed by server policy.',
        );
        expect(caught.message).not.toContain(unsafeUri);
      }
    },
  );

  it('rejects before invoking policy when any later URI in the content is never-safe', async () => {
    const policy = vi.fn(() => true);
    await expect(
      assertAllowedContentFileUris(
        {
          parts: [
            {fileData: {fileUri: 'gs://my-bucket/ok.txt'}},
            {fileData: {fileUri: 'file:///etc/passwd'}},
          ],
        },
        policy,
      ),
    ).rejects.toThrow(InputValidationError);
    expect(policy).not.toHaveBeenCalled();
  });

  it('allows custom policies to authorize signed https URLs and provider file IDs while default and prefix policies reject them', async () => {
    const signedUrl =
      'https://storage.googleapis.com/my-bucket/report.pdf?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Signature=abc%2Fdef%3D';
    const queryRootUrl = 'https://example.com?token=abc';
    const providerIds = ['files/abc-123', 'file-abc123XYZ', 'assistant-abc123'];
    const customAllow = vi.fn(() => true);

    await expect(
      assertAllowedContentFileUris(
        {
          parts: [
            {fileData: {fileUri: signedUrl, mimeType: 'application/pdf'}},
            {fileData: {fileUri: queryRootUrl}},
            ...providerIds.map((fileUri) => ({fileData: {fileUri}})),
          ],
        },
        customAllow,
      ),
    ).resolves.toBeUndefined();
    expect(customAllow).toHaveBeenCalledTimes(2 + providerIds.length);

    const prefixPolicy = allowFileUriPrefixes([
      'https://storage.googleapis.com/my-bucket/',
    ]);
    for (const uri of [signedUrl, ...providerIds]) {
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

  it('ignores runtime mimeType passed on caller context when part has no mimeType', async () => {
    const seenContexts: FileUriPolicyContext[] = [];
    const contextWithExtraMime: FileUriPolicyContext = {
      source: 'http',
      appName: 'myApp',
      userId: 'user-1',
      sessionId: 'session-1',
      mimeType: 'text/plain',
    };

    await assertAllowedContentFileUris(
      {
        parts: [
          {fileData: {fileUri: 'gs://my-bucket/no-mime.bin'}},
          {
            fileData: {
              fileUri: 'gs://my-bucket/with-mime.pdf',
              mimeType: 'application/pdf',
            },
          },
        ],
      },
      (_uri, ctx) => {
        if (ctx) {
          seenContexts.push(ctx);
        }
        return true;
      },
      contextWithExtraMime,
    );

    expect(seenContexts).toEqual([
      {
        source: 'http',
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
      },
      {
        source: 'http',
        appName: 'myApp',
        userId: 'user-1',
        sessionId: 'session-1',
        mimeType: 'application/pdf',
      },
    ]);
    expect(Object.hasOwn(seenContexts[0], 'mimeType')).toBe(false);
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

  it('rejects malformed content shapes, supports null-prototype records, and does not echo caller values', () => {
    const sparse = new Array<unknown>(1);
    const inheritedForbidden = Object.create({
      functionCall: {name: 'evil'},
    }) as Record<string, unknown>;

    for (const bad of [
      'bad',
      [],
      new Date(),
      {parts: 'bad'},
      {parts: 123},
      {parts: {}},
      {parts: [null]},
      {parts: sparse},
      {parts: [inheritedForbidden]},
    ]) {
      expect(() => assertAllowedInboundUserParts(bad)).toThrow(
        InputValidationError,
      );
    }

    const nullProtoPart: Record<string, unknown> = Object.create(null);
    nullProtoPart['text'] = 'safe';
    expect(() =>
      assertAllowedInboundUserParts({parts: [nullProtoPart]}),
    ).not.toThrow();

    const secretMarker = 'sensitive-caller-payload';
    let caught: unknown;
    try {
      assertAllowedInboundUserParts({
        parts: [{thoughtSignature: secretMarker}],
      });
    } catch (err: unknown) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(InputValidationError);
    if (caught instanceof Error) {
      expect(caught.message).not.toContain(secretMarker);
    }
  });
});
