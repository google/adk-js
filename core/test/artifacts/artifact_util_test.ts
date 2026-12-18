/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  getArtifactUri,
  InputValidationError,
  isArtifactRef,
  parseArtifactUri,
  type GetArtifactUriParams,
  type ParsedArtifactUri,
} from '@google/adk';
import type {Part} from '@google/genai';
import {describe, expect, it} from 'vitest';
import {
  isRewindTombstone,
  MAX_ARTIFACT_REFERENCE_DEPTH,
  resolveArtifactReference,
  validateArtifactPayload,
  validateArtifactReferenceScope,
} from '../../src/artifacts/artifact_util.js';

describe('parseArtifactUri', () => {
  it('parses a valid session-scoped artifact URI', () => {
    const uri =
      'artifact://apps/app1/users/user1/sessions/session1/artifacts/file1/versions/123';

    const parsed = parseArtifactUri(uri);

    expect(parsed).toEqual({
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 123,
    } satisfies ParsedArtifactUri);
  });

  it('parses a session-scoped artifact URI with a nested filename', () => {
    const uri =
      'artifact://apps/app1/users/user1/sessions/session1/artifacts/folder/file1/versions/123';

    const parsed = parseArtifactUri(uri);

    expect(parsed).toEqual({
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'folder/file1',
      version: 123,
    });
  });

  it('parses a valid user-scoped artifact URI', () => {
    const uri = 'artifact://apps/app2/users/user2/artifacts/file2/versions/456';

    const parsed = parseArtifactUri(uri);

    expect(parsed).toBeDefined();
    expect(parsed?.appName).toBe('app2');
    expect(parsed?.userId).toBe('user2');
    expect(parsed?.sessionId).toBeUndefined();
    expect(parsed?.filename).toBe('file2');
    expect(parsed?.version).toBe(456);
  });

  it('parses a user-scoped artifact URI with a nested filename', () => {
    const uri =
      'artifact://apps/app2/users/user2/artifacts/folder/file2/versions/456';

    const parsed = parseArtifactUri(uri);

    expect(parsed).toEqual({
      appName: 'app2',
      userId: 'user2',
      filename: 'folder/file2',
      version: 456,
    });
    expect(parsed?.sessionId).toBeUndefined();
  });

  it('parses artifact URIs when appName and userId contain slashes', () => {
    const appName = 'projects/123/locations/us-central1/reasoningEngines/456';
    const userId = 'group/user123';
    const sessionId = 'sess123';
    const filename = 'safe.txt';
    const version = 1;

    const sessionUri = getArtifactUri({
      appName,
      userId,
      sessionId,
      filename,
      version,
    });
    expect(parseArtifactUri(sessionUri)).toEqual({
      appName,
      userId,
      sessionId,
      filename,
      version,
    });

    const userUri = getArtifactUri({
      appName,
      userId,
      filename,
      version,
    });
    const parsedUser = parseArtifactUri(userUri);
    expect(parsedUser).toEqual({
      appName,
      userId,
      filename,
      version,
    });
    expect(parsedUser?.sessionId).toBeUndefined();
  });

  it('parses an artifact URI when sessionId contains slashes', () => {
    const appName = 'projects/123/locations/us-central1/reasoningEngines/456';
    const userId = 'group/user123';
    const sessionId = 'team/sess123';
    const filename = 'safe.txt';
    const version = 1;

    const uri = getArtifactUri({
      appName,
      userId,
      sessionId,
      filename,
      version,
    });

    expect(parseArtifactUri(uri)).toEqual({
      appName,
      userId,
      sessionId,
      filename,
      version,
    });
  });

  it('parses a user-scoped artifact URI whose filename contains sessions', () => {
    const appName = 'myApp';
    const userId = 'alice';
    const filename = 'sessions/sess1/artifacts/data.txt';
    const version = 1;

    const uri = getArtifactUri({appName, userId, filename, version});
    const parsed = parseArtifactUri(uri);

    expect(parsed).toEqual({
      appName,
      userId,
      filename,
      version,
    });
    expect(parsed?.sessionId).toBeUndefined();
  });

  it('preserves a padded sessionId segment when parsing', () => {
    const uri =
      'artifact://apps/app1/users/user1/sessions/session1 /artifacts/file1/versions/123';

    const parsed = parseArtifactUri(uri);

    expect(parsed?.sessionId).toBe('session1 ');
  });

  it.each([
    '',
    'http://example.com',
    'artifact://invalid',
    'artifact://app1/user1/sessions/session1/artifacts/file1',
    'artifact://apps/app1/users/user1/sessions/session1/artifacts/file1',
    'artifact://apps/app1/users/user1/artifacts/file1',
    'artifact://apps/app1/users/user1/artifacts/file1/versions/1/extra',
    'artifact://apps/a/users/b/users/u1/artifacts/file1/versions/0',
    'artifact://apps/app1/users/user1/artifacts/file1/versions/99999999999999999999999',
    'artifact://apps/app1/users/user1/sessions/session1\n/artifacts/file1/versions/1',
    'artifact://apps/app1/users/user1/artifacts//versions/1',
  ])('returns undefined for invalid artifact URI %j', (invalidUri) => {
    expect(parseArtifactUri(invalidUri)).toBeUndefined();
  });
});

