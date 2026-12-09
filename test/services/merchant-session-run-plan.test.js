import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { insertAccount } from '../../src/infra/account-store.js';
import { PDD_HOME, saveAuthStateSnapshot, loadAuthState } from '../../src/adapter/auth-state.js';
import { runEndpoint } from '../../src/adapter/run-endpoint.js';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import { composeCommandRuntime } from '../../src/runtime/command-runtime.js';
import { MerchantSession } from '../../src/services/merchant-session.js';
import { RUN_SCHEDULE_CATEGORIES } from '../../src/commands/run-plan.js';
import { mockMerchantProbeTransport } from '../helpers/merchant-probe-transport.js';
import { createInMemoryBrowserRuntime, createInMemoryMallPort } from '../helpers/in-memory-ports.js';
import { createMemoryEndpointTransport } from '../helpers/test-ctx.js';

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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createTrackedLiveBrowser() {
  const base = createInMemoryBrowserRuntime();
  const createdPages = [];
  const closedPages = [];
  const pageGotos = [];
  const snapshotCalls = [];
  let pageSeq = 0;

  function wrapPage(page, isPrimary) {
    const id = ++pageSeq;
    const origGoto = page.goto.bind(page);
    const origClose = page.close.bind(page);
    const record = { id, isPrimary, closed: false };
    createdPages.push(record);
    return {
      ...page,
      __pageId: id,
      async goto(url, opts) {
        pageGotos.push({ pageId: id, url });
        return origGoto(url, opts);
      },
      async close() {
        record.closed = true;
        closedPages.push(record);
        return origClose();
      },
    };
  }

  return {
    ...base,
    createdPages,
    closedPages,
    pageGotos,
    snapshotCalls,
    async openSession(options = {}) {
      const real = await base.openSession(options);
      const origNewPage = real.context.newPage.bind(real.context);
      const origCreateSnapshot = real.createSnapshotContext.bind(real);
      const wrappedContext = {
        ...real.context,
        async newPage() {
          const p = wrapPage(await origNewPage(), false);
          return { ...p, context: () => wrappedContext };
        },
      };
      const primaryPage = wrapPage(real.page, true);
      return {
        ...real,
        page: { ...primaryPage, context: () => wrappedContext },
        context: wrappedContext,
        async createSnapshotContext(state) {
          snapshotCalls.push(structuredClone(state));
          return origCreateSnapshot(state);
        },
      };
    },
  };
}

function makeQuery({
  index,
  id,
  command = 'orders.list',
  category = RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ,
  exclusive = category !== RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ,
  mutating = category === RUN_SCHEDULE_CATEGORIES.WRITE,
  sharedPage = false,
  needsMall = 'switch',
  mall,
  opts = {},
  run,
}) {
  return {
    index,
    id: id ?? `${command}#${index + 1}`,
    command,
    spec: { name: command, needsAuth: true, needsMall, run },
    opts: mall !== undefined ? { ...opts, mall } : { ...opts },
    mall,
    schedule: { category, exclusive, mutating, sharedPage },
  };
}

async function createLiveRuntime({
  account,
  browser = createTrackedLiveBrowser(),
  mall = createInMemoryMallPort({
    currentMall: { id: '900001', name: 'Shop A' },
    malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
  }),
  transport,
  clock,
  signal = new AbortController().signal,
  deadlineAt = null,
} = {}) {
  const composed = await composeCommandRuntime({
    mode: 'live',
    runtimeConfigPolicy: 'maintenance',
    env: {},
    clock,
    overrides: {
      browser,
      mall,
      ...(transport ? { endpointTransport: transport } : {}),
      runtimeConfig: {
        rateLimitQps: 100,
        rateLimitBurst: 100,
        cooldownThreshold: 2,
        cooldownMs: 60_000,
        passwordReloginMinIntervalMs: 1_800_000,
        mallIdStrictParse: true,
      },
    },
  });
  return {
    ...composed,
    accountCtx: { accountId: account.id, slug: account.slug, account, source: 'default' },
    opts: {},
    warnings: [],
    correlationId: 'run-corr',
    log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    signal,
    deadlineAt,
  };
}

