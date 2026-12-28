/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';

import {
  type AuthorizationServerMetadata,
  OAuth2DiscoveryManager,
  type ProtectedResourceMetadata,
} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest';
import {
  normaliseHostname,
  validateDiscoveryUrl,
} from '../../../src/auth/oauth2/oauth2_discovery.js';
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

describe('OAuth2DiscoveryManager', () => {
  let manager: OAuth2DiscoveryManager;

  beforeEach(() => {
    vi.clearAllMocks();
    lookupMock.mockResolvedValue([{address: '93.184.216.34', family: 4}]);
    manager = new OAuth2DiscoveryManager();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('discoverAuthServerMetadata', () => {
    it('returns undefined and logs warning for invalid issuerUrl', async () => {
      const result = await manager.discoverAuthServerMetadata('not-a-url');
      expect(result).toBeUndefined();
    });

    it('returns undefined if issuerUrl uses non-https protocol', async () => {
      const result =
        await manager.discoverAuthServerMetadata('http://example.com');
      expect(result).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('returns undefined if issuerUrl uses private IP or localhost', async () => {
      const result =
        await manager.discoverAuthServerMetadata('https://127.0.0.1');
      expect(result).toBeUndefined();

      const result2 =
        await manager.discoverAuthServerMetadata('https://localhost');
      expect(result2).toBeUndefined();

      expect(fetch).not.toHaveBeenCalled();
    });

    it('blocks 127.0.0.0/8, .local/.internal, and cloud-metadata hostnames', async () => {
      for (const url of [
        'https://127.0.0.2',
        'https://metadata.google.internal',
        'https://metadata.goog',
        'https://service.local',
        'https://intranet.internal',
      ]) {
        expect(await manager.discoverAuthServerMetadata(url)).toBeUndefined();
      }

      expect(fetch).not.toHaveBeenCalled();
    });

    it('tries endpoints in order if path is present', async () => {
      const issuerUrl = 'https://example.com/api';

      // Mock fetch to fail for all endpoints
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverAuthServerMetadata(issuerUrl);

      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://example.com/.well-known/oauth-authorization-server/api',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://example.com/.well-known/openid-configuration/api',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        3,
        'https://example.com/api/.well-known/openid-configuration',
        expect.anything(),
      );
    });

    it('tries endpoints in order if path is not present or is root', async () => {
      const issuerUrl = 'https://example.com/';

      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverAuthServerMetadata(issuerUrl);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://example.com/.well-known/oauth-authorization-server',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://example.com/.well-known/openid-configuration',
        expect.anything(),
      );
    });

    it('returns metadata when discovery succeeds and issuer matches', async () => {
      const issuerUrl = 'https://example.com';
      const mockMetadata = {
        issuer: 'https://example.com',
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toEqual(mockMetadata);
    });

    it('logs warning and returns undefined if issuer does not match', async () => {
      const issuerUrl = 'https://example.com';
      const mockMetadata = {
        issuer: 'https://malicious.com', // Fake issuer
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toBeUndefined();
    });

    it('returns metadata when issuer matches even with trailing slash differences', async () => {
      const issuerUrl = 'https://example.com/';
      const mockMetadata = {
        issuer: 'https://example.com',
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toEqual(mockMetadata);
    });

    it('rejects metadata if issuer is a subdomain of the expected issuer', async () => {
      const issuerUrl = 'https://example.com';
      const mockMetadata = {
        issuer: 'https://example.com.evil.com',
        authorization_endpoint: 'https://example.com/authorize',
        token_endpoint: 'https://example.com/token',
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toBeUndefined();
    });

    it('continues to next endpoint if fetch fails (throws error)', async () => {
      const issuerUrl = 'https://example.com';

      vi.mocked(fetch)
        .mockRejectedValueOnce(new Error('Network failure'))
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            issuer: 'https://example.com',
            authorization_endpoint: 'https://example.com/authorize',
            token_endpoint: 'https://example.com/token',
          }),
        } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result).toBeDefined();
    });

    it('continues to next endpoint if parsing fails', async () => {
      const issuerUrl = 'https://example.com';

      vi.mocked(fetch)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            invalid_field: 'broken',
          }),
        } as Response) // Fails validation
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            issuer: 'https://example.com',
            authorization_endpoint: 'https://example.com/authorize',
            token_endpoint: 'https://example.com/token',
          }),
        } as Response);

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result).toBeDefined();
    });

    it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5'])(
      'returns undefined when issuerUrl resolves to non-global IP %j',
      async (ip) => {
        lookupMock.mockResolvedValueOnce([{address: ip, family: 4}]);

        const result = await manager.discoverAuthServerMetadata(
          'https://auth.example.com',
        );

        expect(result).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it('returns undefined without leaking secrets when issuerUrl has embedded credentials', async () => {
      const secretPass = ['issuer', 'secret', 'pass'].join('-');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = await manager.discoverAuthServerMetadata(
          `https://alice:${secretPass}@auth.example.com`,
        );

        expect(result).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(secretPass);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns undefined when DNS resolution fails for issuerUrl', async () => {
      lookupMock.mockRejectedValueOnce(new Error('ENOTFOUND'));

      const result = await manager.discoverAuthServerMetadata(
        'https://auth.example.com',
      );

      expect(result).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('allows hostname-based HTTPS discovery in non-Node browsers without Node DNS', async () => {
      lookupMock.mockRejectedValue(new Error('DNS unavailable in browser'));
      const mockMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      };
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const originalProcess = globalThis.process;
      vi.stubGlobal('window', {});
      vi.stubGlobal('process', {env: {}});
      let result;
      try {
        result = await manager.discoverAuthServerMetadata(
          'https://auth.example.com',
        );
      } finally {
        vi.stubGlobal('process', originalProcess);
      }

      expect(result).toEqual(mockMetadata);
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('succeeds on the third path-appended endpoint when earlier endpoints fail or return invalid JSON', async () => {
      const issuerUrl = 'https://auth.example.com/oauth';
      const expectedMetadata: AuthorizationServerMetadata = {
        issuer: issuerUrl,
        authorization_endpoint: 'https://auth.example.com/oauth/authorize',
        token_endpoint: 'https://auth.example.com/oauth/token',
        scopes_supported: ['read', 'write'],
      };

      vi.mocked(fetch)
        .mockResolvedValueOnce(new Response(null, {status: 404}))
        .mockResolvedValueOnce(new Response('not-json', {status: 200}))
        .mockResolvedValueOnce(
          new Response(JSON.stringify(expectedMetadata), {status: 200}),
        );

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toEqual(expectedMetadata);
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://auth.example.com/.well-known/oauth-authorization-server/oauth',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://auth.example.com/.well-known/openid-configuration/oauth',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        3,
        'https://auth.example.com/oauth/.well-known/openid-configuration',
        expect.anything(),
      );
    });

    it('discards a mismatched issuer response and falls through to the next endpoint', async () => {
      const issuerUrl = 'https://auth.example.com';
      const expectedMetadata: AuthorizationServerMetadata = {
        issuer: issuerUrl,
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      };

      vi.mocked(fetch)
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ...expectedMetadata,
              issuer: 'https://bad.example.com',
            }),
            {status: 200},
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(expectedMetadata), {status: 200}),
        );

      const result = await manager.discoverAuthServerMetadata(issuerUrl);

      expect(result).toEqual(expectedMetadata);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://auth.example.com/.well-known/oauth-authorization-server',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://auth.example.com/.well-known/openid-configuration',
        expect.anything(),
      );
    });

    it('matches issuer with multiple trailing slashes', async () => {
      const mockMetadata: AuthorizationServerMetadata = {
        issuer: 'https://auth.example.com///',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      };
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(JSON.stringify(mockMetadata), {status: 200}),
      );

      const result = await manager.discoverAuthServerMetadata(
        'https://auth.example.com/',
      );

      expect(result).toEqual(mockMetadata);
    });

    it('allows empty unused endpoint and trims valid HTTPS endpoints including registration_endpoint', async () => {
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            issuer: 'https://auth.example.com',
            authorization_endpoint: '',
            token_endpoint: '  https://auth.example.com/token  ',
            registration_endpoint: ' https://auth.example.com/register ',
          }),
          {status: 200},
        ),
      );

      const result = await manager.discoverAuthServerMetadata(
        'https://auth.example.com',
      );

      expect(result).toEqual({
        issuer: 'https://auth.example.com',
        authorization_endpoint: '',
        token_endpoint: 'https://auth.example.com/token',
        registration_endpoint: 'https://auth.example.com/register',
      });
    });

    it.each([
      ['javascript scheme', 'javascript:alert(1)'],
      ['data scheme', 'data:text/html,<script>alert(1)</script>'],
      ['http scheme', 'http://auth.example.com/endpoint'],
      ['IPv4 loopback', 'https://127.0.0.1/endpoint'],
      ['localhost', 'https://localhost/endpoint'],
      ['cloud metadata IP', 'https://169.254.169.254/latest/meta-data'],
      ['cloud metadata hostname', 'https://metadata.google.internal/endpoint'],
      ['private IP', 'https://10.0.0.5/endpoint'],
    ])(
      'rejects unsafe authorization_endpoint (%s) with a warning',
      async (_label, unsafeUrl) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        vi.mocked(fetch).mockResolvedValue(
          new Response(
            JSON.stringify({
              issuer: 'https://auth.example.com',
              authorization_endpoint: unsafeUrl,
              token_endpoint: 'https://auth.example.com/token',
            }),
            {status: 200},
          ),
        );

        const result = await manager.discoverAuthServerMetadata(
          'https://auth.example.com',
        );

        expect(result).toBeUndefined();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('Unsafe discovered authorization_endpoint:'),
        );
      },
    );

    it.each([
      ['token_endpoint', 'javascript:alert(1)'],
      ['token_endpoint', 'http://auth.example.com/token'],
      ['token_endpoint', 'https://127.0.0.1/token'],
      ['token_endpoint', 'https://metadata.google.internal/token'],
      ['token_endpoint', 'https://10.0.0.5/token'],
      ['registration_endpoint', 'javascript:alert(1)'],
      ['registration_endpoint', 'http://auth.example.com/register'],
      ['registration_endpoint', 'https://169.254.169.254/register'],
      ['registration_endpoint', 'https://192.168.1.10/register'],
    ])(
      'rejects unsafe %s (%s) with a warning',
      async (fieldName, unsafeUrl) => {
        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        const payload: AuthorizationServerMetadata = {
          issuer: 'https://auth.example.com',
          authorization_endpoint: 'https://auth.example.com/authorize',
          token_endpoint:
            fieldName === 'token_endpoint'
              ? unsafeUrl
              : 'https://auth.example.com/token',
          ...(fieldName === 'registration_endpoint'
            ? {registration_endpoint: unsafeUrl}
            : {}),
        };
        vi.mocked(fetch).mockResolvedValue(
          new Response(JSON.stringify(payload), {status: 200}),
        );

        const result = await manager.discoverAuthServerMetadata(
          'https://auth.example.com',
        );

        expect(result).toBeUndefined();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining(`Unsafe discovered ${fieldName}:`),
        );
      },
    );

    it('falls through to the next candidate well-known URL when the first returns an unsafe endpoint', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const validMetadata: AuthorizationServerMetadata = {
        issuer: 'https://auth.example.com',
        authorization_endpoint: 'https://auth.example.com/authorize',
        token_endpoint: 'https://auth.example.com/token',
      };
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              ...validMetadata,
              authorization_endpoint: 'javascript:alert(1)',
            }),
            {status: 200},
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify(validMetadata), {status: 200}),
        );

      const result = await manager.discoverAuthServerMetadata(
        'https://auth.example.com',
      );

      expect(result).toEqual(validMetadata);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unsafe discovered authorization_endpoint:'),
      );
    });

    it('rejects a discovered endpoint hostname that resolves to a non-global IP', async () => {
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      lookupMock.mockImplementation(async (hostname) =>
        hostname === 'internal.example.com'
          ? [{address: '10.0.0.5', family: 4}]
          : [{address: '93.184.216.34', family: 4}],
      );
      vi.mocked(fetch).mockResolvedValue(
        new Response(
          JSON.stringify({
            issuer: 'https://auth.example.com',
            authorization_endpoint: 'https://internal.example.com/authorize',
            token_endpoint: 'https://auth.example.com/token',
          }),
          {status: 200},
        ),
      );

      const result = await manager.discoverAuthServerMetadata(
        'https://auth.example.com',
      );

      expect(result).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Unsafe discovered authorization_endpoint:'),
      );
    });
  });

  describe('discoverResourceMetadata', () => {
    it('returns undefined and logs warning for invalid resourceUrl', async () => {
      const result = await manager.discoverResourceMetadata('not-a-url');
      expect(result).toBeUndefined();
    });

    it('returns undefined if resourceUrl uses non-https protocol', async () => {
      const result =
        await manager.discoverResourceMetadata('http://example.com');
      expect(result).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('returns undefined if resourceUrl uses private IP or localhost', async () => {
      const result =
        await manager.discoverResourceMetadata('https://127.0.0.1');
      expect(result).toBeUndefined();

      const result2 =
        await manager.discoverResourceMetadata('https://localhost');
      expect(result2).toBeUndefined();

      expect(fetch).not.toHaveBeenCalled();
    });

    it('uses correct endpoint if path is present', async () => {
      const resourceUrl = 'https://example.com/api';

      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverResourceMetadata(resourceUrl);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        'https://example.com/.well-known/oauth-protected-resource/api',
        expect.anything(),
      );
    });

    it('uses correct endpoint if path is not present or is root', async () => {
      const resourceUrl = 'https://example.com/';

      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverResourceMetadata(resourceUrl);

      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        'https://example.com/.well-known/oauth-protected-resource',
        expect.anything(),
      );
    });

    it('returns metadata when discovery succeeds and resource matches', async () => {
      const resourceUrl = 'https://example.com';
      const mockMetadata = {
        resource: 'https://example.com',
        authorization_servers: ['https://example.com/auth'],
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toEqual(mockMetadata);
    });

    it('logs warning and returns undefined if resource does not match', async () => {
      const resourceUrl = 'https://example.com';
      const mockMetadata = {
        resource: 'https://malicious.com',
        authorization_servers: ['https://example.com/auth'],
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toBeUndefined();
    });

    it('strips trailing slashes when building resource discovery endpoints', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverResourceMetadata('https://example.com/api/v1/');
      expect(fetch).toHaveBeenCalledWith(
        'https://example.com/.well-known/oauth-protected-resource/api/v1',
        expect.anything(),
      );

      vi.mocked(fetch).mockClear();
      await manager.discoverResourceMetadata('https://example.com///');
      expect(fetch).toHaveBeenCalledWith(
        'https://example.com/.well-known/oauth-protected-resource',
        expect.anything(),
      );
    });

    it('strips trailing slashes when building auth server discovery endpoints', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: false,
      } as Response);

      await manager.discoverAuthServerMetadata('https://example.com/tenant/');
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://example.com/.well-known/oauth-authorization-server/tenant',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://example.com/.well-known/openid-configuration/tenant',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        3,
        'https://example.com/tenant/.well-known/openid-configuration',
        expect.anything(),
      );

      vi.mocked(fetch).mockClear();
      await manager.discoverAuthServerMetadata('https://example.com///');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch).toHaveBeenNthCalledWith(
        1,
        'https://example.com/.well-known/oauth-authorization-server',
        expect.anything(),
      );
      expect(fetch).toHaveBeenNthCalledWith(
        2,
        'https://example.com/.well-known/openid-configuration',
        expect.anything(),
      );
    });

    it('returns metadata when resource matches even with trailing slash differences', async () => {
      const resourceUrl = 'https://example.com/';
      const mockMetadata = {
        resource: 'https://example.com',
        authorization_servers: ['https://example.com/auth'],
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toEqual(mockMetadata);
    });

    it('rejects metadata if resource is a subdomain of the expected resource', async () => {
      const resourceUrl = 'https://example.com';
      const mockMetadata = {
        resource: 'https://example.com.evil.com',
        authorization_servers: ['https://example.com/auth'],
      };

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toBeUndefined();
    });

    it('returns undefined if fetch fails (throws error)', async () => {
      const resourceUrl = 'https://example.com';

      vi.mocked(fetch).mockRejectedValue(new Error('Network failure'));

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toBeUndefined();
    });

    it('returns undefined if parsing fails', async () => {
      const resourceUrl = 'https://example.com';

      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          invalid_field: 'broken',
        }),
      } as Response);

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toBeUndefined();
    });

    it.each(['127.0.0.1', '169.254.169.254', '10.0.0.5'])(
      'returns undefined when resourceUrl resolves to non-global IP %j',
      async (ip) => {
        lookupMock.mockResolvedValueOnce([{address: ip, family: 4}]);

        const result = await manager.discoverResourceMetadata(
          'https://api.example.com',
        );

        expect(result).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
      },
    );

    it('returns undefined without leaking secrets when resourceUrl has embedded credentials', async () => {
      const secretPass = ['resource', 'secret', 'pass'].join('-');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = await manager.discoverResourceMetadata(
          `https://alice:${secretPass}@api.example.com`,
        );

        expect(result).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
        expect(warnSpy).toHaveBeenCalled();
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(secretPass);
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('returns undefined when DNS resolution fails for resourceUrl', async () => {
      lookupMock.mockRejectedValueOnce(new Error('EAI_AGAIN'));

      const result = await manager.discoverResourceMetadata(
        'https://api.example.com',
      );

      expect(result).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    });

    it('allows hostname-based HTTPS resource discovery in non-Node browsers without Node DNS', async () => {
      lookupMock.mockRejectedValue(new Error('DNS unavailable in browser'));
      const mockMetadata = {
        resource: 'https://api.example.com',
        authorization_servers: ['https://auth.example.com'],
      };
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => mockMetadata,
      } as Response);

      const originalProcess = globalThis.process;
      vi.stubGlobal('window', {});
      vi.stubGlobal('process', {env: {}});
      let result;
      try {
        result = await manager.discoverResourceMetadata(
          'https://api.example.com',
        );
      } finally {
        vi.stubGlobal('process', originalProcess);
      }

      expect(result).toEqual(mockMetadata);
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('returns metadata when discovery succeeds for a resource URL with a path', async () => {
      const resourceUrl = 'https://resource.example.com/tenant1';
      const expectedMetadata: ProtectedResourceMetadata = {
        resource: resourceUrl,
        authorization_servers: ['https://auth.example.com'],
      };
      vi.mocked(fetch).mockResolvedValue(
        new Response(JSON.stringify(expectedMetadata), {status: 200}),
      );

      const result = await manager.discoverResourceMetadata(resourceUrl);

      expect(result).toEqual(expectedMetadata);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        'https://resource.example.com/.well-known/oauth-protected-resource/tenant1',
        expect.anything(),
      );
    });

    it('matches resource with multiple trailing slashes', async () => {
      const mockMetadata: ProtectedResourceMetadata = {
        resource: 'https://resource.example.com///',
        authorization_servers: ['https://auth.example.com'],
      };
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(JSON.stringify(mockMetadata), {status: 200}),
      );

      const result = await manager.discoverResourceMetadata(
        'https://resource.example.com/',
      );

      expect(result).toEqual(mockMetadata);
    });
  });

  describe('validateDiscoveryUrl — SSRF blocklist', () => {
    async function isBlocked(url: string): Promise<boolean> {
      vi.mocked(fetch).mockClear();
      await manager.discoverAuthServerMetadata(url);
      return (fetch as ReturnType<typeof vi.fn>).mock.calls.length === 0;
    }
    it('blocks localhost', async () => {
      expect(await isBlocked('https://localhost/')).toBe(true);
    });
    it('blocks 127.0.0.1', async () => {
      expect(await isBlocked('https://127.0.0.1/')).toBe(true);
    });
    it('blocks [::1]', async () => {
      expect(await isBlocked('https://[::1]/')).toBe(true);
    });
    it('blocks 0.0.0.0', async () => {
      expect(await isBlocked('https://0.0.0.0/')).toBe(true);
    });
    it('blocks [::] IPv6 unspecified (routes to loopback)', async () => {
      expect(await isBlocked('https://[::]/')).toBe(true);
    });
    it('blocks [::0] IPv6 unspecified shorthand', async () => {
      expect(await isBlocked('https://[::0]/')).toBe(true);
    });
    it('blocks [0:0:0:0:0:0:0:0] IPv6 unspecified expanded', async () => {
      expect(await isBlocked('https://[0:0:0:0:0:0:0:0]/')).toBe(true);
    });
    it('blocks [::ffff:7f00:1] IPv4-mapped 127.0.0.1', async () => {
      expect(await isBlocked('https://[::ffff:7f00:1]/')).toBe(true);
    });
    it('blocks [::ffff:a9fe:a9fe] IPv4-mapped 169.254.169.254', async () => {
      expect(await isBlocked('https://[::ffff:a9fe:a9fe]/')).toBe(true);
    });
    it('blocks [::ffff:a00:1] IPv4-mapped 10.0.0.1', async () => {
      expect(await isBlocked('https://[::ffff:a00:1]/')).toBe(true);
    });
    it('blocks [::ffff:ac10:1] IPv4-mapped 172.16.0.1', async () => {
      expect(await isBlocked('https://[::ffff:ac10:1]/')).toBe(true);
    });
    it('blocks [::ffff:c0a8:101] IPv4-mapped 192.168.1.1', async () => {
      expect(await isBlocked('https://[::ffff:c0a8:101]/')).toBe(true);
    });
    it('blocks 10.0.0.1', async () => {
      expect(await isBlocked('https://10.0.0.1/')).toBe(true);
    });
    it('blocks 192.168.1.1', async () => {
      expect(await isBlocked('https://192.168.1.1/')).toBe(true);
    });
    it('blocks 169.254.169.254', async () => {
      expect(await isBlocked('https://169.254.169.254/')).toBe(true);
    });
    it('blocks 172.16.0.1', async () => {
      expect(await isBlocked('https://172.16.0.1/')).toBe(true);
    });
    it('blocks 172.31.0.1', async () => {
      expect(await isBlocked('https://172.31.0.1/')).toBe(true);
    });
    it('allows 172.15.0.1', async () => {
      expect(await isBlocked('https://172.15.0.1/')).toBe(false);
    });
    it('allows 172.32.0.1', async () => {
      expect(await isBlocked('https://172.32.0.1/')).toBe(false);
    });
    it('blocks 100.64.0.1 CGNAT', async () => {
      expect(await isBlocked('https://100.64.0.1/')).toBe(true);
    });
    it('blocks 100.127.0.1 CGNAT upper edge', async () => {
      expect(await isBlocked('https://100.127.0.1/')).toBe(true);
    });
    it('allows 100.63.0.1 below CGNAT', async () => {
      expect(await isBlocked('https://100.63.0.1/')).toBe(false);
    });
    it('blocks [fc00::1] IPv6 ULA', async () => {
      expect(await isBlocked('https://[fc00::1]/')).toBe(true);
    });
    it('blocks [fd00::1] IPv6 ULA fd::/8', async () => {
      expect(await isBlocked('https://[fd00::1]/')).toBe(true);
    });
    it('blocks [fdab:1234::1] IPv6 ULA fd::/8', async () => {
      expect(await isBlocked('https://[fdab:1234::1]/')).toBe(true);
    });
    it('blocks [fe80::1] IPv6 link-local', async () => {
      expect(await isBlocked('https://[fe80::1]/')).toBe(true);
    });
    it('blocks [febf::1] IPv6 link-local upper edge', async () => {
      expect(await isBlocked('https://[febf::1]/')).toBe(true);
    });
    it('allows accounts.google.com', async () => {
      expect(await isBlocked('https://accounts.google.com/')).toBe(false);
    });
    it('allows login.microsoftonline.com', async () => {
      expect(await isBlocked('https://login.microsoftonline.com/')).toBe(false);
    });
    it('blocks non-https scheme', async () => {
      expect(await isBlocked('http://example.com/')).toBe(true);
    });
    it('blocks trailing-dot localhost and subdomain localhost hosts', async () => {
      expect(await isBlocked('https://localhost./')).toBe(true);
      expect(await isBlocked('https://sub.localhost/')).toBe(true);
      expect(await isBlocked('https://sub.localhost./')).toBe(true);
    });
    it('blocks trailing-dot cloud-metadata and .local/.internal hosts', async () => {
      expect(await isBlocked('https://metadata.google.internal./')).toBe(true);
      expect(await isBlocked('https://metadata.goog./')).toBe(true);
      expect(await isBlocked('https://sub.metadata.goog./')).toBe(true);
      expect(await isBlocked('https://metadata./')).toBe(true);
      expect(await isBlocked('https://service.local/')).toBe(true);
      expect(await isBlocked('https://service.local./')).toBe(true);
      expect(await isBlocked('https://intranet.internal/')).toBe(true);
      expect(validateDiscoveryUrl('https://service.local/')).toBe(false);
      expect(validateDiscoveryUrl('https://intranet.internal./')).toBe(false);
    });
    it('blocks IPv6 embedded-IPv4 metadata addresses', async () => {
      expect(await isBlocked('https://[64:ff9b::a9fe:a9fe]/')).toBe(true);
      expect(await isBlocked('https://[2002:a9fe:a9fe::]/')).toBe(true);
    });
    it('blocks dot-only empty hostnames', async () => {
      expect(await isBlocked('https://./')).toBe(true);
    });
    it('blocks oversized and long dotted hostnames in linear time', async () => {
      expect(await isBlocked(`https://${'a'.repeat(256)}/`)).toBe(true);
      expect(await isBlocked(`https://${'.'.repeat(60000)}a/`)).toBe(true);
      expect(await isBlocked(`https://a${'.'.repeat(60000)}/`)).toBe(true);
    });
    it('does not leak credentials or secrets when logging malformed discovery URLs', () => {
      const secretPass = ['secret', 'pass', 'value'].join('-');
      const secretPrefix = ['secret', 'prefix', 'value'].join('-');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(
          validateDiscoveryUrl(`https://user:${secretPass}@bad host/`),
        ).toBe(false);
        expect(
          validateDiscoveryUrl(
            `token=${secretPrefix}&next=https://example.com`,
          ),
        ).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(warnSpy).toHaveBeenNthCalledWith(
          1,
          'Failed to parse discovery URL.',
        );
        expect(warnSpy).toHaveBeenNthCalledWith(
          2,
          'Failed to parse discovery URL.',
        );
        const logged = warnSpy.mock.calls.flat().join(' ');
        expect(logged).not.toContain(secretPass);
        expect(logged).not.toContain(secretPrefix);
      } finally {
        warnSpy.mockRestore();
      }
    });
    it('rejects discovery URLs with embedded credentials without logging secrets', () => {
      const secretUser = ['secret', 'user', 'name'].join('-');
      const secretPass = ['secret', 'pass', 'token'].join('-');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(
          validateDiscoveryUrl(
            `https://${secretUser}:${secretPass}@accounts.google.com/`,
          ),
        ).toBe(false);
        expect(
          validateDiscoveryUrl(`https://${secretUser}@accounts.google.com/`),
        ).toBe(false);
        expect(
          validateDiscoveryUrl(`https://:${secretPass}@accounts.google.com/`),
        ).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(3);
        const logged = warnSpy.mock.calls.flat().join(' ');
        expect(logged).toContain('embedded credentials');
        expect(logged).not.toContain(secretUser);
        expect(logged).not.toContain(secretPass);
      } finally {
        warnSpy.mockRestore();
      }
    });
    it('rejects discovery URLs with authority backslashes or control chars without logging secrets', () => {
      const secretUser = ['backslash', 'user', 'name'].join('-');
      const secretPass = ['backslash', 'pass', 'token'].join('-');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        expect(
          validateDiscoveryUrl(
            `https://example.com\\${secretUser}:${secretPass}@evil.test/`,
          ),
        ).toBe(false);
        expect(
          validateDiscoveryUrl(
            `  https://${secretUser}:${secretPass}@example.com\\@evil.test/  `,
          ),
        ).toBe(false);
        expect(
          validateDiscoveryUrl(
            `https:\\\\${secretUser}:${secretPass}@127.0.0.1/`,
          ),
        ).toBe(false);
        expect(validateDiscoveryUrl('https://accounts.google.com/\n')).toBe(
          false,
        );
        expect(
          validateDiscoveryUrl(
            `https://accounts.google.com/?token=${secretPass}\n`,
          ),
        ).toBe(false);
        expect(warnSpy).toHaveBeenCalledTimes(5);
        const logged = warnSpy.mock.calls.flat().join(' ');
        expect(logged).not.toContain(secretUser);
        expect(logged).not.toContain(secretPass);
      } finally {
        warnSpy.mockRestore();
      }
    });
    it('allows backslashes outside the authority in discovery URLs', () => {
      expect(
        validateDiscoveryUrl('https://accounts.google.com/path?q=a\\b'),
      ).toBe(true);
    });
  });

  describe('normaliseHostname', () => {
    it('strips trailing dots from hostnames', () => {
      expect(normaliseHostname('localhost.')).toBe('localhost');
      expect(normaliseHostname('metadata.google.internal..')).toBe(
        'metadata.google.internal',
      );
      expect(normaliseHostname(`${'.'.repeat(60000)}a`)).toBe(
        `${'.'.repeat(60000)}a`,
      );
      expect(normaliseHostname(`a${'.'.repeat(60000)}`)).toBe('a');
    });

    it('preserves brackets for non-mapped IPv6 addresses', () => {
      expect(normaliseHostname('[::1]')).toBe('[::1]');
      expect(normaliseHostname('[::1].')).toBe('[::1]');
    });

    it('normalises IPv4-mapped IPv6 addresses with or without trailing dots', () => {
      expect(normaliseHostname('[::ffff:7f00:1]')).toBe('127.0.0.1');
      expect(normaliseHostname('[::ffff:7f00:1].')).toBe('127.0.0.1');
      expect(normaliseHostname('[::ffff:127.0.0.1]')).toBe('127.0.0.1');
    });
  });

  describe('discovery requests do not follow redirects', () => {
    it('passes redirect: error to the auth-server discovery fetch', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          issuer: 'https://accounts.example.com',
          authorization_endpoint: 'https://accounts.example.com/auth',
          token_endpoint: 'https://accounts.example.com/token',
        }),
      } as Response);

      await manager.discoverAuthServerMetadata('https://accounts.example.com');

      expect(fetch).toHaveBeenCalled();
      for (const call of (fetch as ReturnType<typeof vi.fn>).mock.calls) {
        expect(call[1]).toMatchObject({redirect: 'error'});
      }
    });

    it('passes redirect: error to the resource discovery fetch', async () => {
      vi.mocked(fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          resource: 'https://api.example.com',
          authorization_servers: [],
        }),
      } as Response);

      await manager.discoverResourceMetadata('https://api.example.com');

      expect(fetch).toHaveBeenCalled();
      for (const call of (fetch as ReturnType<typeof vi.fn>).mock.calls) {
        expect(call[1]).toMatchObject({redirect: 'error'});
      }
    });
  });

  describe('discovery request timeouts', () => {
    it('passes a 5-second AbortSignal timeout to auth-server and resource discovery fetches', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
      vi.mocked(fetch)
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              issuer: 'https://accounts.example.com',
              authorization_endpoint: 'https://accounts.example.com/auth',
              token_endpoint: 'https://accounts.example.com/token',
            }),
            {status: 200},
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              resource: 'https://api.example.com',
              authorization_servers: [],
            }),
            {status: 200},
          ),
        );

      await manager.discoverAuthServerMetadata('https://accounts.example.com');
      expect(timeoutSpy).toHaveBeenCalledTimes(1);
      expect(timeoutSpy).toHaveBeenNthCalledWith(1, 5_000);
      expect(timeoutSpy.mock.results[0]?.value).toBeInstanceOf(AbortSignal);
      expect(vi.mocked(fetch).mock.calls[0]?.[1]?.signal).toBe(
        timeoutSpy.mock.results[0]?.value,
      );

      await manager.discoverResourceMetadata('https://api.example.com');
      expect(timeoutSpy).toHaveBeenCalledTimes(2);
      expect(timeoutSpy).toHaveBeenNthCalledWith(2, 5_000);
      expect(timeoutSpy.mock.results[1]?.value).toBeInstanceOf(AbortSignal);
      expect(vi.mocked(fetch).mock.calls[1]?.[1]?.signal).toBe(
        timeoutSpy.mock.results[1]?.value,
      );
    });
  });
});
