/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {HrTime} from '@opentelemetry/api';
import {afterEach, describe, expect, it, vi} from 'vitest';

import {nowHrTime} from '../../src/telemetry/api/internal/trace/clock.js';

const NANOS_PER_SECOND = 1_000_000_000;

function compareHrTime(a: HrTime, b: HrTime): number {
  if (a[0] !== b[0]) {
    return a[0] - b[0];
  }
  return a[1] - b[1];
}

function expectValidHrTime(value: HrTime): void {
  expect(value).toHaveLength(2);
  expect(Number.isInteger(value[0])).toBe(true);
  expect(Number.isInteger(value[1])).toBe(true);
  expect(value[0]).toBeGreaterThanOrEqual(0);
  expect(value[1]).toBeGreaterThanOrEqual(0);
  expect(value[1]).toBeLessThan(NANOS_PER_SECOND);
}

async function loadNowHrTime(): Promise<() => HrTime> {
  vi.resetModules();
  const mod = await import('../../src/telemetry/api/internal/trace/clock.js');
  return mod.nowHrTime;
}

describe('nowHrTime', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns a valid HrTime tuple', () => {
    expectValidHrTime(nowHrTime());
  });

  it('is monotonic non-decreasing across 1,000 rapid calls', () => {
    let previous = nowHrTime();
    expectValidHrTime(previous);

    for (let i = 0; i < 1000; i++) {
      const current = nowHrTime();
      expectValidHrTime(current);
      expect(compareHrTime(current, previous)).toBeGreaterThanOrEqual(0);
      previous = current;
    }
  });

  it('preserves sub-microsecond precision and normalizes nanosecond carry', async () => {
    const readClock = await loadNowHrTime();
    let perfNow = 0.0001;
    vi.stubGlobal('performance', {
      timeOrigin: 1_766_008_786_123.5,
      now: () => perfNow,
    });

    expect(readClock()).toEqual([1_766_008_786, 123_500_100]);
    perfNow = 0.0002;
    expect(readClock()).toEqual([1_766_008_786, 123_500_200]);

    const carryClock = await loadNowHrTime();
    let timeOrigin = 999.9999999;
    perfNow = 0;
    vi.stubGlobal('performance', {
      get timeOrigin() {
        return timeOrigin;
      },
      now: () => perfNow,
    });

    expect(carryClock()).toEqual([1, 0]);
    timeOrigin = 1_600;
    perfNow = 700;
    expect(carryClock()).toEqual([2, 300_000_000]);
  });

  it.each<{readonly label: string; readonly value: unknown}>([
    {label: 'performance is undefined', value: undefined},
    {label: 'performance is null', value: null},
    {label: 'performance.timeOrigin is missing', value: {now: () => 0}},
    {
      label: 'performance.timeOrigin is non-finite',
      value: {timeOrigin: Number.NaN, now: () => 0},
    },
    {label: 'performance.now is missing', value: {timeOrigin: 1000}},
    {
      label: 'performance.now returns non-finite',
      value: {timeOrigin: 1000, now: () => Number.POSITIVE_INFINITY},
    },
  ])('falls back to Date.now when $label', async ({value}) => {
    const readClock = await loadNowHrTime();
    vi.stubGlobal('performance', value);
    let epochMillis = 1_766_008_786_789;
    vi.spyOn(Date, 'now').mockImplementation(() => epochMillis);

    expect(readClock()).toEqual([1_766_008_786, 789_000_000]);
    epochMillis = 1_766_008_786_795;
    expect(readClock()).toEqual([1_766_008_786, 795_000_000]);
  });

  it('clamps backwards clock steps and isolates returned tuples from mutation', async () => {
    const readClock = await loadNowHrTime();
    let perfNow = 500;
    vi.stubGlobal('performance', {
      timeOrigin: 1000,
      now: () => perfNow,
    });

    const first = readClock();
    expect(first).toEqual([1, 500_000_000]);
    first[0] = 999;
    first[1] = 999;

    perfNow = 300;
    const clampedSameSecond = readClock();
    expect(clampedSameSecond).toEqual([1, 500_000_000]);
    clampedSameSecond[0] = 888;
    clampedSameSecond[1] = 888;

    perfNow = 1_200;
    expect(readClock()).toEqual([2, 200_000_000]);

    perfNow = 400;
    expect(readClock()).toEqual([2, 200_000_000]);

    perfNow = 1_300;
    expect(readClock()).toEqual([2, 300_000_000]);
  });
});
