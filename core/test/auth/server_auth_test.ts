/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  bearerTokenAuthenticator as rootBearerTokenAuthenticator,
  extractBearerToken as rootExtractBearerToken,
  googleIapAuthenticator as rootGoogleIapAuthenticator,
  googleIdTokenAuthenticator as rootGoogleIdTokenAuthenticator,
  isUserAuthorizedForTarget as rootIsUserAuthorizedForTarget,
  timingSafeEqualStrings as rootTimingSafeEqualStrings,
  toA2aUserBuilder as rootToA2aUserBuilder,
} from '@google/adk';
import express, {type Request} from 'express';
import {
  gaxios,
  LoginTicket,
  OAuth2Client,
  type TokenPayload,
} from 'google-auth-library';
import {
  createSign,
  generateKeyPairSync,
  sign as signCrypto,
  type KeyObject,
} from 'node:crypto';
import type {IncomingHttpHeaders} from 'node:http';
import {afterEach, describe, expect, it, vi} from 'vitest';
import * as a2aBarrel from '../../src/a2a/index.js';
import {
  bearerTokenAuthenticator,
  extractBearerToken,
  getA2aCallerKind,
  googleIapAuthenticator,
  googleIdTokenAuthenticator,
  isUserAuthorizedForTarget,
  timingSafeEqualStrings,
  toA2aUserBuilder,
  type AdkRequestAuthenticator,
  type AuthenticatedCaller,
  type AuthRequestLike,
} from '../../src/auth/server_auth.js';
import {logger} from '../../src/utils/logger.js';

function createJwtWithHeader(
  header: Readonly<Record<string, unknown>>,
): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString(
    'base64url',
  );
  return `${encodedHeader}.sample-iap-body.sample-iap-sig`;
}

function createJwtWithKid(kid: string): string {
  return createJwtWithHeader({alg: 'ES256', kid});
}

interface SignJwtParams {
  readonly header: Readonly<Record<string, unknown>>;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly privateKey: KeyObject;
  readonly algorithm: 'RS256' | 'ES256';
}

function createSignedJwt({
  header,
  payload,
  privateKey,
  algorithm,
}: SignJwtParams): string {
  const encodedHeader = Buffer.from(JSON.stringify(header)).toString(
    'base64url',
  );
  const encodedPayload = Buffer.from(JSON.stringify(payload)).toString(
    'base64url',
  );
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature =
    algorithm === 'RS256'
      ? createSign('RSA-SHA256')
          .update(signingInput)
          .end()
          .sign(privateKey)
          .toString('base64url')
      : signCrypto('sha256', Buffer.from(signingInput), {
          key: privateKey,
          dsaEncoding: 'ieee-p1363',
        }).toString('base64url');
  return `${signingInput}.${signature}`;
}

const SAMPLE_TOKEN = 'sample-bearer-credential';
const SAMPLE_ID_TOKEN = 'sample-header.sample-payload.sample-sig';
const SAMPLE_IAP_ASSERTION = createJwtWithKid('keyOne');
const SAMPLE_AUDIENCE = 'sample-client-audience.apps.googleusercontent.com';
const SAMPLE_IAP_AUDIENCE = '/projects/123456/global/backendServices/987654';
const SAMPLE_PUBKEYS = {keyOne: 'sample-public-cert-material'};

function createRequest(headers: IncomingHttpHeaders): AuthRequestLike {
  return {headers, method: 'POST', url: '/run'};
}

function createHeadersWithArray(
  name: string,
  values: string[],
): IncomingHttpHeaders {
  const headers: IncomingHttpHeaders = {};
  Object.defineProperty(headers, name, {
    value: values,
    enumerable: true,
    configurable: true,
  });
  return headers;
}

function createExpressRequest(headers: IncomingHttpHeaders): Request {
  const req: Request = Object.assign(Object.create(express.request), {
    headers,
    method: 'POST',
    url: '/a2a',
  });
  return req;
}

function createTokenPayload(
  overrides: Partial<TokenPayload> = {},
): TokenPayload {
  return {
    iss: 'https://accounts.google.com',
    aud: SAMPLE_AUDIENCE,
    sub: 'user-sub-123',
    iat: 1700000000,
    exp: 1700003600,
    email: 'alice@example.com',
    email_verified: true,
    ...overrides,
  };
}

function createIapPayload(overrides: Partial<TokenPayload> = {}): TokenPayload {
  return {
    iss: 'https://cloud.google.com/iap',
    aud: SAMPLE_IAP_AUDIENCE,
    sub: 'accounts.google.com:100200300',
    iat: 1700000000,
    exp: 1700003600,
    email: 'bob@example.com',
    ...overrides,
  };
}

