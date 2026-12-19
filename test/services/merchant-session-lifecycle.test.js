import assert from 'node:assert/strict';
import { describe, it, vi } from 'vitest';
import { insertAccount, putReloginState } from '../../src/infra/account-store.js';
import { PDD_HOME, saveAuthStateSnapshot, loadAuthState } from '../../src/adapter/auth-state.js';
import { savePasswordCredential } from '../../src/adapter/password-credential.js';
import { acquireLease, releaseLease } from '../../src/infra/leases.js';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import { composeCommandRuntime } from '../../src/runtime/command-runtime.js';
import { executeSingle } from '../../src/commands/runner/single-lifecycle.js';
import { MerchantSession } from '../../src/services/merchant-session.js';
import { BOUND_META, VALID_COOKIE, mockMerchantProbeTransport } from '../helpers/merchant-probe-transport.js';
import { createInMemoryMallPort, createTrackedLiveBrowser } from '../helpers/in-memory-ports.js';

const DEFAULT_RUNTIME_CONFIG = {
  rateLimitQps: 3,
  rateLimitBurst: 3,
  cooldownThreshold: 3,
  cooldownMs: 1000,
  passwordReloginMinIntervalMs: 1_800_000,
  mallIdStrictParse: true,
};

async function createLiveSessionRuntime({
  account,
  mode = 'live',
  env = {},
  browser = createTrackedLiveBrowser(),
  mall = createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop' } }),
  auth,
  passwordLogin,
  clock,
  runtimeConfig = DEFAULT_RUNTIME_CONFIG,
  opts = {},
  correlationId = 'test-corr',
  signal = new AbortController().signal,
  deadlineAt = null,
} = {}) {
  const composed = await composeCommandRuntime({
    mode,
    runtimeConfigPolicy: 'maintenance',
    env,
    clock,
    overrides: {
      browser,
      mall,
      ...(auth ? { auth } : {}),
      ...(passwordLogin ? { passwordLogin } : {}),
      runtimeConfig,
    },
  });
  return {
    ...composed,
    accountCtx: {
      accountId: account.id,
      slug: account.slug,
      account,
      source: 'default',
    },
    opts,
    warnings: [],
    correlationId,
    log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    signal,
    deadlineAt,
  };
}

// Seeds account 900001, optional credentials/probe mock, and runtime; always closes runtime on exit.
async function withLiveSession({
  displayName = 'Shop',
  cookies = [VALID_COOKIE],
  origins = [],
  merchantAuth = BOUND_META,
  passwordCredential = false,
  reloginState,
  probe = { mallId: 900001, mallName: displayName, login: true },
  mode = 'live',
  env = {},
  runtimeConfig,
  correlationId,
  browser = createTrackedLiveBrowser(),
  mall,
  auth,
  passwordLogin,
  clock,
  signal,
} = {}, fn) {
  const account = insertAccount({ identity: '900001', displayName }, { setDefault: true });
  saveAuthStateSnapshot({
    cookies,
    origins,
    ...(merchantAuth !== undefined ? { merchant_auth: merchantAuth } : {}),
  }, account.id);
  if (passwordCredential) {
    savePasswordCredential(account.id, { loginName: 'synthetic-user', password: 'synthetic-password' });
  }
  if (reloginState) putReloginState(account.id, reloginState);
  const httpsSpy = probe ? mockMerchantProbeTransport(probe) : null;
  const runtime = await createLiveSessionRuntime({
    account,
    mode,
    env,
    runtimeConfig,
    correlationId,
    browser,
    mall,
    auth,
    passwordLogin,
    clock,
    signal,
  });
  try {
    return await fn({ account, browser, httpsSpy, runtime });
  } finally {
    await runtime.closeAll();
  }
}

async function withOpenedSession(runtime, fn) {
  const session = await MerchantSession.open(runtime);
  try {
    return await fn(session);
  } finally {
    await session.close({ persist: true });
  }
}

function makeTwoShopMall({ shopAName = 'Shop A', detectImpl } = {}) {
  const baseMall = createInMemoryMallPort({
    currentMall: { id: '900001', name: shopAName },
    malls: [{ id: '900001', name: shopAName }, { id: '900002', name: 'Shop B' }],
  });
  const detectSpy = vi.fn(detectImpl ?? baseMall.detectCurrentMall);
  const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
  return { mall: { ...baseMall, detectCurrentMall: detectSpy, switchMall: switchSpy }, detectSpy, switchSpy };
}

