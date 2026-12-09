import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { createSessionReadCache } from '../../src/services/session-read-cache.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const READ_SPEC = {
  name: 'goods.list',
  readOnly: true,
  method: 'POST',
  apiUrl: '/vodka/v2/mms/query/display/mall/goodsList',
  buildPayload: (params = {}) => ({
    page: params.page ?? 1,
    size: params.size ?? 50,
    is_onsale: params.status === 'offline' ? 0 : 1,
  }),
};

const WRITE_SPEC = {
  name: 'goods.update.price',
  method: 'POST',
  apiUrl: '/guide-api/mms/sync/edit/price',
  buildPayload: (params) => ({ goods_id: params.goods_id, price: params.price }),
};

describe('createSessionReadCache', () => {
  it('coalesces concurrent identical readOnly requests (singleflight) and isolates returned clones', async () => {
    const gate = createDeferred();
    let upstreamCount = 0;
    const baseClient = {
      execute: vi.fn(async () => {
        upstreamCount += 1;
        await gate.promise;
        return { data: { items: [{ id: '1', tags: ['a'] }] }, meta: { endpoint: 'goods.list', attempt: 1 } };
      }),
      call: vi.fn(),
    };

    const cache = createSessionReadCache();
    let q1Upstream = 0;
    let q1Hits = 0;
    let q2Upstream = 0;
    let q2Hits = 0;

    const c1 = cache.wrapClient(baseClient, {
      getMallId: () => '900001',
      onUpstreamCall: () => { q1Upstream += 1; },
      onCacheHit: () => { q1Hits += 1; },
    });
    const c2 = cache.wrapClient(baseClient, {
      getMallId: () => '900001',
      onUpstreamCall: () => { q2Upstream += 1; },
      onCacheHit: () => { q2Hits += 1; },
    });

    // Different param objects that resolve to the exact same payload
    const p1 = c1.call(READ_SPEC, { page: 1, size: 50, status: 'onsale', extra: undefined }, { mallId: '900001', correlation_id: 'q1' });
    const p2 = c2.execute(READ_SPEC, { size: 50, page: 1 }, { mallId: '900001', correlation_id: 'q2' });

    gate.resolve();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(upstreamCount, 1);
    assert.equal(q1Upstream, 1);
    assert.equal(q1Hits, 0);
    assert.equal(q2Upstream, 0);
    assert.equal(q2Hits, 1);
    assert.equal(r2.meta.cache_hit, true);
    assert.equal(r2.meta.correlation_id, 'q2');

    // Mutate r1 and r2; cached entry must stay pristine for r3
    r1.items.push({ id: 'mutated-1' });
    r2.data.items[0].tags.push('mutated-2');

    const r3 = await c2.call(READ_SPEC, { page: 1, size: 50 }, { mallId: '900001' });
    assert.deepEqual(r3, { items: [{ id: '1', tags: ['a'] }] });
    assert.equal(upstreamCount, 1);
    assert.equal(q2Hits, 2);
  });

  it('evicts failed singleflight requests so subsequent calls retry upstream', async () => {
    let calls = 0;
    const baseClient = {
      execute: vi.fn(async () => {
        calls += 1;
        if (calls === 1) throw new Error('transient network error');
        return { data: { ok: true, attempt: calls }, meta: { attempt: 1 } };
      }),
    };
    const cache = createSessionReadCache();
    const client = cache.wrapClient(baseClient, { getMallId: () => '900001' });

    await assert.rejects(client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' }), { message: 'transient network error' });
    assert.equal(cache.size, 0);

    const res = await client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' });
    assert.deepEqual(res.data, { ok: true, attempt: 2 });
    assert.equal(calls, 2);
  });

  it('separates entries by mallId and clears cache on non-readOnly calls or explicit clear()', async () => {
    let calls = 0;
    const baseClient = {
      execute: vi.fn(async (spec, params, ctx) => {
        calls += 1;
        return { data: { name: spec.name, mallId: ctx.mallId, callNo: calls }, meta: {} };
      }),
    };
    const cache = createSessionReadCache();
    const client = cache.wrapClient(baseClient, { getMallId: () => '900001' });

    const a1 = await client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' });
    const b1 = await client.execute(READ_SPEC, { page: 1 }, { mallId: '900002' });
    const a2 = await client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' });
    assert.equal(a1.data.callNo, 1);
    assert.equal(b1.data.callNo, 2);
    assert.equal(a2.data.callNo, 1);
    assert.equal(calls, 2);

    // Executing a non-readOnly (write) endpoint clears all cached reads
    await client.execute(WRITE_SPEC, { goods_id: 1, price: 100 }, { mallId: '900001' });
    assert.equal(cache.size, 0);

    const a3 = await client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' });
    assert.equal(a3.data.callNo, 4);
  });

  it('aborts an individual waiter via AbortSignal without failing the underlying owner request', async () => {
    const gate = createDeferred();
    const baseClient = {
      execute: vi.fn(async () => {
        await gate.promise;
        return { data: { ok: true }, meta: {} };
      }),
    };
    const cache = createSessionReadCache();
    const client = cache.wrapClient(baseClient, { getMallId: () => '900001' });

    const waiterController = new AbortController();
    const owner = client.execute(READ_SPEC, { page: 1 }, { mallId: '900001' });
    const waiter = client.execute(READ_SPEC, { page: 1 }, { mallId: '900001', signal: waiterController.signal });

    waiterController.abort();
    await assert.rejects(waiter, { code: 'E_TIMEOUT' });

    gate.resolve();
    const ownerRes = await owner;
    assert.deepEqual(ownerRes.data, { ok: true });
    assert.equal(baseClient.execute.mock.calls.length, 1);
  });

  it('falls back safely without caching when buildPayload throws and supports call-only clients', async () => {
    const brokenSpec = {
      name: 'promo.entityReport',
      readOnly: true,
      buildPayload: () => { throw new Error('invalid date'); },
    };
    const callOnlyClient = {
      call: vi.fn(async (spec) => ({ endpoint: spec.name })),
    };
    const cache = createSessionReadCache();
    const wrapped = cache.wrapClient(callOnlyClient, { getMallId: () => '900001' });

    await wrapped.call(brokenSpec, {}, { mallId: '900001' });
    await wrapped.call(brokenSpec, {}, { mallId: '900001' });
    assert.equal(callOnlyClient.call.mock.calls.length, 2);

    const okFirst = await wrapped.call(READ_SPEC, { page: 2 }, { mallId: '900001' });
    const okSecond = await wrapped.call(READ_SPEC, { page: 2 }, { mallId: '900001' });
    assert.deepEqual(okFirst, { endpoint: 'goods.list' });
    assert.deepEqual(okSecond, { endpoint: 'goods.list' });
    assert.equal(callOnlyClient.call.mock.calls.length, 3);
  });
});
