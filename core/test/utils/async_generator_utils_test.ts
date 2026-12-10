/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {describe, expect, it, vi} from 'vitest';
import {
  isAsyncGenerator,
  toClosableAsyncIterable,
} from '../../src/utils/async_generator_utils.js';
import {isAclosing} from '../../src/utils/context_utils.js';

describe('isAsyncGenerator', () => {
  it('returns true for native and custom async generators', () => {
    async function* nativeGenerator(): AsyncGenerator<number, void, void> {
      yield 1;
    }

    const customGenerator: AsyncGenerator<number, void, void> = {
      next: async () => ({value: undefined, done: true}),
      return: async () => ({value: undefined, done: true}),
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    expect(isAsyncGenerator(nativeGenerator())).toBe(true);
    expect(isAsyncGenerator(customGenerator)).toBe(true);
  });

  it('returns false when throw() is absent', () => {
    const withoutThrow = {
      next: async () => ({value: undefined, done: true}),
      return: async () => ({value: undefined, done: true}),
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    expect(isAsyncGenerator(withoutThrow)).toBe(false);
  });

  it('returns false for plain AsyncIterables, arrays, objects, nullish values, and primitives', () => {
    const plainAsyncIterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => ({value: undefined, done: true}),
        };
      },
    };

    expect(isAsyncGenerator(plainAsyncIterable)).toBe(false);
    expect(isAsyncGenerator([1, 2, 3])).toBe(false);
    expect(isAsyncGenerator({})).toBe(false);
    expect(isAsyncGenerator(null)).toBe(false);
    expect(isAsyncGenerator(undefined)).toBe(false);
    expect(isAsyncGenerator('stream')).toBe(false);
    expect(isAsyncGenerator(123)).toBe(false);
  });
});