describe('MerchantSession deterministic fast-fail and fast-path relogin', () => {
  it('fails fast with zero browser launches and zero HTTPS requests on bound_mall_id mismatch', async () => {
    await withLiveSession({ merchantAuth: { ...BOUND_META, mall_id: '900002' } }, async ({ browser, httpsSpy, runtime }) => {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => err.code === 'E_ACCOUNT_IDENTITY_MISMATCH' && err.exitCode === 3,
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
    });
  });

  it('fails fast with zero browser launches and zero HTTPS requests on known_rejected without password', async () => {
    await withLiveSession({
      merchantAuth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
    }, async ({ account, browser, httpsSpy, runtime }) => {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => {
          assert.equal(err.code, 'E_AUTH_EXPIRED');
          assert.deepEqual(err.detail, { reason: 'known_rejected', verdict: 'rejected', http_status: null });
          return true;
        },
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    });
  });

  it('fails fast with zero browser launches and zero HTTPS requests when Live scoped PASS_ID is missing without password', async () => {
    await withLiveSession({
      cookies: [{ name: 'device_id', value: 'dev-1', domain: '.pinduoduo.com', path: '/' }],
      merchantAuth: undefined,
    }, async ({ account, browser, httpsSpy, runtime }) => {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => {
          assert.equal(err.code, 'E_AUTH_EXPIRED');
          assert.deepEqual(err.detail, { reason: 'auth_missing', verdict: 'rejected', http_status: null });
          return true;
        },
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
      assert.equal(loadAuthState(account.id).metadata.last_check.reason, 'auth_missing');
    });
  });

  it('fails fast with zero browser launches and zero HTTPS requests when PASS_ID is scoped to /janus only (missing on /earth URLs)', async () => {
    await withLiveSession({
      cookies: [{ name: 'PASS_ID', value: 'janus-only', domain: 'mms.pinduoduo.com', path: '/janus' }],
      merchantAuth: undefined,
    }, async ({ account, browser, httpsSpy, runtime }) => {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => {
          assert.equal(err.code, 'E_AUTH_EXPIRED');
          assert.deepEqual(err.detail, { reason: 'auth_missing', verdict: 'rejected', http_status: null });
          return true;
        },
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
      assert.equal(loadAuthState(account.id).metadata.last_check.reason, 'auth_missing');
    });
  });

  it.each([
    { state: { status: 'blocked', reason: 'wrong_password' }, expectedCode: 'E_AUTH_RELOGIN_BLOCKED' },
    { state: { status: 'awaiting_human', reason: 'sms' }, expectedCode: 'E_AUTH_HUMAN_REQUIRED' },
    { state: { status: 'available', reason: 'network_error', lastAttemptAt: '2026-12-08T10:00:00.000Z' }, expectedCode: 'E_AUTH_RELOGIN_FAILED' },
  ])('fails fast with zero browser launches when relogin policy denies ($expectedCode)', async ({ state, expectedCode }) => {
    const nowMs = Date.parse('2026-12-08T10:05:00.000Z');
    await withLiveSession({
      merchantAuth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
      passwordCredential: true,
      reloginState: state,
      clock: { now: () => nowMs, sleep: async () => {} },
    }, async ({ browser, httpsSpy, runtime }) => {
      await assert.rejects(MerchantSession.open(runtime), (err) => err.code === expectedCode);
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
    });
  });

  it('launches browser once with device state for fast-path relogin on known_rejected and builds authoritative mallCtx', async () => {
    const deviceCookie = { name: 'device_id', value: 'trusted-dev', domain: '.pinduoduo.com', path: '/' };
    const passwordLogin = vi.fn(async (page) => {
      await page.context().addCookies([{ name: 'PASS_ID', value: 'relogin-pass', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    await withLiveSession({
      cookies: [VALID_COOKIE, deviceCookie],
      merchantAuth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
      passwordCredential: true,
      probe: { mallId: 900001, mallName: 'Fast Path Shop', login: true },
      passwordLogin,
    }, async ({ browser, httpsSpy, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        assert.equal(browser.openCalls.length, 1);
        assert.deepEqual(browser.openCalls[0].storageState, { cookies: [deviceCookie], origins: [] });
        assert.equal(passwordLogin.mock.calls.length, 1);
        assert.equal(session.verifiedMallId, '900001');
        assert.deepEqual(session.defaultMallCtx, {
          activeId: '900001',
          activeName: 'Fast Path Shop',
          malls: [],
          source: 'verified_shop_endpoint',
        });
        const output = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ mall_id: ctx.mallId, name: ctx.mallCtx.activeName }) },
          {},
        );
        assert.deepEqual(output, { mall_id: '900001', name: 'Fast Path Shop' });
      });
      assert.equal(browser.closedSessions.length, 1);
      assert.equal(httpsSpy.mock.calls.length, 3);
    });
  });
});

