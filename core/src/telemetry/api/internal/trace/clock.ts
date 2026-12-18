/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {HrTime} from '@opentelemetry/api';

const MILLIS_PER_SECOND = 1000;
const NANOS_PER_MILLISECOND = 1_000_000;
const NANOS_PER_SECOND = 1_000_000_000;

let lastHrTime: HrTime | undefined;

function millisToHrTime(millis: number): HrTime {
  let seconds = Math.floor(millis / MILLIS_PER_SECOND);
  let nanos = Math.round(
    (millis - seconds * MILLIS_PER_SECOND) * NANOS_PER_MILLISECOND,
  );
  if (nanos >= NANOS_PER_SECOND) {
    seconds += 1;
    nanos -= NANOS_PER_SECOND;
  }
  return [seconds, nanos];
}

function addHrTimes(a: HrTime, b: HrTime): HrTime {
  let seconds = a[0] + b[0];
  let nanos = a[1] + b[1];
  if (nanos >= NANOS_PER_SECOND) {
    seconds += 1;
    nanos -= NANOS_PER_SECOND;
  }
  return [seconds, nanos];
}

function readHrTime(): HrTime {
  if (
    typeof performance !== 'undefined' &&
    performance !== null &&
    typeof performance.now === 'function'
  ) {
    const timeOrigin = performance.timeOrigin;
    if (Number.isFinite(timeOrigin)) {
      const perfNow = performance.now();
      if (Number.isFinite(perfNow)) {
        return addHrTimes(millisToHrTime(timeOrigin), millisToHrTime(perfNow));
      }
    }
  }
  return millisToHrTime(Date.now());
}

/**
 * Returns the current monotonic OpenTelemetry `HrTime` timestamp.
 */
export function nowHrTime(): HrTime {
  const current = readHrTime();
  if (
    lastHrTime !== undefined &&
    (current[0] < lastHrTime[0] ||
      (current[0] === lastHrTime[0] && current[1] < lastHrTime[1]))
  ) {
    return [lastHrTime[0], lastHrTime[1]];
  }
  lastHrTime = [current[0], current[1]];
  return current;
}
