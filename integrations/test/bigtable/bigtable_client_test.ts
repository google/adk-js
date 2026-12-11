/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type GoogleAuthClient,
  type GoogleOAuthCredentials,
  InputValidationError,
} from '@google/adk';
import {version} from '@google/adk-integrations';
import {GoogleAuth, JWT, OAuth2Client} from 'google-auth-library';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {PassThrough} from 'node:stream';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {
  type GetBigtableClientOptions,
  type InternalGetBigtableClientOptions,
  BIGTABLE_USER_AGENT,
  BigtableAdminClient,
  BigtableDataClient,
  getBigtableAdminClient,
  getBigtableDataClient,
  isBigtableAdminClient,
  isBigtableDataClient,
} from '../../src/bigtable/client.js';

const missingBigtableCause = vi.hoisted(
  () => new Error("Cannot find package '@google-cloud/bigtable'"),
);

vi.mock('@google-cloud/bigtable', () => {
  throw missingBigtableCause;
});

function createAdminWithSdk(
  options: GetBigtableClientOptions,
  sdkLoader: () => Promise<unknown>,
): BigtableAdminClient {
  const internalOptions: InternalGetBigtableClientOptions = {
    ...options,
    sdkLoader,
  };
  return getBigtableAdminClient(internalOptions);
}

function createDataWithSdk(
  options: GetBigtableClientOptions,
  sdkLoader: () => Promise<unknown>,
): BigtableDataClient {
  const internalOptions: InternalGetBigtableClientOptions = {
    ...options,
    sdkLoader,
  };
  return getBigtableDataClient(internalOptions);
}