describe('MerchantSession parallel preflight and structured launch cleanup', () => {
  it('overlaps preflight shop_read with browser.openSession with zero pre-command snapshot contexts', async () => {
    let releaseBrowser;
    const browserGate = new Promise((resolve) => { releaseBrowser = resolve; });
    const events = [];
    const browser = createTrackedLiveBrowser({
      onOpen: async () => {
        events.push('browser_start');
        await browserGate;
        events.push('browser_done');
      },
    });
    await withLiveSession({
      browser,
      probe: () => {
        events.push('https');
        return { mallId: 900001, mallName: 'Parallel Shop', login: true };
      },
    }, async ({ httpsSpy, runtime }) => {
      const opening = MerchantSession.open(runtime);
      for (let i = 0; i < 30 && httpsSpy.mock.calls.length < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(browser.openCalls.length, 1);
      assert.equal(httpsSpy.mock.calls.length, 3);
      releaseBrowser();

      const session = await opening;
      try {
        assert.equal(browser.snapshotCalls.length, 0);
        assert.equal(events.indexOf('browser_start') < events.indexOf('browser_done'), true);
        assert.equal(session.defaultMallCtx.activeName, 'Parallel Shop');
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 3);
    });
  });

  it('awaits and closes an in-flight browser launch when preflight fails, with zero unhandledRejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let releaseBrowser;
    const browserGate = new Promise((resolve) => { releaseBrowser = resolve; });
    const browser = createTrackedLiveBrowser({ onOpen: async () => { await browserGate; } });

    try {
      await withLiveSession({ browser, probe: { mallId: 900001, mallName: 'Shop', login: false } }, async ({ runtime }) => {
        const opening = MerchantSession.open(runtime);
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.equal(browser.openCalls.length, 1);
        assert.equal(browser.closedSessions.length, 0);
        releaseBrowser();

        await assert.rejects(opening, { code: 'E_AUTH_EXPIRED' });
        assert.equal(browser.closedSessions.length, 1);
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(unhandled, []);
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('absorbs a delayed browser launch rejection after preflight failure without unhandledRejection', async () => {
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    let rejectBrowser;
    const browserGate = new Promise((_resolve, reject) => { rejectBrowser = reject; });
    const browser = createTrackedLiveBrowser({ onOpen: async () => { await browserGate; } });

    try {
      await withLiveSession({ browser, probe: { mallId: 900001, mallName: 'Shop', login: false } }, async ({ runtime }) => {
        const opening = MerchantSession.open(runtime);
        await new Promise((resolve) => setTimeout(resolve, 20));
        rejectBrowser(new Error('late chromium crash'));

        await assert.rejects(opening, { code: 'E_AUTH_EXPIRED' });
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.deepEqual(unhandled, []);
      });
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('aborts in-flight preflight signal and propagates browser launch error when openSession rejects first', async () => {
    let capturedSignal = null;
    let preflightAborted = false;
    const auth = {
      checkMerchant: vi.fn((_state, opts) => {
        capturedSignal = opts.signal;
        return new Promise((resolve) => {
          opts.signal.addEventListener('abort', () => {
            preflightAborted = true;
            resolve({ verdict: 'indeterminate', reason: 'cancelled', http_status: null, checked_at: new Date().toISOString(), authoritative: true });
          }, { once: true });
        });
      }),
      verifyAndSeal: vi.fn(),
      checkConsumerOnline: vi.fn(),
    };
    const browser = createTrackedLiveBrowser({
      onOpen: async () => {
        throw new PddCliError({ code: 'E_CHROMIUM_MISSING', message: 'chromium launch failed', exitCode: ExitCodes.GENERAL });
      },
    });
    await withLiveSession({ probe: null, browser, auth }, async ({ runtime }) => {
      await assert.rejects(MerchantSession.open(runtime), { code: 'E_CHROMIUM_MISSING' });
      assert.ok(capturedSignal);
      assert.equal(capturedSignal.aborted, true);
      assert.equal(preflightAborted, true);
    });
  });

  it('reuses the already-launching browser session for relogin when preflight returns login_false and password exists', async () => {
    let loggedIn = false;
    const passwordLogin = vi.fn(async (page) => {
      loggedIn = true;
      await page.context().addCookies([{ name: 'PASS_ID', value: 'reused-pass', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    await withLiveSession({
      passwordCredential: true,
      probe: () => ({ mallId: 900001, mallName: 'Reused Browser Shop', login: loggedIn }),
      passwordLogin,
    }, async ({ browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        assert.equal(browser.openCalls.length, 1);
        assert.equal(passwordLogin.mock.calls.length, 1);
        assert.equal(session.verifiedMallId, '900001');
        assert.equal(session.defaultMallCtx.activeName, 'Reused Browser Shop');
      });
      assert.equal(browser.closedSessions.length, 1);
    });
  });
});

describe('MerchantSession authoritative mallCtx, lazy PDD_HOME, isolated tabs, and Fixture mode', () => {
  it('omits PDD_HOME navigation and detectCurrentMall for ordinary queries and short-circuits same-mall --mall', async () => {
    const { mall, detectSpy, switchSpy } = makeTwoShopMall({ shopAName: 'Authoritative Shop' });
    await withLiveSession({ probe: { mallId: 900001, mallName: 'Authoritative Shop', login: true }, mall }, async ({ browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        const withoutFlag = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          {},
        );
        assert.deepEqual(withoutFlag, {
          activeId: '900001',
          activeName: 'Authoritative Shop',
          malls: [],
          source: 'verified_shop_endpoint',
        });

        const sameMall = await session.run(
          { name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          { mall: '900001' },
        );
        assert.equal(sameMall.activeId, '900001');
        assert.equal(browser.pageGotos.length, 0);
        assert.equal(detectSpy.mock.calls.length, 0);
        assert.equal(switchSpy.mock.calls.length, 0);

        await assert.rejects(
          session.run({ name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async () => ({}) }, { mall: 'bad-id' }),
          { code: 'E_USAGE', exitCode: 2 },
        );
        assert.equal(browser.pageGotos.length, 0);
      });
    });
  });

  it('navigates PDD_HOME for shops.list and cross-shop --mall, restores verified mall, and blocks persist with warning', async () => {
    const { mall, detectSpy, switchSpy } = makeTwoShopMall();
    await withLiveSession({ displayName: 'Shop A', mall }, async ({ account, browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        const shopsCtx = await session.run(
          { name: 'shops.list', needsAuth: true, needsMall: 'current', run: async (ctx) => ctx.mallCtx },
          {},
        );
        assert.equal(shopsCtx.malls.length, 2);
        assert.deepEqual(browser.pageGotos, [PDD_HOME]);
        assert.equal(detectSpy.mock.calls.length, 1);

        const switchedCtx = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          { mall: '900002' },
        );
        assert.equal(switchedCtx.activeId, '900002');
        assert.equal(session.crossShopSwitched, true);
        assert.equal(switchSpy.mock.calls.length, 1);

        const restoredCtx = await session.run(
          { name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          {},
        );
        assert.equal(restoredCtx.activeId, '900001');
        assert.equal(switchSpy.mock.calls.length, 2);
      });
      assert.ok(runtime.warnings.includes('auth_state_identity_mismatch'));
      assert.equal(loadAuthState(account.id).revision, 1);
    });
  });

  it('retains cross-shop activeMallId and writeback guard when detectCurrentMall returns null or activeId null after switchMall', async () => {
    let detectCount = 0;
    const { mall, switchSpy } = makeTwoShopMall({
      detectImpl: async () => {
        detectCount += 1;
        return detectCount === 1 ? null : { activeId: null, activeName: '', malls: [], source: null };
      },
    });
    await withLiveSession({ displayName: 'Shop A', mall }, async ({ account, browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        const switchedCtx = await session.run(
          {
            name: 'orders.list',
            needsAuth: true,
            needsMall: 'switch',
            run: async (ctx) => {
              await ctx.context.addCookies([{ name: 'pdd_auth_extra', value: 'cross-shop-cookie', domain: '.pinduoduo.com', path: '/' }]);
              return ctx.mallCtx;
            },
          },
          { mall: '900002' },
        );
        assert.equal(switchedCtx.activeId, '900002');
        assert.equal(session.activeMallId, '900002');
        assert.equal(session.crossShopSwitched, true);

        const restoredCtx = await session.run(
          { name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          {},
        );
        assert.equal(restoredCtx.activeId, '900001');
        assert.equal(session.activeMallId, '900001');
        assert.deepEqual(switchSpy.mock.calls.map((call) => call[1]), ['900002', '900001']);
      });
      assert.equal(runtime.warnings.includes('auth_state_identity_mismatch'), true);
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    });
  });

  it('preserves activeId and activeName across shops.list when detectCurrentMall misses so same-shop --mall still returns valid mallCtx', async () => {
    const { mall, switchSpy } = makeTwoShopMall({
      detectImpl: async () => ({
        activeId: null,
        activeName: '',
        malls: [
          { id: '900001', name: 'Shop A', is_current: false },
          { id: '900002', name: 'Shop B', is_current: false },
        ],
        source: null,
      }),
    });
    await withLiveSession({ displayName: 'Shop A', mall }, async ({ browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        const shopsCtx = await session.run(
          { name: 'shops.list', needsAuth: true, needsMall: 'current', run: async (ctx) => ctx.mallCtx },
          {},
        );
        assert.equal(shopsCtx.activeId, '900001');
        assert.equal(shopsCtx.activeName, 'Shop A');
        assert.equal(shopsCtx.malls.length, 2);

        const sameMallCtx = await session.run(
          { name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ctx.mallCtx },
          { mall: '900001' },
        );
        assert.equal(sameMallCtx.activeId, '900001');
        assert.equal(sameMallCtx.activeName, 'Shop A');
        assert.equal(switchSpy.mock.calls.length, 0);
        assert.deepEqual(browser.pageGotos, [PDD_HOME]);
      });
    });
  });

  it('allocates and closes an isolated tab with per-query warnings and correlationId when isolatedPage is true', async () => {
    await withLiveSession({}, async ({ runtime }) => {
      const queryWarnings = [];
      let primaryPage = null;
      let isolatedPage = null;
      await withOpenedSession(runtime, async (session) => {
        await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => { primaryPage = ctx.page; return {}; } },
          {},
        );
        const info = await session.run(
          {
            name: 'goods.list',
            needsAuth: true,
            needsMall: 'none',
            run: async (ctx) => {
              isolatedPage = ctx.page;
              return { corr: ctx.correlation_id, warnings: ctx.warnings };
            },
          },
          { mall: '900001' },
          { isolatedPage: true, warnings: queryWarnings, correlationId: 'test-corr:q1' },
        );
        assert.notEqual(isolatedPage, primaryPage);
        assert.equal(info.corr, 'test-corr:q1');
        assert.deepEqual(queryWarnings, ['unused_flag_mall']);
        assert.deepEqual(runtime.warnings, []);
      });
    });
  });

  it('supports Fixture mode without launching Chromium, including fixture mall switch and restore', async () => {
    const mall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Fixture Shop A' },
      malls: [{ id: '900001', name: 'Fixture Shop A' }, { id: '900002', name: 'Fixture Shop B' }],
    });
    await withLiveSession({
      displayName: 'Fixture Shop',
      cookies: [],
      merchantAuth: undefined,
      probe: null,
      mode: 'fixture',
      runtimeConfig: { mallIdStrictParse: true },
      correlationId: 'fix-corr',
      mall,
    }, async ({ browser, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        assert.equal(session.mode, 'fixture');
        assert.equal(browser.openCalls.length, 0);
        const first = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ page: ctx.page, mallId: ctx.mallId }) },
          {},
        );
        assert.deepEqual(first, { page: null, mallId: '900001' });

        const switched = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ mallId: ctx.mallId }) },
          { mall: '900002' },
        );
        assert.deepEqual(switched, { mallId: '900002' });

        const restored = await session.run(
          { name: 'goods.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ mallId: ctx.mallId }) },
          {},
        );
        assert.deepEqual(restored, { mallId: '900001' });
      });
      assert.equal(browser.openCalls.length, 0);
    });
  });
});

