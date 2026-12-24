import assert from 'node:assert/strict';
import { afterEach, beforeEach, it, vi } from 'vitest';
import { EndpointClient, PlaywrightEndpointClient } from '../../src/adapter/endpoint-client.js';
import { runEndpoint } from '../../src/adapter/run-endpoint.js';
import { FixtureStore } from '../../src/adapter/fixtures/core.js';
import { createFixtureEndpointTransport } from '../../src/adapter/fixtures/endpoint.js';
import { executePageApiRequest } from '../../src/adapter/page-api-client.js';
import { TRAFFIC_READY_TIME } from '../../src/adapter/endpoints/traffic.js';
import { ORDER_LIST } from '../../src/adapter/endpoints/orders.js';
import { PROMO_ENTITY_REPORT } from '../../src/adapter/endpoints/promo.js';
import { GOODS_UPDATE_PRICE } from '../../src/adapter/endpoints/goods.js';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import { createCliSandbox, runtimeConfig } from '../helpers/isolated-cli.js';
import { createFactFixtures } from '../fixtures/test-data.js';

vi.mock('../../src/adapter/page-api-client.js', async (importOriginal) => ({
  ...(await importOriginal()),
  executePageApiRequest: vi.fn(),
}));

let sandbox;
let ctx;
beforeEach(() => {
  executePageApiRequest.mockReset();
  ctx = { runtimeConfig, log: { debug() {} } };
});
afterEach(() => {
  sandbox?.dispose();
  sandbox = null;
});

function useFixtures(fixtures, clientOpts = {}) {
  sandbox = createCliSandbox(fixtures);
  const fixtureStore = new FixtureStore({ fixtureDir: sandbox.fixtureDir });
  const client = new EndpointClient({
    transport: createFixtureEndpointTransport({ fixtureStore }),
    cooldownState: {
      map: new Map(),
      threshold: runtimeConfig.cooldownThreshold,
      ms: runtimeConfig.cooldownMs,
    },
    ...clientOpts,
  });
  ctx = { runtimeConfig, log: { debug() {} }, client };
  return { fixtureStore, client };
}

it.each([40002, 54001])('preserves live error mapping and classification for raw business code %s', async (errorCode) => {
  const raw = { success: false, errorCode, errorMsg: 'Synthetic rejection' };
  useFixtures({ 'endpoints/traffic.readyTime.json': raw });
  let fixtureError;
  await assert.rejects(runEndpoint(null, TRAFFIC_READY_TIME, {}, ctx), (error) => {
    assert.ok(error instanceof PddCliError);
    fixtureError = error;
    return true;
  });
  assert.equal(executePageApiRequest.mock.calls.length, 0);
  executePageApiRequest.mockResolvedValue({ status: 200, raw });
  const client = new PlaywrightEndpointClient({ cooldownState: {
    map: new Map(), threshold: runtimeConfig.cooldownThreshold, ms: runtimeConfig.cooldownMs,
  } });
  await assert.rejects(client.execute(TRAFFIC_READY_TIME, {}, {
    page: { url: () => TRAFFIC_READY_TIME.nav.url }, log: ctx.log,
  }), (error) => {
    assert.equal(error.message, fixtureError.message);
    assert.deepEqual({ ...error }, { ...fixtureError });
    return true;
  });
  assert.equal(fixtureError.code, errorCode === 40002 ? 'E_BUSINESS' : 'E_RATE_LIMIT');
  assert.equal(fixtureError.exitCode, errorCode === 40002 ? ExitCodes.BUSINESS : ExitCodes.RATE_LIMIT);
  assert.equal(fixtureError.detail.classification,
    errorCode === 40002 ? 'high-frequency-or-risk-control' : 'business-54001');
});

it('normalizes a successful raw fixture exactly once with page null', async () => {
  const raw = { success: true, errorCode: 0, result: '2026-10-30' };
  useFixtures({ 'endpoints/traffic.readyTime.json': raw });
  const normalize = vi.fn(TRAFFIC_READY_TIME.normalize);
  assert.equal(await runEndpoint(null, { ...TRAFFIC_READY_TIME, normalize }, { noise: 1 }, ctx), '2026-10-30');
  assert.deepEqual(normalize.mock.calls, [[raw, { noise: 1 }]]);
  assert.equal(executePageApiRequest.mock.calls.length, 0);
});

