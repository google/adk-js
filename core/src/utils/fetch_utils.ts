/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {FetchFunction} from '../telemetry/api/instrumentation.js';
import {isIpAddress, normalizeHost} from './ssrf_guard.js';

/**
 * Largest delay `setTimeout` accepts. A larger delay overflows the signed
 * 32-bit timer value and fires at once.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Options for {@link fetchWithTimeout}. */
export interface FetchWithTimeoutOptions {
  /** Maximum time to wait for the response headers, in milliseconds. */
  timeoutMs: number;
  /**
   * The `fetch` that sends the request. Defaults to the global `fetch`, read
   * at each call.
   */
  fetchImpl?: FetchFunction;
}

/**
 * Returns a `fetch` that aborts a request whose response headers do not arrive
 * within `timeoutMs`.
 *
 * The timer stops when the wrapped `fetch` settles, so the time to read a
 * response body, a stream included, is not bounded. An abort signal the caller
 * passes still cancels the request.
 */
export function fetchWithTimeout(
  options: FetchWithTimeoutOptions,
): FetchFunction {
  const {timeoutMs, fetchImpl} = options;
  return async (input, init) => {
    const controller = new AbortController();
    const timer = setTimeout(
      () =>
        controller.abort(new Error(`Request timed out after ${timeoutMs} ms.`)),
      Math.min(timeoutMs, MAX_TIMER_DELAY_MS),
    );
    try {
      return await (fetchImpl ?? globalThis.fetch)(input, {
        ...init,
        signal: init?.signal
          ? AbortSignal.any([init.signal, controller.signal])
          : controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The Node.js transport module specifiers. They are kept in variables so that
 * a bundler that targets a browser does not try to resolve Node.js built-ins.
 */
const HTTP_MODULE = 'node:http';
const HTTPS_MODULE = 'node:https';

/** HTTP redirect statuses that `fetch` follows unless asked not to. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * The body shapes `fetchWithPinnedAddresses` accepts. This matches the DOM
 * library's `BodyInit`, which is not used by name because the lint
 * configuration defines only Node globals and its `no-undef` rule rejects it.
 */
export type PinnedBodyInit =
  | string
  | URLSearchParams
  | Blob
  | FormData
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | Uint8Array
  | DataView;

/**
 * The header shapes `fetchWithPinnedAddresses` accepts. This matches the DOM
 * library's `HeadersInit`, which is not used by name because the lint
 * configuration defines only Node globals and its `no-undef` rule rejects it.
 */
export type PinnedHeadersInit =
  Headers | Array<[string, string]> | Record<string, string>;

/** Request init for {@link fetchWithPinnedAddresses}. */
export interface PinnedFetchInit {
  /** HTTP method. Defaults to `'GET'`. */
  method?: string;
  /** Request headers. */
  headers?: PinnedHeadersInit;
  /** Request body. */
  body?: PinnedBodyInit | null;
  /** Abort signal. */
  signal?: AbortSignal | null;
  /**
   * Accepted for `fetch` compatibility but always honored as `'error'`:
   * redirect responses reject instead of being followed.
   */
  redirect?: 'error' | 'follow' | 'manual';
  /**
   * IP addresses the target hostname resolved to during SSRF validation, in
   * priority order. The transport connects to the validated addresses instead
   * of re-resolving the hostname, closing the DNS-rebinding TOCTOU window
   * between validation and connect time (single lookup uses `addresses[0]`;
   * Node Happy-Eyeballs `{all: true}` lookups receive the full list).
   * When empty (or outside Node.js), the request falls back to
   * `globalThis.fetch`.
   */
  addresses?: readonly string[];
}

/** Returns whether the current runtime can open a raw Node.js socket. */
function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    process !== null &&
    typeof process.versions?.node === 'string'
  );
}

function normalizeOutgoingHeaders(
  headers: PinnedHeadersInit | undefined,
): Record<string, string> {
  if (!headers) {
    return {};
  }
  if (headers instanceof Headers) {
    const record: Record<string, string> = {};
    headers.forEach((value, name) => {
      record[name] = value;
    });
    return record;
  }
  if (Array.isArray(headers)) {
    return Object.fromEntries(headers);
  }
  return {...headers};
}

function setHeaderIfMissing(
  headers: Record<string, string>,
  name: string,
  value: string,
): void {
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      return;
    }
  }
  headers[name] = value;
}

/**
 * Serializes a `fetch` body for `node:http`/`node:https`.
 *
 * Strings, `URLSearchParams`, and byte views map directly. Anything else
 * (`Blob`, `FormData`, streams, ...) is encoded by the platform's own
 * `Response` implementation, adopting its content type (such as the multipart
 * boundary) when the caller did not set one.
 */
async function serializeBodyForPinnedTransport(
  body: PinnedBodyInit | null | undefined,
  headers: Record<string, string>,
): Promise<string | Uint8Array | undefined> {
  if (body === null || body === undefined) {
    return undefined;
  }
  if (typeof body === 'string') {
    return body;
  }
  if (body instanceof URLSearchParams) {
    setHeaderIfMissing(
      headers,
      'content-type',
      'application/x-www-form-urlencoded;charset=UTF-8',
    );
    return body.toString();
  }
  if (body instanceof Uint8Array) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  const probe = new Response(body);
  const bytes = new Uint8Array(await probe.arrayBuffer());
  const contentType = probe.headers.get('content-type');
  if (contentType) {
    setHeaderIfMissing(headers, 'content-type', contentType);
  }
  return bytes;
}

/**
 * Fetches `input` while pinning the connection to a validated IP address.
 *
 * On Node.js with a non-empty `addresses`, the request goes out over
 * `node:http`/`node:https` with a custom `lookup` that resolves the hostname
 * only to the validated addresses (single lookup uses `addresses[0]`; `{all:
 * true}` lookups receive the full validated list). The original hostname stays on the wire as the
 * `Host` header and the TLS `servername`, so virtual hosting and certificate
 * verification behave exactly as with `fetch`. Redirect responses (`301`,
 * `302`, `303`, `307`, `308`) reject with a `TypeError`, matching
 * `redirect: 'error'`; any other `redirect` value in `init` is overridden.
 *
 * IP literals need no pinning (there is no hostname to re-resolve), and
 * non-Node runtimes cannot open raw sockets, so both fall back to
 * `globalThis.fetch` with `redirect: 'error'`.
 */
export async function fetchWithPinnedAddresses(
  input: string | URL,
  init?: PinnedFetchInit,
): Promise<Response> {
  const {addresses, ...requestInit} = init ?? {};
  const target = new URL(typeof input === 'string' ? input : input.href);
  if (
    !addresses ||
    addresses.length === 0 ||
    !isNodeRuntime() ||
    typeof window !== 'undefined' ||
    isIpAddress(normalizeHost(target.hostname))
  ) {
    return globalThis.fetch(input, {
      ...requestInit,
      redirect: 'error',
    } as Parameters<typeof globalThis.fetch>[1]);
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new TypeError(`Unsupported URL protocol: ${target.protocol}`);
  }
  const pinned = addresses[0];
  const familyFor = (ip: string): number => (ip.includes(':') ? 6 : 4);
  const family = familyFor(pinned);
  const isHttps = target.protocol === 'https:';
  const transport = (
    isHttps ? await import(HTTPS_MODULE) : await import(HTTP_MODULE)
  ) as typeof import('node:http');
  const headers = normalizeOutgoingHeaders(requestInit.headers);
  const body = await serializeBodyForPinnedTransport(requestInit.body, headers);
  return await new Promise<Response>((resolve, reject) => {
    // Node 22+ uses Happy Eyeballs (`autoSelectFamily`) and invokes a custom
    // `lookup` with `{all: true}`, expecting the callback in
    // `(err, addresses: [{address, family}])` form. A single-address callback
    // there throws `ERR_INVALID_IP_ADDRESS` before connecting. Serve both
    // overloads from the validated addresses: the full list when all are
    // requested, otherwise the first (highest-priority) address.
    const lookup = (
      _hostname: string,
      options: unknown,
      callback: (
        err: Error | null,
        address: string | Array<{address: string; family: number}>,
        family?: number,
      ) => void,
    ): void => {
      const requestAll =
        typeof options === 'object' &&
        options !== null &&
        (options as {all?: unknown}).all === true;
      if (requestAll) {
        callback(
          null,
          addresses.map((address) => ({
            address,
            family: familyFor(address),
          })),
        );
      } else {
        callback(null, pinned, family);
      }
    };
    const req = transport.request(
      {
        protocol: target.protocol,
        hostname: normalizeHost(target.hostname),
        port: target.port ? Number(target.port) : isHttps ? 443 : 80,
        path: `${target.pathname}${target.search}`,
        method: requestInit.method ?? 'GET',
        headers,
        lookup: lookup as typeof import('node:dns').lookup,
        signal: requestInit.signal ?? undefined,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (REDIRECT_STATUSES.has(status)) {
          res.resume();
          reject(
            new TypeError(
              `fetch failed: received redirect status ${status} with redirect mode "error".`,
            ),
          );
          return;
        }
        const chunks: Uint8Array[] = [];
        res.on('data', (chunk: Uint8Array) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          try {
            const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
            const bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              bytes.set(chunk, offset);
              offset += chunk.length;
            }
            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value === undefined) {
                continue;
              }
              if (Array.isArray(value)) {
                for (const item of value) {
                  responseHeaders.append(name, item);
                }
              } else {
                responseHeaders.set(name, value);
              }
            }
            resolve(
              new Response(total === 0 ? null : bytes, {
                status,
                statusText: res.statusMessage ?? '',
                headers: responseHeaders,
              }),
            );
          } catch (err) {
            reject(err);
          }
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    if (body === undefined) {
      req.end();
    } else {
      req.end(body);
    }
  });
}
