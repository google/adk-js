/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {generateKeyPairSync} from 'node:crypto';

import {
  AuthCredential,
  AuthCredentialTypes,
  ServiceAccount,
  ServiceAccountCredential,
} from '@google/adk';
import {type Mock, vi} from 'vitest';

/** Reusable 2048-bit RSA private key PEM for service-account signing tests. */
export const TEST_RSA_PRIVATE_KEY = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
  publicKeyEncoding: {type: 'spki', format: 'pem'},
}).privateKey;

/** Builds a complete `ServiceAccount` configuration fixture. */
export function createServiceAccountConfigFixture(
  overrides: Partial<ServiceAccountCredential> = {},
): ServiceAccount {
  return {
    serviceAccountCredential: {
      type: 'service_account',
      projectId: 'example-project',
      privateKeyId: 'key-id-1',
      privateKey: 'placeholder-private-key',
      clientEmail: 'service@example.com',
      clientId: '123456789',
      authUri: 'https://accounts.google.com/o/oauth2/auth',
      tokenUri: 'https://oauth2.googleapis.com/token',
      authProviderX509CertUrl: 'https://www.googleapis.com/oauth2/v1/certs',
      clientX509CertUrl:
        'https://www.googleapis.com/robot/v1/metadata/x509/service%40example.com',
      universeDomain: 'googleapis.com',
      ...overrides,
    },
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  };
}

/** Builds a complete `SERVICE_ACCOUNT` `AuthCredential` fixture. */
export function createServiceAccountCredentialFixture(
  overrides: Partial<ServiceAccountCredential> = {},
): AuthCredential {
  return {
    authType: AuthCredentialTypes.SERVICE_ACCOUNT,
    serviceAccount: createServiceAccountConfigFixture(overrides),
  };
}

/** Stubs global `fetch` to return a JSON `access_token` payload. */
export function stubJsonTokenFetch(accessToken: string): Mock {
  const fetchMock = vi.fn().mockResolvedValue(
    new Response(JSON.stringify({access_token: accessToken}), {
      status: 200,
      headers: {'Content-Type': 'application/json'},
    }),
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}
