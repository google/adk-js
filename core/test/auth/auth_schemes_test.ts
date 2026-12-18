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
  isOpenIdConnectWithConfig,
  OAuthGrantType,
  type OpenIdConnectWithConfig,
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

describe('isOpenIdConnectWithConfig', () => {
  it('returns true for an OpenIdConnectWithConfig scheme with or without grantTypesSupported', () => {
    const withoutGrants: OpenIdConnectWithConfig = {
      type: 'openIdConnect',
      openIdConnectUrl: 'https://example.com/.well-known/openid-configuration',
      authorizationEndpoint: 'https://example.com/auth',
      tokenEndpoint: 'https://example.com/token',
    };
    const withGrants: OpenIdConnectWithConfig = {
      ...withoutGrants,
      grantTypesSupported: ['client_credentials'],
    };

    expect(isOpenIdConnectWithConfig(withoutGrants)).toBe(true);
    expect(isOpenIdConnectWithConfig(withGrants)).toBe(true);
  });

  it('returns false for plain openIdConnect, oauth2, non-OAuth schemes, and non-objects', () => {
    const plainOidc: AuthScheme = {
      type: 'openIdConnect',
      openIdConnectUrl: 'https://example.com/.well-known/openid-configuration',
    };
    const oauth2: AuthScheme = {
      type: 'oauth2',
      flows: {
        clientCredentials: {
          tokenUrl: 'https://example.com/token',
          scopes: {},
        },
      },
    };
    const apiKey: AuthScheme = {
      type: 'apiKey',
      name: 'X-API-Key',
      in: 'header',
    };

    expect(isOpenIdConnectWithConfig(plainOidc)).toBe(false);
    expect(isOpenIdConnectWithConfig(oauth2)).toBe(false);
    expect(isOpenIdConnectWithConfig(apiKey)).toBe(false);
    expect(isOpenIdConnectWithConfig(null)).toBe(false);
    expect(isOpenIdConnectWithConfig(undefined)).toBe(false);
    expect(isOpenIdConnectWithConfig('openIdConnect')).toBe(false);
  });

  it('returns false when type, authorizationEndpoint, or tokenEndpoint is inherited from prototype', () => {
    const validScheme: OpenIdConnectWithConfig = {
      type: 'openIdConnect',
      openIdConnectUrl: 'https://example.com/.well-known/openid-configuration',
      authorizationEndpoint: 'https://example.com/auth',
      tokenEndpoint: 'https://example.com/token',
    };

    const allInherited: unknown = Object.create(validScheme);
    const inheritedType: unknown = Object.assign(
      Object.create({type: validScheme.type}),
      {
        authorizationEndpoint: validScheme.authorizationEndpoint,
        tokenEndpoint: validScheme.tokenEndpoint,
      },
    );
    const inheritedAuthEndpoint: unknown = Object.assign(
      Object.create({authorizationEndpoint: validScheme.authorizationEndpoint}),
      {
        type: validScheme.type,
        tokenEndpoint: validScheme.tokenEndpoint,
      },
    );
    const inheritedTokenEndpoint: unknown = Object.assign(
      Object.create({tokenEndpoint: validScheme.tokenEndpoint}),
      {
        type: validScheme.type,
        authorizationEndpoint: validScheme.authorizationEndpoint,
      },
    );

    expect(isOpenIdConnectWithConfig(allInherited)).toBe(false);
    expect(isOpenIdConnectWithConfig(inheritedType)).toBe(false);
    expect(isOpenIdConnectWithConfig(inheritedAuthEndpoint)).toBe(false);
    expect(isOpenIdConnectWithConfig(inheritedTokenEndpoint)).toBe(false);
  });

  it('returns false for arrays and non-string endpoint properties', () => {
    const arrayWithProps: unknown = Object.assign([], {
      type: 'openIdConnect',
      authorizationEndpoint: 'https://example.com/auth',
      tokenEndpoint: 'https://example.com/token',
    });
    const nonStringEndpoint: unknown = {
      type: 'openIdConnect',
      authorizationEndpoint: 123,
      tokenEndpoint: 'https://example.com/token',
    };

    expect(isOpenIdConnectWithConfig(arrayWithProps)).toBe(false);
    expect(isOpenIdConnectWithConfig(nonStringEndpoint)).toBe(false);
  });

  it('is re-exported from both common and web entry points', async () => {
    const common = await import('../../src/common.js');
    const web = await import('../../src/index_web.js');

    expect(typeof common.isOpenIdConnectWithConfig).toBe('function');
    expect(typeof web.isOpenIdConnectWithConfig).toBe('function');
    expect(common.isOpenIdConnectWithConfig).toBe(isOpenIdConnectWithConfig);
    expect(web.isOpenIdConnectWithConfig).toBe(isOpenIdConnectWithConfig);
  });
});