describe('getArtifactUri', () => {
  it('constructs a session-scoped artifact URI', () => {
    const params: GetArtifactUriParams = {
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 123,
    };

    expect(getArtifactUri(params)).toBe(
      'artifact://apps/app1/users/user1/sessions/session1/artifacts/file1/versions/123',
    );
  });

  it.each([undefined, ''])(
    'constructs a user-scoped artifact URI when sessionId is %j',
    (sessionId) => {
      expect(
        getArtifactUri({
          appName: 'app2',
          userId: 'user2',
          filename: 'file2',
          version: 456,
          sessionId,
        }),
      ).toBe('artifact://apps/app2/users/user2/artifacts/file2/versions/456');
    },
  );

  it('preserves a padded sessionId when constructing an artifact URI', () => {
    expect(
      getArtifactUri({
        appName: 'app1',
        userId: 'user1',
        sessionId: '  session1\n',
        filename: 'file1',
        version: 123,
      }),
    ).toBe(
      'artifact://apps/app1/users/user1/sessions/  session1\n/artifacts/file1/versions/123',
    );
  });
});

describe('isArtifactRef', () => {
  it('returns true for a part carrying an artifact:// URI and narrows fileData.fileUri', () => {
    const artifact: Part = {
      fileData: {
        fileUri: 'artifact://apps/a/users/u/sessions/s/artifacts/f/versions/1',
        mimeType: 'text/plain',
      },
    };

    expect(isArtifactRef(artifact)).toBe(true);
    if (isArtifactRef(artifact)) {
      const narrowedUri: string = artifact.fileData.fileUri;
      expect(narrowedUri).toBe(
        'artifact://apps/a/users/u/sessions/s/artifacts/f/versions/1',
      );
    }
  });

  it.each<Part>([
    {text: 'hello'},
    {inlineData: {data: 'MTIz', mimeType: 'text/plain'}},
    {fileData: {fileUri: 'http://example.com', mimeType: 'text/plain'}},
    {fileData: {fileUri: undefined, mimeType: 'text/plain'}},
    {},
  ])('returns false for non-reference part %j', (part) => {
    expect(isArtifactRef(part)).toBe(false);
  });
});

