/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {z} from 'zod';
import {InputValidationError} from '../../errors/input_validation_error.js';
import {formatError} from '../../utils/error_utils.js';
import {logger} from '../../utils/logger.js';
import {
  MAX_HOSTNAME_LENGTH,
  assertSafeOutboundUrl,
  hasAuthorityBackslash,
  hasControlChar,
  isCloudMetadataHostname,
} from '../../utils/resource_name_validation.js';
import {
  isInternalDomainHostname,
  isIpAddress,
  isLocalhostHostname,
  isNonGlobalAddress,
  normalizeHost,
  stripTrailingDots,
} from '../../utils/ssrf_guard.js';

/** Deadline for OAuth2 metadata discovery HTTP requests, in milliseconds. */
const DISCOVERY_FETCH_TIMEOUT_MS = 5_000;

/**
 * Represents the OAuth2 authorization server metadata per RFC8414.
 */
export interface AuthorizationServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  scopes_supported?: string[];
  registration_endpoint?: string;
}

/**
 * Zod schema for validating OAuth2 authorization server metadata per RFC8414.
 */
export const AuthorizationServerMetadataSchema = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  scopes_supported: z.array(z.string()).optional(),
  registration_endpoint: z.string().optional(),
}) satisfies z.ZodType<AuthorizationServerMetadata>;

/**
 * Represents the OAuth2 protected resource metadata per RFC9728.
 */
export interface ProtectedResourceMetadata {
  resource: string;
  authorization_servers: string[];
}

/**
 * Zod schema for validating OAuth2 protected resource metadata per RFC9728.
 */
export const ProtectedResourceMetadataSchema = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).default([]),
}) satisfies z.ZodType<ProtectedResourceMetadata, unknown>;

/**
 * Validates an OAuth2 discovery metadata endpoint URL with
 * `assertSafeOutboundUrl(..., {requireHttps: true, allowUnresolvedInBrowser: true})`.
 *
 * Returns the canonical `URL.href`, `''` when `value` is blank and
 * `allowEmpty` is `true`, or `undefined` when validation fails.
 */
export async function validateDiscoveredEndpointUrl({
  fieldName,
  value,
  allowEmpty = false,
}: {
  fieldName: string;
  value: string | undefined;
  allowEmpty?: boolean;
}): Promise<string | undefined> {
  if (typeof value !== 'string') {
    if (allowEmpty) {
      return '';
    }
    logger.warn(`Missing or invalid discovered ${fieldName}.`);
    return undefined;
  }
  if (hasControlChar(value)) {
    logger.warn(
      `Unsafe discovered ${fieldName}: control characters are not allowed.`,
    );
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (allowEmpty) {
      return '';
    }
    logger.warn(`Missing discovered ${fieldName}.`);
    return undefined;
  }
  try {
    const parsed = await assertSafeOutboundUrl(trimmed, {
      requireHttps: true,
      allowUnresolvedInBrowser: true,
    });
    return parsed.href;
  } catch (e: unknown) {
    if (e instanceof InputValidationError) {
      logger.warn(`Unsafe discovered ${fieldName}: ${e.message}`);
      return undefined;
    }
    throw e;
  }
}