function createIapKeysHttpResponse(
  cacheControl?: string,
): gaxios.GaxiosResponse<void> {
  const headers = new Headers();
  if (cacheControl !== undefined) {
    headers.set('cache-control', cacheControl);
  }
  return Object.assign(new Response(null, {headers}), {
    config: {
      headers: new Headers(),
      url: new URL('https://www.gstatic.com/iap/verify/public_key'),
    },
    data: undefined,
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('timingSafeEqualStrings', () => {
  it.each([
    ['equal ASCII strings', 'hello-world', 'hello-world', true],
    ['equal UTF-8 strings', 'café-token-✓', 'café-token-✓', true],
    ['equal empty strings', '', '', true],
    ['mismatched same-length strings', 'alpha-1', 'alpha-2', false],
    [
      'mismatched different-length strings',
      'short',
      'much-longer-value',
      false,
    ],
    ['empty vs non-empty string', '', 'non-empty', false],
    ['non-empty vs empty string', 'non-empty', '', false],
  ])('evaluates %s', (_label, left, right, expected) => {
    expect(timingSafeEqualStrings(left, right)).toBe(expected);
  });
});

describe('extractBearerToken', () => {
  it.each([
    ['standard Bearer scheme', `Bearer ${SAMPLE_TOKEN}`, SAMPLE_TOKEN],
    ['lowercase bearer scheme', `bearer ${SAMPLE_TOKEN}`, SAMPLE_TOKEN],
    ['mixed-case bearer scheme', `BeArEr ${SAMPLE_TOKEN}`, SAMPLE_TOKEN],
    ['multiple spaces after scheme', `Bearer   ${SAMPLE_TOKEN}`, SAMPLE_TOKEN],
    [
      'JWT and base64url characters',
      `Bearer ${SAMPLE_ID_TOKEN}_-~+/=`,
      `${SAMPLE_ID_TOKEN}_-~+/=`,
    ],
  ])('extracts token for %s', (_label, header, expected) => {
    expect(extractBearerToken(header)).toBe(expected);
  });

  it.each([
    ['undefined header', undefined],
    ['empty string', ''],
    ['array header', [`Bearer ${SAMPLE_TOKEN}`, `Bearer ${SAMPLE_TOKEN}`]],
    ['non-Bearer scheme', 'Basic dXNlcjpwYXNz'],
    ['missing separator space', `Bearer${SAMPLE_TOKEN}`],
    ['empty credential after space', 'Bearer '],
    ['whitespace-only credential', 'Bearer    '],
    ['embedded space', 'Bearer first second'],
    ['trailing space', `Bearer ${SAMPLE_TOKEN} `],
    ['embedded tab', 'Bearer first\tsecond'],
    ['null control character', 'Bearer first\x00second'],
    ['CRLF control characters', 'Bearer first\r\nsecond'],
    ['DEL control character', 'Bearer first\x7fsecond'],
  ])('returns undefined for %s', (_label, header) => {
    expect(extractBearerToken(header)).toBeUndefined();
  });
});

describe('isUserAuthorizedForTarget', () => {
  it('allows service callers for any target user', () => {
    const caller: AuthenticatedCaller = {
      authenticated: true,
      kind: 'service',
      userId: 'bff-service',
    };

    expect(isUserAuthorizedForTarget(caller, 'alice')).toBe(true);
    expect(isUserAuthorizedForTarget(caller, 'bob')).toBe(true);
    expect(isUserAuthorizedForTarget(caller, '')).toBe(true);
  });

  it('allows user callers only on an exact non-empty userId match', () => {
    const caller: AuthenticatedCaller = {
      authenticated: true,
      kind: 'user',
      userId: 'alice',
    };

    expect(isUserAuthorizedForTarget(caller, 'alice')).toBe(true);
    expect(isUserAuthorizedForTarget(caller, 'bob')).toBe(false);
    expect(isUserAuthorizedForTarget(caller, 'alice ')).toBe(false);
  });

  it('rejects user callers with an empty userId even for an empty target', () => {
    const caller: AuthenticatedCaller = {
      authenticated: true,
      kind: 'user',
      userId: '',
    };

    expect(isUserAuthorizedForTarget(caller, '')).toBe(false);
    expect(isUserAuthorizedForTarget(caller, 'alice')).toBe(false);
  });

  it('rejects user callers with a whitespace-only userId even on exact match', () => {
    const caller: AuthenticatedCaller = {
      authenticated: true,
      kind: 'user',
      userId: '   ',
    };

    expect(isUserAuthorizedForTarget(caller, '   ')).toBe(false);
  });

  it('rejects callers whose authenticated flag is not strictly true or whose shape is invalid', () => {
    const unauthenticatedService = JSON.parse(
      '{"authenticated":false,"kind":"service","userId":"svc"}',
    );
    const stringAuthenticatedUser = JSON.parse(
      '{"authenticated":"true","kind":"user","userId":"alice"}',
    );

    expect(isUserAuthorizedForTarget(unauthenticatedService, 'alice')).toBe(
      false,
    );
    expect(isUserAuthorizedForTarget(stringAuthenticatedUser, 'alice')).toBe(
      false,
    );
    expect(isUserAuthorizedForTarget(JSON.parse('null'), 'alice')).toBe(false);
    expect(isUserAuthorizedForTarget(JSON.parse('[]'), 'alice')).toBe(false);
  });

  it('throws on unknown caller kind without leaking caller claims', () => {
    const unknownCaller = JSON.parse(
      '{"authenticated":true,"kind":"admin","userId":"alice","claims":{"email":"sensitive@example.com"}}',
    );

    expect(() => isUserAuthorizedForTarget(unknownCaller, 'alice')).toThrow(
      /^Unknown AuthenticatedCaller kind: admin$/,
    );
  });
});

describe('bearerTokenAuthenticator', () => {
  it.each([
    ['empty token', ''],
    ['whitespace-only token', '   \t  '],
  ])('throws on %s', (_label, token) => {
    expect(() => bearerTokenAuthenticator(token)).toThrow(/non-empty string/);
  });

  it('throws TypeError when token is not a string', () => {
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [123]),
    ).toThrow(TypeError);
  });

  it('throws TypeError when options or bindToUser have invalid runtime types', () => {
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [SAMPLE_TOKEN, null]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [SAMPLE_TOKEN, []]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [
        SAMPLE_TOKEN,
        {bindToUser: 'true'},
      ]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [
        SAMPLE_TOKEN,
        {bindToUser: 1},
      ]),
    ).toThrow(TypeError);
  });

  it.each([
    ['embedded space', 'pass phrase'],
    ['embedded tab', 'tok\ten'],
    ['control character', 'tok\nen'],
    ['DEL control character', 'tok\x7fen'],
    ['non-ASCII character', 'café-token'],
  ])('throws at construction when token contains %s', (_label, token) => {
    expect(() => bearerTokenAuthenticator(token)).toThrow(
      /printable non-whitespace ASCII/,
    );
  });

  it('requires a non-empty userId when bindToUser is true', () => {
    expect(() =>
      bearerTokenAuthenticator(SAMPLE_TOKEN, {bindToUser: true}),
    ).toThrow(/userId is required/);
    expect(() =>
      bearerTokenAuthenticator(SAMPLE_TOKEN, {bindToUser: true, userId: '   '}),
    ).toThrow(/non-empty string/);
  });

  it('rejects explicitly empty or non-string userId even without bindToUser', () => {
    expect(() => bearerTokenAuthenticator(SAMPLE_TOKEN, {userId: ''})).toThrow(
      /non-empty string/,
    );
    expect(() =>
      bearerTokenAuthenticator(SAMPLE_TOKEN, {userId: '  '}),
    ).toThrow(/non-empty string/);
    expect(() =>
      Reflect.apply(bearerTokenAuthenticator, undefined, [
        SAMPLE_TOKEN,
        {userId: 42},
      ]),
    ).toThrow(TypeError);
  });

  it('authenticates as a service caller by default and trims configured values', async () => {
    const auth = bearerTokenAuthenticator(`  ${SAMPLE_TOKEN}  `);

    const caller = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_TOKEN}`}),
    );

    expect(caller).toEqual({
      authenticated: true,
      kind: 'service',
      userId: 'bearer-token',
    });
  });

  it('authenticates with a custom service userId when bindToUser is omitted', async () => {
    const auth = bearerTokenAuthenticator(SAMPLE_TOKEN, {
      userId: '  gateway-bff  ',
    });

    const caller = await auth(
      createRequest({authorization: `bearer ${SAMPLE_TOKEN}`}),
    );

    expect(caller).toEqual({
      authenticated: true,
      kind: 'service',
      userId: 'gateway-bff',
    });
  });

  it('authenticates as a user caller when bindToUser is true', async () => {
    const auth = bearerTokenAuthenticator(SAMPLE_TOKEN, {
      bindToUser: true,
      userId: '  alice-user  ',
    });

    const caller = await auth(
      createRequest({Authorization: `BeArEr ${SAMPLE_TOKEN}`}),
    );

    expect(caller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'alice-user',
    });
  });

  it('rejects duplicate authorization header keys that differ only in casing', async () => {
    const auth = bearerTokenAuthenticator(SAMPLE_TOKEN);

    const caller = await auth(
      createRequest({
        Authorization: `Bearer ${SAMPLE_TOKEN}`,
        authorization: `Bearer ${SAMPLE_TOKEN}`,
      }),
    );

    expect(caller).toBeNull();
  });

  it.each<[string, IncomingHttpHeaders]>([
    ['missing header', {}],
    [
      'array header',
      createHeadersWithArray('authorization', [`Bearer ${SAMPLE_TOKEN}`]),
    ],
    ['non-Bearer scheme', {authorization: `Basic ${SAMPLE_TOKEN}`}],
    [
      'malformed trailing token',
      {authorization: `Bearer ${SAMPLE_TOKEN} extra`},
    ],
    [
      'wrong token of the same length',
      {authorization: 'Bearer SAMPLE-BEARER-CREDENTIAL'},
    ],
    [
      'wrong token of a different length',
      {authorization: `Bearer ${SAMPLE_TOKEN}-extra`},
    ],
  ])('returns null for %s', async (_label, headers) => {
    const auth = bearerTokenAuthenticator(SAMPLE_TOKEN);

    expect(await auth(createRequest(headers))).toBeNull();
  });

  it('returns null safely when request or headers are missing or invalid', async () => {
    const auth = bearerTokenAuthenticator(SAMPLE_TOKEN);

    expect(await Reflect.apply(auth, undefined, [undefined])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: null}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: []}])).toBeNull();
  });
});

describe('googleIdTokenAuthenticator', () => {
  it('validates options at construction time', () => {
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [null]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [[]]),
    ).toThrow(TypeError);
    expect(() => googleIdTokenAuthenticator({audience: ''})).toThrow(
      /audience/,
    );
    expect(() => googleIdTokenAuthenticator({audience: ['  ']})).toThrow(
      /audience/,
    );
    expect(() =>
      googleIdTokenAuthenticator({
        audience: SAMPLE_AUDIENCE,
        allowedIssuers: [],
      }),
    ).toThrow(/allowedIssuers/);
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [
        {audience: SAMPLE_AUDIENCE, userIdClaim: 'invalid'},
      ]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [
        {audience: SAMPLE_AUDIENCE, userIdClaim: null},
      ]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [
        {audience: SAMPLE_AUDIENCE, requireVerifiedEmail: 'true'},
      ]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIdTokenAuthenticator, undefined, [
        {audience: SAMPLE_AUDIENCE, requireVerifiedEmail: ''},
      ]),
    ).toThrow(TypeError);
  });

  it('defensively copies caller-supplied arrays', async () => {
    const client = new OAuth2Client();
    const audiences = [SAMPLE_AUDIENCE];
    const issuers = ['https://accounts.google.com'];
    const emails = ['alice@example.com'];
    const domains = ['example.com'];
    const auth = googleIdTokenAuthenticator({
      audience: audiences,
      allowedIssuers: issuers,
      allowedEmails: emails,
      allowedDomains: domains,
      oauth2Client: client,
    });

    audiences.push('mutated-audience');
    issuers.splice(0, issuers.length);
    emails.splice(0, emails.length);
    domains.splice(0, domains.length);

    const verifySpy = vi
      .spyOn(client, 'verifyIdToken')
      .mockImplementation(
        async () =>
          new LoginTicket(undefined, createTokenPayload({hd: 'example.com'})),
      );

    const caller = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
    );

    expect(verifySpy).toHaveBeenCalledWith({
      idToken: SAMPLE_ID_TOKEN,
      audience: SAMPLE_AUDIENCE,
    });
    expect(caller?.authenticated).toBe(true);
    expect(caller?.userId).toBe('user-sub-123');
  });

  it('verifies a valid ID token and returns a user caller with frozen claims', async () => {
    const client = new OAuth2Client();
    const payload = createTokenPayload();
    const verifySpy = vi
      .spyOn(client, 'verifyIdToken')
      .mockImplementation(async () => new LoginTicket(undefined, payload));
    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    const caller = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
    );

    expect(verifySpy).toHaveBeenCalledWith({
      idToken: SAMPLE_ID_TOKEN,
      audience: SAMPLE_AUDIENCE,
    });
    expect(caller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'user-sub-123',
      claims: payload,
    });
    expect(Object.isFrozen(caller?.claims)).toBe(true);
  });

  it('forwards multiple audiences to verifyIdToken and returns null when verifyIdToken rejects', async () => {
    const client = new OAuth2Client();
    const audiences = ['aud-one', 'aud-two'];
    const verifySpy = vi
      .spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(undefined, createTokenPayload({aud: 'aud-two'})),
      )
      .mockRejectedValueOnce(new Error('Wrong recipient'));
    const auth = googleIdTokenAuthenticator({
      audience: audiences,
      oauth2Client: client,
    });

    const allowed = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
    );
    const rejected = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
    );

    expect(verifySpy).toHaveBeenNthCalledWith(1, {
      idToken: SAMPLE_ID_TOKEN,
      audience: ['aud-one', 'aud-two'],
    });
    expect(allowed?.userId).toBe('user-sub-123');
    expect(rejected).toBeNull();
  });

  it.each<[string, IncomingHttpHeaders]>([
    ['missing header', {}],
    ['non-Bearer scheme', {authorization: 'Basic abc'}],
    [
      'array header',
      createHeadersWithArray('authorization', [`Bearer ${SAMPLE_ID_TOKEN}`]),
    ],
    ['malformed token', {authorization: `Bearer ${SAMPLE_ID_TOKEN} extra`}],
    ['opaque non-JWT token', {authorization: 'Bearer opaque-api-token'}],
    ['two-segment JWT', {authorization: 'Bearer header.payload'}],
    ['four-segment JWT', {authorization: 'Bearer header.payload.sig.extra'}],
    ['empty JWT signature segment', {authorization: 'Bearer header.payload.'}],
    [
      'non-base64url characters in JWT',
      {authorization: 'Bearer header.pay+load.sig='},
    ],
    [
      'duplicate casing header',
      {
        Authorization: `Bearer ${SAMPLE_ID_TOKEN}`,
        authorization: `Bearer ${SAMPLE_ID_TOKEN}`,
      },
    ],
  ])('skips verifyIdToken for %s', async (_label, headers) => {
    const client = new OAuth2Client();
    const verifySpy = vi.spyOn(client, 'verifyIdToken');
    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(await auth(createRequest(headers))).toBeNull();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('returns null safely without verifying when request or headers are missing or invalid', async () => {
    const client = new OAuth2Client();
    const verifySpy = vi.spyOn(client, 'verifyIdToken');
    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(await Reflect.apply(auth, undefined, [undefined])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: null}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: []}])).toBeNull();
    expect(verifySpy).not.toHaveBeenCalled();
  });

  it('returns null and logs a fixed debug message without token contents when verification throws', async () => {
    const client = new OAuth2Client();
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(client, 'verifyIdToken').mockImplementation(async () => {
      throw new Error(`Invalid signature on ${SAMPLE_ID_TOKEN}`);
    });
    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(String(debugSpy.mock.calls[0]?.[0])).not.toContain(SAMPLE_ID_TOKEN);
  });

  it('returns null when LoginTicket has no payload', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken').mockImplementation(
      async () => new LoginTicket(),
    );
    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();
  });

  it('enforces default and custom allowedIssuers when a custom oauth2Client is passed', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'accounts.google.com'}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'googleapis.com'}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'https://untrusted.example'}),
          ),
      );
    const defaultAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      (
        await defaultAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('user-sub-123');
    expect(
      await defaultAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
    expect(
      await defaultAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();

    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'https://issuer.custom.example'}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'https://accounts.google.com'}),
          ),
      );
    const customAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedIssuers: ['https://issuer.custom.example'],
      oauth2Client: client,
    });

    expect(
      (
        await customAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('user-sub-123');
    expect(
      await customAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
  });

  it('forwards custom allowedIssuers to the default OAuth2Client', async () => {
    vi.spyOn(gaxios.Gaxios.prototype, 'request').mockImplementation(async () =>
      Object.assign(new Response(JSON.stringify(SAMPLE_PUBKEYS)), {
        config: {
          headers: new Headers(),
          url: new URL('https://www.googleapis.com/oauth2/v1/certs'),
        },
        data: SAMPLE_PUBKEYS,
      }),
    );
    const verifyJwtSpy = vi
      .spyOn(OAuth2Client.prototype, 'verifySignedJwtWithCertsAsync')
      .mockImplementation(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({iss: 'https://issuer.custom.example'}),
          ),
      );

    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedIssuers: ['https://issuer.custom.example'],
    });

    const caller = await auth(
      createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
    );

    expect(verifyJwtSpy).toHaveBeenCalledWith(
      SAMPLE_ID_TOKEN,
      SAMPLE_PUBKEYS,
      SAMPLE_AUDIENCE,
      ['https://issuer.custom.example'],
      undefined,
    );
    expect(caller?.userId).toBe('user-sub-123');
  });

  it('requires verified email by default when userIdClaim is email and allows opt-out', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({email_verified: false}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({email_verified: undefined}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({email_verified: true}),
          ),
      );

    const strictAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      userIdClaim: 'email',
      oauth2Client: client,
    });

    expect(
      await strictAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
    expect(
      await strictAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
    expect(
      (
        await strictAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('alice@example.com');

    vi.spyOn(client, 'verifyIdToken').mockImplementation(
      async () =>
        new LoginTicket(undefined, createTokenPayload({email_verified: false})),
    );
    const relaxedAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      userIdClaim: 'email',
      requireVerifiedEmail: false,
      oauth2Client: client,
    });

    expect(
      (
        await relaxedAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('alice@example.com');
  });

  it('enforces allowedEmails case-insensitively with verified-email requirement and fail-closed empty list', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              email: 'ALICE@Example.COM',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              email: 'alice@example.com',
              email_verified: false,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              email: 'mallory@example.com',
              email_verified: true,
            }),
          ),
      );

    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedEmails: ['  alice@example.com  '],
      oauth2Client: client,
    });

    expect(
      (await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})))
        ?.userId,
    ).toBe('user-sub-123');
    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();
    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();

    vi.spyOn(client, 'verifyIdToken').mockImplementation(
      async () => new LoginTicket(undefined, createTokenPayload()),
    );
    const emptyAllowlistAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedEmails: [],
      oauth2Client: client,
    });

    expect(
      await emptyAllowlistAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
  });

  it('enforces allowedDomains via hd, rejects unmanaged external email without hd, and allows Google-authoritative domains', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken')
      // Matching hd claim.
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: 'Corp.Example',
              email: 'alice@corp.example',
              email_verified: true,
            }),
          ),
      )
      // Mismatched hd overrides matching email domain.
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: 'other.example',
              email: 'alice@corp.example',
              email_verified: true,
            }),
          ),
      )
      // Absent hd with unmanaged external email address is rejected.
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'bob@corp.example',
              email_verified: true,
            }),
          ),
      )
      // Unverified email rejected by default when allowedDomains is set.
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: 'corp.example',
              email: 'alice@corp.example',
              email_verified: false,
            }),
          ),
      );

    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedDomains: ['corp.example'],
      oauth2Client: client,
    });

    expect(
      (await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})))
        ?.userId,
    ).toBe('user-sub-123');
    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();
    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();
    expect(
      await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
    ).toBeNull();

    // Absent hd falls back to verified email domain only for Google-authoritative domains.
    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'runner@my-proj.iam.gserviceaccount.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'alice@gmail.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'runner@my-proj.iam.gserviceaccount.com',
              email_verified: false,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'fake@evilgserviceaccount.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'fake@.gserviceaccount.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'builder@cloudbuild.gserviceaccount.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'dev@developer.gserviceaccount.com',
              email_verified: true,
            }),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({
              hd: undefined,
              email: 'app@appspot.gserviceaccount.com',
              email_verified: true,
            }),
          ),
      );

    const googleAuthoritativeAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedDomains: [
        'my-proj.iam.gserviceaccount.com',
        'gmail.com',
        'evilgserviceaccount.com',
        '.gserviceaccount.com',
        'cloudbuild.gserviceaccount.com',
        'developer.gserviceaccount.com',
        'appspot.gserviceaccount.com',
      ],
      oauth2Client: client,
    });

    expect(
      (
        await googleAuthoritativeAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('user-sub-123');
    expect(
      (
        await googleAuthoritativeAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        )
      )?.userId,
    ).toBe('user-sub-123');
    for (let i = 0; i < 6; i++) {
      expect(
        await googleAuthoritativeAuth(
          createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
        ),
      ).toBeNull();
    }

    vi.spyOn(client, 'verifyIdToken').mockImplementation(
      async () =>
        new LoginTicket(undefined, createTokenPayload({hd: 'corp.example'})),
    );
    const emptyDomainAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedDomains: [],
      oauth2Client: client,
    });

    expect(
      await emptyDomainAuth(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
  });

  it('enforces nbf clock skew and finite iat, exp, and nbf numbers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const nowSec = Math.floor(Date.now() / 1000);

    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken')
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(createTokenPayload(), {nbf: nowSec + 299}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(createTokenPayload(), {nbf: nowSec + 301}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(createTokenPayload(), {nbf: Number.NaN}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(
              createTokenPayload(),
              JSON.parse('{"nbf":"1700000000"}'),
            ),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(createTokenPayload(), JSON.parse('{"nbf":null}')),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(undefined, createTokenPayload({iat: Number.NaN})),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            createTokenPayload({exp: Number.POSITIVE_INFINITY}),
          ),
      )
      .mockImplementationOnce(
        async () =>
          new LoginTicket(
            undefined,
            Object.assign(
              createTokenPayload(),
              JSON.parse('{"iat":"1700000000"}'),
            ),
          ),
      );

    const auth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      (await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})))
        ?.userId,
    ).toBe('user-sub-123');
    for (let i = 0; i < 7; i++) {
      expect(
        await auth(createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`})),
      ).toBeNull();
    }
  });

  it('rejects nested gcip.email_verified: false when email rules are active', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'verifyIdToken').mockImplementation(
      async () =>
        new LoginTicket(
          undefined,
          Object.assign(
            createTokenPayload({hd: 'example.com', email_verified: true}),
            {gcip: {email_verified: false}},
          ),
        ),
    );

    const authByClaim = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      userIdClaim: 'email',
      oauth2Client: client,
    });
    const authByEmail = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedEmails: ['alice@example.com'],
      oauth2Client: client,
    });
    const authByDomain = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      allowedDomains: ['example.com'],
      oauth2Client: client,
    });

    expect(
      await authByClaim(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
    expect(
      await authByEmail(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
    expect(
      await authByDomain(
        createRequest({authorization: `Bearer ${SAMPLE_ID_TOKEN}`}),
      ),
    ).toBeNull();
  });

  it('verifies real RS256 OIDC JWT signatures and enforces iss, aud, iat, exp, nbf, and unknown kid end-to-end', async () => {
    const {privateKey, publicKey} = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const {privateKey: wrongPrivateKey} = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const publicKeyPem = publicKey
      .export({type: 'spki', format: 'pem'})
      .toString();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const nowSec = Math.floor(Date.now() / 1000);

    const certs = {'oidc-key-1': publicKeyPem};
    vi.spyOn(gaxios.Gaxios.prototype, 'request').mockImplementation(async () =>
      Object.assign(new Response(JSON.stringify(certs)), {
        config: {
          headers: new Headers(),
          url: new URL('https://www.googleapis.com/oauth2/v1/certs'),
        },
        data: certs,
      }),
    );

    const auth = googleIdTokenAuthenticator({audience: SAMPLE_AUDIENCE});
    const multiAudAuth = googleIdTokenAuthenticator({
      audience: ['aud-one', 'aud-two'],
    });
    const customClient = new OAuth2Client();
    const customClientAuth = googleIdTokenAuthenticator({
      audience: SAMPLE_AUDIENCE,
      oauth2Client: customClient,
    });

    const signOidc = (payload: Readonly<Record<string, unknown>>) =>
      createSignedJwt({
        header: {alg: 'RS256', kid: 'oidc-key-1', typ: 'JWT'},
        payload,
        privateKey,
        algorithm: 'RS256',
      });

    const validJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
      nbf: nowSec - 5,
      email: 'alice@example.com',
      email_verified: true,
    });
    const wrongKeyJwt = createSignedJwt({
      header: {alg: 'RS256', kid: 'oidc-key-1', typ: 'JWT'},
      payload: {
        iss: 'https://accounts.google.com',
        aud: SAMPLE_AUDIENCE,
        sub: 'real-oidc-user',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      privateKey: wrongPrivateKey,
      algorithm: 'RS256',
    });
    const tamperedPayloadSegment = Buffer.from(
      JSON.stringify({
        iss: 'https://accounts.google.com',
        aud: SAMPLE_AUDIENCE,
        sub: 'attacker-user',
        iat: nowSec - 10,
        exp: nowSec + 300,
      }),
    ).toString('base64url');
    const validParts = validJwt.split('.');
    const tamperedJwt = `${validParts[0]}.${tamperedPayloadSegment}.${validParts[2]}`;
    const expiredJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 3600,
      exp: nowSec - 600,
    });
    const futureNbfJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 3600,
      nbf: nowSec + 600,
    });
    const unknownKidJwt = createSignedJwt({
      header: {alg: 'RS256', kid: 'unknown-oidc-kid', typ: 'JWT'},
      payload: {
        iss: 'https://accounts.google.com',
        aud: SAMPLE_AUDIENCE,
        sub: 'real-oidc-user',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      privateKey,
      algorithm: 'RS256',
    });
    const wrongIssJwt = signOidc({
      iss: 'https://untrusted.example',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const googleapisIssJwt = signOidc({
      iss: 'googleapis.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const wrongAudJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: 'other-audience',
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const secondAudJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: 'aud-two',
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const missingIatJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      exp: nowSec + 300,
    });
    const missingExpJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
    });
    const stringIatJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: String(nowSec - 10),
      exp: nowSec + 300,
    });
    const stringExpJwt = signOidc({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_AUDIENCE,
      sub: 'real-oidc-user',
      iat: nowSec - 10,
      exp: String(nowSec + 300),
    });

    const caller = await auth(
      createRequest({authorization: `Bearer ${validJwt}`}),
    );
    expect(caller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'real-oidc-user',
      claims: expect.objectContaining({
        sub: 'real-oidc-user',
        email: 'alice@example.com',
      }),
    });
    expect(
      (
        await multiAudAuth(
          createRequest({authorization: `Bearer ${secondAudJwt}`}),
        )
      )?.userId,
    ).toBe('real-oidc-user');
    expect(
      await multiAudAuth(
        createRequest({authorization: `Bearer ${wrongAudJwt}`}),
      ),
    ).toBeNull();
    expect(
      await customClientAuth(
        createRequest({authorization: `Bearer ${googleapisIssJwt}`}),
      ),
    ).toBeNull();

    for (const invalidJwt of [
      wrongKeyJwt,
      tamperedJwt,
      expiredJwt,
      futureNbfJwt,
      unknownKidJwt,
      wrongIssJwt,
      googleapisIssJwt,
      wrongAudJwt,
      missingIatJwt,
      missingExpJwt,
      stringIatJwt,
      stringExpJwt,
    ]) {
      expect(
        await auth(createRequest({authorization: `Bearer ${invalidJwt}`})),
      ).toBeNull();
    }
  });
});

