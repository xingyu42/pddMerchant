import assert from 'node:assert/strict';
import { it } from 'vitest';
import { acquireQingguoProxyLease } from '../../src/adapter/goods-publish/qingguo-proxy.js';

const now = Date.parse('2026-12-16T00:00:00Z');

function acquireWithRemaining(seconds) {
  const deadline = now / 1000 + seconds;
  return acquireQingguoProxyLease({ authKey: 'synthetic' }, {
    now: () => now,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ code: 'SUCCESS', data: [{ server: '192.0.2.1:8080', deadline }] }),
    }),
  });
}

it('rejects a proxy lease with only 29 seconds remaining', async () => {
  await assert.rejects(acquireWithRemaining(29), (error) => {
    assert.equal(error.code, 'E_PROXY_UNAVAILABLE');
    assert.equal(error.detail.remaining_ms, 29_000);
    return true;
  });
});

it('accepts a proxy lease with exactly 30 seconds remaining', async () => {
  const lease = await acquireWithRemaining(30);
  assert.equal(lease.expiresAt, now + 30_000);
  assert.equal(lease.server, 'http://192.0.2.1:8080');
});
