/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type LiveRequest,
  LiveRequestQueue,
  type LiveRequestQueueOptions,
} from '@google/adk';
import {createUserContent} from '@google/genai';
import {describe, expect, it} from 'vitest';

describe('LiveRequestQueue', () => {
  it('should handle sendContent', async () => {
    const queue = new LiveRequestQueue();
    const content = createUserContent('content test');
    queue.sendContent(content);
    expect(await queue.get()).toEqual({content});
  });

  it('should handle sendRealtime', async () => {
    const queue = new LiveRequestQueue();
    const blob = {mimeType: 'audio/wav', data: 'base64data'};
    queue.sendRealtime(blob);
    expect(await queue.get()).toEqual({blob});
  });

  it('should handle sendActivityStart', async () => {
    const queue = new LiveRequestQueue();
    queue.sendActivityStart();
    const request = await queue.get();
    expect(request).toEqual({activityStart: {}});
  });

  it('should handle sendActivityEnd', async () => {
    const queue = new LiveRequestQueue();
    queue.sendActivityEnd();
    const request = await queue.get();
    expect(request).toEqual({activityEnd: {}});
  });

  it('should handle close', async () => {
    const queue = new LiveRequestQueue();
    queue.close();
    expect(await queue.get()).toEqual({close: true});
  });

  it('should queue multiple requests and get them in order', async () => {
    const queue = new LiveRequestQueue();
    const request1: LiveRequest = {content: createUserContent('req1')};
    const request2: LiveRequest = {content: createUserContent('req2')};
    queue.send(request1);
    queue.send(request2);
    expect(await queue.get()).toEqual(request1);
    expect(await queue.get()).toEqual(request2);
  });

  it('should handle non-blocking read to be resolved later', async () => {
    const queue = new LiveRequestQueue();
    const getPromise1 = queue.get();
    const getPromise2 = queue.get();

    const request1: LiveRequest = {content: createUserContent('req1')};
    const request2: LiveRequest = {content: createUserContent('req2')};

    queue.send(request1);
    queue.send(request2);
    expect(await getPromise1).toEqual(request1);
    expect(await getPromise2).toEqual(request2);
  });

  it('should read until closed using a for loop', async () => {
    const queue = new LiveRequestQueue();
    const expectedRequests = [
      {content: createUserContent('req1')},
      {content: createUserContent('req2')},
      {content: createUserContent('req3')},
      {close: true},
    ];

    // Send the requests with a random delay.
    const sendRequestsPromise = (async () => {
      for (const request of expectedRequests) {
        await new Promise((resolve) => {
          setTimeout(resolve, Math.random() * 10);
        });
        queue.send(request);
      }
    })();

    // Async read in a for loop.
    const receivedRequests: LiveRequest[] = [];
    for await (const request of queue) {
      receivedRequests.push(request);
    }

    // Wait for the all requests to be sent.
    await sendRequestsPromise;
    expect(receivedRequests).toEqual(expectedRequests);
  });

  it('should resolve all pending gets on close', async () => {
    const queue = new LiveRequestQueue();
    const getPromise1 = queue.get();
    const getPromise2 = queue.get();
    const getPromise3 = queue.get();

    queue.close();

    expect(await getPromise1).toEqual({close: true});
    expect(await getPromise2).toEqual({close: true});
    expect(await getPromise3).toEqual({close: true});
  });

  it('should immediately return close after queue is closed', async () => {
    const queue = new LiveRequestQueue();
    queue.close();
    expect(await queue.get()).toEqual({close: true});
    expect(await queue.get()).toEqual({close: true});
  });

  it('should not send to a closed queue', async () => {
    const queue = new LiveRequestQueue();
    queue.close();
    expect(() => {
      queue.send({content: createUserContent('test')});
    }).toThrowError('Cannot send to a closed queue.');
  });

  it('should drain remaining items after close, then return close signal', async () => {
    const queue = new LiveRequestQueue();
    const request1 = {content: createUserContent('item1')};
    const request2 = {content: createUserContent('item2')};
    const request3 = {content: createUserContent('item3')};

    queue.send(request1);
    queue.send(request2);
    queue.send(request3);

    // No pending gets when close is called
    queue.close();

    // Should be able to retrieve all items sent before close
    expect(await queue.get()).toEqual(request1);
    expect(await queue.get()).toEqual(request2);
    expect(await queue.get()).toEqual(request3);

    // Subsequent gets should receive close signal
    expect(await queue.get()).toEqual({close: true});
    expect(await queue.get()).toEqual({close: true});
  });
});