describe('googleIapAuthenticator', () => {
  it('validates options at construction time', () => {
    expect(() =>
      Reflect.apply(googleIapAuthenticator, undefined, [null]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIapAuthenticator, undefined, [[]]),
    ).toThrow(TypeError);
    expect(() => googleIapAuthenticator({audience: ''})).toThrow(/audience/);
    expect(() =>
      googleIapAuthenticator({
        audience: SAMPLE_IAP_AUDIENCE,
        allowedIssuers: [],
      }),
    ).toThrow(/allowedIssuers/);
    expect(() =>
      Reflect.apply(googleIapAuthenticator, undefined, [
        {audience: SAMPLE_IAP_AUDIENCE, userIdClaim: 'invalid'},
      ]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(googleIapAuthenticator, undefined, [
        {audience: SAMPLE_IAP_AUDIENCE, userIdClaim: null},
      ]),
    ).toThrow(TypeError);
  });

  it('defensively copies caller-supplied arrays', async () => {
    const client = new OAuth2Client();
    const audiences = [SAMPLE_IAP_AUDIENCE];
    const issuers = ['https://cloud.google.com/iap'];
    const emails = ['bob@example.com'];
    const domains = ['example.com'];
    const auth = googleIapAuthenticator({
      audience: audiences,
      allowedIssuers: issuers,
      allowedEmails: emails,
      allowedDomains: domains,
      oauth2Client: client,
    });

    audiences.splice(0, audiences.length);
    issuers.splice(0, issuers.length);
    emails.splice(0, emails.length);
    domains.splice(0, domains.length);

    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: SAMPLE_PUBKEYS,
      res: null,
    }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockImplementation(
        async () => new LoginTicket(undefined, createIapPayload()),
      );

    const caller = await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );

    expect(verifySpy).toHaveBeenCalledWith(
      SAMPLE_IAP_ASSERTION,
      SAMPLE_PUBKEYS,
      SAMPLE_IAP_AUDIENCE,
      ['https://cloud.google.com/iap'],
    );
    expect(caller?.authenticated).toBe(true);
    expect(caller?.userId).toBe('accounts.google.com:100200300');
  });

  it('verifies IAP JWT assertion for sub and email claims without requiring email_verified', async () => {
    const client = new OAuth2Client();
    const payload = createIapPayload();
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementation(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: null,
      }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockImplementation(async () => new LoginTicket(undefined, payload));

    const subAuth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });
    const emailAuth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      userIdClaim: 'email',
      oauth2Client: client,
    });

    const subCaller = await subAuth(
      createRequest({'X-Goog-IAP-JWT-Assertion': SAMPLE_IAP_ASSERTION}),
    );
    const emailCaller = await emailAuth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );

    expect(getKeysSpy).toHaveBeenCalledTimes(2);
    expect(verifySpy).toHaveBeenCalledWith(
      SAMPLE_IAP_ASSERTION,
      SAMPLE_PUBKEYS,
      SAMPLE_IAP_AUDIENCE,
      ['https://cloud.google.com/iap'],
    );
    expect(subCaller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'accounts.google.com:100200300',
      claims: payload,
    });
    expect(Object.isFrozen(subCaller?.claims)).toBe(true);
    expect(emailCaller?.userId).toBe('bob@example.com');
  });

  it.each([
    ['missing header', {}],
    ['array header', {'x-goog-iap-jwt-assertion': [SAMPLE_IAP_ASSERTION]}],
    [
      'duplicate casing headers',
      {
        'X-Goog-IAP-JWT-Assertion': SAMPLE_IAP_ASSERTION,
        'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION,
      },
    ],
    ['whitespace in assertion', {'x-goog-iap-jwt-assertion': 'bad assertion'}],
    [
      'control character in assertion',
      {'x-goog-iap-jwt-assertion': 'bad\r\njwt'},
    ],
    ['opaque non-JWT assertion', {'x-goog-iap-jwt-assertion': 'opaque-token'}],
    ['two-segment JWT', {'x-goog-iap-jwt-assertion': 'header.payload'}],
    ['four-segment JWT', {'x-goog-iap-jwt-assertion': 'a.b.c.d'}],
    [
      'non-JSON JWT header',
      {
        'x-goog-iap-jwt-assertion':
          'sample-iap-hdr.sample-iap-body.sample-iap-sig',
      },
    ],
    [
      'JWT header missing kid',
      {'x-goog-iap-jwt-assertion': createJwtWithHeader({alg: 'ES256'})},
    ],
    [
      'JWT header with whitespace-only kid',
      {'x-goog-iap-jwt-assertion': createJwtWithKid('   ')},
    ],
  ])('skips getIapPublicKeys for %s', async (_label, headers) => {
    const client = new OAuth2Client();
    const getKeysSpy = vi.spyOn(client, 'getIapPublicKeys');
    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    expect(await auth(createRequest(headers))).toBeNull();
    expect(getKeysSpy).not.toHaveBeenCalled();
  });

  it('returns null safely without fetching keys when request or headers are missing or invalid', async () => {
    const client = new OAuth2Client();
    const getKeysSpy = vi.spyOn(client, 'getIapPublicKeys');
    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    expect(await Reflect.apply(auth, undefined, [undefined])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: null}])).toBeNull();
    expect(await Reflect.apply(auth, undefined, [{headers: []}])).toBeNull();
    expect(getKeysSpy).not.toHaveBeenCalled();
  });

  it('never trusts spoofed X-Goog-Authenticated-User-* headers', async () => {
    const client = new OAuth2Client();
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementation(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: null,
      }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockRejectedValueOnce(new Error('invalid signature'))
      .mockResolvedValueOnce(new LoginTicket(undefined, createIapPayload()));

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      userIdClaim: 'email',
      oauth2Client: client,
    });

    // Absent IAP JWT assertion with spoofed unsigned headers.
    expect(
      await auth(
        createRequest({
          'x-goog-authenticated-user-email':
            'accounts.google.com:spoofed@example.com',
          'x-goog-authenticated-user-id': 'accounts.google.com:spoofed-id',
        }),
      ),
    ).toBeNull();
    expect(getKeysSpy).not.toHaveBeenCalled();

    // Invalid IAP JWT assertion with spoofed unsigned headers.
    expect(
      await auth(
        createRequest({
          'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION,
          'x-goog-authenticated-user-email':
            'accounts.google.com:spoofed@example.com',
          'x-goog-authenticated-user-id': 'accounts.google.com:spoofed-id',
        }),
      ),
    ).toBeNull();

    // Valid IAP JWT assertion ignores spoofed unsigned headers.
    const caller = await auth(
      createRequest({
        'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION,
        'x-goog-authenticated-user-email':
          'accounts.google.com:spoofed@example.com',
        'x-goog-authenticated-user-id': 'accounts.google.com:spoofed-id',
      }),
    );
    expect(verifySpy).toHaveBeenCalledTimes(2);
    expect(caller?.userId).toBe('bob@example.com');
  });

  it('returns null and logs a fixed debug message when key fetch or verification throws', async () => {
    const client = new OAuth2Client();
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    vi.spyOn(client, 'getIapPublicKeys').mockRejectedValueOnce(
      new Error(`failed fetching keys for ${SAMPLE_IAP_ASSERTION}`),
    );
    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      await auth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(String(debugSpy.mock.calls[0]?.[0])).not.toContain(
      SAMPLE_IAP_ASSERTION,
    );
  });

  it('forwards audience and allowedIssuers to verifySignedJwtWithCertsAsync and rejects verification errors or disallowed email', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: SAMPLE_PUBKEYS,
      res: null,
    }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockRejectedValueOnce(new Error('Invalid issuer'))
      .mockRejectedValueOnce(new Error('Wrong audience'))
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({
            iss: 'https://iap.custom.example',
            email: 'other@example.com',
          }),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({iss: 'https://iap.custom.example'}),
        ),
      );

    const auth = googleIapAuthenticator({
      audience: [SAMPLE_IAP_AUDIENCE, '/projects/789/global/backendServices/1'],
      allowedIssuers: ['https://iap.custom.example'],
      allowedEmails: ['bob@example.com'],
      oauth2Client: client,
    });

    for (let i = 0; i < 3; i++) {
      expect(
        await auth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        ),
      ).toBeNull();
    }
    expect(
      (
        await auth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        )
      )?.userId,
    ).toBe('accounts.google.com:100200300');
    expect(verifySpy).toHaveBeenCalledWith(
      SAMPLE_IAP_ASSERTION,
      SAMPLE_PUBKEYS,
      [SAMPLE_IAP_AUDIENCE, '/projects/789/global/backendServices/1'],
      ['https://iap.custom.example'],
    );
  });

  it('independently enforces allowedDomains without allowedEmails', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: SAMPLE_PUBKEYS,
      res: null,
    }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({email: 'bob@example.com'}),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({email: 'bob@other.example'}),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({hd: 'other.example', email: 'bob@example.com'}),
        ),
      );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      allowedDomains: ['example.com'],
      oauth2Client: client,
    });

    expect(
      (
        await auth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        )
      )?.userId,
    ).toBe('accounts.google.com:100200300');
    expect(
      await auth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(
      await auth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
  });

  it('caches IAP public keys per authenticator honoring Cache-Control max-age and refetches on expiry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const rotatedPubkeys = {keyTwo: 'rotated-public-cert-material'};
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, max-age=120'),
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: rotatedPubkeys,
        res: createIapKeysHttpResponse('public, max-age=120'),
      }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockImplementation(
        async () => new LoginTicket(undefined, createIapPayload()),
      );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    vi.advanceTimersByTime(119_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(2);
    expect(verifySpy).toHaveBeenNthCalledWith(
      3,
      SAMPLE_IAP_ASSERTION,
      rotatedPubkeys,
      SAMPLE_IAP_AUDIENCE,
      ['https://cloud.google.com/iap'],
    );
  });

  it('respects no-store and max-age=0 directives and falls back to bounded default TTL', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('no-store, max-age=300'),
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, max-age=0'),
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: null,
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: null,
      }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () => new LoginTicket(undefined, createIapPayload()),
    );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    // no-store does not cache; next call refetches.
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(2);

    // max-age=0 does not cache; next call refetches and uses default 5m TTL.
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(4 * 60 * 1000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(60 * 1000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(4);
  });

  it('deduplicates concurrent IAP key fetches and recovers after a failed fetch', async () => {
    const client = new OAuth2Client();
    let resolveKeys: (value: {
      pubkeys: typeof SAMPLE_PUBKEYS;
      res: null;
    }) => void = () => {};
    const pendingFetch = new Promise<{
      pubkeys: typeof SAMPLE_PUBKEYS;
      res: null;
    }>((resolve) => {
      resolveKeys = resolve;
    });
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockRejectedValueOnce(new Error('transient key fetch error'))
      .mockImplementationOnce(() => pendingFetch);
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () => new LoginTicket(undefined, createIapPayload()),
    );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    // Failed cold fetch does not poison the cache.
    expect(
      await auth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    // Two concurrent requests share one in-flight fetch.
    const first = auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    const second = auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(2);

    resolveKeys({pubkeys: SAMPLE_PUBKEYS, res: null});
    const [callerOne, callerTwo] = await Promise.all([first, second]);

    expect(callerOne?.userId).toBe('accounts.google.com:100200300');
    expect(callerTwo?.userId).toBe('accounts.google.com:100200300');
  });

  it('refreshes cached IAP keys on unknown kid after cooldown while rate-limiting repeated misses', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const rotatedPubkeys = {
      keyOne: 'sample-public-cert-material',
      keyTwo: 'rotated-public-cert-material',
    };
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, max-age=600'),
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: rotatedPubkeys,
        res: createIapKeysHttpResponse('public, max-age=600'),
      }));
    const verifySpy = vi
      .spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockImplementation(
        async () => new LoginTicket(undefined, createIapPayload()),
      );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    const jwtKeyOne = createJwtWithKid('keyOne');
    const jwtKeyTwo = createJwtWithKid('keyTwo');
    const jwtUnknown = createJwtWithKid('unknownKey');

    // Warm cache with keyOne.
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtKeyOne}));
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    // Unknown kid inside the 60s refresh cooldown does not refetch.
    vi.advanceTimersByTime(30_000);
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtUnknown}));
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    // Unknown kid after the 60s refresh cooldown triggers a refresh.
    vi.advanceTimersByTime(30_000);
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtKeyTwo}));
    expect(getKeysSpy).toHaveBeenCalledTimes(2);
    expect(verifySpy).toHaveBeenLastCalledWith(
      jwtKeyTwo,
      rotatedPubkeys,
      SAMPLE_IAP_AUDIENCE,
      ['https://cloud.google.com/iap'],
    );

    // Known rotated kid hits the refreshed cache without refetching.
    vi.advanceTimersByTime(120_000);
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtKeyTwo}));
    expect(getKeysSpy).toHaveBeenCalledTimes(2);
  });

  it('ignores hyphen-prefixed Cache-Control directives when parsing max-age and no-store', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse(
          'public, x-no-store, x-max-age=600, max-age=120',
        ),
      }))
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, s-maxage=600'),
      }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () => new LoginTicket(undefined, createIapPayload()),
    );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    vi.advanceTimersByTime(119_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    // Expires at 120s (not 600s from x-max-age).
    vi.advanceTimersByTime(1_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(2);

    // s-maxage=600 is ignored, so default 5m (300s) TTL applies.
    vi.advanceTimersByTime(299_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(1_000);
    await auth(
      createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
    );
    expect(getKeysSpy).toHaveBeenCalledTimes(3);
  });

  it('rejects malformed, empty, or non-string pubkeys without poisoning cold or warm cache', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const malformedNullResponse = {
      pubkeys: JSON.parse('null'),
      res: createIapKeysHttpResponse('public, max-age=300'),
    };
    const malformedArrayResponse = {
      pubkeys: JSON.parse('[]'),
      res: createIapKeysHttpResponse('public, max-age=300'),
    };
    const emptyObjectResponse = {
      pubkeys: {},
      res: createIapKeysHttpResponse('public, max-age=300'),
    };
    const blankKeyValueResponse = {
      pubkeys: {keyOne: '   '},
      res: createIapKeysHttpResponse('public, max-age=300'),
    };
    const nonStringKeyValueResponse = {
      pubkeys: JSON.parse('{"keyOne":123}'),
      res: createIapKeysHttpResponse('public, max-age=300'),
    };
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => malformedNullResponse)
      .mockImplementationOnce(async () => malformedArrayResponse)
      .mockImplementationOnce(async () => emptyObjectResponse)
      .mockImplementationOnce(async () => blankKeyValueResponse)
      .mockImplementationOnce(async () => nonStringKeyValueResponse)
      .mockImplementationOnce(() => {
        throw new Error('synchronous key fetch failure');
      })
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, max-age=300'),
      }))
      .mockImplementationOnce(async () => emptyObjectResponse);
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () => new LoginTicket(undefined, createIapPayload()),
    );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });
    const jwt = createJwtWithKid('keyOne');
    const unknownJwt = createJwtWithKid('unknownKey');

    for (let i = 0; i < 6; i++) {
      expect(
        await auth(createRequest({'x-goog-iap-jwt-assertion': jwt})),
      ).toBeNull();
    }

    // Next valid fetch succeeds cleanly because none of the failures poisoned cold cache.
    const caller = await auth(createRequest({'x-goog-iap-jwt-assertion': jwt}));
    expect(caller?.userId).toBe('accounts.google.com:100200300');
    expect(getKeysSpy).toHaveBeenCalledTimes(7);

    // Degraded empty refresh for an unknown kid after cooldown must not overwrite warm cachedKeys.
    vi.advanceTimersByTime(60_000);
    expect(
      await auth(createRequest({'x-goog-iap-jwt-assertion': unknownJwt})),
    ).toBeNull();
    expect(getKeysSpy).toHaveBeenCalledTimes(8);
    expect(
      (await auth(createRequest({'x-goog-iap-jwt-assertion': jwt})))?.userId,
    ).toBe('accounts.google.com:100200300');
    expect(getKeysSpy).toHaveBeenCalledTimes(8);
  });

  it('rate-limits unknown-kid refreshes even when a warm-cache refresh rejects', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));

    const client = new OAuth2Client();
    const getKeysSpy = vi
      .spyOn(client, 'getIapPublicKeys')
      .mockImplementationOnce(async () => ({
        pubkeys: SAMPLE_PUBKEYS,
        res: createIapKeysHttpResponse('public, max-age=600'),
      }))
      .mockRejectedValueOnce(new Error('temporary upstream 503'))
      .mockImplementationOnce(async () => ({
        pubkeys: {
          ...SAMPLE_PUBKEYS,
          keyTwo: 'rotated-public-cert-material',
        },
        res: createIapKeysHttpResponse('public, max-age=600'),
      }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () => new LoginTicket(undefined, createIapPayload()),
    );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    const jwtKeyOne = createJwtWithKid('keyOne');
    const jwtUnknown = createJwtWithKid('unknownKey');

    // Warm cache.
    expect(
      (await auth(createRequest({'x-goog-iap-jwt-assertion': jwtKeyOne})))
        ?.userId,
    ).toBe('accounts.google.com:100200300');
    expect(getKeysSpy).toHaveBeenCalledTimes(1);

    // After cooldown, unknown kid triggers a refresh that temporarily fails.
    vi.advanceTimersByTime(60_000);
    expect(
      await auth(createRequest({'x-goog-iap-jwt-assertion': jwtUnknown})),
    ).toBeNull();
    expect(getKeysSpy).toHaveBeenCalledTimes(2);

    // Known cached kid still works, and repeated unknown kid stays rate-limited for 60s.
    vi.advanceTimersByTime(10_000);
    expect(
      (await auth(createRequest({'x-goog-iap-jwt-assertion': jwtKeyOne})))
        ?.userId,
    ).toBe('accounts.google.com:100200300');
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtUnknown}));
    expect(getKeysSpy).toHaveBeenCalledTimes(2);

    // After another 60s from the failed attempt, refresh is attempted again.
    vi.advanceTimersByTime(50_000);
    await auth(createRequest({'x-goog-iap-jwt-assertion': jwtUnknown}));
    expect(getKeysSpy).toHaveBeenCalledTimes(3);
  });

  it('enforces nbf clock skew and finite iat, exp, and nbf numbers', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const nowSec = Math.floor(Date.now() / 1000);

    const client = new OAuth2Client();
    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: SAMPLE_PUBKEYS,
      res: null,
    }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync')
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload(), {nbf: nowSec + 299}),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload(), {nbf: nowSec + 301}),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload(), {nbf: Number.NaN}),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload(), JSON.parse('{"nbf":"1700000000"}')),
        ),
      )
      .mockResolvedValueOnce(
        new LoginTicket(undefined, createIapPayload({iat: Number.NaN})),
      )
      .mockResolvedValueOnce(
        new LoginTicket(
          undefined,
          createIapPayload({exp: Number.POSITIVE_INFINITY}),
        ),
      );

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });

    expect(
      (
        await auth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        )
      )?.userId,
    ).toBe('accounts.google.com:100200300');
    for (let i = 0; i < 5; i++) {
      expect(
        await auth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        ),
      ).toBeNull();
    }
  });

  it('rejects explicit email_verified: false and gcip.email_verified: false when email rules are active', async () => {
    const client = new OAuth2Client();
    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: SAMPLE_PUBKEYS,
      res: null,
    }));
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () =>
        new LoginTicket(undefined, createIapPayload({email_verified: false})),
    );

    const emailClaimAuth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      userIdClaim: 'email',
      oauth2Client: client,
    });
    const allowedEmailsAuth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      allowedEmails: ['bob@example.com'],
      oauth2Client: client,
    });
    const allowedDomainsAuth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      allowedDomains: ['example.com'],
      oauth2Client: client,
    });

    expect(
      await emailClaimAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(
      await allowedEmailsAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(
      await allowedDomainsAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();

    // Nested gcip.email_verified: false is also rejected across all email rules.
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () =>
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload({email_verified: true}), {
            gcip: {email_verified: false},
          }),
        ),
    );

    expect(
      await emailClaimAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(
      await allowedEmailsAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();
    expect(
      await allowedDomainsAuth(
        createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
      ),
    ).toBeNull();

    // gcip without email_verified does not break standard IAP assertions.
    vi.spyOn(client, 'verifySignedJwtWithCertsAsync').mockImplementation(
      async () =>
        new LoginTicket(
          undefined,
          Object.assign(createIapPayload(), {
            gcip: {firebase: {sign_in_provider: 'saml.corp'}},
          }),
        ),
    );
    expect(
      (
        await allowedDomainsAuth(
          createRequest({'x-goog-iap-jwt-assertion': SAMPLE_IAP_ASSERTION}),
        )
      )?.userId,
    ).toBe('accounts.google.com:100200300');
  });

  it('verifies real ES256 IAP JWT signatures and enforces iss, aud, iat, exp, nbf, and unknown kid end-to-end', async () => {
    const {privateKey, publicKey} = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const {privateKey: wrongPrivateKey} = generateKeyPairSync('ec', {
      namedCurve: 'prime256v1',
    });
    const publicKeyPem = publicKey
      .export({type: 'spki', format: 'pem'})
      .toString();

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const nowSec = Math.floor(Date.now() / 1000);

    const client = new OAuth2Client();
    vi.spyOn(client, 'getIapPublicKeys').mockImplementation(async () => ({
      pubkeys: {'iap-key-1': publicKeyPem},
      res: createIapKeysHttpResponse('public, max-age=300'),
    }));

    const auth = googleIapAuthenticator({
      audience: SAMPLE_IAP_AUDIENCE,
      oauth2Client: client,
    });
    const multiAudAuth = googleIapAuthenticator({
      audience: ['/projects/111/global/backendServices/1', SAMPLE_IAP_AUDIENCE],
      oauth2Client: client,
    });

    const signIap = (payload: Readonly<Record<string, unknown>>) =>
      createSignedJwt({
        header: {alg: 'ES256', kid: 'iap-key-1', typ: 'JWT'},
        payload,
        privateKey,
        algorithm: 'ES256',
      });

    const validJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      email: 'bob@example.com',
      iat: nowSec - 10,
      exp: nowSec + 300,
      nbf: nowSec - 5,
    });
    const wrongKeyJwt = createSignedJwt({
      header: {alg: 'ES256', kid: 'iap-key-1', typ: 'JWT'},
      payload: {
        iss: 'https://cloud.google.com/iap',
        aud: SAMPLE_IAP_AUDIENCE,
        sub: 'accounts.google.com:real-iap-user',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      privateKey: wrongPrivateKey,
      algorithm: 'ES256',
    });
    const tamperedPayloadSegment = Buffer.from(
      JSON.stringify({
        iss: 'https://cloud.google.com/iap',
        aud: SAMPLE_IAP_AUDIENCE,
        sub: 'accounts.google.com:attacker',
        iat: nowSec - 10,
        exp: nowSec + 300,
      }),
    ).toString('base64url');
    const validParts = validJwt.split('.');
    const tamperedJwt = `${validParts[0]}.${tamperedPayloadSegment}.${validParts[2]}`;
    const expiredJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 3600,
      exp: nowSec - 600,
    });
    const futureNbfJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 10,
      exp: nowSec + 3600,
      nbf: nowSec + 600,
    });
    const unknownKidJwt = createSignedJwt({
      header: {alg: 'ES256', kid: 'unknown-iap-kid', typ: 'JWT'},
      payload: {
        iss: 'https://cloud.google.com/iap',
        aud: SAMPLE_IAP_AUDIENCE,
        sub: 'accounts.google.com:real-iap-user',
        iat: nowSec - 10,
        exp: nowSec + 300,
      },
      privateKey,
      algorithm: 'ES256',
    });
    const wrongIssJwt = signIap({
      iss: 'https://accounts.google.com',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const wrongAudJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: '/projects/other/global/backendServices/9',
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const missingIatJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      exp: nowSec + 300,
    });
    const missingExpJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 10,
    });
    const stringIatJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: String(nowSec - 10),
      exp: nowSec + 300,
    });
    const stringExpJwt = signIap({
      iss: 'https://cloud.google.com/iap',
      aud: SAMPLE_IAP_AUDIENCE,
      sub: 'accounts.google.com:real-iap-user',
      iat: nowSec - 10,
      exp: String(nowSec + 300),
    });

    const caller = await auth(
      createRequest({'x-goog-iap-jwt-assertion': validJwt}),
    );
    expect(caller).toEqual({
      authenticated: true,
      kind: 'user',
      userId: 'accounts.google.com:real-iap-user',
      claims: expect.objectContaining({
        sub: 'accounts.google.com:real-iap-user',
        email: 'bob@example.com',
      }),
    });
    expect(
      (
        await multiAudAuth(
          createRequest({'x-goog-iap-jwt-assertion': validJwt}),
        )
      )?.userId,
    ).toBe('accounts.google.com:real-iap-user');
    expect(
      await multiAudAuth(
        createRequest({'x-goog-iap-jwt-assertion': wrongAudJwt}),
      ),
    ).toBeNull();

    for (const invalidJwt of [
      wrongKeyJwt,
      tamperedJwt,
      expiredJwt,
      futureNbfJwt,
      unknownKidJwt,
      wrongIssJwt,
      wrongAudJwt,
      missingIatJwt,
      missingExpJwt,
      stringIatJwt,
      stringExpJwt,
    ]) {
      expect(
        await auth(createRequest({'x-goog-iap-jwt-assertion': invalidJwt})),
      ).toBeNull();
    }
  });
});

