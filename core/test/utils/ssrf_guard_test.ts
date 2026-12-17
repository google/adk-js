/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it} from 'vitest';

import {stripTrailingDots as reexportedStripTrailingDots} from '../../src/utils/resource_name_validation.js';
import {
  isHttpUrl,
  isInternalDomainHostname,
  isIpAddress,
  isLinkLocalAddress,
  isLocalhostHostname,
  isNonGlobalAddress,
  normalizeHost,
  stripTrailingDots,
} from '../../src/utils/ssrf_guard.js';

describe('isHttpUrl', () => {
  it.each(['http://example.com/', 'https://example.com/'])(
    'accepts %s',
    (url) => {
      expect(isHttpUrl(new URL(url))).toBe(true);
    },
  );

  it.each([
    'file:///etc/passwd',
    'ftp://example.com/card.json',
    'gopher://example.com/',
    'data:application/json,{}',
  ])('rejects %s', (url) => {
    expect(isHttpUrl(new URL(url))).toBe(false);
  });
});

describe('isLinkLocalAddress', () => {
  it.each([
    '169.254.169.254',
    '169.254.0.0',
    '169.254.255.255',
    'fe80::1',
    'febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
  ])('reports %s as link-local', (address) => {
    expect(isLinkLocalAddress(address)).toBe(true);
  });

  it.each([
    '::ffff:169.254.169.254', // IPv4-mapped
    '64:ff9b::a9fe:a9fe', // NAT64 well-known prefix
    '2002:a9fe:a9fe::', // 6to4
    '::169.254.169.254', // IPv4-compatible
  ])('reports %s as link-local through its embedded IPv4', (address) => {
    expect(isLinkLocalAddress(address)).toBe(true);
  });

  it.each(['not-an-ip', '', '999.1.1.1', '169.254.1'])(
    'fails closed on the unparseable address %s',
    (address) => {
      expect(isLinkLocalAddress(address)).toBe(true);
    },
  );

  it.each([
    '169.253.0.1',
    '169.255.0.1',
    '8.8.8.8',
    '2606:4700:4700::1111',
    'fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff',
    'fec0::1',
    '::ffff:8.8.8.8',
    '64:ff9b::8.8.8.8',
    '2002:808:808::',
  ])('reports %s as not link-local', (address) => {
    expect(isLinkLocalAddress(address)).toBe(false);
  });

  it.each(['127.0.0.1', '::1', '::', '10.0.0.5', '192.168.1.1'])(
    'allows %s, which this policy deliberately does not block',
    (address) => {
      expect(isLinkLocalAddress(address)).toBe(false);
    },
  );
});

describe('isNonGlobalAddress', () => {
  it.each([
    '64:ff9b::a9fe:a9fe', // NAT64 of the metadata endpoint
    '64:ff9b::7f00:1', // NAT64 of loopback
    '2002:7f00:1::', // 6to4 of loopback
    '::7f00:1', // IPv4-compatible loopback
    '::ffff:169.254.169.254', // IPv4-mapped
  ])('blocks %s, which embeds a non-global IPv4', (address) => {
    expect(isNonGlobalAddress(address)).toBe(true);
  });

  it.each([
    '64:ff9b::8.8.8.8',
    '2002:808:808::',
    '::ffff:8.8.8.8',
    '::fffe:7f00:1', // low 32 bits look like loopback, but this is not IPv4-compatible
  ])('allows %s, which embeds a global IPv4', (address) => {
    expect(isNonGlobalAddress(address)).toBe(false);
  });

  it.each([
    '::',
    '::1',
    '64:ff9b:1::1', // local NAT64 prefix, not the well-known one
    '127.0.0.1',
    '169.254.169.254',
    'fe80::1',
    'not-an-ip',
  ])('blocks %s', (address) => {
    expect(isNonGlobalAddress(address)).toBe(true);
  });
});

