/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {z} from 'zod';
import {logger} from '../../utils/logger.js';
import {
  isIpAddress,
  isLocalhostHostname,
  isNonGlobalAddress,
  normalizeHost,
} from '../../utils/ssrf_guard.js';

/**
 * Represents the OAuth2 authorization server metadata per RFC8414.
 */
export const AuthorizationServerMetadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  scopes_supported: z.array(z.string()).optional(),
  registration_endpoint: z.string().optional(),
});

export type AuthorizationServerMetadata = z.infer<
  typeof AuthorizationServerMetadataSchema
>;

/**
 * Represents the OAuth2 protected resource metadata per RFC9728.
 */
export const ProtectedResourceMetadataSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).default([]),
});

export type ProtectedResourceMetadata = z.infer<
  typeof ProtectedResourceMetadataSchema
>;

/**
 * Implements Metadata discovery for OAuth2 following RFC8414 and RFC9728.
 */
export class OAuth2DiscoveryManager {
  /**
   * Discovers the OAuth2 authorization server metadata.
   */
  async discoverAuthServerMetadata(
    issuerUrl: string,
  ): Promise<AuthorizationServerMetadata | undefined> {
    if (!validateDiscoveryUrl(issuerUrl)) {
      return undefined;
    }

    let baseUrl: string;
    let path: string;

    try {
      const url = new URL(issuerUrl);
      baseUrl = `${url.protocol}//${url.host}`;
      path = url.pathname;
    } catch (e) {
      logger.warn(`Failed to parse issuerUrl ${issuerUrl}: ${e}`);
      return undefined;
    }

    const endpointsToTry: string[] = [];

    if (path && path !== '/') {
      endpointsToTry.push(
        `${baseUrl}/.well-known/oauth-authorization-server${path}`,
        `${baseUrl}/.well-known/openid-configuration${path}`,
        `${baseUrl}${path}/.well-known/openid-configuration`,
      );
    } else {
      endpointsToTry.push(
        `${baseUrl}/.well-known/oauth-authorization-server`,
        `${baseUrl}/.well-known/openid-configuration`,
      );
    }

    for (const endpoint of endpointsToTry) {
      try {
        const response = await fetch(endpoint, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
          },
          // Never follow redirects: validateDiscoveryUrl only checks the
          // initial URL, so following a 3xx would let a validated host
          // redirect discovery to a private/cloud-metadata address (CWE-918).
          redirect: 'error',
        });

        if (!response.ok) {
          continue;
        }

        const data = await response.json();
        const metadata = AuthorizationServerMetadataSchema.parse(data);

        // Validate issuer to defend against MIX-UP attacks
        if (
          metadata.issuer.replace(/\/$/, '') === issuerUrl.replace(/\/$/, '')
        ) {
          return metadata;
        } else {
          logger.warn(
            `Issuer in metadata ${metadata.issuer} does not match issuerUrl ${issuerUrl}`,
          );
        }
      } catch (e) {
        logger.debug(`Failed to fetch metadata from ${endpoint}: ${e}`);
      }
    }

    return undefined;
  }

  /**
   * Discovers the OAuth2 protected resource metadata.
   */
  async discoverResourceMetadata(
    resourceUrl: string,
  ): Promise<ProtectedResourceMetadata | undefined> {
    if (!validateDiscoveryUrl(resourceUrl)) {
      return undefined;
    }

    let baseUrl: string;
    let path: string;

    try {
      const url = new URL(resourceUrl);
      baseUrl = `${url.protocol}//${url.host}`;
      path = url.pathname;
    } catch (e) {
      logger.warn(`Failed to parse resourceUrl ${resourceUrl}: ${e}`);
      return undefined;
    }

    let wellKnownEndpoint: string;
    if (path && path !== '/') {
      wellKnownEndpoint = `${baseUrl}/.well-known/oauth-protected-resource${path}`;
    } else {
      wellKnownEndpoint = `${baseUrl}/.well-known/oauth-protected-resource`;
    }

    try {
      const response = await fetch(wellKnownEndpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        // Never follow redirects: validateDiscoveryUrl only checks the
        // initial URL, so following a 3xx would let a validated host
        // redirect discovery to a private/cloud-metadata address (CWE-918).
        redirect: 'error',
      });

      if (!response.ok) {
        return undefined;
      }

      const data = await response.json();
      const metadata = ProtectedResourceMetadataSchema.parse(data);

      if (
        metadata.resource.replace(/\/$/, '') === resourceUrl.replace(/\/$/, '')
      ) {
        return metadata;
      } else {
        logger.warn(
          `Resource in metadata ${metadata.resource} does not match resourceUrl ${resourceUrl}`,
        );
      }
    } catch (e) {
      logger.debug(`Failed to fetch metadata from ${wellKnownEndpoint}: ${e}`);
    }

    return undefined;
  }
}

/**
 * Normalises the hostname returned by the WHATWG URL parser so that
 * IPv4-mapped IPv6 addresses (e.g. [::ffff:7f00:1]) are converted to
 * their canonical dotted-decimal IPv4 form (127.0.0.1) before any
 * blocklist checks are applied.
 *
 * Without this step an attacker can bypass every IPv4 block by encoding
 * the address as its IPv4-mapped IPv6 equivalent (CWE-918).
 */
export function normaliseHostname(raw: string): string {
  const stripped = raw.replace(/^\[|\]$/g, '');
  const m = stripped.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const hi = parseInt(m[1], 16);
    const lo = parseInt(m[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.');
  }
  const mDot = stripped.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mDot) return mDot[1];
  return raw;
}
export function validateDiscoveryUrl(urlStr: string): boolean {
  try {
    const url = new URL(urlStr);
    if (url.protocol !== 'https:') {
      logger.warn(`Unsafe protocol for discovery URL: ${url.protocol}`);
      return false;
    }

    const bareHost = normalizeHost(url.hostname)
      .replace(/\.+$/, '')
      .toLowerCase();

    if (
      !bareHost ||
      isLocalhostHostname(bareHost) ||
      bareHost === 'metadata.google.internal' ||
      bareHost === 'metadata.goog' ||
      bareHost.endsWith('.metadata.goog')
    ) {
      logger.warn(`Unsafe host for discovery URL: ${bareHost}`);
      return false;
    }

    if (
      (isIpAddress(bareHost) || url.hostname.startsWith('[')) &&
      isNonGlobalAddress(bareHost)
    ) {
      logger.warn(`Unsafe host for discovery URL: ${bareHost}`);
      return false;
    }

    return true;
  } catch (e) {
    logger.warn(`Failed to parse URL for validation ${urlStr}: ${e}`);
    return false;
  }
}
