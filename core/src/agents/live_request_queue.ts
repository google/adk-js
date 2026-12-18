/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {ActivityEnd, ActivityStart, Blob, Content} from '@google/genai';

/**
 * Request sent to live agents.
 */
export interface LiveRequest {
  /** If set, send the content to the model in turn-by-turn mode. */
  content?: Content;
  /** If set, send the blob to the model in realtime mode. */
  blob?: Blob;
  /** If set, signal the start of user activity to the model. */
  activityStart?: ActivityStart;
  /** If set, signal the end of user activity to the model. */
  activityEnd?: ActivityEnd;
  /** If set, close the queue. */
  close?: boolean;
}

/** Options for configuring bounded capacity and backpressure on {@link LiveRequestQueue}. */
export interface LiveRequestQueueOptions {
  /** Maximum number of buffered and reserved requests accepted by {@link LiveRequestQueue.trySend} and {@link LiveRequestQueue.tryReserve}. */
  readonly maxSize?: number;
  /** Maximum total serialized bytes of buffered and reserved requests accepted by {@link LiveRequestQueue.trySend} and {@link LiveRequestQueue.tryReserve}. */
  readonly maxBytes?: number;
  /** Buffered plus reserved request count at or above which `onPause` is invoked. */
  readonly highWaterMark?: number;
  /** Buffered plus reserved request count at or below which `onResume` is invoked; defaults to half of `highWaterMark`. */
  readonly lowWaterMark?: number;
  /** Buffered plus reserved byte count at or above which `onPause` is invoked. */
  readonly highWaterBytes?: number;
  /** Buffered plus reserved byte count at or below which `onResume` is invoked; defaults to half of `highWaterBytes`. */
  readonly lowWaterBytes?: number;
  /** Callback invoked when buffered and reserved requests reach a configured high-water threshold. */
  readonly onPause?: () => void;
  /** Callback invoked when buffered and reserved requests drain to or below configured low-water thresholds. */
  readonly onResume?: () => void;
}

/** Function type for resolving a Promise with a LiveRequest. */
type PromiseResolveFn = (req: LiveRequest) => void;

interface QueuedLiveRequestEntry {
  readonly request: LiveRequest;
  readonly bytes: number;
}

interface ResolvedBounds {
  readonly max?: number;
  readonly high?: number;
  readonly low?: number;
}

const TEXT_ENCODER = new TextEncoder();

function assertSafeInt(options: {
  readonly value: number;
  readonly name: string;
  readonly min: 0 | 1;
}): number {
  if (!Number.isSafeInteger(options.value) || options.value < options.min) {
    const requirement =
      options.min === 1 ? 'a positive integer' : 'a non-negative integer';
    throw new RangeError(`${options.name} must be ${requirement}.`);
  }
  return options.value;
}

function resolveBounds(options: {
  readonly max?: number;
  readonly high?: number;
  readonly low?: number;
  readonly names: readonly [string, string, string];
}): ResolvedBounds {
  const [maxName, highName, lowName] = options.names;
  const max =
    options.max !== undefined
      ? assertSafeInt({value: options.max, name: maxName, min: 1})
      : undefined;
  const high =
    options.high !== undefined
      ? assertSafeInt({value: options.high, name: highName, min: 1})
      : undefined;
  if (high !== undefined && max !== undefined && high > max) {
    throw new RangeError(`${highName} must not exceed ${maxName}.`);
  }
  if (options.low !== undefined && high === undefined) {
    throw new RangeError(`${lowName} requires ${highName} to be configured.`);
  }
  if (high === undefined) {
    return {max};
  }
  const low =
    options.low !== undefined
      ? assertSafeInt({value: options.low, name: lowName, min: 0})
      : Math.floor(high / 2);
  if (low > high) {
    throw new RangeError(`${lowName} must not exceed ${highName}.`);
  }
  return {max, high, low};
}

