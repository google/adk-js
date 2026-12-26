/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';
import {redactUriPassword} from '../../src/utils/redact_uri.js';

describe('redactUriPassword', () => {
  it('redacts password and username-only userinfo from URIs', () => {
    expect(redactUriPassword('postgres://user:pass@db.host:5432/mydb')).toBe(
      'postgres://user:***@db.host:5432/mydb',
    );
    expect(redactUriPassword('https://secret-token@example.com/api')).toBe(
      'https://***@example.com/api',
    );
  });

  it('redacts all query parameter values', () => {
    expect(
      redactUriPassword('https://example.com/api?access_token=secret_token'),
    ).toBe('https://example.com/api?access_token=***');

    expect(
      redactUriPassword('https://example.com/api?password=my_password'),
    ).toBe('https://example.com/api?password=***');

    expect(
      redactUriPassword(
        'https://example.com/api?key=abc&token=xyz&sig=123&X-Goog-Signature=456&mode=ro',
      ),
    ).toBe(
      'https://example.com/api?key=***&token=***&sig=***&X-Goog-Signature=***&mode=***',
    );
  });

  it('leaves safe URIs unchanged', () => {
    expect(redactUriPassword('memory://')).toBe('memory://');
    expect(redactUriPassword('rag://my-corpus')).toBe('rag://my-corpus');
    expect(redactUriPassword('agentengine://my-engine')).toBe(
      'agentengine://my-engine',
    );
  });

  it('handles unparseable and CRLF URIs safely while preserving valid schemes', () => {
    const r = (u: string) => redactUriPassword(u);
    const red = '<unparseable URI, redacted>';
    expect(r('postgres://user:pass@ db.host/mydb')).toBe(`postgres://${red}`);
    expect(r('not a uri with secret')).toBe(red);
    expect(r('/secret/path?next=https://example.com')).toBe(red);
    expect(r('not a scheme://user:pass@host')).toBe(red);
    expect(r('bad\r\nscheme://user:pass@host')).toBe(red);
    expect(r('postgres://user:pass@host/db\r\nInjected')).toBe(
      `postgres://${red}`,
    );
    expect(r('https://example.com/path\r\nInjected')).toBe(`https://${red}`);
  });

  it('strips URI fragments', () => {
    expect(
      redactUriPassword('https://example.com/api#access_token=secret'),
    ).toBe('https://example.com/api');
    expect(
      redactUriPassword(
        'postgres://user:pass@db.host:5432/mydb?ssl=true#secret',
      ),
    ).toBe('postgres://user:***@db.host:5432/mydb?ssl=***');
    expect(redactUriPassword('agentengine://my-engine#secret')).toBe(
      'agentengine://my-engine',
    );
  });
});