it('shares the raw wrapper with live when a spec has no normalizer', async () => {
  const raw = { success: true, errorCode: 0, result: '2026-10-30' };
  const spec = { ...TRAFFIC_READY_TIME, normalize: undefined };
  useFixtures({ 'endpoints/traffic.readyTime.json': raw });
  const fixture = await runEndpoint(null, spec, {}, ctx);
  executePageApiRequest.mockResolvedValue({ status: 200, raw });
  const live = await new PlaywrightEndpointClient().execute(spec, {}, {
    page: { url: () => spec.nav.url }, log: ctx.log,
  });
  assert.deepEqual(fixture, { raw });
  assert.deepEqual(fixture, live.data);
});

it('applies endpoint-specific success rules and business error mappers', async () => {
  useFixtures({ 'endpoints/goods.update.price.json': { success: false, error_code: 1000, error_msg: 'Synthetic invalid price' } });
  await assert.rejects(
    runEndpoint(null, GOODS_UPDATE_PRICE, {
      goods_id: 101,
      sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
    }, ctx),
    { code: 'E_USAGE', message: 'Synthetic invalid price', exitCode: ExitCodes.USAGE },
  );
});

it('runs the success rule before normalize and rejects malformed successful bodies', async () => {
  useFixtures({ 'endpoints/traffic.readyTime.json': { success: true, result: '2026-10-30' },
    'endpoints/orders.list.json': { success: true, result: {} } });
  const normalize = vi.fn();
  await assert.rejects(runEndpoint(null, { ...TRAFFIC_READY_TIME, normalize }, {}, ctx), { code: 'E_BUSINESS' });
  assert.equal(normalize.mock.calls.length, 0);
  await assert.rejects(runEndpoint(null, ORDER_LIST, {}, ctx), { code: 'E_NETWORK' });
});

it('selects explicit pages and synthesizes empty raw pages without mutating cached fixtures', async () => {
  const fixtures = createFactFixtures();
  const second = structuredClone(fixtures['endpoints/orders.list.json']);
  second.result.pageItems[0].order_sn = 'SYN-PAGE-2';
  useFixtures({ ...fixtures, 'endpoints/orders.list.page2.json': second });
  const first = await runEndpoint(null, ORDER_LIST, {}, ctx);
  first.orders[0].order_sn = 'mutated';
  const repeated = await runEndpoint(null, ORDER_LIST, {}, ctx);
  assert.equal(repeated.orders[0].order_sn, 'SYN-1');
  assert.equal((await runEndpoint(null, ORDER_LIST, { page: 2 }, ctx)).orders[0].order_sn, 'SYN-PAGE-2');
  const empty = await runEndpoint(null, ORDER_LIST, { page: 3 }, ctx);
  assert.deepEqual(empty.orders, []);
  assert.equal(empty.total, first.total);
  assert.equal(empty.raw.success, true);
  const report = await runEndpoint(null, PROMO_ENTITY_REPORT, { page: 2 }, ctx);
  assert.deepEqual(report.entities, []);
  assert.equal(report.totals.spend, 100);
});

it('retains __throws for transport failures and reports missing fixtures deterministically', async () => {
  useFixtures({ 'endpoints/traffic.readyTime.json': { __throws: true,
    __error: { code: 'E_NETWORK', message: 'Synthetic transport failure', exitCode: 5 } } });
  await assert.rejects(runEndpoint(null, TRAFFIC_READY_TIME, {}, ctx), {
    code: 'E_NETWORK', message: 'Synthetic transport failure', exitCode: 5,
  });
  await assert.rejects(runEndpoint(null, ORDER_LIST, {}, ctx), { code: 'E_FIXTURE_MISSING' });
  assert.equal(executePageApiRequest.mock.calls.length, 0);
});

it('skips token waiting while accounting business rate limits and clearing them on success', async () => {
  const limiter = { acquire: vi.fn() };
  const cooldownState = { map: new Map(), threshold: 2, ms: 300_000 };
  const { client } = useFixtures({ 'endpoints/traffic.readyTime.json': { success: false, errorCode: 54001 },
    'endpoints/traffic.readyTime.page2.json': { success: true, errorCode: 0, result: '2026-10-30' },
    ...createFactFixtures() }, { limiter, cooldownState });
  await assert.rejects(client.execute(TRAFFIC_READY_TIME), { code: 'E_RATE_LIMIT' });
  assert.equal(cooldownState.map.get(TRAFFIC_READY_TIME.name).consecutiveFailures, 1);
  const { data, meta } = await client.execute(ORDER_LIST, {}, { correlation_id: 'synthetic' });
  assert.equal(data.total, 1);
  assert.equal(meta.attempt, 1);
  assert.equal(meta.limiter_wait_ms, 0);
  assert.equal(meta.correlation_id, 'synthetic');
  await client.execute(TRAFFIC_READY_TIME, { page: 2 });
  assert.equal(cooldownState.map.has(TRAFFIC_READY_TIME.name), false);
  await assert.rejects(client.execute(TRAFFIC_READY_TIME), { code: 'E_RATE_LIMIT' });
  await assert.rejects(client.execute(TRAFFIC_READY_TIME), { code: 'E_RATE_LIMIT' });
  await assert.rejects(client.execute(TRAFFIC_READY_TIME), (error) => error.detail.cooldown_triggered === true);
  assert.equal(limiter.acquire.mock.calls.length, 0);
});