/**
 * Queue used to send LiveRequest in a live (bidirectional streaming) way.
 */
export class LiveRequestQueue {
  private readonly countBounds: ResolvedBounds;
  private readonly byteBounds: ResolvedBounds;
  private readonly onPause?: () => void;
  private readonly onResume?: () => void;

  private entries: Array<QueuedLiveRequestEntry | undefined> = [];
  private headIndex = 0;
  private queuedCount = 0;
  private queuedBytes = 0;
  private reservedCount = 0;
  private reservedBytes = 0;
  private readonly waiters: PromiseResolveFn[] = [];
  private isClosed = false;
  private paused = false;

  /**
   * Creates a live request queue with optional capacity and backpressure bounds.
   * @param options Optional capacity and backpressure settings.
   * @throws {RangeError} When any configured limit or watermark is invalid or inconsistent.
   */
  constructor(options: LiveRequestQueueOptions = {}) {
    this.countBounds = resolveBounds({
      max: options.maxSize,
      high: options.highWaterMark,
      low: options.lowWaterMark,
      names: ['maxSize', 'highWaterMark', 'lowWaterMark'],
    });
    this.byteBounds = resolveBounds({
      max: options.maxBytes,
      high: options.highWaterBytes,
      low: options.lowWaterBytes,
      names: ['maxBytes', 'highWaterBytes', 'lowWaterBytes'],
    });
    this.onPause = options.onPause;
    this.onResume = options.onResume;
  }

  /** Whether {@link close} has been called on this queue. */
  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Attempts to enqueue a request, returning `false` when the queue is closed
   * or a configured capacity bound would be exceeded.
   * @param req The request to send.
   * @param byteLength Optional precomputed UTF-8 byte length of the request.
   * @throws {RangeError} When `byteLength` is provided and is not a non-negative safe integer.
   * @throws {TypeError} When byte bounds are configured, `byteLength` is omitted, and `req` cannot be serialized with `JSON.stringify`.
   */
  trySend(req: LiveRequest, byteLength?: number): boolean {
    if (byteLength !== undefined) {
      assertSafeInt({value: byteLength, name: 'byteLength', min: 0});
    }
    if (this.isClosed) {
      return false;
    }
    const resolve = this.waiters.shift();
    if (resolve !== undefined) {
      resolve(req);
      return true;
    }

    const bytes = byteLength ?? this.measureRequestBytes(req);
    if (
      (this.countBounds.max !== undefined &&
        this.totalCount + 1 > this.countBounds.max) ||
      (this.byteBounds.max !== undefined &&
        this.totalBytes + bytes > this.byteBounds.max)
    ) {
      return false;
    }

    this.enqueue(req, bytes);
    return true;
  }

  /**
   * Reserves capacity for one in-flight request (for example while async
   * validation is running), applying the same count/byte bounds and high-water
   * pause trigger as {@link trySend}.
   *
   * @param byteLength Non-negative UTF-8 byte length of the pending request.
   * @returns `true` if capacity was reserved, or `false` if the queue is
   *     closed or a configured capacity bound would be exceeded.
   * @throws {RangeError} When `byteLength` is not a non-negative safe integer.
   */
  tryReserve(byteLength = 0): boolean {
    assertSafeInt({value: byteLength, name: 'byteLength', min: 0});
    if (this.isClosed) {
      return false;
    }
    if (
      (this.countBounds.max !== undefined &&
        this.totalCount + 1 > this.countBounds.max) ||
      (this.byteBounds.max !== undefined &&
        this.totalBytes + byteLength > this.byteBounds.max)
    ) {
      return false;
    }
    this.reservedCount++;
    this.reservedBytes += byteLength;
    this.maybePause();
    return true;
  }

