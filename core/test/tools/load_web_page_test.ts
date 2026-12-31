/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {LookupAddress, LookupAllOptions} from 'node:dns';

import {FunctionTool, LOAD_WEB_PAGE, loadWebPage} from '@google/adk';
import {afterEach, beforeEach, describe, expect, it, Mock, vi} from 'vitest';

/**
 * `lookup` is overloaded and its last overload resolves to a single
 * `LookupAddress`, so the mock is declared with the `{all: true}` signature the
 * implementation actually calls; `mockResolvedValue` then accepts the array.
 */
const {lookupMock} = vi.hoisted(() => ({
  lookupMock:
    vi.fn<
      (hostname: string, options: LookupAllOptions) => Promise<LookupAddress[]>
    >(),
}));

vi.mock('node:dns/promises', () => ({
  lookup: lookupMock,
}));

/**
 * Builds a response for the stubbed global `fetch`. The body is single-use, so
 * a test that fetches more than once must build a fresh one per call.
 */
function htmlResponse(body: string, status = 200): Response {
  return new Response(body, {status});
}

/** Resolves any hostname to the given IP list for the DNS `lookup` mock. */
function resolveTo(...addresses: string[]): void {
  lookupMock.mockResolvedValue(
    addresses.map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    })),
  );
}

describe('loadWebPage', () => {
  let fetchMock: Mock;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(
      new AbortController().signal,
    );
    lookupMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('scheme and hostname rejection (no network)', () => {
    it('rejects non-http(s) schemes without resolving or fetching', async () => {
      const result = await loadWebPage('file:///etc/passwd');

      expect(result).toBe('Failed to fetch url: file:///etc/passwd');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('rejects malformed URLs', async () => {
      const result = await loadWebPage('not a url');

      expect(result).toBe('Failed to fetch url: not a url');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects the localhost hostname', async () => {
      const result = await loadWebPage('http://localhost:8080/');

      expect(result).toBe('Failed to fetch url: http://localhost:8080/');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('rejects *.localhost hostnames', async () => {
      const result = await loadWebPage('http://api.localhost./');

      expect(result).toBe('Failed to fetch url: http://api.localhost./');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.goog/',
      'http://sub.metadata.goog/',
      'http://metadata/',
      'http://metadata./',
      'https://intranet.corp.internal/',
      'http://printer.local/',
      'https://PRINTER.LOCAL./',
    ])(
      'rejects cloud-metadata and .local/.internal hostname %s lexically without calling DNS',
      async (url) => {
        const result = await loadWebPage(url);

        expect(result).toBe(`Failed to fetch url: ${url}`);
        expect(lookupMock).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
      },
    );
  });

  describe('SSRF IP rejection', () => {
    it('rejects loopback IPv4 literals without a DNS lookup', async () => {
      const url =
        'http://127.0.0.1:19876/latest/meta-data/iam/security-credentials/';

      const result = await loadWebPage(url);

      expect(result).toBe(`Failed to fetch url: ${url}`);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('rejects shared address space (CGNAT) IPv4 literals', async () => {
      const result = await loadWebPage('http://100.64.0.1/internal');

      expect(result).toBe('Failed to fetch url: http://100.64.0.1/internal');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it.each([
      'http://10.1.2.3/',
      'http://172.16.5.4/',
      'http://192.168.1.1/',
      'http://169.254.169.254/',
      'http://0.0.0.0/',
      'http://192.0.2.5/',
      'http://198.18.0.1/',
      'http://224.0.0.1/',
      'http://240.0.0.1/',
    ])('rejects non-global IPv4 literal %s', async (url) => {
      const result = await loadWebPage(url);

      expect(result).toBe(`Failed to fetch url: ${url}`);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects a private IP discovered via DNS resolution', async () => {
      resolveTo('169.254.169.254');

      const url = 'http://private-target.example/computeMetadata/v1/';
      const result = await loadWebPage(url);

      expect(result).toBe(`Failed to fetch url: ${url}`);
      expect(lookupMock).toHaveBeenCalledWith('private-target.example', {
        all: true,
      });
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects when any of several resolved addresses is non-global', async () => {
      resolveTo('93.184.216.34', '10.0.0.5');

      const result = await loadWebPage('http://mixed.example/');

      expect(result).toBe('Failed to fetch url: http://mixed.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails closed when DNS resolves to an unparseable address', async () => {
      resolveTo('not-an-ip');

      const result = await loadWebPage('http://weird.example/');

      expect(result).toBe('Failed to fetch url: http://weird.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails closed when DNS resolves to an out-of-range IPv4', async () => {
      resolveTo('1.2.3.999');

      const result = await loadWebPage('http://weird.example/');

      expect(result).toBe('Failed to fetch url: http://weird.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails when DNS resolution returns no addresses', async () => {
      lookupMock.mockResolvedValue([]);

      const result = await loadWebPage('http://empty.example/');

      expect(result).toBe('Failed to fetch url: http://empty.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('fails when DNS resolution throws', async () => {
      lookupMock.mockRejectedValue(new Error('ENOTFOUND'));

      const result = await loadWebPage('http://missing.example/');

      expect(result).toBe('Failed to fetch url: http://missing.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects IPv6 loopback literals', async () => {
      const result = await loadWebPage('http://[::1]/');

      expect(result).toBe('Failed to fetch url: http://[::1]/');
      expect(fetchMock).not.toHaveBeenCalled();
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it.each([
      'http://[fe80::1]/',
      'http://[fc00::1]/',
      'http://[ff02::1]/',
      'http://[2001:db8::1]/',
      'http://[::]/',
    ])('rejects non-global IPv6 literal %s', async (url) => {
      const result = await loadWebPage(url);

      expect(result).toBe(`Failed to fetch url: ${url}`);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('rejects an IPv4-mapped IPv6 address pointing at a private IP', async () => {
      resolveTo('::ffff:127.0.0.1');

      const result = await loadWebPage('http://mapped.example/');

      expect(result).toBe('Failed to fetch url: http://mapped.example/');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('successful fetch and text extraction', () => {
    it('extracts readable text and drops short lines', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<html><body><p>This page has enough words to keep.</p>' +
            '<p>tiny</p></body></html>',
        ),
      );

      const result = await loadWebPage('https://example.com/search?q=adk');

      expect(result).toBe('This page has enough words to keep.');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [requestedUrl, init] = fetchMock.mock.calls[0];
      expect(requestedUrl).toBe('https://example.com/search?q=adk');
      expect(init).toMatchObject({redirect: 'manual'});
    });

    it('strips <script> and <style> blocks and decodes entities', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<html><head><style>.a{color:red}</style>' +
            '<script>var secret = "do not leak this";</script></head>' +
            '<body><!-- a comment that should vanish -->' +
            '<p>Fish &amp; chips are quite tasty today</p></body></html>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('Fish & chips are quite tasty today');
      expect(result).not.toContain('secret');
      expect(result).not.toContain('color:red');
      expect(result).not.toContain('comment');
    });

    it('strips <script> and <style> blocks with ASCII whitespace in end tags', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<html><head>' +
            '<style>.a { color: red; margin: 0 0 0 0; }</style >' +
            '<STYLE>.b { color: blue; padding: 0 0 0 0; }</STYLE\t\n\f\r >' +
            '<script>const one = "do not leak first";</script >' +
            '<SCRIPT type="module">const two = "do not leak second";</SCRIPT\t\n\f\r >' +
            '</head><body><p>Only these visible words remain.</p></body></html>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('Only these visible words remain.');
    });

    it('does not treat non-ASCII whitespace or vertical tab as end-tag whitespace', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<script>const nbspText = "stays outside standard closer";</script\u00a0>' +
            '<style>body { content: "vertical tab stays literal"; }</style\v>' +
            '<p>Trailing visible sentence stays intact.</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toContain('nbspText');
      expect(result).toContain('vertical tab stays literal');
      expect(result).toContain('Trailing visible sentence stays intact.');
    });

    it('preserves text in prefixed custom elements before spaced script/style closers', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<script-widget><p>Custom script widget text stays visible.</p></script-widget>' +
            '<script>const hidden = "should not appear here";</script >' +
            '<style-guide><p>Custom style guide text stays visible.</p></style-guide>' +
            '<style>body { color: black; margin: 1px 2px 3px 4px; }</style\t>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe(
        'Custom script widget text stays visible.\n' +
          'Custom style guide text stays visible.',
      );
    });

    it('continues stripping script and style blocks whose opener ends with />', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<script type="text/plain"/>These inline script words are stripped.</script>' +
            '<style />body { color: black; padding: 0 0 0 0; }</style>' +
            '<p>These final words stay visible.</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('These final words stay visible.');
    });

    it('allows a global IPv6 literal target', async () => {
      fetchMock.mockResolvedValue(
        htmlResponse('<p>The quick brown fox jumped over here</p>'),
      );

      const result = await loadWebPage('http://[2606:4700:4700::1111]/');

      expect(result).toBe('The quick brown fox jumped over here');
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(lookupMock).not.toHaveBeenCalled();
    });

    it('allows a global IPv6 address resolved via DNS (full form)', async () => {
      resolveTo('2606:4700:4700:0:0:0:0:1111');
      fetchMock.mockResolvedValue(
        htmlResponse('<p>The quick brown fox jumped over here</p>'),
      );

      const result = await loadWebPage('http://ipv6.example/');

      expect(result).toBe('The quick brown fox jumped over here');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('allows an IPv4-mapped IPv6 address pointing at a public IP', async () => {
      resolveTo('::ffff:93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse('<p>The quick brown fox jumped over here</p>'),
      );

      const result = await loadWebPage('http://mapped-public.example/');

      expect(result).toBe('The quick brown fox jumped over here');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('decodes decimal and hexadecimal numeric HTML character references', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<p>It&#8217;s &#x2019; &#8212; &#39; &#x27; &#0039; &#x0027; ' +
            '&#X27; &#169; &#128512; &#x1F600; &#65 &#x41</p>' +
            '<p>one&#32;two&#32;three&#32;four</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe(
        "It\u2019s \u2019 \u2014 ' ' ' ' ' \u00a9 \u{1f600} \u{1f600} A A\n" +
          'one two three four',
      );
    });

    it('remaps HTML C1 numeric character references (0x80..0x9f) per Windows-1252', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<p>Price &#128;5 &#x80;6 it&#146;s &#x92; &#151; raw &#129;</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('Price €5 €6 it’s ’ — raw \u0081');
    });

    it('replaces invalid, surrogate, and out-of-range numeric references with U+FFFD', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          `<p>bad &#0; &#xD800; &#xDFFF; &#1114112; &#x110000; &#${'9'.repeat(400)}; ` +
            'ok &#xD7FF; &#xE000; &#x10FFFF; literal &#; &#x; &#X;</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe(
        'bad \ufffd \ufffd \ufffd \ufffd \ufffd \ufffd ' +
          'ok \ud7ff \ue000 \u{10ffff} literal &#; &#x; &#X;',
      );
    });

    it('decodes entities in a single pass without double-decoding', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<p>&amp;#39; &amp;#8217; &amp;lt; &#38;lt; &#x26;#39; ' +
            '&quot;ok&quot;&nbsp;x &mdash; &unknown;</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe(
        '&#39; &#8217; &lt; &lt; &#39; "ok" x &mdash; &unknown;',
      );
    });

    it('recovers unterminated numeric references while preserving escaped ampersands', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse('<p>foo&#32bar and foo&amp;#32bar stay visible</p>'),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('foo bar and foo&#32bar stay visible');
    });

    it('applies line filtering after decoding numeric NBSP and LF references', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse(
          '<p>one&#32;two&#160;three&#32;four&#10;' +
            'short line&#10;' +
            'alpha beta gamma delta</p>',
        ),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('one two\u00a0three four\nalpha beta gamma delta');
    });

    it('returns an empty string when no line has enough words', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(htmlResponse('<p>too short</p>'));

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('');
    });

    it.each([
      [
        'chinese',
        '<html><body><nav>首页</nav>' +
          '<p>2024款Model Y补贴后起售价为24.99万元。</p></body></html>',
        '2024款Model Y补贴后起售价为24.99万元。',
      ],
      [
        'japanese',
        '<html><body><nav>ホーム</nav>' +
          '<p>今月の注文分は4週間後に納車が始まります。</p></body></html>',
        '今月の注文分は4週間後に納車が始まります。',
      ],
    ])(
      'keeps %s lines, which are written without spaces',
      async (_, html, expected) => {
        resolveTo('93.184.216.34');
        fetchMock.mockResolvedValue(htmlResponse(html));

        expect(await loadWebPage('https://example.com/')).toBe(expected);
      },
    );

    it.each([
      // Each letter of an unspaced script counts as a word.
      ['本月下单的车辆预计四周后开始交付。', true],
      ['会员中心', true],
      ['สวัสดีครับ', true],
      ['首页', false],
      ['ホーム', false],
      ['ﾎｰﾑ', false],
      ['𠮷𠮟', false],
      // A full stop or a combining mark after those letters is not a word.
      ['ホーム。', false],
      ['你好吗。', false],
      ['สวัส', false],
      // Runs between those letters count once if they hold a letter or digit.
      ['2024款Model', false],
      ['2024款Model Y价', true],
      // Punctuation-only tokens in spaced text still count as words.
      ['- Home -', false],
      ['- Home - About', true],
    ])('keeps the line %j: %s', async (line, kept) => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(htmlResponse(`<p>${line}</p>`));

      expect(await loadWebPage('https://example.com/')).toBe(kept ? line : '');
    });
  });

  describe('response and transport failures', () => {
    it.each([301, 302, 404, 500])(
      'returns the failure string for non-200 status %i',
      async (status) => {
        resolveTo('93.184.216.34');
        fetchMock.mockResolvedValue(
          htmlResponse('<p>ignored body here</p>', status),
        );

        const result = await loadWebPage('https://example.com/');

        expect(result).toBe('Failed to fetch url: https://example.com/');
      },
    );

    it('returns the failure string when the request times out', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockRejectedValue(
        new DOMException('The operation timed out.', 'TimeoutError'),
      );

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('Failed to fetch url: https://example.com/');
    });

    it('returns the failure string on a network error', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockRejectedValue(new TypeError('network failure'));

      const result = await loadWebPage('https://example.com/');

      expect(result).toBe('Failed to fetch url: https://example.com/');
    });
  });

  describe('timeout configuration', () => {
    it('uses the 30s default and honors an override', async () => {
      resolveTo('93.184.216.34');
      // This test fetches twice, so each call needs its own unread body.
      fetchMock.mockImplementation(async () =>
        htmlResponse('<p>enough words to be kept here</p>'),
      );

      await loadWebPage('https://example.com/');
      expect(vi.mocked(AbortSignal.timeout)).toHaveBeenLastCalledWith(30_000);

      await loadWebPage('https://example.com/', {timeoutMs: 5000});
      expect(vi.mocked(AbortSignal.timeout)).toHaveBeenLastCalledWith(5000);
    });

    it('falls back to the default when options omit timeoutMs', async () => {
      resolveTo('93.184.216.34');
      fetchMock.mockResolvedValue(
        htmlResponse('<p>enough words to be kept here</p>'),
      );

      await loadWebPage('https://example.com/', {});

      expect(vi.mocked(AbortSignal.timeout)).toHaveBeenLastCalledWith(30_000);
    });
  });
});

describe('LOAD_WEB_PAGE tool', () => {
  it('is a FunctionTool exposing a load_web_page declaration', () => {
    expect(LOAD_WEB_PAGE).toBeInstanceOf(FunctionTool);

    const declaration = LOAD_WEB_PAGE._getDeclaration();
    expect(declaration?.name).toBe('load_web_page');
    expect(declaration?.parameters?.properties?.['url']).toBeDefined();
  });

  it('runs through the tool interface and returns the parity failure string', async () => {
    const result = await LOAD_WEB_PAGE.runAsync({
      args: {url: 'file:///etc/passwd'},
      toolContext: {} as never,
    });

    expect(result).toBe('Failed to fetch url: file:///etc/passwd');
  });
});