describe('isIpAddress', () => {
  it.each([
    '127.0.0.1',
    '93.184.216.34',
    '::1',
    '2001:db8::1',
    '::ffff:1.2.3.4',
  ])('accepts %s', (address) => {
    expect(isIpAddress(address)).toBe(true);
  });

  it.each([
    'example.com',
    '256.1.1.1',
    '1.2.3',
    '::1]/x[',
    '1:2:3:4:5:6:7:8:9',
    'fe80::1%eth0',
    '',
  ])('rejects %s', (address) => {
    expect(isIpAddress(address)).toBe(false);
  });
});

describe('isNonGlobalAddress at IPv6 prefix boundaries', () => {
  it.each([
    ['fc00::', true],
    ['fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['fbff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
    ['fe00::1', false],
    ['2001:db8:ffff::1', true],
    ['2001:db9::1', false],
    ['100::ffff:ffff:ffff:ffff', true],
    ['100:0:0:1::', false],
    ['::ffff:0:0:0', true],
    ['::ffff:0:0:1', true],
    ['::ffff:0:ffff:ffff', true],
    ['::ffff:1:0:0', false],
    ['2001::', true],
    ['2001::1', true],
    ['2001:0:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['2001:1::1', false],
    ['2001:2::', true],
    ['2001:2:0:ffff::1', true],
    ['2001:2:1::1', false],
    ['2001:10::', true],
    ['2001:1f:ffff::1', true],
    ['2001:f::1', false],
    ['2001:20::1', false],
    ['3fff::', true],
    ['3fff:fff:ffff::1', true],
    ['3fff:1000::1', false],
    ['3ffe:ffff::1', false],
    ['fec0::', true],
    ['fec0::1', true],
    ['feff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['fe7f:ffff:ffff:ffff:ffff:ffff:ffff:ffff', false],
  ])('classifies %s as non-global: %s', (address, expected) => {
    expect(isNonGlobalAddress(address)).toBe(expected);
  });
});

describe('stripTrailingDots', () => {
  it('strips trailing dots without altering leading or internal dots', () => {
    expect(stripTrailingDots('')).toBe('');
    expect(stripTrailingDots('...')).toBe('');
    expect(stripTrailingDots('localhost.')).toBe('localhost');
    expect(stripTrailingDots('a.b.c...')).toBe('a.b.c');
    expect(stripTrailingDots('..a.b')).toBe('..a.b');
    expect(stripTrailingDots(`a${'.'.repeat(60000)}`)).toBe('a');
    expect(reexportedStripTrailingDots).toBe(stripTrailingDots);
  });
});

describe('isLocalhostHostname', () => {
  it.each([
    ['localhost', true],
    ['LOCALHOST', true],
    ['localhost.', true],
    ['sub.localhost', true],
    ['sub.localhost...', true],
    [`localhost${'.'.repeat(60000)}`, true],
    ['example.com', false],
    ['notlocalhost', false],
    ['localhost.example.com', false],
    ['service.local', false],
    ['instance.internal', false],
    ['metadata.google.internal', false],
    [`a${'.'.repeat(60000)}`, false],
  ])('classifies %s as localhost: %s', (hostname, expected) => {
    expect(isLocalhostHostname(hostname)).toBe(expected);
  });
});

describe('isInternalDomainHostname', () => {
  it.each([
    ['service.local', true],
    ['SUB.LOCAL.', true],
    ['instance.internal', true],
    ['metadata.google.internal', true],
    ['metadata.google.internal...', true],
    ['example.com', false],
    ['local.example.com', false],
    ['internal.example.com', false],
    ['notlocal', false],
    ['notinternal', false],
    ['local', false],
    ['internal', false],
  ])('classifies %s as internal domain: %s', (hostname, expected) => {
    expect(isInternalDomainHostname(hostname)).toBe(expected);
  });
});

describe('normalizeHost', () => {
  it.each([
    ['[::1]', '::1'],
    ['[2001:db8::1]', '2001:db8::1'],
    ['example.com', 'example.com'],
    ['127.0.0.1', '127.0.0.1'],
    ['[::1', '[::1'],
    ['::1]', '::1]'],
    ['[', '['],
    [']', ']'],
  ])('normalizes %s to %s', (input, expected) => {
    expect(normalizeHost(input)).toBe(expected);
  });
});
