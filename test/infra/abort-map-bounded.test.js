import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { mapBounded } from '../../src/infra/abort.js';

describe('mapBounded', () => {
  it('returns an empty array for empty inputs and throws if already aborted', async () => {
    assert.deepEqual(await mapBounded([], 3, async () => 'x'), []);

    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      mapBounded([], 3, async () => 'x', aborted.signal),
      { code: 'E_TIMEOUT' },
    );
  });

  it('rejects non-positive or non-integer concurrency', async () => {
    for (const bad of [0, -1, 1.5, NaN, '2']) {
      await assert.rejects(
        mapBounded([1], bad, async (item) => item),
        RangeError,
      );
    }
  });

  it('runs workers up to bounded concurrency while preserving input order', async () => {
    let active = 0;
    let peak = 0;
    const delays = [35, 5, 25, 10, 15];
    const output = await mapBounded(delays, 2, async (delay, index) => {
      active += 1;
      peak = Math.max(peak, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, delay));
        return `${index}:${delay}`;
      } finally {
        active -= 1;
      }
    });

    assert.equal(peak, 2);
    assert.deepEqual(output, ['0:35', '1:5', '2:25', '3:10', '4:15']);
  });

  it('stops dispatching remaining items after a worker throws and awaits in-flight workers cleanly', async () => {
    const started = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        mapBounded([0, 1, 2, 3, 4], 2, async (item) => {
          started.push(item);
          if (item === 0) throw new Error('boom-0');
          await new Promise((resolve) => setTimeout(resolve, 20));
          return item;
        }),
        { message: 'boom-0' },
      );
      assert.deepEqual(started, [0, 1]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('aborts pending dispatches when AbortSignal triggers mid-run', async () => {
    const controller = new AbortController();
    const started = [];
    await assert.rejects(
      mapBounded([0, 1, 2, 3], 1, async (item) => {
        started.push(item);
        if (item === 0) controller.abort();
        return item;
      }, controller.signal),
      { code: 'E_TIMEOUT' },
    );
    assert.deepEqual(started, [0]);
  });
});