async function validateAuthServerMetadataEndpoints(
  metadata: AuthorizationServerMetadata,
): Promise<AuthorizationServerMetadata | undefined> {
  const authorizationEndpoint = await validateDiscoveredEndpointUrl({
    fieldName: 'authorization_endpoint',
    value: metadata.authorization_endpoint,
    allowEmpty: true,
  });
  if (authorizationEndpoint === undefined) {
    return undefined;
  }

  const tokenEndpoint = await validateDiscoveredEndpointUrl({
    fieldName: 'token_endpoint',
    value: metadata.token_endpoint,
    allowEmpty: true,
  });
  if (tokenEndpoint === undefined) {
    return undefined;
  }

  if (metadata.registration_endpoint === undefined) {
    return {
      ...metadata,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
    };
  }

  const registrationEndpoint = await validateDiscoveredEndpointUrl({
    fieldName: 'registration_endpoint',
    value: metadata.registration_endpoint,
    allowEmpty: true,
  });
  if (registrationEndpoint === undefined) {
    return undefined;
  }

  return {
    ...metadata,
    authorization_endpoint: authorizationEndpoint,
    token_endpoint: tokenEndpoint,
    registration_endpoint: registrationEndpoint,
  };
}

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
    let url: URL;
    try {
      url = await assertSafeOutboundUrl(issuerUrl, {
        requireHttps: true,
        allowUnresolvedInBrowser: true,
      });
    } catch (e: unknown) {
      if (e instanceof InputValidationError) {
        logger.warn(`Unsafe discovery URL for issuerUrl: ${e.message}`);
        return undefined;
      }
      throw e;
    }

    const baseUrl = `${url.protocol}//${url.host}`;
    const normalizedPath = url.pathname.replace(/\/+$/, '');

    const endpointsToTry: string[] = [];

    if (normalizedPath) {
      endpointsToTry.push(
        `${baseUrl}/.well-known/oauth-authorization-server${normalizedPath}`,
        `${baseUrl}/.well-known/openid-configuration${normalizedPath}`,
        `${baseUrl}${normalizedPath}/.well-known/openid-configuration`,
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
          // Never follow redirects: assertSafeOutboundUrl only checks the
          // initial URL, so following a 3xx would let a validated host
          // redirect discovery to a private/cloud-metadata address (CWE-918).
          redirect: 'error',
          signal: AbortSignal.timeout(DISCOVERY_FETCH_TIMEOUT_MS),
        });

        if (!response.ok) {
          continue;
        }

        const data = await response.json();
        const metadata = AuthorizationServerMetadataSchema.parse(data);

        // Validate issuer to defend against MIX-UP attacks
        if (
          metadata.issuer.replace(/\/+$/, '') !==
          issuerUrl.trim().replace(/\/+$/, '')
        ) {
          logger.warn(
            `Issuer in metadata ${metadata.issuer} does not match issuerUrl ${issuerUrl}`,
          );
          continue;
        }

        const validatedMetadata =
          await validateAuthServerMetadataEndpoints(metadata);
        if (validatedMetadata) {
          return validatedMetadata;
        }
      } catch (e: unknown) {
        logger.debug(
          `Failed to fetch metadata from ${endpoint}: ${formatError(e)}`,
        );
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
    let url: URL;
    try {
      url = await assertSafeOutboundUrl(resourceUrl, {
        requireHttps: true,
        allowUnresolvedInBrowser: true,
      });
    } catch (e: unknown) {
      if (e instanceof InputValidationError) {
        logger.warn(`Unsafe discovery URL for resourceUrl: ${e.message}`);
        return undefined;
      }
      throw e;
    }

    const baseUrl = `${url.protocol}//${url.host}`;
    const normalizedPath = url.pathname.replace(/\/+$/, '');

    let wellKnownEndpoint: string;
    if (normalizedPath) {
      wellKnownEndpoint = `${baseUrl}/.well-known/oauth-protected-resource${normalizedPath}`;
    } else {
      wellKnownEndpoint = `${baseUrl}/.well-known/oauth-protected-resource`;
    }

    try {
      const response = await fetch(wellKnownEndpoint, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
        },
        // Never follow redirects: assertSafeOutboundUrl only checks the
        // initial URL, so following a 3xx would let a validated host
        // redirect discovery to a private/cloud-metadata address (CWE-918).
        redirect: 'error',
        signal: AbortSignal.timeout(DISCOVERY_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        return undefined;
      }

      const data = await response.json();
      const metadata = ProtectedResourceMetadataSchema.parse(data);

      if (
        metadata.resource.replace(/\/+$/, '') ===
        resourceUrl.trim().replace(/\/+$/, '')
      ) {
        return metadata;
      } else {
        logger.warn(
          `Resource in metadata ${metadata.resource} does not match resourceUrl ${resourceUrl}`,
        );
      }
    } catch (e: unknown) {
      logger.debug(
        `Failed to fetch metadata from ${wellKnownEndpoint}: ${formatError(e)}`,
      );
    }

    return undefined;
  }
}

/**
 * Normalises the hostname returned by the WHATWG URL parser by stripping
 * trailing dots (e.g. `localhost.` -> `localhost`) and converting IPv4-mapped
 * IPv6 addresses (e.g. `[::ffff:7f00:1]`) to their canonical dotted-decimal
 * IPv4 form (`127.0.0.1`) before any blocklist checks are applied.
 *
 * Without these steps an attacker can bypass hostname or IPv4 blocklists using
 * fully qualified trailing-dot DNS names or IPv4-mapped IPv6 equivalents
 * (CWE-918).
 */
export function normaliseHostname(raw: string): string {
  const withoutTrailingDots = stripTrailingDots(raw);
  const stripped = withoutTrailingDots.replace(/^\[|\]$/g, '');
  const m = stripped.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (m) {
    const hi = parseInt(m[1], 16);
    const lo = parseInt(m[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join('.');
  }
  const mDot = stripped.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mDot) {
    return mDot[1];
  }
  return withoutTrailingDots;
}

/**
 * Validates that an OAuth2 discovery URL uses HTTPS, carries no control
 * characters, authority backslashes, or embedded credentials, and does not
 * target localhost, cloud metadata endpoints, `.local`/`.internal` hostnames,
 * or non-global IP literals.
 */
export function validateDiscoveryUrl(urlStr: string): boolean {
  try {
    if (typeof urlStr !== 'string') {
      logger.warn('Failed to parse discovery URL.');
      return false;
    }
    if (hasControlChar(urlStr)) {
      logger.warn('Unsafe discovery URL: control characters are not allowed.');
      return false;
    }
    if (hasAuthorityBackslash(urlStr.trim())) {
      logger.warn(
        'Unsafe discovery URL: authority must not contain backslashes.',
      );
      return false;
    }

    const url = new URL(urlStr);
    if (url.protocol !== 'https:') {
      logger.warn(`Unsafe protocol for discovery URL: ${url.protocol}`);
      return false;
    }
    if (url.username || url.password) {
      logger.warn(
        'Unsafe discovery URL: embedded credentials are not allowed.',
      );
      return false;
    }

    const host = normaliseHostname(url.hostname.toLowerCase());
    if (!host) {
      logger.warn('Unsafe host for discovery URL: empty hostname');
      return false;
    }
    if (url.hostname.length > MAX_HOSTNAME_LENGTH) {
      logger.warn(
        'Unsafe host for discovery URL: hostname exceeds maximum length',
      );
      return false;
    }

    const addr = normalizeHost(host);
    if (
      isLocalhostHostname(host) ||
      isCloudMetadataHostname(host) ||
      isInternalDomainHostname(host) ||
      (isIpAddress(addr) && isNonGlobalAddress(addr))
    ) {
      logger.warn(`Unsafe host for discovery URL: ${host}`);
      return false;
    }

    return true;
  } catch {
    logger.warn('Failed to parse discovery URL.');
    return false;
  }
}