describe('LiveRequestQueue bounded capacity and backpressure', () => {
  it('stays unbounded by default and tracks closed state', async () => {
    const queue = new LiveRequestQueue();
    expect(queue.closed).toBe(false);

    for (let i = 0; i < 300; i++) {
      expect(queue.trySend({content: createUserContent(`item-${i}`)})).toBe(
        true,
      );
    }
    for (let i = 0; i < 300; i++) {
      expect(await queue.get()).toEqual({
        content: createUserContent(`item-${i}`),
      });
    }

    queue.close();
    expect(queue.closed).toBe(true);
    expect(queue.trySend({content: createUserContent('after-close')})).toBe(
      false,
    );
  });

  it.each<[string, LiveRequestQueueOptions]>([
    ['zero maxSize', {maxSize: 0}],
    ['negative maxSize', {maxSize: -1}],
    ['fractional maxBytes', {maxBytes: 1.5}],
    ['NaN highWaterMark', {highWaterMark: Number.NaN}],
    ['Infinity highWaterBytes', {highWaterBytes: Number.POSITIVE_INFINITY}],
    ['negative lowWaterMark', {highWaterMark: 2, lowWaterMark: -1}],
    ['negative lowWaterBytes', {highWaterBytes: 16, lowWaterBytes: -1}],
    ['highWaterMark above maxSize', {maxSize: 2, highWaterMark: 3}],
    ['lowWaterMark above highWaterMark', {highWaterMark: 2, lowWaterMark: 3}],
    ['lowWaterMark without highWaterMark', {lowWaterMark: 1}],
    ['highWaterBytes above maxBytes', {maxBytes: 100, highWaterBytes: 101}],
    [
      'lowWaterBytes above highWaterBytes',
      {highWaterBytes: 100, lowWaterBytes: 101},
    ],
    ['lowWaterBytes without highWaterBytes', {lowWaterBytes: 10}],
  ])('throws RangeError for %s', (_label, options) => {
    expect(() => new LiveRequestQueue(options)).toThrow(RangeError);
  });

  it('rejects invalid trySend byteLength values without corrupting queue state', async () => {
    const queue = new LiveRequestQueue({maxBytes: 64});
    for (const badBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => queue.trySend({}, badBytes)).toThrow(RangeError);
    }

    expect(queue.trySend({content: createUserContent('ok')}, 64)).toBe(true);
    expect(queue.trySend({content: createUserContent('over')}, 1)).toBe(false);
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('ok'),
    });
  });

  it('delivers directly to a parked get() waiter without buffering or pausing', async () => {
    let pauseCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 1,
      maxBytes: 10,
      highWaterMark: 1,
      highWaterBytes: 10,
      onPause: () => pauseCount++,
    });

    const pendingGet = queue.get();
    const directReq: LiveRequest = {content: createUserContent('direct')};
    expect(queue.trySend(directReq, 100)).toBe(true);
    await expect(pendingGet).resolves.toEqual(directReq);
    expect(pauseCount).toBe(0);
  });

  it('enforces maxSize and maxBytes caps including computed UTF-8 JSON byte length', async () => {
    const countQueue = new LiveRequestQueue({maxSize: 2});
    expect(countQueue.trySend({content: createUserContent('a')})).toBe(true);
    expect(countQueue.trySend({content: createUserContent('b')})).toBe(true);
    expect(countQueue.trySend({content: createUserContent('c')})).toBe(false);
    expect(await countQueue.get()).toEqual({content: createUserContent('a')});
    expect(countQueue.trySend({content: createUserContent('c')})).toBe(true);

    // Multi-byte UTF-8 character 'é' encodes to 2 UTF-8 bytes in JSON.
    const smallReq: LiveRequest = {content: createUserContent('é')};
    const exactBytes = new TextEncoder().encode(
      JSON.stringify(smallReq),
    ).byteLength;
    expect(
      new LiveRequestQueue({maxBytes: exactBytes - 1}).trySend(smallReq),
    ).toBe(false);
    const byteQueue = new LiveRequestQueue({maxBytes: exactBytes});
    expect(byteQueue.trySend(smallReq)).toBe(true);
    expect(byteQueue.trySend({content: createUserContent('x')})).toBe(false);
    expect(await byteQueue.get()).toEqual(smallReq);
    expect(
      byteQueue.trySend({content: createUserContent('x')}, exactBytes),
    ).toBe(true);
  });

  it('triggers onPause and onResume hysteresis across count and byte watermarks', async () => {
    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 5,
      maxBytes: 100,
      highWaterMark: 3,
      highWaterBytes: 60,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    // Byte watermark (60) triggers pause before count watermark (3); default lowWaterBytes is 30.
    expect(queue.trySend({content: createUserContent('b1')}, 35)).toBe(true);
    expect(pauseCount).toBe(0);
    expect(queue.trySend({content: createUserContent('b2')}, 35)).toBe(true);
    expect(pauseCount).toBe(1);
    expect(queue.trySend({content: createUserContent('b3')}, 35)).toBe(false);

    // First get leaves 35 bytes (> 30): stays paused.
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('b1'),
    });
    expect(resumeCount).toBe(0);

    // Second get drops to 0 bytes (<= 30) and 0 items (<= 1): resumes.
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('b2'),
    });
    expect(resumeCount).toBe(1);

    // Count watermark (3) triggers pause; default lowWaterMark is Math.floor(3 / 2) = 1.
    for (let i = 0; i < 3; i++) {
      expect(queue.trySend({content: createUserContent(`c${i}`)}, 1)).toBe(
        true,
      );
    }
    expect(pauseCount).toBe(2);
    await queue.get();
    expect(resumeCount).toBe(1);
    await queue.get();
    expect(resumeCount).toBe(2);
  });

  it('keeps send() non-throwing at capacity while still applying onPause and onResume', async () => {
    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 1,
      highWaterMark: 1,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    queue.sendContent(createUserContent('first'));
    expect(pauseCount).toBe(1);
    expect(queue.trySend({content: createUserContent('rejected')})).toBe(false);

    // Streaming tools call sendContent() internally and expect non-throwing enqueue.
    expect(() =>
      queue.sendContent(createUserContent('internal')),
    ).not.toThrow();
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('first'),
    });
    expect(resumeCount).toBe(0);
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('internal'),
    });
    expect(resumeCount).toBe(1);
  });

  it('tracks queuedBytes in send() and triggers highWaterBytes onPause and onResume', async () => {
    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxBytes: 20,
      highWaterBytes: 10,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    const blob = {mimeType: 'audio/pcm', data: 'x'.repeat(32)};
    expect(() => queue.sendRealtime(blob)).not.toThrow();
    expect(pauseCount).toBe(1);
    expect(queue.trySend({content: createUserContent('blocked')})).toBe(false);

    await expect(queue.get()).resolves.toEqual({blob});
    expect(resumeCount).toBe(1);
    expect(queue.trySend({content: createUserContent('ok')}, 10)).toBe(true);
  });

  it('preserves FIFO order with head-index compaction and handles head and non-head aborted waiters', async () => {
    const queue = new LiveRequestQueue();
    const abortController = new AbortController();
    const abortedGet = queue.get(abortController.signal);
    const activeGet = queue.get();

    abortController.abort();
    await expect(abortedGet).rejects.toThrow(
      'LiveRequestQueue.get() was aborted.',
    );

    const directReq: LiveRequest = {content: createUserContent('live')};
    expect(queue.trySend(directReq)).toBe(true);
    await expect(activeGet).resolves.toEqual(directReq);

    // Repeated non-head aborts while an earlier waiter stays parked should
    // remove aborted waiters and still deliver to parked waiters in FIFO order.
    const headParked = queue.get();
    for (let i = 0; i < 64; i++) {
      const nonHeadAbort = new AbortController();
      const nonHeadGet = queue.get(nonHeadAbort.signal);
      nonHeadAbort.abort();
      await expect(nonHeadGet).rejects.toThrow(
        'LiveRequestQueue.get() was aborted.',
      );
    }
    const tailParked = queue.get();
    const firstReq: LiveRequest = {content: createUserContent('first-parked')};
    const secondReq: LiveRequest = {
      content: createUserContent('second-parked'),
    };
    expect(queue.trySend(firstReq)).toBe(true);
    expect(queue.trySend(secondReq)).toBe(true);
    await expect(headParked).resolves.toEqual(firstReq);
    await expect(tailParked).resolves.toEqual(secondReq);

    for (let i = 0; i < 150; i++) {
      expect(queue.trySend({content: createUserContent(`seq-${i}`)})).toBe(
        true,
      );
      if (i % 3 === 0) {
        const expectedIndex = i / 3;
        await expect(queue.get()).resolves.toEqual({
          content: createUserContent(`seq-${expectedIndex}`),
        });
      }
    }
    for (let i = 50; i < 150; i++) {
      await expect(queue.get()).resolves.toEqual({
        content: createUserContent(`seq-${i}`),
      });
    }
  });

  it('discards buffered items and releases parked waiters on clearAndClose()', async () => {
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 4,
      highWaterMark: 1,
      onResume: () => resumeCount++,
    });

    expect(queue.trySend({content: createUserContent('dropped-1')})).toBe(true);
    expect(queue.trySend({content: createUserContent('dropped-2')})).toBe(true);

    queue.clearAndClose();
    expect(queue.closed).toBe(true);
    expect(resumeCount).toBe(0);
    expect(queue.trySend({})).toBe(false);
    expect(() => queue.send({})).toThrow('Cannot send to a closed queue.');
    await expect(queue.get()).resolves.toEqual({close: true});

    const freshQueue = new LiveRequestQueue();
    const parked1 = freshQueue.get();
    const parked2 = freshQueue.get();
    freshQueue.clearAndClose();
    await expect(parked1).resolves.toEqual({close: true});
    await expect(parked2).resolves.toEqual({close: true});
  });

  it('rejects invalid reservation byteLength values with RangeError', () => {
    const queue = new LiveRequestQueue({maxBytes: 64});
    for (const badBytes of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => queue.tryReserve(badBytes)).toThrow(RangeError);
      expect(() => queue.releaseReservation(badBytes)).toThrow(RangeError);
      expect(() => queue.commitReservation({}, badBytes)).toThrow(RangeError);
    }
  });

  it('enforces combined queued and reserved capacity against maxSize and maxBytes', async () => {
    const countQueue = new LiveRequestQueue({maxSize: 3});
    expect(countQueue.trySend({content: createUserContent('q1')})).toBe(true);
    expect(countQueue.tryReserve(10)).toBe(true);
    expect(countQueue.tryReserve(10)).toBe(true);
    expect(countQueue.trySend({content: createUserContent('over-send')})).toBe(
      false,
    );
    expect(countQueue.tryReserve(10)).toBe(false);

    countQueue.releaseReservation(10);
    expect(countQueue.trySend({content: createUserContent('q2')})).toBe(true);
    expect(countQueue.tryReserve(10)).toBe(false);
    expect(
      countQueue.commitReservation({content: createUserContent('c1')}, 10),
    ).toBe(true);

    await expect(countQueue.get()).resolves.toEqual({
      content: createUserContent('q1'),
    });
    await expect(countQueue.get()).resolves.toEqual({
      content: createUserContent('q2'),
    });
    await expect(countQueue.get()).resolves.toEqual({
      content: createUserContent('c1'),
    });

    const byteQueue = new LiveRequestQueue({maxBytes: 100});
    expect(byteQueue.trySend({content: createUserContent('b1')}, 40)).toBe(
      true,
    );
    expect(byteQueue.tryReserve(50)).toBe(true);
    expect(byteQueue.trySend({content: createUserContent('b2')}, 11)).toBe(
      false,
    );
    expect(byteQueue.tryReserve(11)).toBe(false);
    expect(byteQueue.tryReserve(10)).toBe(true);

    byteQueue.releaseReservation(10);
    expect(
      byteQueue.commitReservation({content: createUserContent('b-commit')}, 50),
    ).toBe(true);
    expect(byteQueue.trySend({content: createUserContent('b-fit')}, 10)).toBe(
      true,
    );
    expect(byteQueue.trySend({content: createUserContent('b-over')}, 1)).toBe(
      false,
    );
  });

  it('pauses on tryReserve and commits into buffer without spurious resume/pause flapping', async () => {
    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 4,
      maxBytes: 200,
      highWaterMark: 2,
      lowWaterMark: 1,
      highWaterBytes: 100,
      lowWaterBytes: 50,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    // Single reservation hitting highWaterBytes committed into the buffer must
    // not dip to 0 bytes and trigger a spurious onResume -> onPause flap.
    expect(queue.tryReserve(100)).toBe(true);
    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);
    expect(
      queue.commitReservation({content: createUserContent('r0')}, 100),
    ).toBe(true);
    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('r0'),
    });
    expect(resumeCount).toBe(1);

    expect(queue.tryReserve(60)).toBe(true);
    expect(pauseCount).toBe(1);
    expect(queue.tryReserve(60)).toBe(true);
    expect(pauseCount).toBe(2);
    expect(resumeCount).toBe(1);

    // Committing into the buffer keeps total count/bytes unchanged: zero flap.
    expect(
      queue.commitReservation({content: createUserContent('r1')}, 60),
    ).toBe(true);
    expect(pauseCount).toBe(2);
    expect(resumeCount).toBe(1);

    // Releasing the second reservation drops total to 1 item / 60 bytes (> 50 lowWaterBytes): still paused.
    queue.releaseReservation(60);
    expect(resumeCount).toBe(1);

    // Draining the buffered entry via get() drops to 0 items / 0 bytes: resumes once.
    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('r1'),
    });
    expect(pauseCount).toBe(2);
    expect(resumeCount).toBe(2);

    // Direct delivery on commitReservation to a parked get() waiter resumes once.
    expect(queue.tryReserve(100)).toBe(true);
    expect(pauseCount).toBe(3);
    const parked = queue.get();
    expect(
      queue.commitReservation({content: createUserContent('direct')}, 100),
    ).toBe(true);
    await expect(parked).resolves.toEqual({
      content: createUserContent('direct'),
    });
    expect(pauseCount).toBe(3);
    expect(resumeCount).toBe(3);

    // Releasing a reservation directly below low-water resumes once.
    expect(queue.tryReserve(100)).toBe(true);
    expect(pauseCount).toBe(4);
    queue.releaseReservation(100);
    expect(resumeCount).toBe(4);
  });

  it('does not fire onResume on buffered commitReservation when lowWater equals highWater', async () => {
    let pauseCount = 0;
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 2,
      maxBytes: 100,
      highWaterMark: 1,
      lowWaterMark: 1,
      highWaterBytes: 50,
      lowWaterBytes: 50,
      onPause: () => pauseCount++,
      onResume: () => resumeCount++,
    });

    expect(queue.tryReserve(50)).toBe(true);
    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);

    // Committing into the buffer keeps load at the high-water threshold, so
    // the queue must stay paused even though lowWater === highWater.
    expect(
      queue.commitReservation({content: createUserContent('buffered')}, 50),
    ).toBe(true);
    expect(pauseCount).toBe(1);
    expect(resumeCount).toBe(0);

    await expect(queue.get()).resolves.toEqual({
      content: createUserContent('buffered'),
    });
    expect(resumeCount).toBe(1);
  });

  it('handles commitReservation errors, close(), and clearAndClose() reservation cleanup safely', () => {
    let resumeCount = 0;
    const queue = new LiveRequestQueue({
      maxSize: 4,
      highWaterMark: 1,
      onResume: () => resumeCount++,
    });

    expect(() =>
      queue.commitReservation({content: createUserContent('none')}, 10),
    ).toThrow(
      'Cannot commit a LiveRequestQueue reservation when none is active.',
    );

    expect(queue.tryReserve(10)).toBe(true);
    queue.close();
    expect(queue.tryReserve(10)).toBe(false);
    expect(
      queue.commitReservation({content: createUserContent('after-close')}, 10),
    ).toBe(false);
    expect(resumeCount).toBe(0);

    const clearedQueue = new LiveRequestQueue({
      maxSize: 4,
      highWaterMark: 1,
      onResume: () => resumeCount++,
    });
    expect(clearedQueue.tryReserve(20)).toBe(true);
    clearedQueue.clearAndClose();
    // Subsequent releaseReservation and commitReservation are safe no-ops without firing onResume.
    expect(() => clearedQueue.releaseReservation(20)).not.toThrow();
    expect(
      clearedQueue.commitReservation({content: createUserContent('after')}, 20),
    ).toBe(false);
    expect(resumeCount).toBe(0);
  });
});