describe('toA2aUserBuilder', () => {
  it('throws TypeError when authenticator is not a function', () => {
    expect(() =>
      Reflect.apply(toA2aUserBuilder, undefined, ['not-a-function']),
    ).toThrow(TypeError);
  });

  it('adapts synchronous and asynchronous authenticators for user and service callers', async () => {
    const syncUserAuth: AdkRequestAuthenticator = () => ({
      authenticated: true,
      kind: 'user',
      userId: 'alice',
    });
    const asyncServiceAuth: AdkRequestAuthenticator = async () => ({
      authenticated: true,
      kind: 'service',
      userId: 'gateway-service',
    });

    const syncBuilder = toA2aUserBuilder(syncUserAuth);
    const asyncBuilder = toA2aUserBuilder(asyncServiceAuth);

    expect(await syncBuilder(createExpressRequest({}))).toEqual({
      isAuthenticated: true,
      userName: 'alice',
    });
    expect(await asyncBuilder(createExpressRequest({}))).toEqual({
      isAuthenticated: true,
      userName: 'gateway-service',
    });
  });

  it('trims surrounding whitespace on caller.userId', async () => {
    const builder = toA2aUserBuilder(() => ({
      authenticated: true,
      kind: 'user',
      userId: '  alice  ',
    }));

    expect(await builder(createExpressRequest({}))).toEqual({
      isAuthenticated: true,
      userName: 'alice',
    });
  });

  it('rejects callers whose authenticated flag is not strictly true or whose shape is invalid', async () => {
    const nonBooleanCaller = JSON.parse(
      '{"authenticated":"true","kind":"user","userId":"alice"}',
    );
    const unknownKindCaller = JSON.parse(
      '{"authenticated":true,"kind":"admin","userId":"alice"}',
    );
    const arrayCaller = JSON.parse('[]');
    const nonBooleanBuilder = toA2aUserBuilder(() => nonBooleanCaller);
    const unknownKindBuilder = toA2aUserBuilder(() => unknownKindCaller);
    const arrayBuilder = toA2aUserBuilder(() => arrayCaller);

    await expect(nonBooleanBuilder(createExpressRequest({}))).rejects.toThrow(
      /missing or invalid/,
    );
    await expect(unknownKindBuilder(createExpressRequest({}))).rejects.toThrow(
      /missing or invalid/,
    );
    await expect(arrayBuilder(createExpressRequest({}))).rejects.toThrow(
      /missing or invalid/,
    );
  });

  it.each([
    ['null', (): null => null],
    ['undefined', (): undefined => undefined],
    [
      'empty userId',
      (): AuthenticatedCaller => ({
        authenticated: true,
        kind: 'user',
        userId: '',
      }),
    ],
    [
      'whitespace-only userId',
      (): AuthenticatedCaller => ({
        authenticated: true,
        kind: 'service',
        userId: '   ',
      }),
    ],
  ])('rejects when authenticator returns %s', async (_label, auth) => {
    const builder = toA2aUserBuilder(auth);

    await expect(builder(createExpressRequest({}))).rejects.toThrow(
      /missing or invalid/,
    );
  });

  it('propagates synchronous throws and async rejections from the authenticator', async () => {
    const syncThrowingBuilder = toA2aUserBuilder(() => {
      throw new Error('sync auth boom');
    });
    const asyncRejectingBuilder = toA2aUserBuilder(async () => {
      throw new Error('async auth boom');
    });

    await expect(syncThrowingBuilder(createExpressRequest({}))).rejects.toThrow(
      'sync auth boom',
    );
    await expect(
      asyncRejectingBuilder(createExpressRequest({})),
    ).rejects.toThrow('async auth boom');
  });

  it('attaches a non-enumerable caller kind marker without altering Object.keys or serialization', async () => {
    const userBuilder = toA2aUserBuilder(() => ({
      authenticated: true,
      kind: 'user',
      userId: 'alice',
    }));
    const serviceBuilder = toA2aUserBuilder(() => ({
      authenticated: true,
      kind: 'service',
      userId: 'gateway-service',
    }));

    const user = await userBuilder(createExpressRequest({}));
    const service = await serviceBuilder(createExpressRequest({}));

    expect(getA2aCallerKind(user)).toBe('user');
    expect(getA2aCallerKind(service)).toBe('service');
    expect(Object.keys(user)).toEqual(['isAuthenticated', 'userName']);
    expect(Object.keys(service)).toEqual(['isAuthenticated', 'userName']);
    expect(JSON.parse(JSON.stringify(user))).toEqual({
      isAuthenticated: true,
      userName: 'alice',
    });
    expect(
      getA2aCallerKind({isAuthenticated: true, userName: 'bob'}),
    ).toBeUndefined();
    expect(getA2aCallerKind(null)).toBeUndefined();
    expect(getA2aCallerKind(undefined)).toBeUndefined();
    expect(getA2aCallerKind('user')).toBeUndefined();
  });
});

