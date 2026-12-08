/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type GoogleAuthClient,
  InputValidationError,
  isGoogleAuthClient,
  logger,
} from '@google/adk';
import {
  type GetSpannerClientOptions,
  SPANNER_USER_AGENT,
  SpannerClient,
  type SpannerDatabaseTarget,
  type SpannerQueryParameterType,
  getSpannerClient,
  isSpannerClient,
} from '@google/adk-integrations';
import {GoogleAuth, JWT, OAuth2Client} from 'google-auth-library';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';

import type {InternalGetSpannerClientOptions} from '../../src/spanner/client.js';

vi.mock('@google-cloud/spanner', () => {
  throw new Error("Cannot find package '@google-cloud/spanner'");
});

function createClientWithSdk(
  options: GetSpannerClientOptions,
  sdkLoader: () => Promise<unknown>,
): SpannerClient {
  const internalOptions: InternalGetSpannerClientOptions = {
    ...options,
    sdkLoader,
  };
  return getSpannerClient(internalOptions);
}

interface FakeSpannerSetup {
  clientOptionsList: Array<Record<string, unknown>>;
  fakeModule: {
    Spanner: new (options: Record<string, unknown>) => unknown;
  };
  closeClientSpy: ReturnType<typeof vi.fn>;
  closeDatabaseSpy: ReturnType<typeof vi.fn>;
  endSnapshotSpy: ReturnType<typeof vi.fn>;
}

function createFakeSpannerModule(overrides?: {
  databaseDialect?: unknown;
  getDatabaseDialect?: () => Promise<unknown>;
  getMetadata?: () => Promise<[{databaseDialect?: unknown}?]>;
  runStream?: (request: unknown) => unknown;
  run?: (request: unknown) => Promise<unknown>;
  getSnapshot?: () => Promise<[unknown]>;
  omitGetSnapshot?: boolean;
  closeDatabase?: () => Promise<void> | void;
  closeClient?: () => Promise<void> | void;
}): FakeSpannerSetup {
  const clientOptionsList: Array<Record<string, unknown>> = [];
  const endSnapshotSpy = vi.fn(async () => {});
  const closeDatabaseSpy = vi.fn(overrides?.closeDatabase ?? (async () => {}));
  const closeClientSpy = vi.fn(overrides?.closeClient ?? (async () => {}));

  const snapshot = {
    runStream:
      overrides?.runStream ??
      (() => {
        const stream = new PassThrough({objectMode: true});
        queueMicrotask(() => {
          stream.end();
        });
        return stream;
      }),
    run: overrides?.run,
    end: endSnapshotSpy,
  };

  const database: Record<string, unknown> = {
    databaseDialect:
      overrides && 'databaseDialect' in overrides
        ? overrides.databaseDialect
        : 'GOOGLE_STANDARD_SQL',
    getDatabaseDialect: overrides?.getDatabaseDialect,
    getMetadata: overrides?.getMetadata,
    runStream: overrides?.runStream ?? snapshot.runStream,
    run: overrides?.run,
    close: closeDatabaseSpy,
  };
  if (!overrides?.omitGetSnapshot) {
    database['getSnapshot'] =
      overrides?.getSnapshot ?? (async () => [snapshot]);
  }

  class FakeSpanner {
    constructor(options: Record<string, unknown>) {
      clientOptionsList.push(options);
    }

    instance(_instanceId: string) {
      return {
        database: (_databaseId: string) => database,
      };
    }

    close = closeClientSpy;
  }

  return {
    clientOptionsList,
    fakeModule: {Spanner: FakeSpanner},
    closeClientSpy,
    closeDatabaseSpy,
    endSnapshotSpy,
  };
}

