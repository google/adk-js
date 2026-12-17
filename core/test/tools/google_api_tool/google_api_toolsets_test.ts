/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  BigQueryToolset,
  CalendarToolset,
  DocsToolset,
  GmailToolset,
  GoogleApiTool,
  GoogleApiToolset,
  GoogleApiToolsetOptions,
  isGoogleApiToolset,
  RestApiTool,
  ServiceAccount,
  SheetsToolset,
  SlidesToolset,
  YoutubeToolset,
} from '@google/adk';
import {afterEach, describe, expect, it, vi} from 'vitest';
import type {GoogleApiSpec} from '../../../src/tools/google_api_tool/googleapi_to_openapi_converter.js';

function createDiscoverySpecFor(
  apiName: string,
  apiVersion: string,
): GoogleApiSpec {
  return {
    kind: 'discovery#restDescription',
    id: `${apiName}:${apiVersion}`,
    name: apiName,
    version: apiVersion,
    title: `${apiName} API`,
    description: `Test spec for ${apiName}`,
    rootUrl: 'https://www.googleapis.com/',
    servicePath: `${apiName}/${apiVersion}/`,
    auth: {
      oauth2: {
        scopes: {
          [`https://www.googleapis.com/auth/${apiName}`]: {
            description: `Access ${apiName}`,
          },
        },
      },
    },
    resources: {
      items: {
        methods: {
          list: {
            id: `${apiName}.items.list`,
            path: 'items',
            httpMethod: 'GET',
            description: `Lists ${apiName} items.`,
            scopes: [`https://www.googleapis.com/auth/${apiName}`],
          },
        },
      },
    },
  };
}

const PREBUILT_TOOLSETS: Array<{
  ToolsetClass: new (options?: GoogleApiToolsetOptions) => GoogleApiToolset;
  apiName: string;
  apiVersion: string;
}> = [
  {ToolsetClass: BigQueryToolset, apiName: 'bigquery', apiVersion: 'v2'},
  {ToolsetClass: CalendarToolset, apiName: 'calendar', apiVersion: 'v3'},
  {ToolsetClass: GmailToolset, apiName: 'gmail', apiVersion: 'v1'},
  {ToolsetClass: YoutubeToolset, apiName: 'youtube', apiVersion: 'v3'},
  {ToolsetClass: SlidesToolset, apiName: 'slides', apiVersion: 'v1'},
  {ToolsetClass: SheetsToolset, apiName: 'sheets', apiVersion: 'v4'},
  {ToolsetClass: DocsToolset, apiName: 'docs', apiVersion: 'v1'},
];

describe('GoogleApiToolset prebuilt service classes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('targets the documented api name and version for each prebuilt toolset', () => {
    for (const {ToolsetClass, apiName, apiVersion} of PREBUILT_TOOLSETS) {
      const toolset = new ToolsetClass();
      expect(isGoogleApiToolset(toolset)).toBe(true);
      expect(toolset.apiName).toBe(apiName);
      expect(toolset.apiVersion).toBe(apiVersion);
    }
  });

  it('forwards constructor arguments from each prebuilt toolset', async () => {
    for (const {ToolsetClass, apiName, apiVersion} of PREBUILT_TOOLSETS) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => createDiscoverySpecFor(apiName, apiVersion),
      } as Response);
      const configureAuthSpy = vi.spyOn(
        GoogleApiTool.prototype,
        'configureAuth',
      );

      const toolFilter = [`${apiName}_items_list`];
      const toolset = new ToolsetClass({
        clientId: `${apiName}-client-id`,
        clientSecret: `${apiName}-client-secret`,
        toolFilter,
      });

      expect(toolset.toolFilter).toEqual(toolFilter);

      const tools = await toolset.getTools();
      expect(fetchSpy).toHaveBeenCalledWith(
        `https://www.googleapis.com/discovery/v1/apis/${apiName}/${apiVersion}/rest`,
      );
      expect(tools.map((t) => t.name)).toEqual([`${apiName}_items_list`]);
      expect(configureAuthSpy).toHaveBeenCalledWith(
        `${apiName}-client-id`,
        `${apiName}-client-secret`,
      );

      fetchSpy.mockRestore();
      configureAuthSpy.mockRestore();
    }
  });

  it('forwards toolNamePrefix from each prebuilt toolset and prefixes getToolsWithPrefix', async () => {
    for (const {ToolsetClass, apiName, apiVersion} of PREBUILT_TOOLSETS) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => createDiscoverySpecFor(apiName, apiVersion),
      } as Response);

      const toolset = new ToolsetClass({toolNamePrefix: 'work'});

      expect(toolset.toolNamePrefix).toBe('work');

      const coldPrefixedTools = await toolset.getToolsWithPrefix();
      const repeatedPrefixedTools = await toolset.getToolsWithPrefix();
      const tools = await toolset.getTools();

      for (const prefixedTools of [coldPrefixedTools, repeatedPrefixedTools]) {
        expect(prefixedTools.map((t) => t.name)).toEqual([
          `work_${apiName}_items_list`,
        ]);
        expect(prefixedTools.map((t) => t._getDeclaration()?.name)).toEqual([
          `work_${apiName}_items_list`,
        ]);
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(tools.map((t) => t.name)).toEqual([`${apiName}_items_list`]);

      fetchSpy.mockRestore();
    }
  });

  it('forwards serviceAccount constructor option from each prebuilt toolset', async () => {
    const serviceAccount: ServiceAccount = {
      useDefaultCredential: true,
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    };

    for (const {ToolsetClass, apiName, apiVersion} of PREBUILT_TOOLSETS) {
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => createDiscoverySpecFor(apiName, apiVersion),
      } as Response);
      const configureSaAuthSpy = vi.spyOn(
        GoogleApiTool.prototype,
        'configureSaAuth',
      );

      const toolset = new ToolsetClass({serviceAccount});
      const tools = await toolset.getTools();

      expect(tools.map((t) => t.name)).toEqual([`${apiName}_items_list`]);
      expect(configureSaAuthSpy).toHaveBeenCalledTimes(1);
      expect(configureSaAuthSpy).toHaveBeenCalledWith(serviceAccount);

      fetchSpy.mockRestore();
      configureSaAuthSpy.mockRestore();
    }
  });

  it('forwards additionalHeaders constructor option from each prebuilt toolset', async () => {
    for (const {ToolsetClass, apiName, apiVersion} of PREBUILT_TOOLSETS) {
      const fetchSpy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify(createDiscoverySpecFor(apiName, apiVersion)),
          ),
        );
      const setDefaultHeadersSpy = vi.spyOn(
        RestApiTool.prototype,
        'setDefaultHeaders',
      );

      const additionalHeaders = {'developer-token': `${apiName}-token`};
      const toolset = new ToolsetClass({additionalHeaders});
      const tools = await toolset.getTools();

      expect(tools.map((t) => t.name)).toEqual([`${apiName}_items_list`]);
      expect(setDefaultHeadersSpy).toHaveBeenCalledTimes(1);
      expect(setDefaultHeadersSpy).toHaveBeenCalledWith(additionalHeaders);

      fetchSpy.mockRestore();
      setDefaultHeadersSpy.mockRestore();
    }
  });
});
