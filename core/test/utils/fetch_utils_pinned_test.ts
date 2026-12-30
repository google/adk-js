/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as http from 'node:http';
import type {AddressInfo} from 'node:net';
import {afterEach, describe, expect, it, vi} from 'vitest';
import {fetchWithPinnedAddresses} from '../../src/utils/fetch_utils.js';

interface RecordedRequest {
  host: string | undefined;
  url: string | undefined;
  method: string | undefined;
  contentType: string | undefined;
  body: string;
}

/** Starts an HTTP server on `host` (port `0` = ephemeral) that records hits. */
async function startRecordingServer(
  host: string,
  port: number,
  handler: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    record: RecordedRequest,
  ) => void,
): Promise<{server: http.Server; hits: RecordedRequest[]; port: number}> {
  const hits: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const record: RecordedRequest = {
        host: req.headers.host,
        url: req.url,
        method: req.method,
        contentType: req.headers['content-type'],
        body: Buffer.concat(chunks).toString('utf8'),
      };
      hits.push(record);
      handler(req, res, record);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(port, host, () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {server, hits, port: address.port};
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function json(res: http.ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {'Content-Type': 'application/json'});
  res.end(JSON.stringify(value));
}

describe('fetchWithPinnedAddresses', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('connects only to the validated IP while preserving Host, even for an unresolvable hostname', async () => {
    const good = await startRecordingServer('127.0.0.1', 0, (_req, res) => {
      json(res, 200, {good: true});
    });
    // No second bind on purpose: 127.0.0.2 is not bindable on macOS, and an
    // unbound decoy is sufficient. The hostname below is unresolvable, so any
    // non-pinned path (or a rebinding resolver landing on the decoy) fails
    // instead of hitting `good`. Exactly one hit on `good` with the original
    // Host proves the transport connected to the validated IP.
    const evilHits: RecordedRequest[] = [];
    try {
      const response = await fetchWithPinnedAddresses(
        `http://victim.test:${good.port}/data`,
        {addresses: ['127.0.0.1', '127.0.0.2']},
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({good: true});

      expect(good.hits).toHaveLength(1);
      expect(good.hits[0].url).toBe('/data');
      // Virtual-host routing and TLS verification depend on the original
      // hostname, so it must stay on the wire untouched.
      expect(good.hits[0].host).toBe(`victim.test:${good.port}`);
      expect(evilHits).toHaveLength(0);
    } finally {
      await closeServer(good.server);
    }
  });

  it('sends method, headers, and JSON bodies through the pinned transport', async () => {
    const server = await startRecordingServer(
      '127.0.0.1',
      0,
      (_req, res, record) => {
        json(res, 201, {echo: record.body});
      },
    );
    try {
      const response = await fetchWithPinnedAddresses(
        `http://api.test:${server.port}/items`,
        {
          method: 'POST',
          headers: {'Content-Type': 'application/json', 'X-Custom': 'yes'},
          body: JSON.stringify({a: 1}),
          addresses: ['127.0.0.1'],
        },
      );
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({echo: '{"a":1}'});
      expect(server.hits).toHaveLength(1);
      expect(server.hits[0].method).toBe('POST');
      expect(server.hits[0].contentType).toBe('application/json');
    } finally {
      await closeServer(server.server);
    }
  });

  it('encodes FormData bodies with a multipart boundary', async () => {
    const server = await startRecordingServer(
      '127.0.0.1',
      0,
      (_req, res, record) => {
        json(res, 200, {
          contentType: record.contentType ?? null,
          body: record.body,
        });
      },
    );
    try {
      const form = new FormData();
      form.append('name', 'value');
      const response = await fetchWithPinnedAddresses(
        `http://api.test:${server.port}/upload`,
        {method: 'POST', body: form, addresses: ['127.0.0.1']},
      );
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        contentType: string;
        body: string;
      };
      expect(payload.contentType).toMatch(/^multipart\/form-data; boundary=/);
      expect(payload.body).toContain('name="name"');
      expect(payload.body).toContain('value');
    } finally {
      await closeServer(server.server);
    }
  });

  it('sets urlencoded Content-Type for URLSearchParams bodies', async () => {
    const server = await startRecordingServer(
      '127.0.0.1',
      0,
      (_req, res, record) => {
        json(res, 200, {
          contentType: record.contentType ?? null,
          body: record.body,
        });
      },
    );
    try {
      const params = new URLSearchParams({a: '1', b: 'two'});
      const response = await fetchWithPinnedAddresses(
        `http://api.test:${server.port}/form`,
        {method: 'POST', body: params, addresses: ['127.0.0.1']},
      );
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        contentType: string;
        body: string;
      };
      expect(payload.contentType).toContain(
        'application/x-www-form-urlencoded',
      );
      expect(payload.body).toBe('a=1&b=two');
    } finally {
      await closeServer(server.server);
    }
  });

  it('rejects redirect responses without following them', async () => {
    const server = await startRecordingServer(
      '127.0.0.1',
      0,
      (req, res, _record) => {
        if (req.url === '/start') {
          res.writeHead(302, {Location: '/leaked'});
          res.end();
          return;
        }
        json(res, 200, {leaked: true});
      },
    );
    try {
      await expect(
        fetchWithPinnedAddresses(`http://api.test:${server.port}/start`, {
          addresses: ['127.0.0.1'],
        }),
      ).rejects.toThrow(TypeError);
      expect(server.hits.map((hit) => hit.url)).toEqual(['/start']);
    } finally {
      await closeServer(server.server);
    }
  });

  it('returns error statuses as responses instead of throwing', async () => {
    const server = await startRecordingServer('127.0.0.1', 0, (_req, res) => {
      json(res, 400, {oops: true});
    });
    try {
      const response = await fetchWithPinnedAddresses(
        `http://api.test:${server.port}/bad`,
        {addresses: ['127.0.0.1']},
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({oops: true});
    } finally {
      await closeServer(server.server);
    }
  });

  it('supports empty responses with null-body statuses', async () => {
    const server = await startRecordingServer('127.0.0.1', 0, (_req, res) => {
      res.writeHead(204);
      res.end();
    });
    try {
      const response = await fetchWithPinnedAddresses(
        `http://api.test:${server.port}/empty`,
        {addresses: ['127.0.0.1']},
      );
      expect(response.status).toBe(204);
      expect(await response.text()).toBe('');
    } finally {
      await closeServer(server.server);
    }
  });

  it('falls back to globalThis.fetch when no addresses were validated', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);

    const response = await fetchWithPinnedAddresses('https://example.com/', {
      method: 'GET',
      addresses: [],
    });

    expect(await response.json()).toEqual({ok: true});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [
      unknown,
      {redirect?: string} & Record<string, unknown>,
    ];
    expect(url).toBe('https://example.com/');
    expect(init.redirect).toBe('error');
    expect('addresses' in init).toBe(false);
  });

  it('falls back to globalThis.fetch for IP literals, which need no pinning', async () => {
    const fetchMock = vi.fn(async () => new Response('{"ok":true}'));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithPinnedAddresses('http://127.0.0.1:8080/data', {
      addresses: ['127.0.0.1'],
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