it('loads declared param variants, falls back to the base fixture and ignores variants for undeclared specs', async () => {
  const spec = { ...TRAFFIC_READY_TIME, fixtureVariantKey: 'goods_id' };
  useFixtures({ 'endpoints/traffic.readyTime.json': { success: true, errorCode: 0, result: '2026-10-30' },
    'endpoints/traffic.readyTime.1001.json': { success: true, errorCode: 0, result: '2026-11-01' } });
  assert.equal(await runEndpoint(null, spec, { goods_id: 1001 }, ctx), '2026-11-01');
  assert.equal(await runEndpoint(null, spec, { goods_id: 1002 }, ctx), '2026-10-30');
  assert.equal(await runEndpoint(null, TRAFFIC_READY_TIME, { goods_id: 1001 }, ctx), '2026-10-30');
});

it('applies __throws injected in a variant fixture', async () => {
  const spec = { ...TRAFFIC_READY_TIME, fixtureVariantKey: 'goods_id' };
  useFixtures({ 'endpoints/traffic.readyTime.json': { success: true, errorCode: 0, result: '2026-10-30' },
    'endpoints/traffic.readyTime.1001.json': { __throws: true,
      __error: { code: 'E_NETWORK', message: 'Synthetic variant failure', exitCode: 5 } } });
  await assert.rejects(runEndpoint(null, spec, { goods_id: 1001 }, ctx), {
    code: 'E_NETWORK', message: 'Synthetic variant failure', exitCode: 5,
  });
});

it('isolates fixture cache per FixtureStore instance and serves raw transport payloads', async () => {
  const firstSandbox = createCliSandbox({
    'endpoints/traffic.readyTime.json': { success: true, errorCode: 0, result: '2026-10-30' },
  });
  const secondSandbox = createCliSandbox({
    'endpoints/traffic.readyTime.json': { success: true, errorCode: 0, result: '2026-11-01' },
  });
  try {
    const firstStore = new FixtureStore({ fixtureDir: firstSandbox.fixtureDir });
    const secondStore = new FixtureStore({ env: { PDD_TEST_FIXTURE_DIR: secondSandbox.fixtureDir } });
    const firstTransport = createFixtureEndpointTransport({ fixtureStore: firstStore });
    const secondTransport = createFixtureEndpointTransport({ fixtureStore: secondStore });

    const firstResult = await firstTransport.send(TRAFFIC_READY_TIME, {}, {});
    const secondResult = await secondTransport.send(TRAFFIC_READY_TIME, {}, {});
    assert.equal(firstResult.status, 200);
    assert.equal(firstResult.response.status(), 200);
    assert.equal(firstResult.raw.result, '2026-10-30');
    assert.equal(secondResult.raw.result, '2026-11-01');

    firstResult.raw.result = 'mutated';
    assert.equal((await firstTransport.send(TRAFFIC_READY_TIME, {}, {})).raw.result, '2026-10-30');
  } finally {
    firstSandbox.dispose();
    secondSandbox.dispose();
  }
});

it('fails closed with E_USAGE for unsupported or omitted spec.strategy matching live transport', async () => {
  const { client } = useFixtures({
    'endpoints/test.unsupported.json': { success: true, errorCode: 0, result: 'ok' },
  });
  const liveClient = new PlaywrightEndpointClient();
  for (const strategy of [undefined, 'fetch', 'legacy']) {
    const spec = {
      name: 'test.unsupported',
      ...(strategy !== undefined ? { strategy } : {}),
      apiUrl: '/desert/test',
      buildPayload: () => ({}),
    };
    const matchError = (err) => err instanceof PddCliError
      && err.code === 'E_USAGE'
      && err.exitCode === ExitCodes.USAGE
      && err.message === 'test.unsupported: unsupported endpoint strategy: null';
    await assert.rejects(client.execute(spec, {}, { log: ctx.log }), matchError);
    await assert.rejects(liveClient.execute(spec, {}, {
      page: { url: () => 'https://mms.pinduoduo.com/' },
      log: ctx.log,
    }), matchError);
  }
});
