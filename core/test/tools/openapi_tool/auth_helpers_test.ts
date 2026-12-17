/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {InputValidationError} from '@google/adk';
import {OpenAPIV3} from 'openapi-types';
import {describe, expect, it} from 'vitest';
import {
  AuthCredential,
  AuthCredentialTypes,
} from '../../../src/auth/auth_credential.js';
import {
  applyCredential,
  createApiKeyScheme,
  createBearerScheme,
} from '../../../src/tools/openapi_tool/auth/auth_helpers.js';

describe('auth_helpers', () => {
  describe('applyCredential', () => {
    it('should return original URL if credential is not provided', () => {
      const url = 'http://example.com';
      const headers = {};
      const result = applyCredential(url, headers, undefined);
      expect(result).toBe(url);
      expect(headers).toEqual({});
    });

    it('should apply API key in header', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret_key',
      };
      const authScheme: OpenAPIV3.SecuritySchemeObject = {
        type: 'apiKey',
        name: 'X-API-Key',
        in: 'header',
      };

      const result = applyCredential(url, headers, credential, authScheme);

      expect(result).toBe(url);
      expect(headers['X-API-Key']).toBe('secret_key');
    });

    it('should apply API key in query', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret_key',
      };
      const authScheme: OpenAPIV3.SecuritySchemeObject = {
        type: 'apiKey',
        name: 'api_key',
        in: 'query',
      };

      const result = applyCredential(url, headers, credential, authScheme);

      expect(result).toBe('http://example.com?api_key=secret_key');
      expect(headers).toEqual({});
    });

    it('should apply API key in query with existing params', () => {
      const url = 'http://example.com?foo=bar';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret_key',
      };
      const authScheme: OpenAPIV3.SecuritySchemeObject = {
        type: 'apiKey',
        name: 'api_key',
        in: 'query',
      };

      const result = applyCredential(url, headers, credential, authScheme);

      expect(result).toBe('http://example.com?foo=bar&api_key=secret_key');
    });

    it('should fallback to Authorization header for API key if location is not specified', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret_key',
      };

      const result = applyCredential(url, headers, credential);

      expect(result).toBe(url);
      expect(headers['Authorization']).toBe('secret_key');
    });

    it('should apply bearer token', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'bearer',
          credentials: {
            token: 'my_token',
          },
        },
      };

      const result = applyCredential(url, headers, credential);

      expect(result).toBe(url);
      expect(headers['Authorization']).toBe('Bearer my_token');
    });

    it('should throw for a basic credential', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'basic',
          credentials: {username: 'user', password: 'password'},
        },
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        'Basic Authentication is not supported.',
      );
      expect(headers).toEqual({});
    });

    it('should throw for a username-only credential', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'basic', credentials: {username: 'user'}},
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        'Basic Authentication is not supported.',
      );
      expect(headers).toEqual({});
    });

    it('should throw for a password-only credential', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'basic', credentials: {password: 'password'}},
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        'Basic Authentication is not supported.',
      );
      expect(headers).toEqual({});
    });

    it('should throw for an http credential with empty credentials', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {}},
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        'Invalid HTTP auth credentials',
      );
      expect(headers).toEqual({});
    });

    it('should throw for an HTTP credential with no http object', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        'Invalid HTTP auth credentials',
      );
      expect(headers).toEqual({});
    });

    it('should still send a bearer token when the scheme is not bearer', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'basic', credentials: {token: 'my_token'}},
      };

      const result = applyCredential(url, headers, credential);

      expect(result).toBe(url);
      expect(headers['Authorization']).toBe('Bearer my_token');
    });

    it('should apply a bearer token carried under another auth type', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.OAUTH2,
        http: {scheme: 'bearer', credentials: {token: 'my_token'}},
      };

      const result = applyCredential(url, headers, credential);

      expect(result).toBe(url);
      expect(headers['Authorization']).toBe('Bearer my_token');
    });

    it('should prefer the api key over an unsupported http credential', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'secret_key',
        http: {
          scheme: 'basic',
          credentials: {username: 'user', password: 'password'},
        },
      };

      const result = applyCredential(
        url,
        headers,
        credential,
        createApiKeyScheme('X-API-Key', 'header'),
      );

      expect(result).toBe(url);
      expect(headers['X-API-Key']).toBe('secret_key');
    });

    it('should not name the credentials in the error message', () => {
      const url = 'http://example.com';
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.HTTP,
        http: {
          scheme: 'basic',
          credentials: {username: 'ripley', password: 'hunter2'},
        },
      };

      expect(() => applyCredential(url, headers, credential)).toThrow(
        /^Basic Authentication is not supported\.$/,
      );
    });

    it.each([
      '',
      'X-Api-Key\r\nX-Injected: evil',
      'X-Api-Key\nInjected',
      'Bad Header',
      'X-Key:value',
      '__proto__',
      'constructor',
      'prototype',
    ])(
      'should reject invalid or prototype-key header name %j with InputValidationError',
      (headerName) => {
        const headers: Record<string, string> = {};
        const credential: AuthCredential = {
          authType: AuthCredentialTypes.API_KEY,
          apiKey: 'secret_key',
        };
        const authScheme = createApiKeyScheme(headerName, 'header');

        expect(() =>
          applyCredential(
            'https://example.com',
            headers,
            credential,
            authScheme,
          ),
        ).toThrow(InputValidationError);
        expect(headers).toEqual({});
        expect(Object.getPrototypeOf(headers)).toBe(Object.prototype);
      },
    );

    it('should percent-encode query parameter names when applying API keys', () => {
      const headers: Record<string, string> = {};
      const credential: AuthCredential = {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'key&val',
      };
      const authScheme = createApiKeyScheme('api key&admin=1', 'query');

      const result = applyCredential(
        'https://example.com/resource',
        headers,
        credential,
        authScheme,
      );

      expect(result).toBe(
        'https://example.com/resource?api%20key%26admin%3D1=key%26val',
      );
    });

    it('replaces existing header-located apiKey and Authorization headers case-insensitively', () => {
      const userAgentHeaders: Record<string, string> = {
        'User-Agent': 'google-adk/1.0 (tool: sample)',
      };
      applyCredential(
        'https://example.com',
        userAgentHeaders,
        {authType: AuthCredentialTypes.API_KEY, apiKey: 'custom-ua-key'},
        createApiKeyScheme('user-agent', 'header'),
      );
      expect(userAgentHeaders).toEqual({'user-agent': 'custom-ua-key'});

      const defaultAuthHeaders: Record<string, string> = {
        authorization: 'stale-key',
      };
      applyCredential('https://example.com', defaultAuthHeaders, {
        authType: AuthCredentialTypes.API_KEY,
        apiKey: 'fresh-key',
      });
      expect(defaultAuthHeaders).toEqual({Authorization: 'fresh-key'});

      const bearerAuthHeaders: Record<string, string> = {
        authorization: 'Bearer stale-token',
      };
      applyCredential('https://example.com', bearerAuthHeaders, {
        authType: AuthCredentialTypes.HTTP,
        http: {scheme: 'bearer', credentials: {token: 'fresh-token'}},
      });
      expect(bearerAuthHeaders).toEqual({Authorization: 'Bearer fresh-token'});
    });

    it.each(['secret\r\nX-Evil: 1', 'secret\0null', 'secret\u{1F680}'])(
      'rejects invalid credential header value %j with InputValidationError',
      (badSecret) => {
        expect(() =>
          applyCredential(
            'https://example.com',
            {},
            {authType: AuthCredentialTypes.API_KEY, apiKey: badSecret},
            createApiKeyScheme('X-Api-Key', 'header'),
          ),
        ).toThrow(InputValidationError);
        expect(() =>
          applyCredential(
            'https://example.com',
            {},
            {
              authType: AuthCredentialTypes.HTTP,
              http: {scheme: 'bearer', credentials: {token: badSecret}},
            },
          ),
        ).toThrow(InputValidationError);
      },
    );
  });

  describe('createApiKeyScheme', () => {
    it('should create an API key scheme', () => {
      const result = createApiKeyScheme('X-API-Key', 'header');
      expect(result).toEqual({
        type: 'apiKey',
        name: 'X-API-Key',
        in: 'header',
      });
    });
  });

  describe('createBearerScheme', () => {
    it('should create a bearer scheme', () => {
      const result = createBearerScheme();
      expect(result).toEqual({
        type: 'http',
        scheme: 'bearer',
      });
    });
  });
});
