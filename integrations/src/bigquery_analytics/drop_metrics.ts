/**
 * @license
 * Copyright 2027 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {type Counter, type MeterProvider, metrics} from '@opentelemetry/api';
import {version} from '../version.js';
import {DROP_REASONS} from './types.js';

const ROW_DROPS = new Set<string>([
  ...DROP_REASONS,
  'setup_unavailable',
  'shutdown_race',
  'workflow_observation_capacity',
]);

// A provider can be registered after the writer has started.
const counters = new WeakMap<
  MeterProvider,
  {rows: Counter; content: Counter}
>();

/** Record only new losses, never snapshots or totals merged at shutdown. */
export function recordDropMetric(reason: string, count: number): void {
  if (!Number.isFinite(count) || count <= 0) {
    return;
  }
  const contentFailed =
    reason === 'formatter_failed' || reason === 'content_parse_failed';
  if (!contentFailed && !ROW_DROPS.has(reason)) {
    return;
  }
  try {
    const provider = metrics.getMeterProvider();
    let instruments = counters.get(provider);
    if (!instruments) {
      const meter = provider.getMeter(
        '@google/adk-integrations/bigquery',
        version,
      );
      instruments = {
        rows: meter.createCounter('adk.bigquery.rows.dropped', {
          description:
            'Analytics rows dropped before or during a BigQuery write.',
          unit: '{row}',
        }),
        content: meter.createCounter('adk.bigquery.content.failures', {
          description:
            'Content formatting or parsing failures that leave a placeholder in the row.',
          unit: '{failure}',
        }),
      };
      counters.set(provider, instruments);
    }
    const counter = contentFailed ? instruments.content : instruments.rows;
    counter.add(count, {reason});
  } catch {
    // A failing meter must not interrupt the writer or change local counts.
  }
}