describe('getSpannerClient and SpannerClient', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('identifies SpannerClient instances via isSpannerClient', () => {
    const client = getSpannerClient({projectId: 'test-gcp-project'});

    expect(isSpannerClient(client)).toBe(true);
    expect(isSpannerClient({})).toBe(false);
    expect(isSpannerClient(null)).toBe(false);
    expect(isSpannerClient(undefined)).toBe(false);
  });

  it('formats SPANNER_USER_AGENT with the package version from integrations/package.json', () => {
    const pkgJsonPath = path.resolve(import.meta.dirname, '../../package.json');
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      version: string;
    };

    expect(SPANNER_USER_AGENT).toBe(
      `adk-spanner-tool google-adk/${pkg.version}`,
    );
    expect(SPANNER_USER_AGENT).toMatch(
      /^adk-spanner-tool google-adk\/[0-9A-Za-z._\-+/]+$/,
    );
  });

  it('sets an explicit projectId without invoking default credentials or env fallback', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const getApplicationDefaultSpy = vi.spyOn(
      GoogleAuth.prototype,
      'getApplicationDefault',
    );
    const {clientOptionsList, fakeModule} = createFakeSpannerModule();
    const client = createClientWithSdk(
      {
        projectId: 'test-gcp-project',
        credentials: {token: 'tok', valid: true},
      },
      async () => fakeModule,
    );

    expect(client.projectId).toBe('test-gcp-project');
    await client.getDatabaseDialect({
      instanceId: 'test-instance',
      databaseId: 'test-database',
    });

    expect(getApplicationDefaultSpy).not.toHaveBeenCalled();
    expect(clientOptionsList[0]?.['projectId']).toBe('test-gcp-project');
  });

  it('leaves projectId undefined when omitted and GOOGLE_CLOUD_PROJECT is unset', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    const {clientOptionsList, fakeModule} = createFakeSpannerModule();
    const client = createClientWithSdk({}, async () => fakeModule);

    expect(client.projectId).toBeUndefined();
    await client.getDatabaseDialect({
      instanceId: 'test-instance',
      databaseId: 'test-database',
    });

    expect('projectId' in (clientOptionsList[0] ?? {})).toBe(false);
  });

  it('falls back to GOOGLE_CLOUD_PROJECT when projectId is omitted or empty', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-gcp-project');
    const omittedClient = getSpannerClient();
    const emptyClient = getSpannerClient({projectId: ''});

    expect(omittedClient.projectId).toBe('env-gcp-project');
    expect(emptyClient.projectId).toBe('env-gcp-project');

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(getSpannerClient().projectId).toBeUndefined();
  });

  it('appends custom userAgent strings and defaults disableBuiltInMetrics to true', async () => {
    const singleSetup = createFakeSpannerModule();
    const singleClient = createClientWithSdk(
      {
        projectId: 'proj',
        userAgent: 'customAgent',
      },
      async () => singleSetup.fakeModule,
    );
    expect(singleClient.userAgent).toBe(`${SPANNER_USER_AGENT} customAgent`);
    expect(singleClient.disableBuiltInMetrics).toBe(true);
    await singleClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    expect(singleSetup.clientOptionsList[0]?.['userAgent']).toBe(
      `${SPANNER_USER_AGENT} customAgent`,
    );
    expect(singleSetup.clientOptionsList[0]?.['disableBuiltInMetrics']).toBe(
      true,
    );

    const arraySetup = createFakeSpannerModule();
    const arrayClient = createClientWithSdk(
      {
        projectId: 'proj',
        userAgent: ['agentOne', undefined, '', null, 'agentTwo'],
        disableBuiltInMetrics: false,
      },
      async () => arraySetup.fakeModule,
    );
    expect(arrayClient.userAgent).toBe(
      `${SPANNER_USER_AGENT} agentOne agentTwo`,
    );
    expect(arrayClient.disableBuiltInMetrics).toBe(false);
    await arrayClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    expect(arraySetup.clientOptionsList[0]?.['disableBuiltInMetrics']).toBe(
      false,
    );
  });

  it('accepts google-auth-library JWT, OAuth2Client, and GoogleAuth clients without casts and wraps them with Headers normalization', async () => {
    const jwtClient = new JWT({
      email: 'spanner@example.iam.gserviceaccount.com',
      scopes: ['https://www.googleapis.com/auth/spanner.data'],
    });
    vi.spyOn(jwtClient, 'getRequestHeaders').mockResolvedValue(
      new Headers({Authorization: 'Bearer jwt-token'}),
    );

    const oauth2Client = new OAuth2Client({
      clientId: 'clientId',
      clientSecret: 'clientSecret',
    });
    vi.spyOn(oauth2Client, 'getRequestHeaders').mockResolvedValue(
      new Headers({Authorization: 'Bearer oauth-token'}),
    );

    const googleAuth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/spanner.data'],
    });
    const innerClient = new OAuth2Client();
    vi.spyOn(innerClient, 'getRequestHeaders').mockResolvedValue(
      new Headers({Authorization: 'Bearer google-auth-inner'}),
    );
    vi.spyOn(googleAuth, 'getClient').mockResolvedValue(innerClient);
    vi.spyOn(googleAuth, 'getRequestHeaders').mockResolvedValue(
      new Headers({Authorization: 'Bearer google-auth-direct'}),
    );

    const authCases: Array<[GoogleAuthClient, string]> = [
      [jwtClient, 'Bearer jwt-token'],
      [oauth2Client, 'Bearer oauth-token'],
      [googleAuth, 'Bearer google-auth-direct'],
    ];
    for (const [authClient, expectedHeader] of authCases) {
      const setup = createFakeSpannerModule();
      const client = createClientWithSdk(
        {projectId: 'proj', credentials: authClient},
        async () => setup.fakeModule,
      );
      await client.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'});

      const passedAuth = setup.clientOptionsList[0]?.['authClient'];
      expect(isGoogleAuthClient(passedAuth)).toBe(true);
      if (isGoogleAuthClient(passedAuth)) {
        expect(passedAuth instanceof authClient.constructor).toBe(true);
        const headers = await passedAuth.getRequestHeaders();
        expect(headers).toBeInstanceOf(Headers);
        const entries: Array<[string, string]> = [];
        if (headers instanceof Headers) {
          headers.forEach((value, key) => {
            entries.push([key, value]);
          });
        }
        expect(entries).toContainEqual(['authorization', expectedHeader]);
      }
    }

    const nestedSetup = createFakeSpannerModule();
    const nestedClient = createClientWithSdk(
      {projectId: 'proj', credentials: googleAuth},
      async () => nestedSetup.fakeModule,
    );
    await nestedClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const wrappedGoogleAuth = nestedSetup.clientOptionsList[0]?.['authClient'];
    expect(wrappedGoogleAuth instanceof GoogleAuth).toBe(true);
    if (wrappedGoogleAuth instanceof GoogleAuth) {
      const resolvedInner = await wrappedGoogleAuth.getClient();
      const innerHeaders = await resolvedInner.getRequestHeaders();
      expect(innerHeaders).toBeInstanceOf(Headers);
      expect(innerHeaders.get('authorization')).toBe(
        'Bearer google-auth-inner',
      );
    }
  });

  it('normalizes Record headers to Headers across private-field, frozen, arrow-function, and non-configurable auth clients', async () => {
    class PrivateFieldAuthClient implements GoogleAuthClient {
      #tokenValue: string;

      constructor(tokenValue: string) {
        this.#tokenValue = tokenValue;
      }

      async getRequestHeaders(): Promise<Record<string, string>> {
        return {Authorization: `Bearer ${this.#tokenValue}`};
      }

      getSecretLength(): number {
        return this.#tokenValue.length;
      }
    }

    const privateAuth = new PrivateFieldAuthClient('private-tok');
    const frozenPrivateAuth = Object.freeze(
      new PrivateFieldAuthClient('frozen-private'),
    );
    const arrowAuth: GoogleAuthClient = Object.freeze({
      getRequestHeaders: async () => ({
        Authorization: 'Bearer arrow-frozen',
      }),
    });
    const nonConfigurableAuth: GoogleAuthClient & {readonly tag?: string} = {
      getRequestHeaders: async () => ({Authorization: 'Bearer raw'}),
    };
    Object.defineProperty(nonConfigurableAuth, 'getRequestHeaders', {
      value: async () => ({Authorization: 'Bearer non-configurable'}),
      writable: false,
      configurable: false,
      enumerable: true,
    });
    Object.defineProperty(nonConfigurableAuth, 'tag', {
      value: 'immutableTag',
      writable: false,
      configurable: false,
      enumerable: true,
    });

    const nestedWrapperParent: GoogleAuthClient & {
      getClient: () => Promise<GoogleAuthClient>;
    } = Object.freeze({
      getRequestHeaders: async () => ({Authorization: 'Bearer parent'}),
      getClient: async () => ({
        getRequestHeaders: async () => ({Authorization: 'Bearer child-plain'}),
      }),
    });

    const proxyCases: Array<[GoogleAuthClient, string]> = [
      [privateAuth, 'Bearer private-tok'],
      [frozenPrivateAuth, 'Bearer frozen-private'],
      [arrowAuth, 'Bearer arrow-frozen'],
      [nonConfigurableAuth, 'Bearer non-configurable'],
    ];
    for (const [authObj, expectedAuth] of proxyCases) {
      const setup = createFakeSpannerModule();
      const client = createClientWithSdk(
        {projectId: 'proj', credentials: authObj},
        async () => setup.fakeModule,
      );
      await client.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'});

      const wrapped = setup.clientOptionsList[0]?.['authClient'];
      expect(isGoogleAuthClient(wrapped)).toBe(true);
      if (isGoogleAuthClient(wrapped)) {
        const headers = await wrapped.getRequestHeaders();
        expect(headers).toBeInstanceOf(Headers);
        if (headers instanceof Headers) {
          expect(headers.get('authorization')).toBe(expectedAuth);
        }
      }
    }

    const privateSetup = createFakeSpannerModule();
    const privateClient = createClientWithSdk(
      {projectId: 'proj', credentials: privateAuth},
      async () => privateSetup.fakeModule,
    );
    await privateClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const wrappedPrivate = privateSetup.clientOptionsList[0]?.['authClient'];
    expect(wrappedPrivate).toBeInstanceOf(PrivateFieldAuthClient);
    if (wrappedPrivate instanceof PrivateFieldAuthClient) {
      expect(wrappedPrivate.getSecretLength()).toBe('private-tok'.length);
    }

    const nonConfSetup = createFakeSpannerModule();
    const nonConfClient = createClientWithSdk(
      {projectId: 'proj', credentials: nonConfigurableAuth},
      async () => nonConfSetup.fakeModule,
    );
    await nonConfClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const wrappedNonConf = nonConfSetup.clientOptionsList[0]?.['authClient'];
    expect(
      typeof wrappedNonConf === 'object' &&
        wrappedNonConf !== null &&
        'tag' in wrappedNonConf
        ? wrappedNonConf.tag
        : undefined,
    ).toBe('immutableTag');

    const nestedSetup = createFakeSpannerModule();
    const nestedClient = createClientWithSdk(
      {projectId: 'proj', credentials: nestedWrapperParent},
      async () => nestedSetup.fakeModule,
    );
    await nestedClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const wrappedParent = nestedSetup.clientOptionsList[0]?.['authClient'];
    const hasGetClient =
      typeof wrappedParent === 'object' &&
      wrappedParent !== null &&
      'getClient' in wrappedParent &&
      typeof wrappedParent.getClient === 'function';
    expect(hasGetClient).toBe(true);
    if (hasGetClient) {
      const wrappedChild: unknown = await (
        wrappedParent.getClient as () => Promise<unknown>
      )();
      expect(isGoogleAuthClient(wrappedChild)).toBe(true);
      if (isGoogleAuthClient(wrappedChild)) {
        const childHeaders = await wrappedChild.getRequestHeaders();
        expect(childHeaders).toBeInstanceOf(Headers);
        if (childHeaders instanceof Headers) {
          expect(childHeaders.get('authorization')).toBe('Bearer child-plain');
        }
      }
    }
  });

  it('preserves proxy invariants for frozen prototype-method clients, extensible non-configurable own methods, and reassigned methods', async () => {
    class FrozenArrowFieldAuthClient implements GoogleAuthClient {
      #tokenValue: string;

      constructor(tokenValue: string) {
        this.#tokenValue = tokenValue;
      }

      getAccessToken = async (): Promise<{token?: string | null}> => ({
        token: this.#tokenValue,
      });

      async getRequestHeaders(): Promise<Record<string, string>> {
        return {Authorization: `Bearer ${this.#tokenValue}`};
      }
    }

    class FrozenOwnMethodAuthClient implements GoogleAuthClient {
      #tokenValue: string;
      getAccessToken: () => Promise<{token?: string | null}>;

      constructor(tokenValue: string) {
        this.#tokenValue = tokenValue;
        this.getAccessToken = async function (this: FrozenOwnMethodAuthClient) {
          return {token: this.#tokenValue};
        };
      }

      async getRequestHeaders(): Promise<Record<string, string>> {
        return {Authorization: `Bearer ${this.#tokenValue}`};
      }
    }

    class ExtensibleProtoAuthClient implements GoogleAuthClient {
      #tokenValue: string;

      constructor(tokenValue: string) {
        this.#tokenValue = tokenValue;
      }

      async getRequestHeaders(): Promise<Record<string, string>> {
        return {Authorization: `Bearer ${this.#tokenValue}`};
      }

      async getAccessToken(): Promise<{token?: string | null}> {
        return {token: this.#tokenValue};
      }
    }

    const frozenArrowAuth = Object.freeze(
      new FrozenArrowFieldAuthClient('frozen-arrow-tok'),
    );
    const frozenOwnMethodAuth = Object.freeze(
      new FrozenOwnMethodAuthClient('frozen-own-method-tok'),
    );
    const extensibleNonConfAuth = new ExtensibleProtoAuthClient(
      'extensible-proto-tok',
    );
    Object.defineProperty(extensibleNonConfAuth, 'getAccessToken', {
      value: async () => ({token: 'extensible-nonconf-tok'}),
      writable: false,
      configurable: false,
      enumerable: true,
    });

    const cases: Array<[GoogleAuthClient, string, string]> = [
      [frozenArrowAuth, 'Bearer frozen-arrow-tok', 'frozen-arrow-tok'],
      [
        frozenOwnMethodAuth,
        'Bearer frozen-own-method-tok',
        'frozen-own-method-tok',
      ],
      [
        extensibleNonConfAuth,
        'Bearer extensible-proto-tok',
        'extensible-nonconf-tok',
      ],
    ];

    for (const [authObj, expectedHeader, expectedToken] of cases) {
      const setup = createFakeSpannerModule();
      const client = createClientWithSdk(
        {projectId: 'proj', credentials: authObj},
        async () => setup.fakeModule,
      );
      await client.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'});

      const wrapped = setup.clientOptionsList[0]?.['authClient'];
      expect(isGoogleAuthClient(wrapped)).toBe(true);
      if (isGoogleAuthClient(wrapped)) {
        const headers = await wrapped.getRequestHeaders();
        expect(headers).toBeInstanceOf(Headers);
        if (headers instanceof Headers) {
          expect(headers.get('authorization')).toBe(expectedHeader);
        }
        await expect(wrapped.getAccessToken?.()).resolves.toEqual({
          token: expectedToken,
        });
      }
    }

    const mutableAuth = new ExtensibleProtoAuthClient('initial-tok');
    const mutableSetup = createFakeSpannerModule();
    const mutableClient = createClientWithSdk(
      {projectId: 'proj', credentials: mutableAuth},
      async () => mutableSetup.fakeModule,
    );
    await mutableClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const wrappedMutable = mutableSetup.clientOptionsList[0]?.['authClient'];
    expect(isGoogleAuthClient(wrappedMutable)).toBe(true);
    if (isGoogleAuthClient(wrappedMutable)) {
      await expect(wrappedMutable.getAccessToken?.()).resolves.toEqual({
        token: 'initial-tok',
      });
      const spy = vi
        .spyOn(mutableAuth, 'getAccessToken')
        .mockResolvedValue({token: 'spied-tok'});
      await expect(wrappedMutable.getAccessToken?.()).resolves.toEqual({
        token: 'spied-tok',
      });
      expect(spy).toHaveBeenCalledOnce();
      spy.mockRestore();
      await expect(wrappedMutable.getAccessToken?.()).resolves.toEqual({
        token: 'initial-tok',
      });
    }
  });

  it('wraps bearer-token credentials and rejects configured credentials lacking token and getRequestHeaders', async () => {
    const tokenSetup = createFakeSpannerModule();
    const tokenClient = createClientWithSdk(
      {projectId: 'proj', credentials: {token: 'bearer-123', valid: true}},
      async () => tokenSetup.fakeModule,
    );
    await tokenClient.getDatabaseDialect({
      instanceId: 'inst',
      databaseId: 'db',
    });
    const bearerAuth = tokenSetup.clientOptionsList[0]?.['authClient'];
    expect(isGoogleAuthClient(bearerAuth)).toBe(true);
    if (isGoogleAuthClient(bearerAuth)) {
      const bearerHeaders = await bearerAuth.getRequestHeaders();
      expect(bearerHeaders).toBeInstanceOf(Headers);
      if (bearerHeaders instanceof Headers) {
        expect(bearerHeaders.get('authorization')).toBe('Bearer bearer-123');
      }
      await expect(bearerAuth.getAccessToken?.()).resolves.toEqual({
        token: 'bearer-123',
      });
    }

    const invalidSetup = createFakeSpannerModule();
    const invalidClient = createClientWithSdk(
      {projectId: 'proj', credentials: {valid: true}},
      async () => invalidSetup.fakeModule,
    );
    await expect(
      invalidClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).rejects.toThrow(
      /Configured Spanner credentials must provide a non-empty access token or a getRequestHeaders\(\) method/,
    );
    expect(invalidSetup.clientOptionsList).toHaveLength(0);
  });

  it('throws descriptive errors when @google-cloud/spanner or its Spanner export is missing', async () => {
    const defaultClient = getSpannerClient({projectId: 'proj'});
    await expect(
      defaultClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).rejects.toThrow(
      /Spanner integration requires the optional '@google-cloud\/spanner' package/,
    );

    const missingExportClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => ({}),
    );
    await expect(
      missingExportClient.getDatabaseDialect({
        instanceId: 'inst',
        databaseId: 'db',
      }),
    ).rejects.toThrow(/Missing 'Spanner' export from '@google-cloud\/spanner'/);
  });

  it('resolves database dialect via property, getDatabaseDialect, and TypeError fallback to getMetadata', async () => {
    const propClient = createClientWithSdk(
      {projectId: 'proj'},
      async () =>
        createFakeSpannerModule({databaseDialect: 'POSTGRESQL'}).fakeModule,
    );
    await expect(
      propClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).resolves.toBe('POSTGRESQL');

    const numericClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => createFakeSpannerModule({databaseDialect: 2}).fakeModule,
    );
    await expect(
      numericClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).resolves.toBe('POSTGRESQL');

    const getMetadataSuccess = vi.fn(
      async (): Promise<[{databaseDialect?: unknown}]> => [
        {databaseDialect: 'GOOGLE_STANDARD_SQL'},
      ],
    );
    const fallbackClient = createClientWithSdk(
      {projectId: 'proj'},
      async () =>
        createFakeSpannerModule({
          databaseDialect: 'DATABASE_DIALECT_UNSPECIFIED',
          getDatabaseDialect: async () => {
            throw new TypeError('cb is not a function');
          },
          getMetadata: getMetadataSuccess,
        }).fakeModule,
    );
    await expect(
      fallbackClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).resolves.toBe('GOOGLE_STANDARD_SQL');
    expect(getMetadataSuccess).toHaveBeenCalledOnce();

    const rpcErrorClient = createClientWithSdk(
      {projectId: 'proj'},
      async () =>
        createFakeSpannerModule({
          databaseDialect: undefined,
          getDatabaseDialect: async () => {
            throw new TypeError('cb is not a function');
          },
          getMetadata: async () => {
            throw new Error('Database not found');
          },
        }).fakeModule,
    );
    await expect(
      rpcErrorClient.getDatabaseDialect({instanceId: 'inst', databaseId: 'db'}),
    ).rejects.toThrow('Database not found');

    const nonTypeErrorMetadataSpy = vi.fn(
      async (): Promise<[{databaseDialect?: unknown}]> => [
        {databaseDialect: 'GOOGLE_STANDARD_SQL'},
      ],
    );
    const nonTypeErrorClient = createClientWithSdk(
      {projectId: 'proj'},
      async () =>
        createFakeSpannerModule({
          databaseDialect: undefined,
          getDatabaseDialect: async () => {
            throw new Error('PERMISSION_DENIED');
          },
          getMetadata: nonTypeErrorMetadataSpy,
        }).fakeModule,
    );
    await expect(
      nonTypeErrorClient.getDatabaseDialect({
        instanceId: 'inst',
        databaseId: 'db',
      }),
    ).rejects.toThrow('PERMISSION_DENIED');
    expect(nonTypeErrorMetadataSpy).not.toHaveBeenCalled();
  });

  it('closes snapshots, databases, and clients in finally and logs close errors without masking results', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const setup = createFakeSpannerModule({
      closeDatabase: async () => {
        throw new Error('database close failed');
      },
      closeClient: async () => {
        throw new Error('client close failed');
      },
      getSnapshot: async () => [
        {
          runStream: () => {
            const stream = new PassThrough({objectMode: true});
            queueMicrotask(() => {
              stream.push([{name: 'col', value: 'ok'}]);
              stream.end();
            });
            return stream;
          },
          end: async () => {
            throw new Error('snapshot end failed');
          },
        },
      ],
    });
    const client = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup.fakeModule,
    );

    const rows = await client.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      (db) =>
        db.withSnapshot((snapshot) => snapshot.runQuery({sql: 'SELECT 1'})),
    );

    expect(rows).toEqual([['ok']]);
    expect(setup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(setup.closeClientSpy).toHaveBeenCalledOnce();
    expect(warnSpy).toHaveBeenCalledTimes(3);
  });

  it('unwraps Spanner Int, Float, Float32, Struct, and oversized INT64 values while capping stream rows', async () => {
    const actualSpanner = await vi.importActual<
      typeof import('@google-cloud/spanner')
    >('@google-cloud/spanner');
    const destroySpy = vi.fn();
    const setup = createFakeSpannerModule({
      runStream: () => {
        const stream = new PassThrough({objectMode: true});
        const originalDestroy = stream.destroy.bind(stream);
        stream.destroy = ((err?: Error) => {
          destroySpy();
          return originalDestroy(err);
        }) as typeof stream.destroy;
        queueMicrotask(() => {
          stream.push([
            {name: 'safeInt', value: new actualSpanner.Int('42')},
            {
              name: 'oversizedInt',
              value: new actualSpanner.Int('9007199254740993'),
            },
            {name: 'floatVal', value: new actualSpanner.Float(3.5)},
            {name: 'float32Val', value: new actualSpanner.Float32(1.25)},
            {
              name: 'structVal',
              value: actualSpanner.Struct.fromArray([
                {name: 'nestedInt', value: new actualSpanner.Int('7')},
                {
                  name: 'nestedBig',
                  value: new actualSpanner.Int('-9007199254740992'),
                },
              ]),
            },
          ]);
          stream.push([{name: 'second', value: 'row2'}]);
          stream.push([{name: 'third', value: 'row3'}]);
          stream.end();
        });
        return stream;
      },
    });
    const client = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup.fakeModule,
    );

    const rows = await client.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT * FROM test',
      maxRows: 2,
    });

    expect(rows).toEqual([
      [
        42,
        '9007199254740993',
        3.5,
        1.25,
        {nestedInt: 7, nestedBig: '-9007199254740992'},
      ],
      ['row2'],
    ]);
    expect(destroySpy).toHaveBeenCalledOnce();
    expect(setup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(setup.closeClientSpy).toHaveBeenCalledOnce();
  });

  it('normalizes JSON-object and PostgreSQL lowercase rows and falls back to run() when runStream is absent', async () => {
    const jsonStreamSetup = createFakeSpannerModule({
      runStream: () => {
        const stream = new PassThrough({objectMode: true});
        queueMicrotask(() => {
          stream.push({table_name: 'users'});
          stream.push({table_name: 'orders'});
          stream.end();
        });
        return stream;
      },
    });
    const jsonClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => jsonStreamSetup.fakeModule,
    );

    const jsonRows = await jsonClient.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT table_name FROM information_schema.tables',
    });
    expect(jsonRows).toEqual([['users'], ['orders']]);

    const closeRunOnlyDatabase = vi.fn(async () => {});
    const closeRunOnlyClient = vi.fn(async () => {});
    const runMock = vi.fn(async () => [
      [
        [{name: 'id', value: 1}],
        [{name: 'id', value: 2}],
        [{name: 'id', value: 3}],
      ],
    ]);
    const runOnlyClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => ({
        Spanner: class {
          instance() {
            return {
              database: () => ({
                databaseDialect: 'GOOGLE_STANDARD_SQL',
                run: runMock,
                close: closeRunOnlyDatabase,
              }),
            };
          }
          close = closeRunOnlyClient;
        },
      }),
    );

    const runRows = await runOnlyClient.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT id FROM items',
      maxRows: 2,
    });
    expect(runMock).toHaveBeenCalledOnce();
    expect(runRows).toEqual([[1], [2]]);
    expect(closeRunOnlyDatabase).toHaveBeenCalledOnce();
    expect(closeRunOnlyClient).toHaveBeenCalledOnce();
  });

  it('aborts pre-aborted and in-flight streams and snapshots cleanly via AbortSignal', async () => {
    const preAbortedController = new AbortController();
    const preAbortReason = new DOMException('Cancelled early', 'AbortError');
    preAbortedController.abort(preAbortReason);

    const sdkLoaderSpy = vi.fn(
      async () => createFakeSpannerModule().fakeModule,
    );
    const preAbortedClient = createClientWithSdk(
      {projectId: 'proj'},
      sdkLoaderSpy,
    );
    await expect(
      preAbortedClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
        abortSignal: preAbortedController.signal,
      }),
    ).rejects.toBe(preAbortReason);
    expect(sdkLoaderSpy).not.toHaveBeenCalled();

    class MockControllableStream extends EventEmitter {
      destroy = vi.fn();
    }

    const inFlightController = new AbortController();
    const inFlightReason = new DOMException(
      'Cancelled in stream',
      'AbortError',
    );
    const emitterStream = new MockControllableStream();

    const inFlightSetup = createFakeSpannerModule({
      runStream: () => {
        queueMicrotask(() => {
          inFlightController.abort(inFlightReason);
        });
        return emitterStream;
      },
    });
    const inFlightClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => inFlightSetup.fakeModule,
    );

    await expect(
      inFlightClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
        abortSignal: inFlightController.signal,
      }),
    ).rejects.toBe(inFlightReason);
    expect(emitterStream.destroy).toHaveBeenCalledOnce();
    expect(inFlightSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(inFlightSetup.closeClientSpy).toHaveBeenCalledOnce();

    const snapshotController = new AbortController();
    const snapshotAbortReason = new DOMException(
      'Cancelled before snapshot',
      'AbortError',
    );
    snapshotController.abort(snapshotAbortReason);
    const getSnapshotSpy = vi.fn(async (): Promise<[unknown]> => [{}]);
    const snapshotSetup = createFakeSpannerModule({
      getSnapshot: getSnapshotSpy,
    });
    const snapshotClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => snapshotSetup.fakeModule,
    );

    await expect(
      snapshotClient.withDatabase(
        {instanceId: 'inst', databaseId: 'db'},
        (db) =>
          db.withSnapshot(async () => 'never', {
            abortSignal: snapshotController.signal,
          }),
      ),
    ).rejects.toBe(snapshotAbortReason);
    expect(getSnapshotSpy).not.toHaveBeenCalled();

    const dbQueryRunStreamSpy = vi.fn(() => new MockControllableStream());
    const dbQuerySetup = createFakeSpannerModule({
      runStream: dbQueryRunStreamSpy,
    });
    const dbQueryClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => dbQuerySetup.fakeModule,
    );
    await dbQueryClient.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      async (db) => {
        let queryPromise: Promise<unknown[][]> | undefined;
        expect(() => {
          queryPromise = db.runQuery({
            sql: 'SELECT 1',
            abortSignal: preAbortedController.signal,
          });
        }).not.toThrow();
        expect(queryPromise).toBeInstanceOf(Promise);
        await expect(queryPromise).rejects.toBe(preAbortReason);
      },
    );
    expect(dbQueryRunStreamSpy).not.toHaveBeenCalled();
  });

  it('routes runQuery through snapshot.runStream and ends the snapshot on truncation and abort, falling back when getSnapshot is absent', async () => {
    const dbRunStreamSpy = vi.fn();
    const snapshotDestroySpy = vi.fn();
    const snapshotEndSpy = vi.fn(async () => {});
    const snapshotRunStreamSpy = vi.fn(() => {
      const stream = new PassThrough({objectMode: true});
      const originalDestroy = stream.destroy.bind(stream);
      stream.destroy = ((err?: Error) => {
        snapshotDestroySpy();
        return originalDestroy(err);
      }) as typeof stream.destroy;
      queueMicrotask(() => {
        stream.push([{name: 'id', value: 1}]);
        stream.push([{name: 'id', value: 2}]);
        stream.end();
      });
      return stream;
    });

    const snapshotBackedClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => ({
        Spanner: class {
          instance() {
            return {
              database: () => ({
                databaseDialect: 'GOOGLE_STANDARD_SQL',
                runStream: dbRunStreamSpy,
                getSnapshot: async () => [
                  {
                    runStream: snapshotRunStreamSpy,
                    end: snapshotEndSpy,
                  },
                ],
                close: async () => {},
              }),
            };
          }
          close = async () => {};
        },
      }),
    );

    const rows = await snapshotBackedClient.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT id FROM items',
      maxRows: 1,
    });
    expect(rows).toEqual([[1]]);
    expect(dbRunStreamSpy).not.toHaveBeenCalled();
    expect(snapshotRunStreamSpy).toHaveBeenCalledOnce();
    expect(snapshotDestroySpy).toHaveBeenCalledOnce();
    expect(snapshotEndSpy).toHaveBeenCalledOnce();

    class MockAbortableStream extends EventEmitter {
      destroy = vi.fn();
    }
    const abortController = new AbortController();
    const abortReason = new DOMException(
      'Cancelled snapshot stream',
      'AbortError',
    );
    const abortableStream = new MockAbortableStream();
    const abortSnapshotEndSpy = vi.fn(async () => {});
    const abortDbRunStreamSpy = vi.fn();
    const abortSnapshotClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => ({
        Spanner: class {
          instance() {
            return {
              database: () => ({
                databaseDialect: 'GOOGLE_STANDARD_SQL',
                runStream: abortDbRunStreamSpy,
                getSnapshot: async () => [
                  {
                    runStream: () => {
                      queueMicrotask(() => {
                        abortController.abort(abortReason);
                      });
                      return abortableStream;
                    },
                    end: abortSnapshotEndSpy,
                  },
                ],
                close: async () => {},
              }),
            };
          }
          close = async () => {};
        },
      }),
    );

    await expect(
      abortSnapshotClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT id FROM items',
        abortSignal: abortController.signal,
      }),
    ).rejects.toBe(abortReason);
    expect(abortDbRunStreamSpy).not.toHaveBeenCalled();
    expect(abortableStream.destroy).toHaveBeenCalledOnce();
    expect(abortSnapshotEndSpy).toHaveBeenCalledOnce();

    const fallbackSetup = createFakeSpannerModule({
      omitGetSnapshot: true,
      runStream: () => {
        const stream = new PassThrough({objectMode: true});
        queueMicrotask(() => {
          stream.push([{name: 'col', value: 'fallback'}]);
          stream.end();
        });
        return stream;
      },
    });
    const fallbackClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => fallbackSetup.fakeModule,
    );
    await expect(
      fallbackClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
      }),
    ).resolves.toEqual([['fallback']]);
  });

  it('closes late-resolving snapshots when AbortSignal fires before getSnapshot settles', async () => {
    const delayedEndSpy = vi.fn(async () => {});
    let resolveDelayedSnapshot: ((value: [unknown]) => void) | undefined;
    const delayedController = new AbortController();
    const delayedReason = new DOMException(
      'Aborted during getSnapshot',
      'AbortError',
    );
    const delayedSetup = createFakeSpannerModule({
      getSnapshot: () =>
        new Promise<[unknown]>((resolve) => {
          resolveDelayedSnapshot = resolve;
        }),
    });
    const delayedClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => delayedSetup.fakeModule,
    );

    const delayedQuery = delayedClient.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      (db) =>
        db.withSnapshot(async () => 'never', {
          abortSignal: delayedController.signal,
        }),
    );
    await Promise.resolve();
    await Promise.resolve();
    delayedController.abort(delayedReason);
    await expect(delayedQuery).rejects.toBe(delayedReason);
    expect(delayedEndSpy).not.toHaveBeenCalled();

    resolveDelayedSnapshot?.([{end: delayedEndSpy}]);
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(delayedEndSpy).toHaveBeenCalledOnce();

    const sameTickCloseSpy = vi.fn(async () => {});
    let resolveSameTickSnapshot: ((value: [unknown]) => void) | undefined;
    const sameTickController = new AbortController();
    const sameTickReason = new DOMException('Aborted same tick', 'AbortError');
    const sameTickSetup = createFakeSpannerModule({
      getSnapshot: () =>
        new Promise<[unknown]>((resolve) => {
          resolveSameTickSnapshot = resolve;
        }),
    });
    const sameTickClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => sameTickSetup.fakeModule,
    );

    const sameTickQuery = sameTickClient.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      (db) =>
        db.withSnapshot(async () => 'never', {
          abortSignal: sameTickController.signal,
        }),
    );
    await Promise.resolve();
    await Promise.resolve();
    sameTickController.abort(sameTickReason);
    resolveSameTickSnapshot?.([{close: sameTickCloseSpy}]);
    await expect(sameTickQuery).rejects.toBe(sameTickReason);
    expect(sameTickCloseSpy).toHaveBeenCalledOnce();

    let rejectLateSnapshot: ((reason?: unknown) => void) | undefined;
    const lateRejectController = new AbortController();
    const lateRejectReason = new DOMException(
      'Aborted before failure',
      'AbortError',
    );
    const lateRejectSetup = createFakeSpannerModule({
      getSnapshot: () =>
        new Promise<[unknown]>((_, reject) => {
          rejectLateSnapshot = reject;
        }),
    });
    const lateRejectClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => lateRejectSetup.fakeModule,
    );

    const lateRejectQuery = lateRejectClient.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      (db) =>
        db.withSnapshot(async () => 'never', {
          abortSignal: lateRejectController.signal,
        }),
    );
    await Promise.resolve();
    await Promise.resolve();
    lateRejectController.abort(lateRejectReason);
    await expect(lateRejectQuery).rejects.toBe(lateRejectReason);
    rejectLateSnapshot?.(new Error('late snapshot error'));
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
  });

  it('unwraps shared non-cyclic values and nameless Struct fields while guarding against cycles', async () => {
    const actualSpanner = await vi.importActual<
      typeof import('@google-cloud/spanner')
    >('@google-cloud/spanner');
    const sharedStruct = actualSpanner.Struct.fromArray([
      {name: '', value: new actualSpanner.Int('11')},
      {name: 'label', value: 'alpha'},
      {name: '', value: new actualSpanner.Float(2.5)},
    ]);
    const sharedArray = [
      new actualSpanner.Int('3'),
      new actualSpanner.Int('4'),
    ];
    const sharedPlain = {count: new actualSpanner.Int('9')};
    const cyclicArray: unknown[] = [new actualSpanner.Int('5')];
    cyclicArray.push(cyclicArray);

    const setup = createFakeSpannerModule({
      runStream: () => {
        const stream = new PassThrough({objectMode: true});
        queueMicrotask(() => {
          stream.push([
            {name: 'pairOfStructs', value: [sharedStruct, sharedStruct]},
            {
              name: 'sharedContainers',
              value: {
                firstArr: sharedArray,
                secondArr: sharedArray,
                firstObj: sharedPlain,
                secondObj: sharedPlain,
              },
            },
            {name: 'cyclicCol', value: cyclicArray},
          ]);
          stream.end();
        });
        return stream;
      },
    });
    const client = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup.fakeModule,
    );

    const rows = await client.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT STRUCT(11, "alpha", 2.5)',
    });

    expect(rows).toHaveLength(1);
    const firstRow = rows[0];
    expect(firstRow?.[0]).toEqual([
      {_0: 11, label: 'alpha', _2: 2.5},
      {_0: 11, label: 'alpha', _2: 2.5},
    ]);
    expect(firstRow?.[1]).toEqual({
      firstArr: [3, 4],
      secondArr: [3, 4],
      firstObj: {count: 9},
      secondObj: {count: 9},
    });
    const cyclicCell = firstRow?.[2];
    expect(Array.isArray(cyclicCell)).toBe(true);
    if (Array.isArray(cyclicCell)) {
      expect(cyclicCell[0]).toBe(5);
      expect(cyclicCell[1]).toBe(cyclicArray);
    }
  });

  it('registers error, end, and close before data and handles synchronous stream errors, ends, and row-normalization throws', async () => {
    class SyncEmitStream extends EventEmitter {
      registeredEvents: string[] = [];
      destroy = vi.fn();

      constructor(
        private readonly onDataAttach: (stream: SyncEmitStream) => void,
      ) {
        super();
      }

      override on(
        event: string | symbol,
        listener: (...args: unknown[]) => void,
      ): this {
        if (typeof event === 'string') {
          this.registeredEvents.push(event);
        }
        super.on(event, listener);
        if (event === 'data') {
          this.onDataAttach(this);
        }
        return this;
      }
    }

    const syncError = new Error('sync flowing-mode error');
    let syncErrorStream: SyncEmitStream | undefined;
    const syncErrorSetup = createFakeSpannerModule({
      runStream: () => {
        syncErrorStream = new SyncEmitStream((stream) => {
          stream.emit('error', syncError);
        });
        return syncErrorStream;
      },
    });
    const syncErrorClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => syncErrorSetup.fakeModule,
    );

    await expect(
      syncErrorClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
      }),
    ).rejects.toBe(syncError);
    expect(syncErrorStream?.registeredEvents).toEqual([
      'error',
      'end',
      'close',
      'data',
      'error',
    ]);

    const syncEndSetup = createFakeSpannerModule({
      runStream: () =>
        new SyncEmitStream((stream) => {
          stream.emit('data', [{name: 'col', value: 'syncRow'}]);
          stream.emit('end');
        }),
    });
    const syncEndClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => syncEndSetup.fakeModule,
    );
    await expect(
      syncEndClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
      }),
    ).resolves.toEqual([['syncRow']]);

    let syncCapStream: SyncEmitStream | undefined;
    const syncCapSetup = createFakeSpannerModule({
      runStream: () => {
        syncCapStream = new SyncEmitStream((stream) => {
          stream.emit('data', [{name: 'col', value: 'first'}]);
          stream.emit('data', [{name: 'col', value: 'second'}]);
        });
        return syncCapStream;
      },
    });
    const syncCapClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => syncCapSetup.fakeModule,
    );
    await expect(
      syncCapClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
        maxRows: 1,
      }),
    ).resolves.toEqual([['first']]);
    expect(syncCapStream?.destroy).toHaveBeenCalledOnce();

    const rowThrowError = new Error('broken row getter');
    const throwingRow: Record<string, unknown> = {};
    Object.defineProperty(throwingRow, 'badField', {
      enumerable: true,
      get() {
        throw rowThrowError;
      },
    });
    const destroyOnThrowSpy = vi.fn();
    let throwStream: EventEmitter | undefined;
    const throwRowSetup = createFakeSpannerModule({
      runStream: () => {
        const stream = new PassThrough({objectMode: true});
        throwStream = stream;
        const originalDestroy = stream.destroy.bind(stream);
        stream.destroy = ((err?: Error) => {
          destroyOnThrowSpy();
          return originalDestroy(err);
        }) as typeof stream.destroy;
        queueMicrotask(() => {
          stream.push(throwingRow);
          stream.push({ok: 'ignored'});
          stream.end();
        });
        return stream;
      },
    });
    const throwRowClient = createClientWithSdk(
      {projectId: 'proj'},
      async () => throwRowSetup.fakeModule,
    );
    await expect(
      throwRowClient.runReadOnlyQuery({
        instanceId: 'inst',
        databaseId: 'db',
        sql: 'SELECT 1',
      }),
    ).rejects.toBe(rowThrowError);
    expect(destroyOnThrowSpy).toHaveBeenCalledOnce();
    expect(throwRowSetup.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(throwRowSetup.closeClientSpy).toHaveBeenCalledOnce();

    const errListeners1 = syncErrorStream?.listeners('error') ?? [];
    const errListeners2 = throwStream?.listeners('error') ?? [];
    expect(errListeners1).toHaveLength(1);
    expect(errListeners2).toHaveLength(1);
    expect(errListeners1[0]).toBe(errListeners2[0]);
    expect(errListeners1[0]?.name).toBe('keepErrorHandled');
  });

  it('aborts in-flight getDatabaseDialect and getMetadata RPCs immediately via AbortSignal', async () => {
    let rejectPendingDialect: ((err: unknown) => void) | undefined;
    const controller1 = new AbortController();
    const reason1 = new DOMException(
      'Cancelled in-flight getDatabaseDialect',
      'AbortError',
    );
    let resolveStarted1: (() => void) | undefined;
    const started1 = new Promise<void>((resolve) => {
      resolveStarted1 = resolve;
    });
    const metadataSpy1 = vi.fn();
    const setup1 = createFakeSpannerModule({
      databaseDialect: undefined,
      getDatabaseDialect: () => {
        resolveStarted1?.();
        return new Promise<unknown>((_, reject) => {
          rejectPendingDialect = reject;
        });
      },
      getMetadata: metadataSpy1,
    });
    const client1 = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup1.fakeModule,
    );
    const promise1 = client1.getDatabaseDialect(
      {instanceId: 'inst', databaseId: 'db'},
      {abortSignal: controller1.signal},
    );
    await started1;
    controller1.abort(reason1);
    await expect(promise1).rejects.toBe(reason1);
    rejectPendingDialect?.(new Error('late dialect error'));
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(metadataSpy1).not.toHaveBeenCalled();
    expect(setup1.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(setup1.closeClientSpy).toHaveBeenCalledOnce();

    const controller2 = new AbortController();
    const reason2 = new DOMException(
      'Cancelled in-flight getMetadata fallback',
      'AbortError',
    );
    let resolveStarted2: (() => void) | undefined;
    const started2 = new Promise<void>((resolve) => {
      resolveStarted2 = resolve;
    });
    let rejectPendingMetadata2: ((err: unknown) => void) | undefined;
    const setup2 = createFakeSpannerModule({
      databaseDialect: undefined,
      getDatabaseDialect: async () => {
        throw new TypeError('cb is not a function');
      },
      getMetadata: () => {
        resolveStarted2?.();
        return new Promise<[{databaseDialect?: unknown}?]>((_, reject) => {
          rejectPendingMetadata2 = reject;
        });
      },
    });
    const client2 = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup2.fakeModule,
    );
    const promise2 = client2.getDatabaseDialect(
      {instanceId: 'inst', databaseId: 'db'},
      {abortSignal: controller2.signal},
    );
    await started2;
    controller2.abort(reason2);
    await expect(promise2).rejects.toBe(reason2);
    rejectPendingMetadata2?.(new Error('late metadata error'));
    await new Promise<void>((resolve) => {
      queueMicrotask(resolve);
    });
    expect(setup2.closeDatabaseSpy).toHaveBeenCalledOnce();
    expect(setup2.closeClientSpy).toHaveBeenCalledOnce();

    const controller3 = new AbortController();
    const reason3 = new DOMException(
      'Cancelled direct getMetadata',
      'AbortError',
    );
    let resolveStarted3: (() => void) | undefined;
    const started3 = new Promise<void>((resolve) => {
      resolveStarted3 = resolve;
    });
    const setup3 = createFakeSpannerModule({
      databaseDialect: undefined,
      getMetadata: () => {
        resolveStarted3?.();
        return new Promise<[{databaseDialect?: unknown}?]>(() => {});
      },
    });
    const client3 = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup3.fakeModule,
    );
    const promise3 = client3.withDatabase(
      {instanceId: 'inst', databaseId: 'db'},
      (db) => db.getDialect({abortSignal: controller3.signal}),
    );
    await started3;
    controller3.abort(reason3);
    await expect(promise3).rejects.toBe(reason3);

    const typeErrorController = new AbortController();
    const typeErrorAbortReason = new TypeError('abort with TypeError reason');
    let resolveStarted4: (() => void) | undefined;
    const started4 = new Promise<void>((resolve) => {
      resolveStarted4 = resolve;
    });
    const metadataSpy4 = vi.fn();
    const setup4 = createFakeSpannerModule({
      databaseDialect: undefined,
      getDatabaseDialect: () => {
        resolveStarted4?.();
        return new Promise<unknown>(() => {});
      },
      getMetadata: metadataSpy4,
    });
    const client4 = createClientWithSdk(
      {projectId: 'proj'},
      async () => setup4.fakeModule,
    );
    const promise4 = client4.getDatabaseDialect(
      {instanceId: 'inst', databaseId: 'db'},
      {abortSignal: typeErrorController.signal},
    );
    await started4;
    typeErrorController.abort(typeErrorAbortReason);
    await expect(promise4).rejects.toBe(typeErrorAbortReason);
    expect(metadataSpy4).not.toHaveBeenCalled();

    const preAbortedController = new AbortController();
    const preAbortReason = new DOMException(
      'Pre-aborted dialect',
      'AbortError',
    );
    preAbortedController.abort(preAbortReason);
    const preAbortSdkSpy = vi.fn(
      async () => createFakeSpannerModule().fakeModule,
    );
    const preAbortClient = createClientWithSdk(
      {projectId: 'proj'},
      preAbortSdkSpy,
    );
    await expect(
      preAbortClient.getDatabaseDialect(
        {instanceId: 'inst', databaseId: 'db'},
        {abortSignal: preAbortedController.signal},
      ),
    ).rejects.toBe(preAbortReason);
    expect(preAbortSdkSpy).not.toHaveBeenCalled();
  });

  it('wraps finite float64 and float32 scalar and array params via Spanner.float/float32 without mutating caller inputs', async () => {
    const actualSpanner = await vi.importActual<
      typeof import('@google-cloud/spanner')
    >('@google-cloud/spanner');
    const capturedRequests: Array<{
      sql: string;
      params?: Record<string, unknown>;
      types?: Record<string, SpannerQueryParameterType>;
    }> = [];

    const setup = createFakeSpannerModule({
      runStream: (request: unknown) => {
        if (
          typeof request === 'object' &&
          request !== null &&
          'sql' in request &&
          typeof request.sql === 'string'
        ) {
          capturedRequests.push(
            request as {
              sql: string;
              params?: Record<string, unknown>;
              types?: Record<string, SpannerQueryParameterType>;
            },
          );
        }
        const stream = new PassThrough({objectMode: true});
        queueMicrotask(() => {
          stream.end();
        });
        return stream;
      },
    });
    const SpannerWithFloats = Object.assign(setup.fakeModule.Spanner, {
      float: actualSpanner.Spanner.float,
      float32: actualSpanner.Spanner.float32,
    });
    const client = createClientWithSdk({projectId: 'proj'}, async () => ({
      Spanner: SpannerWithFloats,
    }));

    const originalVec64 = [0, 1, 0.5];
    const originalVec32 = [0, 0.25, -1];
    const originalParams = {
      vec64: originalVec64,
      vec32: originalVec32,
      scalar64: 0,
      scalar32: 1,
      nanVal: Number.NaN,
      label: 'keep',
    };
    await client.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT @vec64, @vec32, @scalar64, @scalar32, @nanVal, @label',
      params: originalParams,
      types: {
        vec64: {type: 'array', child: {type: 'float64'}},
        vec32: {type: 'array', child: {type: 'float32'}},
        scalar64: 'float64',
        scalar32: {type: 'float32'},
        nanVal: 'float64',
        label: 'string',
      },
    });

    expect(originalParams.vec64).toBe(originalVec64);
    expect(originalVec64).toEqual([0, 1, 0.5]);
    expect(originalVec32).toEqual([0, 0.25, -1]);
    expect(originalParams.scalar64).toBe(0);
    expect(originalParams.scalar32).toBe(1);

    expect(capturedRequests).toHaveLength(1);
    const encoded = actualSpanner.Snapshot.encodeParams(capturedRequests[0]);
    expect(encoded.params.fields?.['vec64']?.listValue?.values).toEqual([
      {numberValue: 0},
      {numberValue: 1},
      {numberValue: 0.5},
    ]);
    expect(encoded.params.fields?.['vec32']?.listValue?.values).toEqual([
      {numberValue: 0},
      {numberValue: 0.25},
      {numberValue: -1},
    ]);
    expect(encoded.params.fields?.['scalar64']).toEqual({numberValue: 0});
    expect(encoded.params.fields?.['scalar32']).toEqual({numberValue: 1});
    expect(encoded.params.fields?.['nanVal']).toEqual({stringValue: 'NaN'});
    expect(encoded.params.fields?.['label']).toEqual({stringValue: 'keep'});
    expect(encoded.paramTypes?.['vec64']).toEqual({
      code: 'ARRAY',
      arrayElementType: {code: 'FLOAT64'},
    });
    expect(encoded.paramTypes?.['vec32']).toEqual({
      code: 'ARRAY',
      arrayElementType: {code: 'FLOAT32'},
    });
    expect(encoded.paramTypes?.['scalar64']).toEqual({code: 'FLOAT64'});
    expect(encoded.paramTypes?.['scalar32']).toEqual({code: 'FLOAT32'});

    const preEncodedParams = {
      fields: {
        embedding: {
          listValue: {
            values: [{numberValue: 0}, {numberValue: 1}],
          },
        },
      },
    };
    await client.runReadOnlyQuery({
      instanceId: 'inst',
      databaseId: 'db',
      sql: 'SELECT @embedding',
      params: preEncodedParams,
    });
    expect(capturedRequests).toHaveLength(2);
    const encodedPre = actualSpanner.Snapshot.encodeParams(capturedRequests[1]);
    expect(encodedPre.paramTypes).toEqual({});
    expect(encodedPre.params.fields?.['embedding']?.listValue?.values).toEqual([
      {numberValue: 0},
      {numberValue: 1},
    ]);
  });

  it.each([
    '../proj',
    'projects/p',
    'proj/sub',
    'proj..bad',
    'proj?q=1',
    '   ',
    '-leading',
    'a'.repeat(129),
  ])(
    'rejects invalid options.projectId %j in getSpannerClient and new SpannerClient',
    (invalidProjectId) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-env-project');

      expect(() => getSpannerClient({projectId: invalidProjectId})).toThrow(
        InputValidationError,
      );
      expect(() => new SpannerClient({projectId: invalidProjectId})).toThrow(
        InputValidationError,
      );
    },
  );

  it.each([null, 123, false, {}])(
    'rejects non-string options.projectId %j without falling back to GOOGLE_CLOUD_PROJECT',
    (nonStringProjectId) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-env-project');
      const rawOptions: GetSpannerClientOptions = JSON.parse(
        JSON.stringify({projectId: nonStringProjectId}),
      );

      expect(() => getSpannerClient(rawOptions)).toThrow(InputValidationError);
      expect(() => new SpannerClient(rawOptions)).toThrow(InputValidationError);
    },
  );

  it.each(['../proj', 'projects/p', 'env/bad', '   '])(
    'rejects invalid GOOGLE_CLOUD_PROJECT %j when options.projectId is undefined or empty while allowing valid explicit projectId',
    (invalidEnvProject) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', invalidEnvProject);

      expect(() => getSpannerClient()).toThrow(InputValidationError);
      expect(() => getSpannerClient({projectId: ''})).toThrow(
        InputValidationError,
      );
      expect(
        getSpannerClient({projectId: 'valid-explicit-project'}).projectId,
      ).toBe('valid-explicit-project');
    },
  );

  it('preserves undefined projectId for ADC fallback when options.projectId is empty and GOOGLE_CLOUD_PROJECT is unset or empty', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    expect(getSpannerClient({projectId: ''}).projectId).toBeUndefined();

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(getSpannerClient({projectId: ''}).projectId).toBeUndefined();
  });

  it.each([
    '',
    '   ',
    'id.dot',
    'id..escape',
    'id/sub',
    'id\\sub',
    'id:action',
    'id?q=1',
    'id#frag',
    '-bad',
    '_bad',
    'a'.repeat(129),
  ])(
    'rejects invalid instanceId and databaseId %j across withDatabase, getDatabaseDialect, and runReadOnlyQuery before loading SDK',
    async (invalidId) => {
      const sdkLoaderSpy = vi.fn(
        async () => createFakeSpannerModule().fakeModule,
      );
      const client = createClientWithSdk(
        {projectId: 'valid-proj'},
        sdkLoaderSpy,
      );

      await expect(
        client.withDatabase(
          {instanceId: invalidId, databaseId: 'valid-db'},
          async () => 'never',
        ),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.withDatabase(
          {instanceId: 'valid-inst', databaseId: invalidId},
          async () => 'never',
        ),
      ).rejects.toThrow(InputValidationError);

      await expect(
        client.getDatabaseDialect({
          instanceId: invalidId,
          databaseId: 'valid-db',
        }),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.getDatabaseDialect({
          instanceId: 'valid-inst',
          databaseId: invalidId,
        }),
      ).rejects.toThrow(InputValidationError);

      await expect(
        client.runReadOnlyQuery({
          instanceId: invalidId,
          databaseId: 'valid-db',
          sql: 'SELECT 1',
        }),
      ).rejects.toThrow(InputValidationError);
      await expect(
        client.runReadOnlyQuery({
          instanceId: 'valid-inst',
          databaseId: invalidId,
          sql: 'SELECT 1',
        }),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoaderSpy).not.toHaveBeenCalled();
    },
  );

  it('rejects null or non-object targets and non-string instanceId or databaseId before loading SDK', async () => {
    const sdkLoaderSpy = vi.fn(
      async () => createFakeSpannerModule().fakeModule,
    );
    const client = createClientWithSdk({projectId: 'valid-proj'}, sdkLoaderSpy);
    const nullTarget: SpannerDatabaseTarget = JSON.parse('null');
    const stringTarget: SpannerDatabaseTarget = JSON.parse('"not-an-object"');
    const nullInstanceTarget: SpannerDatabaseTarget = JSON.parse(
      '{"instanceId": null, "databaseId": "valid-db"}',
    );
    const numericDatabaseTarget: SpannerDatabaseTarget = JSON.parse(
      '{"instanceId": "valid-inst", "databaseId": 123}',
    );

    await expect(
      client.withDatabase(nullTarget, async () => 'never'),
    ).rejects.toThrow(InputValidationError);
    await expect(
      client.withDatabase(stringTarget, async () => 'never'),
    ).rejects.toThrow(InputValidationError);
    await expect(client.getDatabaseDialect(nullTarget)).rejects.toThrow(
      InputValidationError,
    );

    await expect(
      client.withDatabase(nullInstanceTarget, async () => 'never'),
    ).rejects.toThrow(InputValidationError);
    await expect(
      client.withDatabase(numericDatabaseTarget, async () => 'never'),
    ).rejects.toThrow(InputValidationError);
    await expect(client.getDatabaseDialect(nullInstanceTarget)).rejects.toThrow(
      InputValidationError,
    );
    await expect(
      client.getDatabaseDialect(numericDatabaseTarget),
    ).rejects.toThrow(InputValidationError);
    await expect(
      client.runReadOnlyQuery({
        instanceId: nullInstanceTarget.instanceId,
        databaseId: 'valid-db',
        sql: 'SELECT 1',
      }),
    ).rejects.toThrow(InputValidationError);
    await expect(
      client.runReadOnlyQuery({
        instanceId: 'valid-inst',
        databaseId: numericDatabaseTarget.databaseId,
        sql: 'SELECT 1',
      }),
    ).rejects.toThrow(InputValidationError);

    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });

  it('throws pre-aborted AbortSignal reasons before target validation in getDatabaseDialect and runReadOnlyQuery', async () => {
    const controller = new AbortController();
    const abortReason = new DOMException(
      'Cancelled before target validation',
      'AbortError',
    );
    controller.abort(abortReason);
    const sdkLoaderSpy = vi.fn(
      async () => createFakeSpannerModule().fakeModule,
    );
    const client = createClientWithSdk({projectId: 'valid-proj'}, sdkLoaderSpy);

    await expect(
      client.getDatabaseDialect(
        {instanceId: 'bad/inst', databaseId: 'bad.db'},
        {abortSignal: controller.signal},
      ),
    ).rejects.toBe(abortReason);
    await expect(
      client.runReadOnlyQuery({
        instanceId: 'bad/inst',
        databaseId: 'bad.db',
        sql: 'SELECT 1',
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(abortReason);

    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });
});