describe('MerchantSession.runPlan multi-query concurrency and barriers', () => {
  it('runs concurrent_read queries with bounded concurrency on isolated tabs and pageSessions in 1 browser launch', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser });
    const gates = [createDeferred(), createDeferred(), createDeferred(), createDeferred()];
    let active = 0;
    let peakActive = 0;
    const seen = [];

    const queries = gates.map((gate, idx) => makeQuery({
      index: idx,
      id: `q${idx}`,
      command: 'orders.list',
      run: async (ctx) => {
        active += 1;
        peakActive = Math.max(peakActive, active);
        await ctx.pageSession.goto(ctx.page, PDD_HOME);
        const sibling = await ctx.pageSession.goto(ctx.page, PDD_HOME);
        assert.notEqual(sibling.__pageId, ctx.page.__pageId);
        ctx.warnings.push(`warn_${idx}`);
        seen.push({
          idx,
          pageId: ctx.page.__pageId,
          siblingId: sibling.__pageId,
          correlationId: ctx.correlation_id,
          pageSession: ctx.pageSession,
        });
        await gate.promise;
        active -= 1;
        return { headline: [`ok ${idx}`], idx, mall_id: ctx.mallId };
      },
    }));

    try {
      const session = await MerchantSession.open(runtime);
      const running = session.runPlan({ concurrency: 2, hasWrites: false, queries });

      await vi.waitFor(() => assert.equal(seen.length, 2));
      assert.equal(active, 2);
      assert.equal(peakActive, 2);
      assert.notEqual(seen[0].pageId, seen[1].pageId);
      assert.notEqual(seen[0].pageSession, seen[1].pageSession);

      gates[0].resolve();
      await vi.waitFor(() => assert.equal(seen.length, 3));
      assert.equal(peakActive, 2);

      const q0PageRecord = browser.createdPages.find((p) => p.id === seen[0].pageId);
      const q0SiblingRecord = browser.createdPages.find((p) => p.id === seen[0].siblingId);
      const q1SiblingRecord = browser.createdPages.find((p) => p.id === seen[1].siblingId);
      assert.equal(q0PageRecord.closed, true);
      assert.equal(q0SiblingRecord.closed, true);
      assert.equal(q1SiblingRecord.closed, false);

      gates[1].resolve();
      gates[2].resolve();
      gates[3].resolve();
      const outcome = await running;
      await session.close({ persist: true });

      assert.equal(browser.launches.length, 1);
      assert.equal(outcome.mallId, '900001');
      assert.equal(outcome.interrupted, false);
      assert.deepEqual(outcome.items.map((item) => item.id), ['q0', 'q1', 'q2', 'q3']);
      assert.deepEqual(outcome.items.map((item) => item.warnings), [['warn_0'], ['warn_1'], ['warn_2'], ['warn_3']]);
      assert.deepEqual(seen.map((entry) => entry.correlationId).sort(), [
        'run-corr:q0', 'run-corr:q1', 'run-corr:q2', 'run-corr:q3',
      ]);
      for (const pageRec of browser.createdPages.filter((p) => !p.isPrimary)) {
        assert.equal(pageRec.closed, true, `tab ${pageRec.id} leaked`);
      }
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('enforces exclusive serial barriers for exclusive_read and write queries while running diagnose.shop and goods.segment concurrently', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser });
    let active = 0;
    const events = [];
    const concurrentAtStart = {};

    const makeTimedQuery = (index, id, command, category, delayMs) => makeQuery({
      index,
      id,
      command,
      category,
      sharedPage: category === RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ,
      needsMall: command === 'shops.list' ? 'current' : 'switch',
      run: async () => {
        active += 1;
        concurrentAtStart[id] = active;
        events.push(`start:${id}`);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        events.push(`end:${id}`);
        active -= 1;
        return { headline: [id] };
      },
    });

    const queries = [
      makeTimedQuery(0, 'r0', 'orders.list', RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ, 25),
      makeTimedQuery(1, 'seg', 'goods.segment', RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ, 25),
      makeTimedQuery(2, 'shop', 'diagnose.shop', RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ, 25),
      makeTimedQuery(3, 'shops', 'shops.list', RUN_SCHEDULE_CATEGORIES.EXCLUSIVE_READ, 15),
      makeTimedQuery(4, 'write', 'goods.update.price', RUN_SCHEDULE_CATEGORIES.WRITE, 15),
      makeTimedQuery(5, 'r2', 'promo.roi', RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ, 15),
      makeTimedQuery(6, 'r3', 'orders.stats', RUN_SCHEDULE_CATEGORIES.CONCURRENT_READ, 15),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 3, hasWrites: true, queries });
      await session.close({ persist: true });

      assert.equal(outcome.items.length, 7);
      assert.equal(outcome.items.every((item) => item.ok), true);

      assert.equal(concurrentAtStart.shops, 1);
      assert.equal(concurrentAtStart.write, 1);
      assert.ok(events.indexOf('start:shop') < events.indexOf('end:r0'));
      assert.ok(events.indexOf('end:r0') < events.indexOf('start:shops'));
      assert.ok(events.indexOf('end:seg') < events.indexOf('start:shops'));
      assert.ok(events.indexOf('end:shop') < events.indexOf('start:shops'));
      assert.ok(events.indexOf('end:shops') < events.indexOf('start:write'));
      assert.ok(events.indexOf('end:write') < events.indexOf('start:r2'));
      assert.ok(events.indexOf('end:write') < events.indexOf('start:r3'));
      assert.ok(events.indexOf('start:r3') < events.indexOf('end:r2'));
    } finally {
      await runtime.closeAll();
    }
  });

  it('barriers cross-shop --mall switches, restores verifiedMallId for default queries, and skips auth writeback with warning', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
    const mall = { ...baseMall, switchMall: switchSpy };
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, mall });

    const seenMalls = [];
    let active = 0;
    const activeAt = {};

    const queries = [
      makeQuery({
        index: 0, id: 'same_mall', command: 'orders.list', mall: '900001',
        run: async (ctx) => {
          active += 1;
          activeAt.same_mall = active;
          await new Promise((r) => setTimeout(r, 20));
          seenMalls.push({ id: 'same_mall', mallId: ctx.mallId });
          active -= 1;
          return { headline: ['same'], mall_id: ctx.mallId };
        },
      }),
      makeQuery({
        index: 1, id: 'default_0', command: 'goods.list',
        run: async (ctx) => {
          active += 1;
          activeAt.default_0 = active;
          await new Promise((r) => setTimeout(r, 20));
          seenMalls.push({ id: 'default_0', mallId: ctx.mallId });
          active -= 1;
          return { headline: ['def0'], mall_id: ctx.mallId };
        },
      }),
      makeQuery({
        index: 2, id: 'cross_1', command: 'orders.list', mall: '900002',
        run: async (ctx) => {
          active += 1;
          activeAt.cross_1 = active;
          await ctx.context.addCookies([{ name: 'PASS_ID', value: 'mutated-cross', domain: '.pinduoduo.com', path: '/' }]);
          await new Promise((r) => setTimeout(r, 15));
          seenMalls.push({ id: 'cross_1', mallId: ctx.mallId });
          active -= 1;
          return { headline: ['cross1'], mall_id: ctx.mallId };
        },
      }),
      makeQuery({
        index: 3, id: 'restored', command: 'goods.list',
        run: async (ctx) => {
          active += 1;
          activeAt.restored = active;
          seenMalls.push({ id: 'restored', mallId: ctx.mallId });
          active -= 1;
          return { headline: ['restored'], mall_id: ctx.mallId };
        },
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 2, hasWrites: false, queries });
      await session.close({ persist: true });

      assert.deepEqual(seenMalls, [
        { id: 'same_mall', mallId: '900001' },
        { id: 'default_0', mallId: '900001' },
        { id: 'cross_1', mallId: '900002' },
        { id: 'restored', mallId: '900001' },
      ]);
      assert.equal(activeAt.cross_1, 1);
      assert.equal(activeAt.restored, 1);
      assert.deepEqual(switchSpy.mock.calls.map((c) => c[1]), ['900002', '900001']);
      assert.equal(browser.pageGotos.filter((g) => g.url === PDD_HOME).length, 2);
      assert.equal(outcome.mallId, '900001');
      assert.equal(session.crossShopSwitched, true);
      assert.equal(runtime.warnings.includes('auth_state_identity_mismatch'), true);
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('retains cross-shop state, restores verifiedMallId, and blocks writeback when detectCurrentMall throws after switchMall', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
    let detectCalls = 0;
    const detectSpy = vi.fn(async (...args) => {
      detectCalls += 1;
      if (detectCalls === 1) {
        throw new PddCliError({ code: 'E_NETWORK', message: 'detect failed after switch', exitCode: ExitCodes.NETWORK });
      }
      return baseMall.detectCurrentMall(...args);
    });
    const mall = { ...baseMall, switchMall: switchSpy, detectCurrentMall: detectSpy };
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, mall });

    const queries = [
      makeQuery({
        index: 0, id: 'cross_fail', command: 'orders.list', mall: '900002',
        run: async (ctx) => ({ mall_id: ctx.mallId }),
      }),
      makeQuery({
        index: 1, id: 'restored_default', command: 'goods.list',
        run: async (ctx) => {
          await ctx.context.addCookies([{ name: 'pdd_auth_extra', value: 'mutated', domain: '.pinduoduo.com', path: '/' }]);
          return { headline: ['restored'], mall_id: ctx.mallId };
        },
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 2, hasWrites: false, queries });
      await session.close({ persist: true });

      assert.equal(outcome.items[0].ok, false);
      assert.equal(outcome.items[0].error.code, 'E_NETWORK');
      assert.equal(outcome.items[1].ok, true);
      assert.equal(outcome.items[1].data.mall_id, '900001');
      assert.deepEqual(switchSpy.mock.calls.map((call) => call[1]), ['900002', '900001']);
      assert.equal(session.crossShopSwitched, true);
      assert.equal(runtime.warnings.includes('auth_state_identity_mismatch'), true);
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('restores verifiedMallId for shops.list after a cross-shop switch even when shops.list opts include --mall', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
    const mall = { ...baseMall, switchMall: switchSpy };
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, mall });

    const queries = [
      makeQuery({
        index: 0, id: 'cross', command: 'orders.list', mall: '900002',
        run: async (ctx) => ({ headline: ['cross'], mall_id: ctx.mallId }),
      }),
      makeQuery({
        index: 1, id: 'shops', command: 'shops.list', category: RUN_SCHEDULE_CATEGORIES.EXCLUSIVE_READ,
        needsMall: 'current', mall: '900002',
        run: async (ctx) => ({ headline: ['shops'], mall_id: ctx.mallId }),
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 2, hasWrites: false, queries });
      await session.close({ persist: true });

      assert.equal(outcome.items[0].data.mall_id, '900002');
      assert.equal(outcome.items[1].data.mall_id, '900001');
      assert.deepEqual(switchSpy.mock.calls.map((call) => call[1]), ['900002', '900001']);
    } finally {
      await runtime.closeAll();
    }
  });

  it('tracks per-query xhr_count, preserves non-throwing goods.update.batch exit codes 7/6, and isolates failures', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const transport = createMemoryEndpointTransport({
      responses: {
        'orders.list': { status: 200, raw: { success: true, result: { totalItemNum: 1, pageItems: [] } } },
      },
    });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, transport });

    const stubEndpoint = {
      name: 'orders.list',
      nav: { url: PDD_HOME },
      successRule: { mode: 'flag' },
      normalize: (raw) => raw.result,
    };

    const queries = [
      makeQuery({
        index: 0, id: 'implicit_xhr', command: 'orders.list',
        run: async (ctx) => {
          await runEndpoint(ctx.page, stubEndpoint, {}, ctx);
          return { headline: ['ok'], items: [], total: 1 };
        },
      }),
      makeQuery({
        index: 1, id: 'failing_query', command: 'goods.list',
        run: async (ctx) => {
          await runEndpoint(ctx.page, stubEndpoint, {}, ctx);
          throw new PddCliError({ code: 'E_NETWORK', message: 'boom', exitCode: ExitCodes.NETWORK });
        },
      }),
      makeQuery({
        index: 2, id: 'batch_partial', command: 'goods.update.batch', category: RUN_SCHEDULE_CATEGORIES.WRITE,
        run: async () => ({
          data: { headline: ['成功 1，失败 1'], succeeded: 1, failed: 1, results: [] },
          meta: { xhr_count: 2, exit_code: ExitCodes.PARTIAL },
        }),
      }),
      makeQuery({
        index: 3, id: 'batch_all_fail', command: 'goods.update.batch', category: RUN_SCHEDULE_CATEGORIES.WRITE,
        run: async () => ({
          data: { headline: ['成功 0，失败 2'], succeeded: 0, failed: 2, results: [] },
          meta: { xhr_count: 2, exit_code: ExitCodes.BUSINESS },
        }),
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 2, hasWrites: true, queries });
      await session.close({ persist: true });

      assert.equal(outcome.items[0].ok, true, JSON.stringify(outcome.items[0].error));
      assert.equal(outcome.items[0].xhr_count, 1);
      assert.equal(outcome.items[1].ok, false);
      assert.equal(outcome.items[1].exit_code, ExitCodes.NETWORK);
      assert.equal(outcome.items[1].error.code, 'E_NETWORK');
      assert.equal(outcome.items[1].xhr_count, 1);
      assert.equal(outcome.items[2].ok, false);
      assert.equal(outcome.items[2].exit_code, ExitCodes.PARTIAL);
      assert.equal(outcome.items[2].error.code, 'E_PARTIAL');
      assert.equal(outcome.items[2].data.succeeded, 1);
      assert.equal(outcome.items[2].xhr_count, 2);
      assert.equal(outcome.items[3].ok, false);
      assert.equal(outcome.items[3].exit_code, ExitCodes.BUSINESS);
      assert.equal(outcome.items[3].error.code, 'E_BUSINESS');
      assert.equal(outcome.items[3].xhr_count, 2);

      for (const pageRec of browser.createdPages.filter((p) => !p.isPrimary)) {
        assert.equal(pageRec.closed, true, `tab ${pageRec.id} leaked on error`);
      }
    } finally {
      await runtime.closeAll();
    }
  });

  it('stops dispatching new queries on AbortSignal, drains in-flight tabs cleanly, and marks interrupted', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const controller = new AbortController();
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, signal: controller.signal });
    const q1Gate = createDeferred();
    let startedQ2 = false;

    const queries = [
      makeQuery({
        index: 0, id: 'q0', command: 'orders.list',
        run: async () => ({ headline: ['q0'] }),
      }),
      makeQuery({
        index: 1, id: 'q1', command: 'goods.list',
        run: async () => {
          controller.abort();
          await q1Gate.promise;
          return { headline: ['q1'] };
        },
      }),
      makeQuery({
        index: 2, id: 'q2', command: 'promo.roi',
        run: async () => {
          startedQ2 = true;
          return { headline: ['q2'] };
        },
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const running = session.runPlan({ concurrency: 2, hasWrites: false, queries });
      await vi.waitFor(() => assert.equal(controller.signal.aborted, true));
      q1Gate.resolve();
      const outcome = await running;
      await session.close({ persist: false });

      assert.equal(startedQ2, false);
      assert.equal(outcome.interrupted, true);
      assert.deepEqual(outcome.items.map((item) => item.id), ['q0', 'q1']);
      for (const pageRec of browser.createdPages.filter((p) => !p.isPrimary)) {
        assert.equal(pageRec.closed, true);
      }
    } finally {
      await runtime.closeAll();
    }
  });

  it('executes runPlan in Fixture mode with zero browser launches and supports cross-shop switch & restore', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Fixture Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [], origins: [] }, account.id);

    const browser = createTrackedLiveBrowser();
    const mall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Fixture Shop' },
      malls: [{ id: '900001', name: 'Fixture Shop' }, { id: '900002', name: 'Fixture Shop B' }],
    });
    const composed = await composeCommandRuntime({
      mode: 'fixture',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      overrides: { browser, mall, runtimeConfig: { mallIdStrictParse: true } },
    });
    const runtime = {
      ...composed,
      accountCtx: { accountId: account.id, slug: account.slug, account, source: 'default' },
      opts: {},
      warnings: [],
      correlationId: 'fix-run',
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      signal: new AbortController().signal,
      deadlineAt: null,
    };

    const queries = [
      makeQuery({ index: 0, id: 'cross', command: 'orders.list', mall: '900002', run: async (ctx) => ({ mall_id: ctx.mallId }) }),
      makeQuery({ index: 1, id: 'shops', command: 'shops.list', category: RUN_SCHEDULE_CATEGORIES.EXCLUSIVE_READ, needsMall: 'current', run: async (ctx) => ({ mall_id: ctx.mallId }) }),
      makeQuery({ index: 2, id: 'after', command: 'goods.list', run: async (ctx) => ({ mall_id: ctx.mallId }) }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 2, hasWrites: false, queries });
      await session.close({ persist: true });

      assert.equal(browser.launches.length, 0);
      assert.equal(outcome.mallId, '900001');
      assert.deepEqual(outcome.items.map((item) => item.data.mall_id), ['900002', '900001', '900001']);
    } finally {
      await runtime.closeAll();
    }
  });

  it('shares one EndpointClient cooldown state across queries in the same MerchantSession', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    let nowMs = Date.now();
    const clock = { now: () => nowMs, sleep: async (ms) => { nowMs += ms; } };
    const transport = createMemoryEndpointTransport({
      responses: {
        'orders.list': { status: 429, raw: null },
      },
    });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, transport, clock });

    const stubEndpoint = {
      name: 'orders.list',
      nav: { url: PDD_HOME },
      successRule: { mode: 'flag' },
      normalize: (raw) => raw.result,
    };

    const queries = [0, 1, 2].map((idx) => makeQuery({
      index: idx,
      id: `rate_${idx}`,
      command: 'orders.list',
      run: async (ctx) => runEndpoint(ctx.page, stubEndpoint, {}, ctx),
    }));

    try {
      const session = await MerchantSession.open(runtime);
      const outcome = await session.runPlan({ concurrency: 1, hasWrites: false, queries });
      await session.close({ persist: false });

      assert.equal(outcome.items[0].error.code, 'E_RATE_LIMIT');
      assert.equal(outcome.items[1].error.code, 'E_RATE_LIMIT');
      assert.equal(outcome.items[2].error.code, 'E_RATE_LIMIT');
      assert.equal(outcome.items[2].error.detail.cooldown_triggered, true);
      assert.equal(transport.calls.length, 8);
    } finally {
      await runtime.closeAll();
    }
  });

  it('shares the primary page concurrently for sharedPage queries while isolating cross-origin reads', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser });
    const gate = createDeferred();
    const seen = [];
    let active = 0;
    let peakActive = 0;

    const queries = [
      makeQuery({
        index: 0, id: 'orders', command: 'orders.list', sharedPage: true,
        run: async (ctx) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          seen.push({ id: 'orders', pageId: ctx.page.__pageId });
          await gate.promise;
          active -= 1;
          return { headline: ['orders'] };
        },
      }),
      makeQuery({
        index: 1, id: 'goods', command: 'goods.list', sharedPage: true,
        run: async (ctx) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          seen.push({ id: 'goods', pageId: ctx.page.__pageId });
          await gate.promise;
          active -= 1;
          return { headline: ['goods'] };
        },
      }),
      makeQuery({
        index: 2, id: 'promo', command: 'promo.roi', sharedPage: false,
        run: async (ctx) => {
          active += 1;
          peakActive = Math.max(peakActive, active);
          seen.push({ id: 'promo', pageId: ctx.page.__pageId });
          await gate.promise;
          active -= 1;
          return { headline: ['promo'] };
        },
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const running = session.runPlan({ concurrency: 3, hasWrites: false, queries });
      await vi.waitFor(() => assert.equal(seen.length, 3));
      assert.equal(peakActive, 3);
      const ordersPageId = seen.find((entry) => entry.id === 'orders').pageId;
      const goodsPageId = seen.find((entry) => entry.id === 'goods').pageId;
      const promoPageId = seen.find((entry) => entry.id === 'promo').pageId;
      assert.equal(ordersPageId, goodsPageId);
      assert.notEqual(promoPageId, ordersPageId);

      gate.resolve();
      const outcome = await running;
      await session.close({ persist: false });

      assert.equal(outcome.items.every((item) => item.ok), true);
      assert.equal(browser.createdPages.length, 2);
      assert.equal(browser.createdPages.find((p) => p.id === promoPageId).closed, true);
    } finally {
      await runtime.closeAll();
    }
  });

  it('deduplicates overlapping readOnly requests via singleflight cache and invalidates on write or cross-shop switch', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    let goodsFetchCount = 0;
    const readOnlyGoodsEndpoint = {
      name: 'goods.list',
      readOnly: true,
      strategy: 'page-api',
      nav: { url: PDD_HOME },
      apiUrl: '/vodka/v2/mms/query/display/mall/goodsList',
      buildPayload: (params = {}) => ({ page: params.page ?? 1, size: params.size ?? 50 }),
      successRule: { mode: 'flag' },
      normalize: (raw) => raw.result,
    };
    const writePriceEndpoint = {
      name: 'goods.update.price',
      strategy: 'page-api',
      nav: { url: PDD_HOME },
      apiUrl: '/guide-api/mms/sync/edit/price',
      buildPayload: (params = {}) => ({ goods_id: params.goods_id, price: params.price }),
      successRule: { mode: 'flag' },
      normalize: (raw) => raw.result,
    };

    const gate = createDeferred();
    const transport = createMemoryEndpointTransport(async (spec) => {
      if (spec.name === 'goods.list') {
        goodsFetchCount += 1;
        if (goodsFetchCount === 1) await gate.promise;
        return { status: 200, raw: { success: true, result: { fetchNo: goodsFetchCount, items: [{ id: 1 }] } } };
      }
      return { status: 200, raw: { success: true, result: { updated: true } } };
    });

    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveRuntime({ account, browser, transport });

    const queries = [
      makeQuery({
        index: 0, id: 'concurrent_a', command: 'goods.list', sharedPage: true,
        run: async (ctx) => {
          const res = await runEndpoint(ctx.page, readOnlyGoodsEndpoint, { page: 1, size: 50 }, ctx);
          res.items.push({ id: 999 });
          return { data: { headline: ['a'], fetchNo: res.fetchNo, count: res.items.length }, meta: { xhr_count: 1 } };
        },
      }),
      makeQuery({
        index: 1, id: 'concurrent_b', command: 'goods.segment', sharedPage: true,
        run: async (ctx) => {
          const res = await runEndpoint(ctx.page, readOnlyGoodsEndpoint, { size: 50, page: 1 }, ctx);
          return { headline: ['b'], fetchNo: res.fetchNo, count: res.items.length };
        },
      }),
      makeQuery({
        index: 2, id: 'write_price', command: 'goods.update.price', category: RUN_SCHEDULE_CATEGORIES.WRITE,
        run: async (ctx) => {
          await runEndpoint(ctx.page, writePriceEndpoint, { goods_id: 1, price: 1990 }, ctx);
          return { headline: ['written'] };
        },
      }),
      makeQuery({
        index: 3, id: 'after_write', command: 'goods.list', sharedPage: true,
        run: async (ctx) => {
          const res = await runEndpoint(ctx.page, readOnlyGoodsEndpoint, { page: 1, size: 50 }, ctx);
          return { data: { headline: ['after_write'], fetchNo: res.fetchNo }, meta: { xhr_count: 1 } };
        },
      }),
      makeQuery({
        index: 4, id: 'cross_shop', command: 'goods.list', mall: '900002', sharedPage: true,
        run: async (ctx) => {
          const res = await runEndpoint(ctx.page, readOnlyGoodsEndpoint, { page: 1, size: 50 }, ctx);
          return { headline: ['cross'], fetchNo: res.fetchNo };
        },
      }),
      makeQuery({
        index: 5, id: 'back_default', command: 'goods.list', sharedPage: true,
        run: async (ctx) => {
          const res = await runEndpoint(ctx.page, readOnlyGoodsEndpoint, { page: 1, size: 50 }, ctx);
          return { headline: ['back'], fetchNo: res.fetchNo };
        },
      }),
    ];

    try {
      const session = await MerchantSession.open(runtime);
      const running = session.runPlan({ concurrency: 2, hasWrites: true, queries });
      await vi.waitFor(() => assert.equal(goodsFetchCount, 1));
      gate.resolve();
      const outcome = await running;
      await session.close({ persist: false });

      assert.equal(outcome.items.every((item) => item.ok), true);
      // Query 0 and 1 coalesced to fetchNo 1; mutation in query 0 did not leak to query 1
      assert.equal(outcome.items[0].data.fetchNo, 1);
      assert.equal(outcome.items[0].xhr_count, 1);
      assert.equal(outcome.items[1].data.fetchNo, 1);
      assert.equal(outcome.items[1].data.count, 1);
      assert.equal(outcome.items[1].xhr_count, 0);
      // After write, cache was cleared -> fetchNo 2
      assert.equal(outcome.items[3].data.fetchNo, 2);
      assert.equal(outcome.items[3].xhr_count, 1);
      // Cross-shop switch cleared cache -> fetchNo 3; restoring default cleared cache -> fetchNo 4
      assert.equal(outcome.items[4].data.fetchNo, 3);
      assert.equal(outcome.items[5].data.fetchNo, 4);
      assert.equal(goodsFetchCount, 4);
    } finally {
      await runtime.closeAll();
    }
  });
});
