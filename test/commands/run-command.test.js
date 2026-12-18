import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { describe, it } from 'vitest';
import { insertAccount } from '../../src/infra/account-store.js';
import { saveAuthStateSnapshot, loadAuthState } from '../../src/adapter/auth-state.js';
import { acquireLease, releaseLease } from '../../src/infra/leases.js';
import { ExitCodes } from '../../src/infra/errors.js';
import { composeCommandRuntime } from '../../src/runtime/command-runtime.js';
import { run as runCommand } from '../../src/commands/run.js';
import { makeMemoryStreams } from '../helpers/common.js';
import { mockMerchantProbeTransport } from '../helpers/merchant-probe-transport.js';
import { assertEnvelopeShape } from '../helpers/envelope-assertions.js';
import {
  createInMemoryAuthPort,
  createInMemoryBrowserRuntime,
  createInMemoryMallPort,
} from '../helpers/in-memory-ports.js';
import { createMemoryEndpointTransport } from '../helpers/test-ctx.js';
import { createUpstreamGoods, createUpstreamOrder } from '../fixtures/test-data.js';

const VALID_COOKIE = Object.freeze({
  name: 'PASS_ID',
  value: 'synthetic-pass',
  domain: '.pinduoduo.com',
  path: '/',
});

const BOUND_META = Object.freeze({
  version: 1,
  mall_id: '900001',
  usable: true,
  check_verdict: 'verified',
  scope: 'shop_read',
  checked_at: '2026-12-08T00:00:00.000Z',
  last_check: { verdict: 'verified', reason: 'shop_read', checked_at: '2026-12-08T00:00:00.000Z' },
});

function makeOrderGoodsTransport(overrides = {}) {
  return createMemoryEndpointTransport({
    responses: {
      'orders.list': {
        status: 200,
        raw: { success: true, result: { totalItemNum: 1, pageItems: [createUpstreamOrder()] } },
      },
      'goods.list': {
        status: 200,
        raw: { success: true, result: { total: 1, goods_list: [createUpstreamGoods()] } },
      },
      ...overrides,
    },
  });
}

