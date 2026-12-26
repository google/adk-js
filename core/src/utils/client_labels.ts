/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {AsyncLocalStorage} from 'node:async_hooks';
import {version} from '../version.js';
import {isBrowser} from './env_aware_utils.js';

const ADK_LABEL = 'google-adk';
const LANGUAGE_LABEL = 'gl-typescript';
const AGENT_ENGINE_TELEMETRY_TAG = 'remote_reasoning_engine';
const AGENT_ENGINE_TELEMETRY_ENV_VARIABLE_NAME = 'GOOGLE_CLOUD_AGENT_ENGINE_ID';

/**
 * The header shapes that `fetch` accepts. This matches the DOM library's
 * `HeadersInit`, which is not used by name because the lint configuration
 * defines only Node globals and its `no-undef` rule rejects it.
 */
export type HeadersInput =
  Headers | Array<[string, string]> | Record<string, string>;

const clientLabelLocalStorage = new AsyncLocalStorage<string>();

const USER_AGENT_PATTERNS = [
  ['Edge', /(?:Edg|Edge|EdgA)\/([0-9.]+)/i],
  ['Firefox', /(?:Firefox|FxiOS)\/([0-9.]+)/i],
  ['Chrome', /(?:Chrome|CriOS)\/([0-9.]+)/i],
  ['Safari', /Version\/([0-9.]+).*Safari/i],
] as const;

export function parseUserAgent(userAgent: string): string {
  if (!userAgent) {
    return 'Browser';
  }

  for (const [name, regex] of USER_AGENT_PATTERNS) {
    const match = userAgent.match(regex);
    if (match) {
      return `${name}/${match[1]}`;
    }
  }

  return 'Browser';
}

function getDefaultLabels(options?: {
  readonly excludeRuntimeTag?: boolean;
}): string[] {
  let frameworkLabel = `${ADK_LABEL}/${version}`;

  if (
    !options?.excludeRuntimeTag &&
    !isBrowser() &&
    process.env[AGENT_ENGINE_TELEMETRY_ENV_VARIABLE_NAME]
  ) {
    frameworkLabel = `${frameworkLabel}+${AGENT_ENGINE_TELEMETRY_TAG}`;
  }

  const languageLabelDetail = isBrowser()
    ? // eslint-disable-next-line no-undef
      parseUserAgent(window.navigator.userAgent)
    : process.version;

  const languageLabel = `${LANGUAGE_LABEL}/${languageLabelDetail}`;
  return [frameworkLabel, languageLabel];
}

/**
 * Client label attached to model calls made during evaluation runs.
 */
export const EVAL_CLIENT_LABEL = `google-adk-eval/${version}`;

/**
 * Returns the client label for calls made by a classifier, such as `'llm'`.
 *
 * @param kind Identifier for the classifier implementation.
 * @return The formatted classifier client label token.
 */
export function classifierClientLabel(kind: string): string {
  return `google-adk-classifier/${version}+${kind}`;
}

/**
 * Runs the given callback within a context that has the specified client label.
 * All LLM calls made within this callback will include the client label in their tracking headers.
 *
 * @param clientLabel The custom client label to apply.
 * @param callback The callback function to execute.
 * @return The result of the callback.
 */
export function runWithClientLabel<R>(
  clientLabel: string,
  callback: () => R,
): R {
  if (typeof clientLabel !== 'string' || clientLabel.trim() === '') {
    throw new Error('Client label must be a non-empty string.');
  }

  return clientLabelLocalStorage.run(clientLabel, callback);
}

/**
 * Runs `callback` with `clientLabel` unless an outer client label is already
 * active in the current async context.
 *
 * @param clientLabel The fallback client label to apply when none is active.
 * @param callback The callback function to execute.
 * @return The result of the callback.
 */
export function runWithDefaultClientLabel<R>(
  clientLabel: string,
  callback: () => R,
): R {
  if (clientLabelLocalStorage.getStore() !== undefined) {
    return callback();
  }
  return runWithClientLabel(clientLabel, callback);
}

/**
 * Returns the current list of client labels that can be added to HTTP Headers.
 *
 * @param options Optional settings controlling which labels are included.
 * @param options.excludeRuntimeTag Whether to omit the hosting runtime suffix.
 *     Pass `true` for requests that do not target a Google API endpoint.
 */
export function getClientLabels(options?: {
  readonly excludeRuntimeTag?: boolean;
}): string[] {
  const labels = getDefaultLabels(options);
  const contextLabel = clientLabelLocalStorage.getStore();
  if (contextLabel) {
    labels.push(contextLabel);
  }
  return labels;
}

