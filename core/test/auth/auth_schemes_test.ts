/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type AuthScheme,
  AuthSchemeType,
  type ExtendedOAuth2,
  getOAuthGrantTypeFromFlow as getOAuthGrantTypeFromFlowFromPackage,
  OAuthGrantType,
} from '@google/adk';
import {describe, expect, it} from 'vitest';
import {getOAuthGrantTypeFromFlow} from '../../src/auth/auth_schemes.js';

describe('auth_schemes', () => {
  describe('getOAuthGrantTypeFromFlow', () => {
    it('returns CLIENT_CREDENTIALS when clientCredentials is present', () => {
      const flow = {
        clientCredentials: {
          tokenUrl: 'https://example.com/token',
          scopes: {},
        },
      };
      expect(getOAuthGrantTypeFromFlow(flow)).toBe(
        OAuthGrantType.CLIENT_CREDENTIALS,
      );
    });

    it('returns AUTHORIZATION_CODE when authorizationCode is present', () => {
      const flow = {
        authorizationCode: {
          authorizationUrl: 'https://example.com/auth',
          tokenUrl: 'https://example.com/token',
          scopes: {},
        },
      };
      expect(getOAuthGrantTypeFromFlow(flow)).toBe(
        OAuthGrantType.AUTHORIZATION_CODE,
      );
    });

    it('returns IMPLICIT when implicit is present', () => {
      const flow = {
        implicit: {
          authorizationUrl: 'https://example.com/auth',
          scopes: {},
        },
      };
      expect(getOAuthGrantTypeFromFlow(flow)).toBe(OAuthGrantType.IMPLICIT);
    });

    it('returns PASSWORD when password is present', () => {
      const flow = {
        password: {
          tokenUrl: 'https://example.com/token',
          scopes: {},
        },
      };
      expect(getOAuthGrantTypeFromFlow(flow)).toBe(OAuthGrantType.PASSWORD);
    });

    it('returns undefined when no flow matches', () => {
      const flow = {};
      expect(getOAuthGrantTypeFromFlow(flow)).toBeUndefined();
    });
  });
});

describe('AuthSchemeType', () => {
  it('uses the OpenAPI security scheme type strings as values', () => {
    expect(AuthSchemeType.API_KEY).toBe('apiKey');
    expect(AuthSchemeType.HTTP).toBe('http');
    expect(AuthSchemeType.OAUTH2).toBe('oauth2');
    expect(AuthSchemeType.OPEN_ID_CONNECT).toBe('openIdConnect');
  });

  it('enumerates exactly the four scheme types', () => {
    expect(Object.values(AuthSchemeType)).toEqual([
      'apiKey',
      'http',
      'oauth2',
      'openIdConnect',
    ]);
  });
});

describe('getOAuthGrantTypeFromFlow package export', () => {
  it('is the same function the module defines', () => {
    expect(getOAuthGrantTypeFromFlowFromPackage).toBe(
      getOAuthGrantTypeFromFlow,
    );
  });

  it('reads the grant type of an OAuth2 scheme', () => {
    expect(
      getOAuthGrantTypeFromFlowFromPackage({
        password: {tokenUrl: 'https://example.com/token', scopes: {}},
      }),
    ).toBe(OAuthGrantType.PASSWORD);
  });
});

describe('ExtendedOAuth2', () => {
  it('supports issuerUrl and is assignable to AuthScheme', () => {
    const scheme: ExtendedOAuth2 = {
      type: 'oauth2',
      issuerUrl: 'https://auth.example.com',
      flows: {
        authorizationCode: {
          authorizationUrl: '',
          tokenUrl: '',
          scopes: {read: 'Read access'},
        },
      },
    };
    const asAuthScheme: AuthScheme = scheme;

    expect(scheme.issuerUrl).toBe('https://auth.example.com');
    expect(asAuthScheme.type).toBe(AuthSchemeType.OAUTH2);
  });

  it('allows omitting optional issuerUrl', () => {
    const scheme: ExtendedOAuth2 = {
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://auth.example.com/token',
          scopes: {},
        },
      },
    };

    expect(scheme.issuerUrl).toBeUndefined();
  });
});