  /**
   * Releases a previously acquired reservation (for example when validation
   * rejects a pending request) and triggers `onResume` if total load drops to
   * or below configured low-water thresholds. Safe to call after
   * {@link clearAndClose}.
   *
   * @param byteLength Non-negative UTF-8 byte length originally reserved.
   * @throws {RangeError} When `byteLength` is not a non-negative safe integer.
   */
  releaseReservation(byteLength = 0): void {
    assertSafeInt({value: byteLength, name: 'byteLength', min: 0});
    if (this.reservedCount === 0) {
      return;
    }
    this.reservedCount--;
    this.reservedBytes =
      this.reservedCount === 0
        ? 0
        : Math.max(0, this.reservedBytes - byteLength);
    this.maybeResume();
  }

  /**
   * Atomically converts an active reservation into a delivered or buffered
   * request without releasing and reacquiring backpressure watermarks.
   *
   * @param req The validated request to enqueue or deliver.
   * @param byteLength Non-negative UTF-8 byte length originally reserved.
   * @returns `true` if delivered or buffered, or `false` if the queue closed
   *     before commit (releasing one reservation when present).
   * @throws {RangeError} When `byteLength` is not a non-negative safe integer.
   * @throws {Error} When the queue is open and no reservation is active.
   */
  commitReservation(req: LiveRequest, byteLength = 0): boolean {
    assertSafeInt({value: byteLength, name: 'byteLength', min: 0});
    if (this.isClosed) {
      if (this.reservedCount > 0) {
        this.reservedCount--;
        this.reservedBytes =
          this.reservedCount === 0
            ? 0
            : Math.max(0, this.reservedBytes - byteLength);
      }
      return false;
    }
    if (this.reservedCount === 0) {
      throw new Error(
        'Cannot commit a LiveRequestQueue reservation when none is active.',
      );
    }
    this.reservedCount--;
    this.reservedBytes =
      this.reservedCount === 0
        ? 0
        : Math.max(0, this.reservedBytes - byteLength);

    const resolve = this.waiters.shift();
    if (resolve !== undefined) {
      resolve(req);
      this.maybeResume();
      return true;
    }

    this.enqueue(req, byteLength);
    return true;
  }

  /**
   * Adds a request to the queue. If there is a pending `get()` call, it
   * will be resolved with the given request.
   *
   * Unlike `trySend()`, `send()` is not capped by `maxSize` or `maxBytes`, but
   * buffered internal sends still count toward those limits and the
   * pause/resume watermarks (so subsequent `trySend()` calls can be refused
   * until queued items drain).
   *
   * @param req The request to send.
   * @throws {Error} When the queue is already closed.
   * @throws {TypeError} When byte bounds are configured and `req` cannot be serialized with `JSON.stringify`.
   */
  send(req: LiveRequest) {
    if (this.isClosed) {
      throw new Error('Cannot send to a closed queue.');
    }
    const resolve = this.waiters.shift();
    if (resolve !== undefined) {
      resolve(req);
      return;
    }
    this.enqueue(req, this.measureRequestBytes(req));
  }

