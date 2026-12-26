/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

const URI_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*$/;

function redactUnparseableUri(uri: string): string {
  const schemeEnd = uri.indexOf('://');
  if (schemeEnd === -1) {
    return '<unparseable URI, redacted>';
  }
  const scheme = uri.slice(0, schemeEnd);
  return URI_SCHEME_PATTERN.test(scheme)
    ? `${scheme}://<unparseable URI, redacted>`
    : '<unparseable URI, redacted>';
}

/**
 * Redacts credentials and query parameter values and strips fragments from a
 * URI so it can be safely included in error messages and logs.
 *
 * @param uri The URI to redact credentials from.
 * @returns The redacted URI string.
 */
export function redactUriPassword(uri: string): string {
  if (uri.includes('\r') || uri.includes('\n')) {
    return redactUnparseableUri(uri);
  }

  try {
    const url = new URL(uri);
    let redacted = false;

    if (url.password) {
      url.password = '***';
      redacted = true;
    } else if (url.username) {
      url.username = '***';
      redacted = true;
    }

    for (const name of new Set(url.searchParams.keys())) {
      url.searchParams.set(name, '***');
      redacted = true;
    }

    if (url.hash) {
      url.hash = '';
      redacted = true;
    }

    return redacted ? url.toString() : uri;
  } catch {
    return redactUnparseableUri(uri);
  }
}
