/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';

import {InputValidationError} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {AuthCredential} from '../../../src/auth/auth_credential.js';
import {AuthScheme} from '../../../src/auth/auth_schemes.js';
import {OAuth2CredentialRefresher} from '../../../src/auth/oauth2/oauth2_credential_refresher.js';
import * as oauth2Utils from '../../../src/auth/oauth2/oauth2_utils.js';
import {logger} from '../../../src/utils/logger.js';

const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

vi.mock('../../../src/auth/oauth2/oauth2_utils.js', () => ({
  getTokenEndpoint: vi.fn(),
  fetchOAuth2Tokens: vi.fn(),
  isTokenExpired: vi.fn(),
}));

describe('OAuth2CredentialRefresher', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('isRefreshNeeded', () => {
    it('returns false when the credential has no oauth2 field', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {} as AuthCredential;

      const result = await refresher.isRefreshNeeded(authCredential);

      expect(result).toBe(false);
      expect(oauth2Utils.isTokenExpired).not.toHaveBeenCalled();
    });

    it('returns false when oauth2 has no expiresAt', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {accessToken: 'existing-token'},
      } as AuthCredential;

      const result = await refresher.isRefreshNeeded(authCredential);

      expect(result).toBe(false);
      expect(oauth2Utils.isTokenExpired).not.toHaveBeenCalled();
    });

    it('returns false when the token is not expired', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {accessToken: 'existing-token', expiresAt: 123},
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(false);

      const result = await refresher.isRefreshNeeded(authCredential);

      expect(result).toBe(false);
      expect(oauth2Utils.isTokenExpired).toHaveBeenCalledWith(
        authCredential.oauth2,
      );
    });

    it('returns true when the token is expired', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {accessToken: 'existing-token', expiresAt: 123},
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);

      const result = await refresher.isRefreshNeeded(authCredential);

      expect(result).toBe(true);
      expect(oauth2Utils.isTokenExpired).toHaveBeenCalledWith(
        authCredential.oauth2,
      );
    });
  });

  describe('refresh', () => {
    const authScheme = {
      tokenEndpoint: 'https://example.com/token',
    } as AuthScheme;

    it('returns the original credential when there is no oauth2 field', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {} as AuthCredential;

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('returns the original credential when no auth scheme is provided', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {refreshToken: 'refresh-token'},
      } as AuthCredential;

      const result = await refresher.refresh(authCredential);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('returns the original credential when no refresh token is available', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {accessToken: 'existing-token'},
      } as AuthCredential;

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('returns the original credential when refresh is not needed', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(false);

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('returns the original credential when the token endpoint is missing', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(undefined);

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('returns the original credential when clientId or clientSecret is missing', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
    });

    it('fetches new tokens and returns the updated credential when refresh is needed', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          accessToken: 'old-token',
          refreshToken: 'old-refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        accessToken: 'new-token',
        refreshToken: 'new-refresh-token',
        expiresIn: 3600,
        expiresAt: 999,
      });

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).not.toBe(authCredential);
      expect(result.oauth2?.accessToken).toBe('new-token');
      expect(result.oauth2?.refreshToken).toBe('new-refresh-token');
      expect(result.oauth2?.expiresIn).toBe(3600);
      expect(result.oauth2?.expiresAt).toBe(999);
      expect(oauth2Utils.fetchOAuth2Tokens).toHaveBeenCalledTimes(1);
    });

    it('keeps the existing token values when the response omits them', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          accessToken: 'old-token',
          refreshToken: 'old-refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        expiresIn: 3600,
      });

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result.oauth2?.accessToken).toBe('old-token');
      expect(result.oauth2?.refreshToken).toBe('old-refresh-token');
      expect(result.oauth2?.expiresAt).toBe(123);
      expect(result.oauth2?.expiresIn).toBe(3600);
    });

    it('builds the request body with the refresh_token grant parameters', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'client-id',
          clientSecret: 'client-secret',
          refreshToken: 'the-refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        accessToken: 'new-token',
      });

      await refresher.refresh(authCredential, authScheme);

      expect(oauth2Utils.fetchOAuth2Tokens).toHaveBeenCalledTimes(1);
      const [endpoint, body] = vi.mocked(oauth2Utils.fetchOAuth2Tokens).mock
        .calls[0];
      expect(endpoint).toBe('https://example.com/token');
      expect(body.get('grant_type')).toBe('refresh_token');
      expect(body.get('refresh_token')).toBe('the-refresh-token');
      expect(body.get('client_id')).toBe('client-id');
      expect(body.get('client_secret')).toBe('client-secret');
    });

    it('returns the original credential when fetching tokens fails', async () => {
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockRejectedValue(
        new Error('Network error'),
      );

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
    });

    it.each([
      'http://auth.example.com/token',
      'https://169.254.169.254/latest/meta-data/',
      'http://169.254.169.254/computeMetadata/v1/',
      'https://localhost/token',
      'http://localhost/token',
      'https://service.local/token',
      'https://intranet.internal/token',
      'https://10.0.0.1/token',
      'https://127.0.0.1/token',
    ])(
      'returns the original credential without calling fetchOAuth2Tokens for unsafe tokenEndpoint %j',
      async (endpoint) => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        const refresher = new OAuth2CredentialRefresher();
        const authCredential = {
          oauth2: {
            clientId: 'id',
            clientSecret: 'secret',
            refreshToken: 'refresh-token',
            expiresAt: 123,
          },
        } as AuthCredential;

        vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
        vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(endpoint);

        const result = await refresher.refresh(authCredential, authScheme);

        expect(result).toBe(authCredential);
        expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to refresh tokens:',
          expect.any(InputValidationError),
        );
      },
    );

    it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5'])(
      'returns the original credential without calling fetchOAuth2Tokens when tokenEndpoint resolves to non-global IP %j',
      async (ip) => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        lookupMock.mockResolvedValueOnce([{address: ip, family: 4}]);
        const refresher = new OAuth2CredentialRefresher();
        const authCredential = {
          oauth2: {
            clientId: 'id',
            clientSecret: 'secret',
            refreshToken: 'refresh-token',
            expiresAt: 123,
          },
        } as AuthCredential;

        vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
        vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
          'https://auth.example.com/token',
        );

        const result = await refresher.refresh(authCredential, authScheme);

        expect(result).toBe(authCredential);
        expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
          'Failed to refresh tokens:',
          expect.any(InputValidationError),
        );
      },
    );

    it('returns the original credential when DNS resolution fails transiently', async () => {
      const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
      lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://auth.example.com/token',
      );

      const result = await refresher.refresh(authCredential, authScheme);

      expect(result).toBe(authCredential);
      expect(oauth2Utils.fetchOAuth2Tokens).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to refresh tokens:',
        expect.any(InputValidationError),
      );
    });

    it('allows hostname-based HTTPS token refresh in non-Node browsers without Node DNS', async () => {
      lookupMock.mockRejectedValue(new Error('DNS unavailable in browser'));
      const refresher = new OAuth2CredentialRefresher();
      const authCredential = {
        oauth2: {
          clientId: 'id',
          clientSecret: 'secret',
          accessToken: 'old-token',
          refreshToken: 'refresh-token',
          expiresAt: 123,
        },
      } as AuthCredential;

      vi.mocked(oauth2Utils.isTokenExpired).mockReturnValue(true);
      vi.mocked(oauth2Utils.getTokenEndpoint).mockReturnValue(
        'https://auth.example.com/token',
      );
      vi.mocked(oauth2Utils.fetchOAuth2Tokens).mockResolvedValue({
        accessToken: 'browser-refreshed-token',
      });

      const originalProcess = globalThis.process;
      vi.stubGlobal('window', {});
      vi.stubGlobal('process', {env: {}});
      let result;
      try {
        result = await refresher.refresh(authCredential, authScheme);
      } finally {
        vi.stubGlobal('process', originalProcess);
      }

      expect(result.oauth2?.accessToken).toBe('browser-refreshed-token');
      expect(lookupMock).not.toHaveBeenCalled();
    });
  });
});