describe('validateArtifactReferenceScope', () => {
  it.each<
    [callerSessionId: string | undefined, uriSessionId: string | undefined]
  >([
    ['session1', 'session1'],
    ['session1', undefined],
    [undefined, undefined],
  ])(
    'allows references within scope (caller=%j, uri=%j)',
    (callerSessionId, uriSessionId) => {
      const parsedUri: ParsedArtifactUri = {
        appName: 'app1',
        userId: 'user1',
        sessionId: uriSessionId,
        filename: 'file1',
        version: 1,
      };

      expect(() =>
        validateArtifactReferenceScope({
          appName: 'app1',
          userId: 'user1',
          sessionId: callerSessionId,
          parsedUri,
        }),
      ).not.toThrow();
    },
  );

  it.each<[uriAppName: string, uriUserId: string]>([
    ['other-app', 'user1'],
    ['app1', 'other-user'],
    ['other-app', 'other-user'],
  ])(
    'rejects references owned by another app or user (%s, %s)',
    (uriAppName, uriUserId) => {
      const parsedUri: ParsedArtifactUri = {
        appName: uriAppName,
        userId: uriUserId,
        sessionId: 'session1',
        filename: 'file1',
        version: 1,
      };

      expect(() =>
        validateArtifactReferenceScope({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          parsedUri,
        }),
      ).toThrow(InputValidationError);
      expect(() =>
        validateArtifactReferenceScope({
          appName: 'app1',
          userId: 'user1',
          sessionId: 'session1',
          parsedUri,
        }),
      ).toThrow('same app and user scope');
    },
  );

  it('rejects a session-scoped reference targeting another session', () => {
    const parsedUri: ParsedArtifactUri = {
      appName: 'app1',
      userId: 'user1',
      sessionId: 'other-session',
      filename: 'file1',
      version: 1,
    };

    expect(() =>
      validateArtifactReferenceScope({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        parsedUri,
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateArtifactReferenceScope({
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        parsedUri,
      }),
    ).toThrow('same session scope');
  });

  it('rejects a session-scoped reference when caller has no sessionId', () => {
    const parsedUri: ParsedArtifactUri = {
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 1,
    };

    expect(() =>
      validateArtifactReferenceScope({
        appName: 'app1',
        userId: 'user1',
        sessionId: undefined,
        parsedUri,
      }),
    ).toThrow('same session scope');
  });
});

describe('resolveArtifactReference', () => {
  it('resolves valid in-scope references within the depth budget', () => {
    const fileUri = getArtifactUri({
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 0,
    });

    expect(
      resolveArtifactReference({
        fileUri,
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        remainingDepth: MAX_ARTIFACT_REFERENCE_DEPTH,
      }),
    ).toEqual({
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 0,
    });
  });

  it('rejects when remainingDepth is exhausted', () => {
    const fileUri = getArtifactUri({
      appName: 'app1',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 0,
    });

    expect(() =>
      resolveArtifactReference({
        fileUri,
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        remainingDepth: 0,
      }),
    ).toThrow('maximum recursion depth');
  });

  it('rejects malformed artifact URIs with InputValidationError', () => {
    expect(() =>
      resolveArtifactReference({
        fileUri: 'artifact://invalid',
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        remainingDepth: MAX_ARTIFACT_REFERENCE_DEPTH,
      }),
    ).toThrow(InputValidationError);
  });

  it('rejects out-of-scope URIs with InputValidationError', () => {
    const fileUri = getArtifactUri({
      appName: 'other-app',
      userId: 'user1',
      sessionId: 'session1',
      filename: 'file1',
      version: 0,
    });

    expect(() =>
      resolveArtifactReference({
        fileUri,
        appName: 'app1',
        userId: 'user1',
        sessionId: 'session1',
        remainingDepth: MAX_ARTIFACT_REFERENCE_DEPTH,
      }),
    ).toThrow(InputValidationError);
  });
});

describe('isRewindTombstone', () => {
  it('matches an empty application/octet-stream inline blob with no extra fields', () => {
    expect(
      isRewindTombstone({
        inlineData: {mimeType: 'application/octet-stream', data: ''},
      }),
    ).toBe(true);
  });

  it.each<Part>([
    {inlineData: {mimeType: 'application/octet-stream', data: 'AQ=='}},
    {inlineData: {mimeType: 'application/pdf', data: ''}},
    {
      inlineData: {
        mimeType: 'application/octet-stream',
        data: '',
        displayName: 'empty.bin',
      },
    },
    {
      inlineData: {mimeType: 'application/octet-stream', data: ''},
      thought: true,
    },
    {text: ''},
    {fileData: {fileUri: 'gs://bucket/empty.bin'}},
    {},
  ])('returns false for non-tombstone part %j', (part) => {
    expect(isRewindTombstone(part)).toBe(false);
  });
});

describe('validateArtifactPayload', () => {
  const scope = {appName: 'app1', userId: 'user1', sessionId: 'session1'};

  it('narrows valid inlineData, text, external fileData, and artifact:// references', () => {
    expect(
      validateArtifactPayload({
        ...scope,
        artifact: {
          inlineData: {
            data: 'AQID',
            mimeType: 'application/octet-stream',
            displayName: 'bytes.bin',
          },
        },
      }),
    ).toEqual({
      kind: 'inlineData',
      data: 'AQID',
      mimeType: 'application/octet-stream',
      displayName: 'bytes.bin',
    });

    expect(
      validateArtifactPayload({
        ...scope,
        artifact: {text: ''},
      }),
    ).toEqual({
      kind: 'text',
      text: '',
    });

    expect(
      validateArtifactPayload({
        ...scope,
        artifact: {
          fileData: {
            fileUri: 'gs://bucket/report.pdf',
            mimeType: 'application/pdf',
            displayName: 'report.pdf',
          },
        },
      }),
    ).toEqual({
      kind: 'fileData',
      fileUri: 'gs://bucket/report.pdf',
      mimeType: 'application/pdf',
      displayName: 'report.pdf',
      isReference: false,
    });

    const refUri = getArtifactUri({
      ...scope,
      filename: 'source.txt',
      version: 0,
    });
    expect(
      validateArtifactPayload({
        ...scope,
        artifact: {
          fileData: {fileUri: refUri, mimeType: 'text/plain'},
        },
      }),
    ).toEqual({
      kind: 'fileData',
      fileUri: refUri,
      mimeType: 'text/plain',
      displayName: undefined,
      isReference: true,
    });
  });

  it('rejects missing inlineData data, missing fileUri, empty parts, and invalid or out-of-scope references', () => {
    expect(() =>
      validateArtifactPayload({
        ...scope,
        artifact: {inlineData: {mimeType: 'image/png'}},
      }),
    ).toThrow(InputValidationError);
    expect(() =>
      validateArtifactPayload({
        ...scope,
        artifact: {fileData: {}},
      }),
    ).toThrow('Artifact fileData must have a fileUri.');
    expect(() =>
      validateArtifactPayload({
        ...scope,
        artifact: {},
      }),
    ).toThrow('Artifact must have either inlineData or text content.');
    expect(() =>
      validateArtifactPayload({
        ...scope,
        artifact: {fileData: {fileUri: 'artifact://invalid'}},
      }),
    ).toThrow('Invalid artifact reference URI');
    expect(() =>
      validateArtifactPayload({
        ...scope,
        artifact: {
          fileData: {
            fileUri: getArtifactUri({
              appName: 'other-app',
              userId: 'user1',
              sessionId: 'session1',
              filename: 'secret.txt',
              version: 0,
            }),
          },
        },
      }),
    ).toThrow('same app and user scope');
  });
});