describe('BigtableAdminClient and BigtableDataClient', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('sets BIGTABLE_USER_AGENT using the integrations package version', () => {
    const pkgJson = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as {version: string};

    expect(version).toBe(pkgJson.version);
    expect(BIGTABLE_USER_AGENT).toBe(`adk-bigtable-tool google-adk/${version}`);
  });

  it('creates data client passing projectId, credentials, and BIGTABLE_USER_AGENT', async () => {
    const capturedOptions: Array<Record<string, unknown>> = [];
    const closeSpy = vi.fn(async () => {});
    const fakeModule = {
      Bigtable: class {
        constructor(options: Record<string, unknown>) {
          capturedOptions.push(options);
        }
        instance() {
          return {
            prepareStatement: async () => [{id: 'stmt-1'}],
            createExecuteQueryStream: () => {
              const stream = new PassThrough({objectMode: true});
              queueMicrotask(() => {
                stream.push({col1: 'val1'});
                stream.end();
              });
              return stream;
            },
          };
        }
        close = closeSpy;
      },
    };

    const credentials: GoogleOAuthCredentials = {
      token: 'data-token',
      valid: true,
    };
    const dataClient = createDataWithSdk(
      {
        projectId: 'test-project',
        credentials,
        userAgent: ['customAgent/1.0', undefined, null, ''],
      },
      async () => fakeModule,
    );

    expect(isBigtableDataClient(dataClient)).toBe(true);
    expect(isBigtableAdminClient(dataClient)).toBe(false);
    expect(dataClient).toBeInstanceOf(BigtableDataClient);
    expect(dataClient.projectId).toBe('test-project');
    expect(dataClient.credentials).toBe(credentials);
    expect(dataClient.userAgent).toBe(`${BIGTABLE_USER_AGENT} customAgent/1.0`);
    expect(dataClient.metricsEnabled).toBe(false);

    const result = await dataClient.executeQuery({
      instanceId: 'test-instance',
      query: 'SELECT col1 FROM items',
    });
    expect(result).toEqual({rows: [{col1: 'val1'}], truncated: false});
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]).toMatchObject({
      projectId: 'test-project',
      userAgent: `${BIGTABLE_USER_AGENT} customAgent/1.0`,
      'grpc.primary_user_agent': `${BIGTABLE_USER_AGENT} customAgent/1.0`,
      metricsEnabled: false,
    });

    const authClient = capturedOptions[0]?.['authClient'] as GoogleAuthClient;
    const headers = await authClient.getRequestHeaders();
    expect(headers).toBeInstanceOf(Headers);
    expect((headers as Headers).get('authorization')).toBe('Bearer data-token');

    await dataClient.close();
    expect(closeSpy).toHaveBeenCalledOnce();
    await dataClient.close();
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('creates admin client passing projectId, credentials, and BIGTABLE_USER_AGENT', async () => {
    const capturedOptions: Array<Record<string, unknown>> = [];
    const closeSpy = vi.fn(async () => {});
    const fakeModule = {
      Bigtable: class {
        constructor(options: Record<string, unknown>) {
          capturedOptions.push(options);
        }
        getInstances = async () => [[], [], {failedLocations: []}];
        close = closeSpy;
      },
    };

    const credentials: GoogleOAuthCredentials = {
      token: 'admin-token',
      valid: true,
    };
    const adminClient = createAdminWithSdk(
      {
        projectId: 'test-project',
        credentials,
        userAgent: 'extra-agent/2.0',
      },
      async () => fakeModule,
    );

    expect(isBigtableAdminClient(adminClient)).toBe(true);
    expect(isBigtableDataClient(adminClient)).toBe(false);
    expect(adminClient).toBeInstanceOf(BigtableAdminClient);
    expect(adminClient.projectId).toBe('test-project');
    expect(adminClient.credentials).toBe(credentials);
    expect(adminClient.userAgent).toBe(
      `${BIGTABLE_USER_AGENT} extra-agent/2.0`,
    );

    const listResult = await adminClient.listInstances();
    expect(listResult).toEqual({instances: [], failedLocations: []});
    expect(capturedOptions).toHaveLength(1);
    expect(capturedOptions[0]).toMatchObject({
      projectId: 'test-project',
      userAgent: `${BIGTABLE_USER_AGENT} extra-agent/2.0`,
      'grpc.primary_user_agent': `${BIGTABLE_USER_AGENT} extra-agent/2.0`,
      metricsEnabled: false,
    });

    await adminClient.close();
    expect(closeSpy).toHaveBeenCalledOnce();
  });

  it('identifies client instances via isBigtableAdminClient and isBigtableDataClient', () => {
    expect(isBigtableAdminClient(getBigtableAdminClient())).toBe(true);
    expect(isBigtableDataClient(getBigtableDataClient())).toBe(true);
    expect(isBigtableAdminClient({})).toBe(false);
    expect(isBigtableAdminClient(null)).toBe(false);
    expect(isBigtableDataClient({})).toBe(false);
    expect(isBigtableDataClient(undefined)).toBe(false);
  });

  it('resolves projectId from GOOGLE_CLOUD_PROJECT when omitted or empty and leaves undefined when unset', () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'env-bigtable-project');

    expect(getBigtableAdminClient().projectId).toBe('env-bigtable-project');
    expect(getBigtableAdminClient({projectId: ''}).projectId).toBe(
      'env-bigtable-project',
    );
    expect(
      getBigtableAdminClient({projectId: 'explicit-project'}).projectId,
    ).toBe('explicit-project');
    expect(getBigtableDataClient().projectId).toBe('env-bigtable-project');
    expect(getBigtableDataClient({projectId: ''}).projectId).toBe(
      'env-bigtable-project',
    );

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', '');
    expect(getBigtableAdminClient().projectId).toBeUndefined();
    expect(getBigtableDataClient().projectId).toBeUndefined();

    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);
    expect(getBigtableAdminClient().projectId).toBeUndefined();
    expect(getBigtableDataClient().projectId).toBeUndefined();
  });

  it('throws an install hint when @google-cloud/bigtable fails to load or lacks Bigtable export', async () => {
    const missingAdmin = getBigtableAdminClient({projectId: 'proj'});
    let adminLoadError: unknown;
    try {
      await missingAdmin.listInstances();
    } catch (error: unknown) {
      adminLoadError = error;
    }
    expect(adminLoadError).toBeInstanceOf(Error);
    if (adminLoadError instanceof Error) {
      expect(adminLoadError.message).toContain(
        "Bigtable integration requires the optional '@google-cloud/bigtable' package.",
      );
      expect(adminLoadError.message).toContain(
        'npm install @google-cloud/bigtable',
      );
      expect(adminLoadError.cause).toBeInstanceOf(Error);
      if (adminLoadError.cause instanceof Error) {
        expect(
          adminLoadError.cause === missingBigtableCause ||
            adminLoadError.cause.cause === missingBigtableCause,
        ).toBe(true);
      }
    }
    await missingAdmin.close();

    const missingData = getBigtableDataClient({projectId: 'proj'});
    let dataLoadError: unknown;
    try {
      await missingData.executeQuery({
        instanceId: 'inst',
        query: 'SELECT 1',
      });
    } catch (error: unknown) {
      dataLoadError = error;
    }
    expect(dataLoadError).toBeInstanceOf(Error);
    if (dataLoadError instanceof Error) {
      expect(dataLoadError.message).toContain(
        'npm install @google-cloud/bigtable',
      );
      expect(dataLoadError.cause).toBeInstanceOf(Error);
      if (dataLoadError.cause instanceof Error) {
        expect(
          dataLoadError.cause === missingBigtableCause ||
            dataLoadError.cause.cause === missingBigtableCause,
        ).toBe(true);
      }
    }
    await missingData.close();

    const invalidExportData = createDataWithSdk({}, async () => ({}));
    await expect(
      invalidExportData.executeQuery({
        instanceId: 'inst',
        query: 'SELECT 1',
      }),
    ).rejects.toThrow(
      "Missing 'Bigtable' export from '@google-cloud/bigtable'",
    );
    await invalidExportData.close();
  });

  it('uses ADC when credentials are omitted and rejects credentials lacking token and getRequestHeaders', async () => {
    const capturedOptions: Array<Record<string, unknown>> = [];
    const fakeModule = {
      Bigtable: class {
        constructor(options: Record<string, unknown>) {
          capturedOptions.push(options);
        }
        getInstances = async () => [[], []];
        close = async () => {};
      },
    };

    const adcClient = createAdminWithSdk(
      {projectId: 'adc-project'},
      async () => fakeModule,
    );
    await adcClient.listInstances();
    expect('authClient' in (capturedOptions[0] ?? {})).toBe(false);
    await adcClient.close();

    const invalidCreds: GoogleOAuthCredentials = {token: ''};
    const invalidClient = createAdminWithSdk(
      {projectId: 'adc-project', credentials: invalidCreds},
      async () => fakeModule,
    );
    await expect(invalidClient.listInstances()).rejects.toThrow(
      'Configured Bigtable credentials must provide a non-empty access token or implement getRequestHeaders().',
    );
    await invalidClient.close();
  });

  it('wraps GoogleAuthClient and nested getClient() in a Headers-normalizing proxy and accepts real google-auth-library clients', async () => {
    const capturedAuthClients: Array<GoogleAuthClient | undefined> = [];
    const fakeModule = {
      Bigtable: class {
        constructor(options: Record<string, unknown>) {
          capturedAuthClients.push(
            options['authClient'] as GoogleAuthClient | undefined,
          );
        }
        getInstances = async () => [[], []];
        close = async () => {};
      },
    };

    const plainHeaderAuth: GoogleAuthClient & {
      getClient: () => Promise<GoogleAuthClient>;
    } = Object.freeze({
      getRequestHeaders: async () => ({
        Authorization: 'Bearer plain-header-token',
      }),
      getClient: async () => ({
        getRequestHeaders: async () => ({
          Authorization: 'Bearer nested-header-token',
        }),
      }),
    });

    const wrappedClient = createAdminWithSdk(
      {projectId: 'proxy-project', credentials: plainHeaderAuth},
      async () => fakeModule,
    );
    await wrappedClient.listInstances();

    const passedAuth = capturedAuthClients[0] as GoogleAuthClient & {
      getClient: () => Promise<GoogleAuthClient>;
    };
    const topHeaders = await passedAuth.getRequestHeaders();
    expect(topHeaders).toBeInstanceOf(Headers);
    const observedTop: Record<string, string> = {};
    (topHeaders as Headers).forEach((value, key) => {
      observedTop[key] = value;
    });
    expect(observedTop).toEqual({authorization: 'Bearer plain-header-token'});

    const nestedAuth = await passedAuth.getClient();
    const nestedHeaders = await nestedAuth.getRequestHeaders();
    expect(nestedHeaders).toBeInstanceOf(Headers);
    expect((nestedHeaders as Headers).get('authorization')).toBe(
      'Bearer nested-header-token',
    );
    await wrappedClient.close();

    const jwtClient = new JWT({
      email: 'service@example.iam.gserviceaccount.com',
      key: 'placeholder-private-key',
    });
    const oauth2Client = new OAuth2Client({
      clientId: 'oauthClientId',
      clientSecret: 'oauthClientSecret',
    });
    const googleAuth = new GoogleAuth();

    for (const realClient of [jwtClient, oauth2Client, googleAuth]) {
      const client = createAdminWithSdk(
        {projectId: 'real-auth-project', credentials: realClient},
        async () => fakeModule,
      );
      await client.listInstances();
      await client.close();
    }
    expect(capturedAuthClients[1]).toBeInstanceOf(JWT);
    expect(capturedAuthClients[2]).toBeInstanceOf(OAuth2Client);
    expect(capturedAuthClients[3]).toBeInstanceOf(GoogleAuth);
  });

  it('decodes QueryResultRow, Struct, and EncodedKeyMap values and detects exact-cap vs truncated streams', async () => {
    const makeNamedRow = (
      values: unknown[],
      fieldNames: Array<string | null>,
    ) => ({
      values,
      fieldMapping: {fieldNames},
      getFieldNameAtIndex: (idx: number) => fieldNames[idx] ?? null,
    });

    const encodedMap = {
      [Symbol.toStringTag]: 'EncodedKeyMap',
      entries: () =>
        [
          [new Uint8Array([65, 66]), 'bytesKeyVal'],
          ['strKey', 42],
        ] as Array<[unknown, unknown]>,
    };

    const nestedStruct = makeNamedRow(['nestedVal', null], ['inner', null]);

    const createStreamModule = (rows: unknown[]) => {
      const destroySpy = vi.fn();
      return {
        destroySpy,
        mod: {
          Bigtable: class {
            instance() {
              return {
                prepareStatement: async () => [{id: 'prepared'}],
                createExecuteQueryStream: () => {
                  const stream = new PassThrough({objectMode: true});
                  const originalDestroy = stream.destroy.bind(stream);
                  stream.destroy = ((err?: Error) => {
                    destroySpy();
                    return originalDestroy(err);
                  }) as typeof stream.destroy;
                  queueMicrotask(() => {
                    for (const row of rows) {
                      stream.push(row);
                    }
                    stream.end();
                  });
                  return stream;
                },
              };
            }
            close = async () => {};
          },
        },
      };
    };

    const exactCap = createStreamModule([
      makeNamedRow(
        ['alpha', nestedStruct, encodedMap],
        ['name', 'meta', 'tags'],
      ),
      makeNamedRow(['beta', null, null], ['name', 'meta', 'tags']),
    ]);
    const exactClient = createDataWithSdk(
      {projectId: 'sql-project'},
      async () => exactCap.mod,
    );
    const exactResult = await exactClient.executeQuery({
      instanceId: 'inst-1',
      query: 'SELECT name, meta, tags FROM t',
      maxRows: 2,
    });
    expect(exactResult).toEqual({
      rows: [
        {
          name: 'alpha',
          meta: {inner: 'nestedVal', _1: null},
          tags: {'QUI=': 'bytesKeyVal', strKey: 42},
        },
        {name: 'beta', meta: null, tags: null},
      ],
      truncated: false,
    });
    await exactClient.close();

    const overCap = createStreamModule([
      makeNamedRow(['r1'], ['id']),
      makeNamedRow(['r2'], ['id']),
      makeNamedRow(['r3'], ['id']),
    ]);
    const overCapClient = createDataWithSdk(
      {projectId: 'sql-project'},
      async () => overCap.mod,
    );
    const overCapResult = await overCapClient.executeQuery({
      instanceId: 'inst-1',
      query: 'SELECT id FROM t',
      maxRows: 2,
    });
    expect(overCapResult).toEqual({
      rows: [{id: 'r1'}, {id: 'r2'}],
      truncated: true,
    });
    expect(overCap.destroySpy).toHaveBeenCalled();
    await overCapClient.close();
  });

  it('normalizes bigint INT64 and Buffer/Uint8Array BYTES columns including nested structs, arrays, and maps', async () => {
    const makeNamedRow = (
      values: unknown[],
      fieldNames: Array<string | null>,
    ) => ({
      values,
      fieldMapping: {fieldNames},
      getFieldNameAtIndex: (idx: number) => fieldNames[idx] ?? null,
    });

    const fullBacking = new Uint8Array([0, 65, 66, 67, 0]);
    const subView = new Uint8Array(fullBacking.buffer, 1, 3);
    const cellBytes = Buffer.from('hello-cell', 'utf8');
    const rowKeyBytes = Buffer.from('row#1', 'utf8');

    const nestedStruct = makeNamedRow(
      [42n, 9007199254740993n, cellBytes],
      ['safeCount', 'unsafeId', 'payload'],
    );
    const nestedMap = {
      [Symbol.toStringTag]: 'EncodedKeyMap',
      entries: () =>
        [
          [Buffer.from('k1', 'utf8'), Buffer.from('v1', 'utf8')],
          [7n, -9007199254740992n],
        ] as Array<[unknown, unknown]>,
    };

    const dataClient = createDataWithSdk(
      {projectId: 'sql-project'},
      async () => ({
        Bigtable: class {
          instance() {
            return {
              prepareStatement: async () => [{id: 'stmt-types'}],
              createExecuteQueryStream: () => {
                const stream = new PassThrough({objectMode: true});
                queueMicrotask(() => {
                  stream.push(
                    makeNamedRow(
                      [
                        rowKeyBytes,
                        subView,
                        0n,
                        BigInt(Number.MAX_SAFE_INTEGER),
                        BigInt(Number.MIN_SAFE_INTEGER),
                        9007199254740992n,
                        -9007199254740992n,
                        nestedStruct,
                        nestedMap,
                        [1n, 9007199254740993n, Buffer.from('arr', 'utf8')],
                      ],
                      [
                        '_key',
                        'slice',
                        'zero',
                        'maxSafe',
                        'minSafe',
                        'aboveSafe',
                        'belowSafe',
                        'details',
                        'cf',
                        'items',
                      ],
                    ),
                  );
                  stream.end();
                });
                return stream;
              },
            };
          }
          close = async () => {};
        },
      }),
    );

    const result = await dataClient.executeQuery({
      instanceId: 'inst-1',
      query: 'SELECT * FROM items',
    });

    expect(result).toEqual({
      rows: [
        {
          _key: Buffer.from('row#1', 'utf8').toString('base64'),
          slice: Buffer.from('ABC', 'utf8').toString('base64'),
          zero: 0,
          maxSafe: Number.MAX_SAFE_INTEGER,
          minSafe: Number.MIN_SAFE_INTEGER,
          aboveSafe: '9007199254740992',
          belowSafe: '-9007199254740992',
          details: {
            safeCount: 42,
            unsafeId: '9007199254740993',
            payload: Buffer.from('hello-cell', 'utf8').toString('base64'),
          },
          cf: {
            [Buffer.from('k1', 'utf8').toString('base64')]: Buffer.from(
              'v1',
              'utf8',
            ).toString('base64'),
            '7': '-9007199254740992',
          },
          items: [
            1,
            '9007199254740993',
            Buffer.from('arr', 'utf8').toString('base64'),
          ],
        },
      ],
      truncated: false,
    });
    expect(() => JSON.stringify(result)).not.toThrow();
    await dataClient.close();
  });

  it('guards {{projectId}} placeholders and falls back to metadata.name and sdkClient.projectId under ADC', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', undefined);

    const adcAdminClient = createAdminWithSdk({}, async () => ({
      Bigtable: class {
        projectId = '{{projectId}}';
        getInstances = async () => {
          this.projectId = 'resolved-proj';
          return [
            [
              {
                id: 'inst-meta',
                name: 'projects/{{projectId}}/instances/inst-meta',
                metadata: {
                  name: 'projects/meta-proj/instances/inst-meta',
                  displayName: 'Meta Instance',
                  state: 'READY',
                  type: 'PRODUCTION',
                  labels: {},
                },
              },
              {
                id: 'inst-sdk',
                name: 'projects/{{projectId}}/instances/inst-sdk',
                displayName: 'SDK Fallback Instance',
                state: 'READY',
                type: 'DEVELOPMENT',
              },
            ],
            [],
          ];
        };
        instance = (instanceId: string) => ({
          id: instanceId,
          name: `projects/{{projectId}}/instances/${instanceId}`,
          getMetadata: async () => {
            this.projectId = 'resolved-proj';
            return [
              {
                name: `projects/{{projectId}}/instances/${instanceId}`,
                displayName: 'ADC Instance',
                state: 'READY',
                type: 'PRODUCTION',
                labels: {},
              },
            ];
          },
          getTables: async () => {
            this.projectId = 'resolved-proj';
            return [
              [
                {
                  id: 'tbl-meta',
                  name: `projects/{{projectId}}/instances/${instanceId}/tables/tbl-meta`,
                  metadata: {
                    name: `projects/meta-proj/instances/${instanceId}/tables/tbl-meta`,
                  },
                },
                {
                  id: 'tbl-sdk',
                  name: `projects/{{projectId}}/instances/${instanceId}/tables/tbl-sdk`,
                },
              ],
            ];
          },
          table: (tableId: string) => {
            const tableObj: {
              id: string;
              name: string;
              metadata?: {name?: string};
              getFamilies: () => Promise<[Array<{id: string}>]>;
            } = {
              id: tableId,
              name: `projects/{{projectId}}/instances/${instanceId}/tables/${tableId}`,
              getFamilies: async () => {
                this.projectId = 'resolved-proj';
                if (tableId === 'tbl-with-meta') {
                  tableObj.metadata = {
                    name: `projects/resolved-proj/instances/${instanceId}/tables/${tableId}`,
                  };
                }
                return [[{id: 'cf1'}]];
              },
            };
            return tableObj;
          },
        });
        close = async () => {};
      },
    }));

    const tableWithMeta = await adcAdminClient.getTableInfo(
      'inst-1',
      'tbl-with-meta',
    );
    expect(tableWithMeta).toEqual({
      project_id: 'resolved-proj',
      instance_id: 'inst-1',
      table_id: 'tbl-with-meta',
      column_families: ['cf1'],
    });

    const tableFromSdkProject = await adcAdminClient.getTableInfo(
      'inst-1',
      'tbl-without-meta',
    );
    expect(tableFromSdkProject).toEqual({
      project_id: 'resolved-proj',
      instance_id: 'inst-1',
      table_id: 'tbl-without-meta',
      column_families: ['cf1'],
    });

    const listedInstances = await adcAdminClient.listInstances();
    expect(listedInstances.instances.map((inst) => inst.project_id)).toEqual([
      'meta-proj',
      'resolved-proj',
    ]);

    const instanceInfo = await adcAdminClient.getInstanceInfo('inst-1');
    expect(instanceInfo.project_id).toBe('resolved-proj');

    const listedTables = await adcAdminClient.listTables('inst-1');
    expect(listedTables).toEqual([
      {
        project_id: 'meta-proj',
        instance_id: 'inst-1',
        table_id: 'tbl-meta',
        table_name: 'projects/meta-proj/instances/inst-1/tables/tbl-meta',
      },
      {
        project_id: 'resolved-proj',
        instance_id: 'inst-1',
        table_id: 'tbl-sdk',
        table_name: 'projects/resolved-proj/instances/inst-1/tables/tbl-sdk',
      },
    ]);
    await adcAdminClient.close();

    const unresolvedAdcClient = createAdminWithSdk({}, async () => ({
      Bigtable: class {
        projectId = '{{projectId}}';
        instance = (instanceId: string) => ({
          id: instanceId,
          name: `projects/{{projectId}}/instances/${instanceId}`,
          getTables: async () => [
            [
              {
                id: 'tbl-unresolved',
                name: `projects/{{projectId}}/instances/${instanceId}/tables/tbl-unresolved`,
              },
            ],
          ],
          table: (tableId: string) => ({
            id: tableId,
            name: `projects/{{projectId}}/instances/${instanceId}/tables/${tableId}`,
            getFamilies: async () => [[{id: 'cf1'}]],
          }),
        });
        close = async () => {};
      },
    }));

    const unresolvedTableInfo = await unresolvedAdcClient.getTableInfo(
      'inst-1',
      'tbl-unresolved',
    );
    expect(unresolvedTableInfo.project_id).toBe('');

    const unresolvedTables = await unresolvedAdcClient.listTables('inst-1');
    expect(unresolvedTables).toEqual([
      {
        project_id: '',
        instance_id: 'inst-1',
        table_id: 'tbl-unresolved',
        table_name: 'tbl-unresolved',
      },
    ]);
    await unresolvedAdcClient.close();
  });

  it('calls end() before destroy() when stopping query streams on truncation and abort', async () => {
    class DualTeardownStream extends EventEmitter {
      teardownCalls: string[] = [];
      end = vi.fn(() => {
        this.teardownCalls.push('end');
      });
      destroy = vi.fn(() => {
        this.teardownCalls.push('destroy');
      });
    }

    const truncStream = new DualTeardownStream();
    const truncClient = createDataWithSdk({projectId: 'proj'}, async () => ({
      Bigtable: class {
        instance() {
          return {
            prepareStatement: async () => [{id: 'stmt-trunc'}],
            createExecuteQueryStream: () => {
              queueMicrotask(() => {
                truncStream.emit('data', {id: 'r1'});
                truncStream.emit('data', {id: 'r2'});
              });
              return truncStream;
            },
          };
        }
        close = async () => {};
      },
    }));

    const truncResult = await truncClient.executeQuery({
      instanceId: 'inst',
      query: 'SELECT id FROM t',
      maxRows: 1,
    });
    expect(truncResult).toEqual({rows: [{id: 'r1'}], truncated: true});
    expect(truncStream.end).toHaveBeenCalledOnce();
    expect(truncStream.destroy).toHaveBeenCalledOnce();
    expect(truncStream.teardownCalls).toEqual(['end', 'destroy']);
    await truncClient.close();

    const abortController = new AbortController();
    const abortReason = new DOMException('Cancelled query', 'AbortError');
    const abortStream = new DualTeardownStream();
    const abortClient = createDataWithSdk({projectId: 'proj'}, async () => ({
      Bigtable: class {
        instance() {
          return {
            prepareStatement: async () => [{id: 'stmt-abort'}],
            createExecuteQueryStream: () => {
              queueMicrotask(() => {
                abortStream.emit('data', {id: 'partial'});
                abortController.abort(abortReason);
              });
              return abortStream;
            },
          };
        }
        close = async () => {};
      },
    }));

    await expect(
      abortClient.executeQuery({
        instanceId: 'inst',
        query: 'SELECT id FROM t',
        abortSignal: abortController.signal,
      }),
    ).rejects.toBe(abortReason);
    expect(abortStream.end).toHaveBeenCalledOnce();
    expect(abortStream.destroy).toHaveBeenCalledOnce();
    expect(abortStream.teardownCalls).toEqual(['end', 'destroy']);
    await abortClient.close();
  });

  it('registers error, end, and close before data and handles synchronous close on abort, row-normalization throws, and post-teardown errors', async () => {
    class SyncEmitStream extends EventEmitter {
      registeredEvents: string[] = [];
      end = vi.fn();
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
    const syncErrorClient = createDataWithSdk(
      {projectId: 'proj'},
      async () => ({
        Bigtable: class {
          instance() {
            return {
              prepareStatement: async () => [{id: 'stmt-sync-err'}],
              createExecuteQueryStream: () => {
                syncErrorStream = new SyncEmitStream((stream) => {
                  stream.emit('error', syncError);
                });
                return syncErrorStream;
              },
            };
          }
          close = async () => {};
        },
      }),
    );

    await expect(
      syncErrorClient.executeQuery({
        instanceId: 'inst',
        query: 'SELECT 1',
      }),
    ).rejects.toBe(syncError);
    expect(syncErrorStream?.registeredEvents).toEqual([
      'error',
      'end',
      'close',
      'data',
      'error',
    ]);
    await syncErrorClient.close();

    class SyncCloseOnStopStream extends EventEmitter {
      end = vi.fn(() => {
        this.emit('close');
        this.emit('end');
      });
      destroy = vi.fn();
    }

    const abortController = new AbortController();
    const abortReason = new DOMException(
      'Aborted with sync close',
      'AbortError',
    );
    const syncCloseStream = new SyncCloseOnStopStream();
    const syncCloseClient = createDataWithSdk(
      {projectId: 'proj'},
      async () => ({
        Bigtable: class {
          instance() {
            return {
              prepareStatement: async () => [{id: 'stmt-sync-close'}],
              createExecuteQueryStream: () => {
                queueMicrotask(() => {
                  syncCloseStream.emit('data', {id: 'partial'});
                  abortController.abort(abortReason);
                });
                return syncCloseStream;
              },
            };
          }
          close = async () => {};
        },
      }),
    );

    await expect(
      syncCloseClient.executeQuery({
        instanceId: 'inst',
        query: 'SELECT id FROM t',
        abortSignal: abortController.signal,
      }),
    ).rejects.toBe(abortReason);
    expect(() => {
      syncCloseStream.emit('error', new Error('late post-abort error'));
    }).not.toThrow();
    await syncCloseClient.close();

    class SyncErrorOnTruncateStream extends EventEmitter {
      end = vi.fn(() => {
        this.emit('error', new Error('sync teardown error'));
      });
      destroy = vi.fn();
    }

    const syncTruncErrorStream = new SyncErrorOnTruncateStream();
    const syncTruncErrorClient = createDataWithSdk(
      {projectId: 'proj'},
      async () => ({
        Bigtable: class {
          instance() {
            return {
              prepareStatement: async () => [{id: 'stmt-trunc-err'}],
              createExecuteQueryStream: () => {
                queueMicrotask(() => {
                  syncTruncErrorStream.emit('data', {id: 'r1'});
                  syncTruncErrorStream.emit('data', {id: 'r2'});
                });
                return syncTruncErrorStream;
              },
            };
          }
          close = async () => {};
        },
      }),
    );

    const truncRes = await syncTruncErrorClient.executeQuery({
      instanceId: 'inst',
      query: 'SELECT id FROM t',
      maxRows: 1,
    });
    expect(truncRes).toEqual({rows: [{id: 'r1'}], truncated: true});
    expect(() => {
      syncTruncErrorStream.emit('error', new Error('late post-truncate error'));
    }).not.toThrow();
    await syncTruncErrorClient.close();

    const rowThrowError = new Error('broken row getter');
    const throwingRow: Record<string, unknown> = {};
    Object.defineProperty(throwingRow, 'badField', {
      enumerable: true,
      get() {
        throw rowThrowError;
      },
    });
    class TeardownSpyStream extends EventEmitter {
      end = vi.fn();
      destroy = vi.fn();
    }
    const rowThrowStream = new TeardownSpyStream();

    const rowThrowClient = createDataWithSdk({projectId: 'proj'}, async () => ({
      Bigtable: class {
        instance() {
          return {
            prepareStatement: async () => [{id: 'stmt-row-throw'}],
            createExecuteQueryStream: () => {
              queueMicrotask(() => {
                rowThrowStream.emit('data', throwingRow);
              });
              return rowThrowStream;
            },
          };
        }
        close = async () => {};
      },
    }));

    await expect(
      rowThrowClient.executeQuery({
        instanceId: 'inst',
        query: 'SELECT 1',
      }),
    ).rejects.toBe(rowThrowError);
    expect(rowThrowStream.end).toHaveBeenCalledOnce();
    expect(rowThrowStream.destroy).toHaveBeenCalledOnce();
    expect(() => {
      rowThrowStream.emit('error', new Error('late post-row-error'));
    }).not.toThrow();
    await rowThrowClient.close();
  });

  it('retries SDK loading after an initial sdkLoader failure on both admin and data clients', async () => {
    let adminAttempts = 0;
    const adminLoader = vi.fn(async () => {
      adminAttempts += 1;
      if (adminAttempts === 1) {
        throw new Error('transient admin SDK load failure');
      }
      return {
        Bigtable: class {
          getInstances = async () => [[], []];
          close = async () => {};
        },
      };
    });

    const adminClient = createAdminWithSdk({projectId: 'proj'}, adminLoader);
    await expect(adminClient.listInstances()).rejects.toThrow(
      'transient admin SDK load failure',
    );
    await expect(adminClient.listInstances()).resolves.toEqual({
      instances: [],
      failedLocations: [],
    });
    await expect(adminClient.listInstances()).resolves.toEqual({
      instances: [],
      failedLocations: [],
    });
    expect(adminLoader).toHaveBeenCalledTimes(2);
    await adminClient.close();

    let dataAttempts = 0;
    const dataLoader = vi.fn(async () => {
      dataAttempts += 1;
      if (dataAttempts === 1) {
        throw new Error('transient data SDK load failure');
      }
      return {
        Bigtable: class {
          instance() {
            return {
              prepareStatement: async () => [{id: 'stmt-retry'}],
              createExecuteQueryStream: () => {
                const stream = new PassThrough({objectMode: true});
                queueMicrotask(() => {
                  stream.push({ok: true});
                  stream.end();
                });
                return stream;
              },
            };
          }
          close = async () => {};
        },
      };
    });

    const dataClient = createDataWithSdk({projectId: 'proj'}, dataLoader);
    await expect(
      dataClient.executeQuery({instanceId: 'inst', query: 'SELECT 1'}),
    ).rejects.toThrow('transient data SDK load failure');
    await expect(
      dataClient.executeQuery({instanceId: 'inst', query: 'SELECT 1'}),
    ).resolves.toEqual({rows: [{ok: true}], truncated: false});
    await expect(
      dataClient.executeQuery({instanceId: 'inst', query: 'SELECT 1'}),
    ).resolves.toEqual({rows: [{ok: true}], truncated: false});
    expect(dataLoader).toHaveBeenCalledTimes(2);
    await dataClient.close();
  });

  it('normalizes rejecting non-native thenables without unhandledRejection on abort', async () => {
    const unhandledRejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandledRejections.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const abortController = new AbortController();
      const abortReason = new DOMException('Aborted RPC', 'AbortError');
      const adminClient = createAdminWithSdk({projectId: 'proj'}, async () => ({
        Bigtable: class {
          getInstances = () => {
            abortController.abort(abortReason);
            return {
              then: (_resolve: unknown, reject: (err: unknown) => void) =>
                queueMicrotask(() => reject(new Error('late rejection'))),
            };
          };
          close = async () => {};
        },
      }));

      await expect(
        adminClient.listInstances({abortSignal: abortController.signal}),
      ).rejects.toBe(abortReason);
      await adminClient.close();
      await new Promise<void>((r) => setImmediate(r));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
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
    'rejects invalid options.projectId %j in BigtableAdminClient and BigtableDataClient constructors',
    (invalidProjectId) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-env-project');

      expect(() =>
        getBigtableAdminClient({projectId: invalidProjectId}),
      ).toThrow(InputValidationError);
      expect(
        () => new BigtableAdminClient({projectId: invalidProjectId}),
      ).toThrow(InputValidationError);
      expect(() =>
        getBigtableDataClient({projectId: invalidProjectId}),
      ).toThrow(InputValidationError);
      expect(
        () => new BigtableDataClient({projectId: invalidProjectId}),
      ).toThrow(InputValidationError);
    },
  );

  it.each([null, 123, false, {}])(
    'rejects non-string options.projectId %j without falling back to GOOGLE_CLOUD_PROJECT',
    (nonStringProjectId) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'valid-env-project');
      const rawOptions: GetBigtableClientOptions = JSON.parse(
        JSON.stringify({projectId: nonStringProjectId}),
      );

      expect(() => getBigtableAdminClient(rawOptions)).toThrow(
        InputValidationError,
      );
      expect(() => new BigtableAdminClient(rawOptions)).toThrow(
        InputValidationError,
      );
      expect(() => getBigtableDataClient(rawOptions)).toThrow(
        InputValidationError,
      );
      expect(() => new BigtableDataClient(rawOptions)).toThrow(
        InputValidationError,
      );
    },
  );

  it.each(['../proj', 'projects/p', 'env/bad', '   '])(
    'rejects invalid GOOGLE_CLOUD_PROJECT %j when options.projectId is omitted or empty while allowing valid explicit projectId',
    (invalidEnvProject) => {
      vi.stubEnv('GOOGLE_CLOUD_PROJECT', invalidEnvProject);

      expect(() => getBigtableAdminClient()).toThrow(InputValidationError);
      expect(() => getBigtableAdminClient({projectId: ''})).toThrow(
        InputValidationError,
      );
      expect(() => getBigtableDataClient()).toThrow(InputValidationError);
      expect(() => getBigtableDataClient({projectId: ''})).toThrow(
        InputValidationError,
      );

      expect(
        getBigtableAdminClient({projectId: 'valid-explicit-project'}).projectId,
      ).toBe('valid-explicit-project');
      expect(
        getBigtableDataClient({projectId: 'valid-explicit-project'}).projectId,
      ).toBe('valid-explicit-project');
    },
  );

  it('accepts legacy domain-scoped projectId on both BigtableAdminClient and BigtableDataClient', () => {
    expect(
      getBigtableAdminClient({projectId: 'example.com:my-proj'}).projectId,
    ).toBe('example.com:my-proj');
    expect(
      getBigtableDataClient({projectId: 'example.com:my-proj'}).projectId,
    ).toBe('example.com:my-proj');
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
    'rejects invalid instanceId %j across BigtableAdminClient and BigtableDataClient before loading SDK',
    async (invalidInstanceId) => {
      const sdkLoaderSpy = vi.fn(async () => ({
        Bigtable: class {},
      }));
      const adminClient = createAdminWithSdk(
        {projectId: 'valid-proj'},
        sdkLoaderSpy,
      );
      const dataClient = createDataWithSdk(
        {projectId: 'valid-proj'},
        sdkLoaderSpy,
      );

      await expect(
        adminClient.getInstanceInfo(invalidInstanceId),
      ).rejects.toThrow(InputValidationError);
      await expect(adminClient.listTables(invalidInstanceId)).rejects.toThrow(
        InputValidationError,
      );
      await expect(
        adminClient.getTableInfo(invalidInstanceId, 'valid-table'),
      ).rejects.toThrow(InputValidationError);
      await expect(
        dataClient.executeQuery({
          instanceId: invalidInstanceId,
          query: 'SELECT 1',
        }),
      ).rejects.toThrow(InputValidationError);

      expect(sdkLoaderSpy).not.toHaveBeenCalled();
    },
  );

  it('rejects non-string instanceId and tableId before loading SDK', async () => {
    const sdkLoaderSpy = vi.fn(async () => ({
      Bigtable: class {},
    }));
    const adminClient = createAdminWithSdk(
      {projectId: 'valid-proj'},
      sdkLoaderSpy,
    );
    const dataClient = createDataWithSdk(
      {projectId: 'valid-proj'},
      sdkLoaderSpy,
    );

    const badInstanceArgs: {instanceId: string; tableId: string} = JSON.parse(
      '{"instanceId": 123, "tableId": null}',
    );

    await expect(
      adminClient.getInstanceInfo(badInstanceArgs.instanceId),
    ).rejects.toThrow(InputValidationError);
    await expect(
      adminClient.listTables(badInstanceArgs.instanceId),
    ).rejects.toThrow(InputValidationError);
    await expect(
      adminClient.getTableInfo(badInstanceArgs.instanceId, 'valid-table'),
    ).rejects.toThrow(InputValidationError);
    await expect(
      adminClient.getTableInfo('valid-inst', badInstanceArgs.tableId),
    ).rejects.toThrow(InputValidationError);
    await expect(
      dataClient.executeQuery({
        instanceId: badInstanceArgs.instanceId,
        query: 'SELECT 1',
      }),
    ).rejects.toThrow(InputValidationError);

    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });

  it.each([
    '',
    '   ',
    '.',
    '..',
    '-tbl',
    '.tbl',
    'tbl..escape',
    'tbl/sub',
    'tbl\\sub',
    'tbl:action',
    'tbl?q=1',
    'tbl#frag',
    'tbl%2f',
    'tbl with space',
    'a'.repeat(129),
  ])(
    'rejects invalid tableId %j in getTableInfo before loading SDK',
    async (invalidTableId) => {
      const sdkLoaderSpy = vi.fn(async () => ({
        Bigtable: class {},
      }));
      const adminClient = createAdminWithSdk(
        {projectId: 'valid-proj'},
        sdkLoaderSpy,
      );

      await expect(
        adminClient.getTableInfo('valid-inst', invalidTableId),
      ).rejects.toThrow(InputValidationError);
      expect(sdkLoaderSpy).not.toHaveBeenCalled();
    },
  );

  it.each(['_my_table.v1', '_internal', 'my.table-1'])(
    'accepts valid dotted and leading-underscore tableId %j in getTableInfo',
    async (validTableId) => {
      const capturedTableIds: string[] = [];
      const adminClient = createAdminWithSdk(
        {projectId: 'valid-proj'},
        async () => ({
          Bigtable: class {
            instance(instanceId: string) {
              return {
                id: instanceId,
                name: `projects/valid-proj/instances/${instanceId}`,
                table(tableId: string) {
                  capturedTableIds.push(tableId);
                  return {
                    id: tableId,
                    name: `projects/valid-proj/instances/${instanceId}/tables/${tableId}`,
                    getFamilies: async () => [[{id: 'cf1'}]],
                  };
                },
              };
            }
            close = async () => {};
          },
        }),
      );

      const info = await adminClient.getTableInfo('valid-inst', validTableId);
      expect(info).toEqual({
        project_id: 'valid-proj',
        instance_id: 'valid-inst',
        table_id: validTableId,
        column_families: ['cf1'],
      });
      expect(capturedTableIds).toEqual([validTableId]);
      await adminClient.close();
    },
  );

  it('throws pre-aborted AbortSignal reason before instanceId or tableId validation without loading SDK', async () => {
    const controller = new AbortController();
    const abortReason = new DOMException(
      'Cancelled before validation',
      'AbortError',
    );
    controller.abort(abortReason);
    const sdkLoaderSpy = vi.fn(async () => ({
      Bigtable: class {},
    }));
    const adminClient = createAdminWithSdk(
      {projectId: 'valid-proj'},
      sdkLoaderSpy,
    );
    const dataClient = createDataWithSdk(
      {projectId: 'valid-proj'},
      sdkLoaderSpy,
    );

    await expect(
      adminClient.getInstanceInfo('bad/inst', {abortSignal: controller.signal}),
    ).rejects.toBe(abortReason);
    await expect(
      adminClient.listTables('bad/inst', {abortSignal: controller.signal}),
    ).rejects.toBe(abortReason);
    await expect(
      adminClient.getTableInfo('bad/inst', '../bad', {
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(abortReason);
    await expect(
      dataClient.executeQuery({
        instanceId: 'bad/inst',
        query: 'SELECT 1',
        abortSignal: controller.signal,
      }),
    ).rejects.toBe(abortReason);

    expect(sdkLoaderSpy).not.toHaveBeenCalled();
  });
});