describe('toClosableAsyncIterable', () => {
  it('wraps a direct AsyncGenerator in Aclosing and awaits return(undefined) on early break', async () => {
    let cleanedUp = false;
    const returnSpy = vi.fn(async () => {
      await Promise.resolve();
      cleanedUp = true;
      return {value: undefined, done: true as const};
    });
    const generator: AsyncGenerator<number, void, void> = {
      next: vi
        .fn()
        .mockResolvedValueOnce({value: 1, done: false})
        .mockResolvedValueOnce({value: 2, done: false}),
      return: returnSpy,
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    const closable = toClosableAsyncIterable(generator);
    expect(isAclosing(closable)).toBe(true);

    const collected: number[] = [];
    for await (const item of closable) {
      collected.push(item);
      break;
    }

    expect(collected).toEqual([1]);
    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    expect(cleanedUp).toBe(true);
  });

  it('awaits return(undefined) on a direct AsyncGenerator when next() rejects', async () => {
    let cleanedUp = false;
    const returnSpy = vi.fn(async () => {
      await Promise.resolve();
      cleanedUp = true;
      return {value: undefined, done: true as const};
    });
    const generator: AsyncGenerator<number, void, void> = {
      next: async () => {
        throw new Error('generator next failed');
      },
      return: returnSpy,
      throw: async (error: unknown) => {
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };

    await expect(
      (async () => {
        for await (const _item of toClosableAsyncIterable(generator)) {
          // Unreachable because next() rejects.
        }
      })(),
    ).rejects.toThrow('generator next failed');

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    expect(cleanedUp).toBe(true);
  });

  it('acquires the iterator lazily when wrapping an AsyncIterable', async () => {
    const iteratorFactory = vi.fn(() =>
      (async function* () {
        yield 'alpha';
        yield 'beta';
      })(),
    );
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]: iteratorFactory,
    };

    const wrapped = toClosableAsyncIterable(iterable);
    expect(iteratorFactory).not.toHaveBeenCalled();

    const collected: string[] = [];
    for await (const item of wrapped) {
      collected.push(item);
    }

    expect(iteratorFactory).toHaveBeenCalledTimes(1);
    expect(collected).toEqual(['alpha', 'beta']);
  });

  it('closes an AsyncIterable returning an AsyncGenerator on early break and next() rejection', async () => {
    let breakFinalized = false;
    const breakIterable: AsyncIterable<number> = {
      async *[Symbol.asyncIterator]() {
        try {
          yield 10;
          yield 20;
        } finally {
          await Promise.resolve();
          breakFinalized = true;
        }
      },
    };

    for await (const item of toClosableAsyncIterable(breakIterable)) {
      expect(item).toBe(10);
      break;
    }
    expect(breakFinalized).toBe(true);

    let rejectCleanedUp = false;
    const rejectReturnSpy = vi.fn(async () => {
      await Promise.resolve();
      rejectCleanedUp = true;
      return {value: undefined, done: true as const};
    });
    const rejectIterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error('inner generator failed');
          },
          return: rejectReturnSpy,
          throw: async (error: unknown) => {
            throw error;
          },
          [Symbol.asyncIterator]() {
            return this;
          },
        };
      },
    };

    await expect(
      (async () => {
        for await (const _item of toClosableAsyncIterable(rejectIterable)) {
          // Unreachable because next() rejects.
        }
      })(),
    ).rejects.toThrow('inner generator failed');

    expect(rejectReturnSpy).toHaveBeenCalledTimes(1);
    expect(rejectReturnSpy).toHaveBeenCalledWith(undefined);
    expect(rejectCleanedUp).toBe(true);
  });

  it('wraps a standard AsyncIterator exposing only next() and return() without Symbol.asyncIterator on early break', async () => {
    let cleanedUp = false;
    const returnSpy = vi.fn(async () => {
      await Promise.resolve();
      cleanedUp = true;
      return {value: undefined, done: true as const};
    });
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next: vi
            .fn()
            .mockResolvedValueOnce({value: 'first', done: false})
            .mockResolvedValueOnce({value: 'second', done: false}),
          return: returnSpy,
        };
      },
    };

    const collected: string[] = [];
    for await (const item of toClosableAsyncIterable(iterable)) {
      collected.push(item);
      break;
    }

    expect(collected).toEqual(['first']);
    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    expect(cleanedUp).toBe(true);
  });

  it('wraps a standard AsyncIterator exposing only next() and return() without Symbol.asyncIterator on next() rejection', async () => {
    let cleanedUp = false;
    const returnSpy = vi.fn(async () => {
      await Promise.resolve();
      cleanedUp = true;
      return {value: undefined, done: true as const};
    });
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error('iterator next failed');
          },
          return: returnSpy,
        };
      },
    };

    await expect(
      (async () => {
        for await (const _item of toClosableAsyncIterable(iterable)) {
          // Unreachable because next() rejects.
        }
      })(),
    ).rejects.toThrow('iterator next failed');

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
    expect(cleanedUp).toBe(true);
  });

  it('preserves the original next() error when return() also rejects on a standard AsyncIterator', async () => {
    const returnSpy = vi.fn(async () => {
      throw new Error('iterator return failed');
    });
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw new Error('iterator next failed');
          },
          return: returnSpy,
        };
      },
    };

    const closable: AsyncIterable<string> = toClosableAsyncIterable(iterable);
    await expect(
      (async () => {
        for await (const _item of closable) {
          // Unreachable because next() rejects.
        }
      })(),
    ).rejects.toThrow('iterator next failed');

    expect(returnSpy).toHaveBeenCalledTimes(1);
    expect(returnSpy).toHaveBeenCalledWith(undefined);
  });

  it('preserves iterator receiver binding on standard AsyncIterator next() and return() methods', async () => {
    class StatefulClosableIterator implements AsyncIterator<string> {
      private index = 0;
      closed = false;

      async next(): Promise<IteratorResult<string>> {
        if (this.index === 0) {
          this.index += 1;
          return {value: 'first', done: false};
        }
        return {value: 'second', done: false};
      }

      async return(): Promise<IteratorResult<string>> {
        this.closed = true;
        return {value: undefined, done: true};
      }
    }

    const iterator = new StatefulClosableIterator();
    const iterable: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return iterator;
      },
    };

    const collected: string[] = [];
    for await (const item of toClosableAsyncIterable(iterable)) {
      collected.push(item);
      break;
    }

    expect(collected).toEqual(['first']);
    expect(iterator.closed).toBe(true);
  });

  it('preserves AsyncIterables whose iterator has no return() method', async () => {
    const iterable: AsyncIterable<number> = {
      [Symbol.asyncIterator]() {
        const values = [1, 2];
        let index = 0;
        return {
          next: async () =>
            index < values.length
              ? {value: values[index++], done: false}
              : {value: undefined, done: true},
        };
      },
    };

    const closable: AsyncIterable<number> = toClosableAsyncIterable(iterable);
    const collected: number[] = [];
    for await (const item of closable) {
      collected.push(item);
    }

    expect(collected).toEqual([1, 2]);
  });

  it('wraps plain arrays as an AsyncIterable', async () => {
    const items = ['one', 'two'];
    const result: AsyncIterable<string> = toClosableAsyncIterable(items);

    const collected: string[] = [];
    for await (const item of result) {
      collected.push(item);
    }
    expect(collected).toEqual(['one', 'two']);
  });
});