/**
 * Returns the HTTP headers that identify a request as coming from ADK.
 *
 * Both headers carry the current client labels, including a label set with
 * {@link runWithClientLabel} when called inside that context.
 *
 * @param options Optional settings controlling which labels are included.
 * @param options.excludeRuntimeTag Whether to omit the hosting runtime suffix.
 *     Pass `true` for requests that do not target a Google API endpoint.
 */
export function getTrackingHeaders(options?: {
  readonly excludeRuntimeTag?: boolean;
}): Record<string, string> {
  const headerValue = getClientLabels(options).join(' ');
  return {
    'x-goog-api-client': headerValue,
    'user-agent': headerValue,
  };
}

function isHeaders(
  headers: Headers | Record<string, string>,
): headers is Headers {
  return typeof headers.forEach === 'function';
}

/**
 * Lists the name and value pairs of `headers`, in any `HeadersInit` shape.
 *
 * Names keep the caller's casing, except for a `Headers` object, which stores
 * them in lower case.
 */
export function headerEntries(headers?: HeadersInput): Array<[string, string]> {
  if (!headers) {
    return [];
  }
  if (Array.isArray(headers)) {
    return headers.map(([name, value]) => [name, value]);
  }
  if (isHeaders(headers)) {
    const entries: Array<[string, string]> = [];
    headers.forEach((value, name) => {
      entries.push([name, value]);
    });
    return entries;
  }
  return Object.entries(headers);
}

/**
 * Returns a copy of `headers` with the ADK tracking headers merged in.
 *
 * HTTP header names are case-insensitive, so a caller's `User-Agent` or
 * `X-Goog-Api-Client` in any casing is folded onto the lower-case name and the
 * header is sent once. For each tracking header, the ADK tokens come first,
 * followed by every caller token that is not already present. Caller values
 * are split on whitespace and empty tokens are dropped; adk-python splits on a
 * single space, so the two differ only for values with repeated or non-space
 * whitespace. Commas are not treated as separators, so a `Headers` object that
 * joined two values of one header with `, ` keeps the comma on the first
 * token. Other repeated header names use the platform `Headers` semantics;
 * for example, repeated `Cookie` values are joined with `; `.
 *
 * The input is never mutated.
 *
 * @param headers The caller's headers, in any `HeadersInit` shape.
 * @param trackingHeaders Base tracking headers to merge first; defaults to
 *     {@link getTrackingHeaders}.
 * @return A new plain object with the merged headers.
 */
export function mergeTrackingHeaders(
  headers?: HeadersInput,
  trackingHeaders: Record<string, string> = getTrackingHeaders(),
): Record<string, string> {
  const normalizedTrackingHeaders = new Map<string, string[]>();
  for (const [name, trackingValue] of Object.entries(trackingHeaders)) {
    const lowerName = name.toLowerCase();
    const tokens = normalizedTrackingHeaders.get(lowerName) ?? [];
    for (const token of trackingValue.split(/\s+/)) {
      if (token && !tokens.includes(token)) {
        tokens.push(token);
      }
    }
    normalizedTrackingHeaders.set(lowerName, tokens);
  }

  const otherHeaders = new Headers();
  const originalNames = new Map<string, string>();
  const callerValues = new Map<string, string[]>();

  for (const [name, value] of headerEntries(headers)) {
    const lowerName = name.toLowerCase();
    if (normalizedTrackingHeaders.has(lowerName)) {
      callerValues.set(lowerName, [
        ...(callerValues.get(lowerName) ?? []),
        value,
      ]);
    } else {
      if (!originalNames.has(lowerName)) {
        originalNames.set(lowerName, name);
      }
      otherHeaders.append(name, value);
    }
  }

  const mergedEntries = new Map<string, string>();
  otherHeaders.forEach((value, name) => {
    const key = originalNames.get(name) ?? name;
    const existing = mergedEntries.get(key);
    mergedEntries.set(
      key,
      existing !== undefined ? `${existing}, ${value}` : value,
    );
  });

  const merged = Object.fromEntries(mergedEntries) as Record<string, string>;

  for (const [name, baseTokens] of normalizedTrackingHeaders) {
    const tokens = [...baseTokens];
    for (const value of callerValues.get(name) ?? []) {
      for (const token of value.split(/\s+/)) {
        if (token && !tokens.includes(token)) {
          tokens.push(token);
        }
      }
    }
    merged[name] = tokens.join(' ');
  }

  return merged;
}