describe('pdd run command: pre-auth validation, live session execution, and --all-accounts', () => {
  it('fails fast with E_USAGE (exit 2, xhr_count 0) before account resolution or browser launch', async () => {
    // Deliberately zero accounts registered in DB!
    const browser = createInMemoryBrowserRuntime();
    const { streams } = makeMemoryStreams();
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams,
      overrides: {
        browser,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        runtimeConfig: {
          rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true,
        },
      },
    });

    const invalidCases = [
      { commands: [], json: true },
      { commands: ['orders.list'], headed: true, json: true },
      { commands: ['goods.publish'], json: true },
      { commands: ['doctor'], json: true },
      { commands: ['run'], json: true },
      {
        plan: '-',
        allAccounts: true,
        json: true,
        _stdin: Readable.from([JSON.stringify([
          { command: 'orders.list' },
          { command: 'goods.update.price', args: ['--goods-id', '101', '--price-yuan', '19.9'] },
        ])]),
      },
    ];

    try {
      for (const opts of invalidCases) {
        const envelope = await runCommand(opts, { runtime });
        assertEnvelopeShape(envelope, { ok: false, command: 'run', exitCode: ExitCodes.USAGE, hasData: false, hasError: true });
        assert.equal(envelope.error.code, 'E_USAGE');
        assert.equal(envelope.meta.xhr_count, 0);
      }
      assert.equal(browser.launches.length, 0);
    } finally {
      await runtime.closeAll();
    }
  });

  it('runs shorthand queries in a single Live MerchantSession and writes back once only when auth cookies rotate', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createInMemoryBrowserRuntime();
    const transport = makeOrderGoodsTransport();
    const { streams, readStdout } = makeMemoryStreams();
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams,
      overrides: {
        browser,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: transport,
        runtimeConfig: {
          rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true,
        },
      },
    });

    try {
      const envelope = await runCommand({ args: [['orders.list', 'goods.list']], json: true }, { runtime });
      assertEnvelopeShape(envelope, { ok: true, command: 'run', exitCode: 0, hasData: true, hasError: false });
      assert.equal(browser.launches.length, 1);
      // 3 preflight HTTPS calls only; clean cookies skip post-session verifyAndSeal
      assert.equal(httpsSpy.mock.calls.length, 3);
      assert.equal(loadAuthState(account.id).revision, 1);
      assert.equal(envelope.meta.xhr_count, 2);
      assert.equal(envelope.data.mall_id, '900001');
      assert.deepEqual(envelope.data.results.map((r) => r.id), ['orders.list', 'goods.list']);
      assert.equal(envelope.data.results[0].xhr_count, 1);
      assert.equal(envelope.data.results[1].xhr_count, 1);
      const lines = readStdout().trim().split(/\r?\n/);
      assert.equal(lines.length, 1);
      assert.deepEqual(JSON.parse(lines[0]), envelope);
    } finally {
      await runtime.closeAll();
    }
  });

  it('emits unused_flag_mall warning when top-level --mall is passed to pdd run', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createInMemoryBrowserRuntime();
    const transport = makeOrderGoodsTransport();
    const { streams } = makeMemoryStreams();
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams,
      overrides: {
        browser,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: transport,
        runtimeConfig: {
          rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true,
        },
      },
    });

    try {
      assert.equal(runCommand.spec.needsMall, 'none');
      const envelope = await runCommand({ commands: ['orders.list'], mall: '900002', json: true }, { runtime });
      assertEnvelopeShape(envelope, { ok: true, command: 'run', exitCode: 0, hasData: true, hasError: false });
      assert.equal(envelope.meta.warnings.includes('unused_flag_mall'), true);
      assert.equal(envelope.data.mall_id, '900001');
      assert.equal(envelope.data.results[0].data.mall_id, '900001');
    } finally {
      await runtime.closeAll();
    }
  });

  it.each([
    { kind: 'read-only', waitMs: 60_000 },
    { kind: 'write', waitMs: 15_000 },
    { kind: 'read-only', waitMs: 45_000, releaseEarly: true },
  ])('handles a blocked $kind plan after $waitMs ms of lease contention', async ({ kind, waitMs, releaseEarly }) => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });
    const start = Date.now();
    let elapsed = 0;
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams: makeMemoryStreams().streams,
      // Advance only when the lease actually waits, including on a cold command import.
      clock: {
        now: () => start + elapsed,
        sleep: async (ms) => {
          elapsed += ms;
          if (releaseEarly && elapsed >= waitMs) releaseLease('account', account.id, lease.token);
        },
      },
      overrides: {
        browser: createInMemoryBrowserRuntime(),
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: makeOrderGoodsTransport(),
        runtimeConfig: { rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true },
      },
    });
    const lease = await acquireLease('account', account.id, { ttlMs: 120_000 });
    try {
      const plan = kind === 'read-only' ? { commands: ['orders.list'] } : {
        plan: '-',
        _stdin: Readable.from([JSON.stringify([
          { command: 'goods.update.price', args: ['--goods-id', '101', '--price-yuan', '19.9'] },
        ])]),
      };
      const envelope = await runCommand({ ...plan, timeoutMs: 90_000, json: true }, { runtime });
      if (releaseEarly) {
        assert.equal(envelope.ok, true, JSON.stringify(envelope.error));
        assert.ok(elapsed >= waitMs && elapsed < 60_000);
      } else {
        assert.equal(envelope.ok, false);
        assert.equal(envelope.error.code, 'E_LOCK_TIMEOUT');
        assert.equal(elapsed, waitMs);
      }
    } finally {
      releaseLease('account', account.id, lease.token);
      await runtime.closeAll();
    }
  });

  it('supports --all-accounts with stdin read once, account jitter, sub-query cooldown attribution, and partial exit 7 propagation', async () => {
    const shopA = insertAccount({ slug: 'shop-a', identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    const shopB = insertAccount({ slug: 'shop-b', identity: '900002', displayName: 'Shop B' });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [] }, shopA.id);
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [] }, shopB.id);

    let nowMs = Date.now();
    const sleepCalls = [];
    const clock = {
      now: () => nowMs,
      sleep: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    };
    const browser = createInMemoryBrowserRuntime();
    const transport = makeOrderGoodsTransport({
      'orders.list': { status: 429, raw: null },
    });
    const auth = createInMemoryAuthPort({
      merchantIdentity: (_state, opts) => ({
        mallId: String(opts?.expectedMallId ?? '900001'),
        displayName: opts?.expectedMallId === '900002' ? 'Shop B' : 'Shop A',
      }),
    });
    const { streams } = makeMemoryStreams();

    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams,
      clock,
      overrides: {
        browser,
        auth,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: transport,
        runtimeConfig: {
          rateLimitQps: 100,
          rateLimitBurst: 100,
          cooldownThreshold: 1,
          cooldownMs: 300_000,
          mallIdStrictParse: true,
        },
      },
    });

    try {
      const envelope = await runCommand(
        {
          plan: '-',
          allAccounts: true,
          json: true,
          _stdin: Readable.from([JSON.stringify([
            { command: 'orders.list' },
            { command: 'goods.list' },
          ])]),
        },
        { runtime },
      );

      assertEnvelopeShape(envelope, { ok: false, command: 'run', exitCode: ExitCodes.PARTIAL, hasData: true, hasError: true });
      assert.equal(envelope.error.code, 'E_PARTIAL');
      assert.equal(envelope.meta.batch, true);
      assert.equal(envelope.meta.warnings.includes('cooldown_inherited_from:shop-a'), true);
      // Account jitter (2000-5000ms) ran between shop-a and shop-b
      assert.equal(sleepCalls.some((ms) => ms >= 2000 && ms <= 5000), true);
      // Both accounts preserved their succeeded goods.list data alongside E_PARTIAL error!
      for (const slug of ['shop-a', 'shop-b']) {
        const entry = envelope.data.accounts[slug];
        assert.equal(entry.ok, false);
        assert.equal(entry.error.code, 'E_PARTIAL');
        assert.equal(entry.data.summary.succeeded, 1);
        assert.equal(entry.data.summary.failed, 1);
        assert.equal(entry.data.results[0].ok, false);
        assert.equal(entry.data.results[0].error.code, 'E_RATE_LIMIT');
        assert.equal(entry.data.results[1].ok, true);
        assert.equal(entry.data.results[1].data.total, 1);
      }
      assert.equal(envelope.data.accounts['shop-b'].data.results[0].error.detail.cooldown_triggered, true);
      // orders.list ran 4 attempts on shop-a only (cooldown short-circuited shop-b); goods.list ran twice (once per account)
      const orderCalls = transport.calls.filter((call) => call.name === 'orders.list');
      assert.equal(orderCalls.length, 4);
    } finally {
      await runtime.closeAll();
    }
  });

  it('commits auth state once via dirty-check when cookies rotate during a multi-query run', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createInMemoryBrowserRuntime();
    const transport = createMemoryEndpointTransport({
      onEndpoint: async (spec, _params, ctx) => {
        if (spec.name === 'orders.list') {
          await ctx.page.context().addCookies([{ name: 'pdd_session_ext', value: 'rotated-ext', domain: '.pinduoduo.com', path: '/' }]);
          return { status: 200, raw: { success: true, result: { totalItemNum: 1, pageItems: [createUpstreamOrder()] } } };
        }
        return { status: 200, raw: { success: true, result: { total: 1, goods_list: [createUpstreamGoods()] } } };
      },
    });
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams: makeMemoryStreams().streams,
      overrides: {
        browser,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: transport,
        runtimeConfig: {
          rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true,
        },
      },
    });

    try {
      const envelope = await runCommand({ commands: ['orders.list', 'goods.list'], json: true }, { runtime });
      assertEnvelopeShape(envelope, { ok: true, command: 'run', exitCode: 0, hasData: true, hasError: false });
      assert.equal(browser.launches.length, 1);
      // 3 preflight + 3 single post-session verifyAndSeal across both queries
      assert.equal(httpsSpy.mock.calls.length, 6);
      assert.equal(loadAuthState(account.id).revision, 2);
    } finally {
      await runtime.closeAll();
    }
  });

  it('handles cooperative abort mid-plan by emitting an interrupted partial envelope (exit 7) and releasing resources', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const controller = new AbortController();
    const browser = createInMemoryBrowserRuntime();
    const transport = createMemoryEndpointTransport({
      onEndpoint: async (spec) => {
        if (spec.name === 'orders.list') {
          controller.abort();
          return { status: 200, raw: { success: true, result: { totalItemNum: 1, pageItems: [createUpstreamOrder()] } } };
        }
        return { status: 200, raw: { success: true, result: { total: 1, goods_list: [createUpstreamGoods()] } } };
      },
    });
    const runtime = await composeCommandRuntime({
      mode: 'live',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      streams: makeMemoryStreams().streams,
      overrides: {
        browser,
        mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop A' } }),
        endpointTransport: transport,
        runtimeConfig: {
          rateLimitQps: 100, rateLimitBurst: 100, cooldownThreshold: 3, cooldownMs: 60_000, mallIdStrictParse: true,
        },
      },
    });

    try {
      const envelope = await runCommand(
        { commands: ['orders.list', 'goods.list'], concurrency: 1, json: true },
        { runtime, parentSignal: controller.signal },
      );
      assertEnvelopeShape(envelope, { ok: false, command: 'run', exitCode: ExitCodes.PARTIAL, hasData: true, hasError: true });
      assert.equal(envelope.error.code, 'E_PARTIAL');
      assert.deepEqual(envelope.data.summary, { total: 2, attempted: 1, succeeded: 1, failed: 0 });
      assert.equal(envelope.data.results.length, 1);
      assert.equal(envelope.data.results[0].id, 'orders.list');
      assert.equal(envelope.data.results[0].ok, true);
      assert.equal(browser.launches[0].closed, true);
    } finally {
      await runtime.closeAll();
    }
  });
});
