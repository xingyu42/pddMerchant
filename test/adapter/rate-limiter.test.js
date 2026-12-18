import assert from 'node:assert/strict';
import { it } from 'vitest';
import { createRateLimiter } from '../../src/adapter/rate-limiter.js';

it('shares the burst across endpoints and waits for the next token at two requests per second', async () => {
  let now = 0;
  const limiter = createRateLimiter({
    qps: 2,
    burst: 1,
    now: () => now,
    sleep: async (ms) => { now += ms; },
  });

  assert.equal((await limiter.acquire('orders.list')).waitMs, 0);
  assert.equal((await limiter.acquire('goods.list')).waitMs, 500);
  assert.equal(now, 500);
});