describe('MerchantSession dirty-check persistence and readonly lease timeout budget', () => {
  it.each([
    {
      label: 'skips post-session snapshot, HTTPS verification, and DB writes when bound state has no auth-scoped cookie change',
      includeExpiry: true,
      // Add unrelated analytics cookie (different host) — outside auth-scoped URLs.
      addedCookie: { name: '_ga', value: 'analytics-1', domain: '.analytics.example', path: '/' },
      expectedSnapshots: 0,
      expectedHttpsCalls: 3,
      expectedRevision: 1,
    },
    {
      label: 'runs verifyAndSeal and CAS commit when an auth-scoped cookie changes during session',
      includeExpiry: false,
      addedCookie: { name: 'pdd_auth_extra', value: 'rotated', domain: '.pinduoduo.com', path: '/' },
      expectedSnapshots: 1,
      expectedHttpsCalls: 6,
      expectedRevision: 2,
    },
  ])('$label', async ({ includeExpiry, addedCookie, expectedSnapshots, expectedHttpsCalls, expectedRevision }) => {
    const nowMs = Date.now();
    const cookies = [includeExpiry ? { ...VALID_COOKIE, expires: Math.floor(nowMs / 1000) + 86_400 } : VALID_COOKIE];
    await withLiveSession({ cookies, clock: { now: () => nowMs, sleep: async () => {} } }, async ({ account, browser, httpsSpy, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        await session.run(
          {
            name: 'orders.list',
            needsAuth: true,
            needsMall: 'switch',
            run: async (ctx) => {
              await ctx.context.addCookies([addedCookie]);
              return { ok: true };
            },
          },
          {},
        );
      });
      assert.equal(browser.snapshotCalls.length, expectedSnapshots);
      assert.equal(httpsSpy.mock.calls.length, expectedHttpsCalls);
      assert.equal(loadAuthState(account.id).revision, expectedRevision);
    });
  });

  it('first-binds an unbound legacy state once and skips writeback on the next clean session', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [] }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });

    const browser1 = createTrackedLiveBrowser();
    const runtime1 = await createLiveSessionRuntime({ account, browser: browser1 });
    try {
      await withOpenedSession(runtime1, (s1) => s1.run({ name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async () => ({}) }, {}));
      assert.equal(browser1.snapshotCalls.length, 1);
      assert.equal(loadAuthState(account.id).revision, 2);
      assert.equal(loadAuthState(account.id).state.merchant_auth.mall_id, '900001');
    } finally {
      await runtime1.closeAll();
    }

    const callsAfterFirst = httpsSpy.mock.calls.length;
    const browser2 = createTrackedLiveBrowser();
    const runtime2 = await createLiveSessionRuntime({ account, browser: browser2 });
    try {
      await withOpenedSession(runtime2, (s2) => s2.run({ name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async () => ({}) }, {}));
      assert.equal(browser2.snapshotCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, callsAfterFirst + 3);
      assert.equal(loadAuthState(account.id).revision, 2);
    } finally {
      await runtime2.closeAll();
    }
  });

  it('gives readonly single commands up to 60s lease wait while write commands keep the 15s wait cap', async () => {
    vi.useFakeTimers();
    try {
      const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
      saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
      mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });

      const firstLease = await acquireLease('account', account.id, { ttlMs: 120_000 });
      const readonlyRuntime = await composeCommandRuntime({
        mode: 'live',
        runtimeConfigPolicy: 'maintenance',
        env: {},
        overrides: {
          browser: createTrackedLiveBrowser(),
          mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop' } }),
          runtimeConfig: { mallIdStrictParse: true, rateLimitQps: 3, rateLimitBurst: 3, cooldownThreshold: 3, cooldownMs: 1000 },
        },
      });
      try {
        const readonlyPending = executeSingle(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', allowAllAccounts: true, run: async () => ({ ok: true }) },
          { accountId: account.id, timeoutMs: 30_000 },
          { emitResult: false, runtime: readonlyRuntime },
        );
        await vi.advanceTimersByTimeAsync(18_000);
        releaseLease('account', account.id, firstLease.token);
        await vi.advanceTimersByTimeAsync(500);
        const readonlyEnvelope = await readonlyPending;
        assert.equal(readonlyEnvelope.ok, true, JSON.stringify(readonlyEnvelope.error));
      } finally {
        await readonlyRuntime.closeAll();
      }

      const secondLease = await acquireLease('account', account.id, { ttlMs: 120_000 });
      const writeRuntime = await composeCommandRuntime({
        mode: 'live',
        runtimeConfigPolicy: 'maintenance',
        env: {},
        overrides: {
          browser: createTrackedLiveBrowser(),
          mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop' } }),
          runtimeConfig: { mallIdStrictParse: true, rateLimitQps: 3, rateLimitBurst: 3, cooldownThreshold: 3, cooldownMs: 1000 },
        },
      });
      try {
        const writePending = executeSingle(
          { name: 'goods.update.price', needsAuth: true, needsMall: 'switch', allowAllAccounts: false, run: async () => ({ ok: true }) },
          { accountId: account.id, timeoutMs: 30_000 },
          { emitResult: false, runtime: writeRuntime },
        );
        await vi.advanceTimersByTimeAsync(15_500);
        const writeEnvelope = await writePending;
        assert.equal(writeEnvelope.ok, false);
        assert.equal(writeEnvelope.error.code, 'E_LOCK_TIMEOUT');
      } finally {
        releaseLease('account', account.id, secondLease.token);
        await writeRuntime.closeAll();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses post-relogin committed tx.state as dirty-check baseline and commits via ownedSession createSnapshotContext when mutated', async () => {
    const passwordLogin = vi.fn(async (page) => {
      await page.context().addCookies([{ name: 'PASS_ID', value: 'relogin-pass-1', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    await withLiveSession({
      cookies: [{ name: 'device_id', value: 'trusted-dev', domain: '.pinduoduo.com', path: '/' }],
      merchantAuth: undefined,
      passwordCredential: true,
      probe: { mallId: 900001, mallName: 'Relogin Shop', login: true },
      passwordLogin,
    }, async ({ account, browser, httpsSpy, runtime }) => {
      let revisionAfterRelogin;
      await withOpenedSession(runtime, async (session) => {
        revisionAfterRelogin = loadAuthState(account.id).revision;
        assert.equal(browser.openCalls.length, 1);
        assert.equal(httpsSpy.mock.calls.length, 3);
        await session.run(
          {
            name: 'orders.list',
            needsAuth: true,
            needsMall: 'switch',
            run: async (ctx) => {
              await ctx.context.addCookies([{ name: 'pdd_session_ext', value: 'rotated-after-relogin', domain: '.pinduoduo.com', path: '/' }]);
              return { ok: true };
            },
          },
          {},
        );
      });
      assert.equal(loadAuthState(account.id).revision, revisionAfterRelogin + 1);
      assert.equal(httpsSpy.mock.calls.length, 6);
    });
  });

  it('awaits and closes an in-flight browser launch when preflight is aborted mid-flight', async () => {
    const controller = new AbortController();
    let releaseBrowser;
    const browserGate = new Promise((resolve) => { releaseBrowser = resolve; });
    const auth = {
      checkMerchant: vi.fn((_state, opts) => new Promise((resolve) => {
        opts.signal.addEventListener('abort', () => {
          resolve({ verdict: 'indeterminate', reason: 'cancelled', http_status: null, checked_at: new Date().toISOString(), authoritative: true });
        }, { once: true });
      })),
      verifyAndSeal: vi.fn(),
      checkConsumerOnline: vi.fn(),
    };
    const browser = createTrackedLiveBrowser({ onOpen: async () => { await browserGate; } });
    await withLiveSession({ probe: null, browser, auth, signal: controller.signal }, async ({ runtime }) => {
      const opening = MerchantSession.open(runtime);
      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 15));
      releaseBrowser();
      await assert.rejects(opening, (err) => ['E_AUTH_CANCELLED', 'E_AUTH_CHECK_INDETERMINATE', 'E_TIMEOUT'].includes(err.code));
      assert.equal(browser.closedSessions.length, 1);
    });
  });

  it('supports Fixture-mode auto-relogin when auth is invalid and password credential is stored', async () => {
    await withLiveSession({
      displayName: 'Fixture Shop',
      cookies: [],
      merchantAuth: undefined,
      passwordCredential: true,
      probe: null,
      mode: 'fixture',
      env: { PDD_TEST_AUTH_INVALID: '1' },
      runtimeConfig: { mallIdStrictParse: true, passwordReloginMinIntervalMs: 1_800_000 },
      correlationId: 'fix-relogin',
      mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Fixture Shop' } }),
    }, async ({ account, runtime }) => {
      await withOpenedSession(runtime, async (session) => {
        assert.equal(session.mode, 'fixture');
        assert.equal(loadAuthState(account.id).revision, 2);
        const output = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ mallId: ctx.mallId }) },
          {},
        );
        assert.deepEqual(output, { mallId: '900001' });
      });
    });
  });
});