  /**
   * Retrieves a request from the queue. If the queue is empty, it will
   * wait until a request is available.
   *
   * @param abortSignal When provided, a parked (pending) read is released by
   *     rejecting with an abort error once the signal fires. The live send
   *     loop passes the connection's abort signal so a waiter is not stranded
   *     across reconnect/teardown, where it could otherwise steal a request
   *     from the next connection's send loop.
   * @returns A promise that resolves with the next available request.
   */
  async get(abortSignal?: AbortSignal): Promise<LiveRequest> {
    const entry = this.shiftEntry();
    if (entry !== undefined) {
      this.maybeResume();
      return entry.request;
    }
    if (this.isClosed) {
      return {close: true};
    }
    if (abortSignal?.aborted) {
      throw new Error('LiveRequestQueue.get() was aborted.');
    }
    return new Promise<LiveRequest>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(resolveFn);
        if (index !== -1) {
          this.waiters.splice(index, 1);
        }
        reject(new Error('LiveRequestQueue.get() was aborted.'));
      };
      const resolveFn: PromiseResolveFn = (req: LiveRequest) => {
        abortSignal?.removeEventListener('abort', onAbort);
        resolve(req);
      };
      this.waiters.push(resolveFn);
      abortSignal?.addEventListener('abort', onAbort, {once: true});
    });
  }

  /**
   * Sends a close signal to the queue.
   */
  close() {
    if (this.isClosed) {
      return;
    }
    this.isClosed = true;

    const closeRequest: LiveRequest = {close: true};
    while (this.waiters.length > 0) {
      this.waiters.shift()?.(this.shiftEntry()?.request ?? closeRequest);
    }

    // Remaining buffered entries will be drained by subsequent get() calls.
  }

  /**
   * Discards all buffered requests to release memory immediately and closes
   * the queue.
   */
  clearAndClose(): void {
    this.entries = [];
    this.headIndex = 0;
    this.queuedCount = 0;
    this.queuedBytes = 0;
    this.reservedCount = 0;
    this.reservedBytes = 0;
    this.paused = false;
    this.close();
  }

  private get totalCount(): number {
    return this.queuedCount + this.reservedCount;
  }

  private get totalBytes(): number {
    return this.queuedBytes + this.reservedBytes;
  }

  private enqueue(request: LiveRequest, bytes: number): void {
    this.entries.push({request, bytes});
    this.queuedCount++;
    this.queuedBytes += bytes;
    this.maybePause();
  }

  private maybePause(): void {
    if (
      !this.paused &&
      ((this.countBounds.high !== undefined &&
        this.totalCount >= this.countBounds.high) ||
        (this.byteBounds.high !== undefined &&
          this.totalBytes >= this.byteBounds.high))
    ) {
      this.paused = true;
      this.onPause?.();
    }
  }

  private shiftEntry(): QueuedLiveRequestEntry | undefined {
    const entry = this.entries[this.headIndex];
    if (entry === undefined) {
      return undefined;
    }
    this.entries[this.headIndex] = undefined;
    this.headIndex++;
    this.queuedCount--;
    this.queuedBytes -= entry.bytes;
    if (this.queuedCount === 0) {
      this.entries = [];
      this.headIndex = 0;
    } else if (this.headIndex * 2 >= this.entries.length) {
      this.entries = this.entries.slice(this.headIndex);
      this.headIndex = 0;
    }
    return entry;
  }

  private measureRequestBytes(req: LiveRequest): number {
    return this.byteBounds.max === undefined &&
      this.byteBounds.high === undefined
      ? 0
      : TEXT_ENCODER.encode(JSON.stringify(req) ?? '').byteLength;
  }

  private maybeResume(): void {
    if (!this.paused || this.isClosed) {
      return;
    }
    const countDrained =
      this.countBounds.low === undefined ||
      this.totalCount <= this.countBounds.low;
    const bytesDrained =
      this.byteBounds.low === undefined ||
      this.totalBytes <= this.byteBounds.low;
    if (countDrained && bytesDrained) {
      this.paused = false;
      this.onResume?.();
    }
  }

  /**
   * Sends a content object to the queue.
   * @param content The content to send.
   */
  sendContent(content: Content) {
    this.send({content});
  }

  /**
   * Sends a blob to the model in realtime mode.
   * @param blob The blob to send.
   */
  sendRealtime(blob: Blob) {
    this.send({blob});
  }

  /**
   * Sends an activity start signal to mark the beginning of user input.
   */
  sendActivityStart() {
    this.send({activityStart: {}});
  }

  /**
   * Sends an activity end signal to mark the end of user input.
   */
  sendActivityEnd() {
    this.send({activityEnd: {}});
  }

  /**
   * Implements the async iterator protocol.
   */
  async *[Symbol.asyncIterator](): AsyncGenerator<
    LiveRequest,
    void,
    undefined
  > {
    while (true) {
      const request = await this.get();
      yield request;
      if (request.close) {
        break;
      }
    }
  }
}