describe('barrel re-exports', () => {
  it('exports general server auth primitives from @google/adk and keeps @google/adk/a2a scoped to A2A', () => {
    expect(rootBearerTokenAuthenticator).toBe(bearerTokenAuthenticator);
    expect(rootExtractBearerToken).toBe(extractBearerToken);
    expect(rootGoogleIdTokenAuthenticator).toBe(googleIdTokenAuthenticator);
    expect(rootGoogleIapAuthenticator).toBe(googleIapAuthenticator);
    expect(rootIsUserAuthorizedForTarget).toBe(isUserAuthorizedForTarget);
    expect(rootTimingSafeEqualStrings).toBe(timingSafeEqualStrings);
    expect(rootToA2aUserBuilder).toBe(toA2aUserBuilder);

    expect(a2aBarrel.toA2aUserBuilder).toBe(toA2aUserBuilder);
    for (const nonA2aExport of [
      'bearerTokenAuthenticator',
      'extractBearerToken',
      'googleIdTokenAuthenticator',
      'googleIapAuthenticator',
      'isUserAuthorizedForTarget',
      'timingSafeEqualStrings',
      'getA2aCallerKind',
    ]) {
      expect(Object.hasOwn(a2aBarrel, nonA2aExport)).toBe(false);
    }
  });
});
