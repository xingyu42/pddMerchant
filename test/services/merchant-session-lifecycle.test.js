import assert from 'node:assert/strict';
import https from 'node:https';
import { describe, it, vi } from 'vitest';
import { insertAccount, putReloginState } from '../../src/infra/account-store.js';
import { PDD_HOME, saveAuthStateSnapshot, loadAuthState } from '../../src/adapter/auth-state.js';
import { savePasswordCredential } from '../../src/adapter/password-credential.js';
import { acquireLease, releaseLease } from '../../src/infra/leases.js';
import { PddCliError, ExitCodes } from '../../src/infra/errors.js';
import { composeCommandRuntime } from '../../src/runtime/command-runtime.js';
import { executeSingle } from '../../src/commands/runner/single-lifecycle.js';
import { MerchantSession } from '../../src/services/merchant-session.js';
import { mockMerchantProbeTransport } from '../helpers/merchant-probe-transport.js';
import { createInMemoryBrowserRuntime, createInMemoryMallPort } from '../helpers/in-memory-ports.js';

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

function createTrackedLiveBrowser({ onOpen } = {}) {
  const base = createInMemoryBrowserRuntime();
  const snapshotCalls = [];
  const closedSessions = [];
  const openCalls = [];
  const pageGotos = [];

  function trackPage(page) {
    const origGoto = page.goto.bind(page);
    return {
      ...page,
      async goto(url, opts) {
        pageGotos.push(url);
        return origGoto(url, opts);
      },
    };
  }

  return {
    ...base,
    snapshotCalls,
    closedSessions,
    openCalls,
    pageGotos,
    async openSession(options = {}) {
      openCalls.push(structuredClone(options));
      if (onOpen) await onOpen(options);
      const real = await base.openSession(options);
      const trackedPage = trackPage(real.page);
      const origCreateSnapshot = real.createSnapshotContext.bind(real);
      const origNewPage = real.context.newPage.bind(real.context);
      const origClose = real.close.bind(real);
      const wrappedContext = {
        ...real.context,
        async newPage() {
          return trackPage(await origNewPage());
        },
      };
      const wrapped = {
        ...real,
        page: { ...trackedPage, context: () => wrappedContext },
        context: wrappedContext,
        async createSnapshotContext(state) {
          snapshotCalls.push(structuredClone(state));
          return origCreateSnapshot(state);
        },
        async close() {
          closedSessions.push(wrapped);
          return origClose();
        },
      };
      return wrapped;
    },
  };
}

async function createLiveSessionRuntime({
  account,
  browser = createTrackedLiveBrowser(),
  mall = createInMemoryMallPort({ currentMall: { id: '900001', name: 'Shop' } }),
  auth,
  passwordLogin,
  clock,
  runtimeConfig = {
    rateLimitQps: 3,
    rateLimitBurst: 3,
    cooldownThreshold: 3,
    cooldownMs: 1000,
    passwordReloginMinIntervalMs: 1_800_000,
    mallIdStrictParse: true,
  },
  opts = {},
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
    correlationId: 'test-corr',
    log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    signal,
    deadlineAt,
  };
}

describe('MerchantSession deterministic fast-fail and fast-path relogin', () => {
  it('fails fast with zero browser launches and zero HTTPS requests on bound_mall_id mismatch', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [VALID_COOKIE],
      origins: [],
      merchant_auth: { ...BOUND_META, mall_id: '900002' },
    }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => err.code === 'E_ACCOUNT_IDENTITY_MISMATCH' && err.exitCode === 3,
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
    } finally {
      await runtime.closeAll();
    }
  });

  it('fails fast with zero browser launches and zero HTTPS requests on known_rejected without password', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [VALID_COOKIE],
      origins: [],
      merchant_auth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
    }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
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
    } finally {
      await runtime.closeAll();
    }
  });

  it('fails fast with zero browser launches and zero HTTPS requests when Live scoped PASS_ID is missing without password', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [{ name: 'device_id', value: 'dev-1', domain: '.pinduoduo.com', path: '/' }],
      origins: [],
    }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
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
    } finally {
      await runtime.closeAll();
    }
  });

  it('fails fast with zero browser launches and zero HTTPS requests when PASS_ID is scoped to /janus only (missing on /earth URLs)', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [{ name: 'PASS_ID', value: 'janus-only', domain: 'mms.pinduoduo.com', path: '/janus' }],
      origins: [],
    }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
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
    } finally {
      await runtime.closeAll();
    }
  });

  it.each([
    { state: { status: 'blocked', reason: 'wrong_password' }, expectedCode: 'E_AUTH_RELOGIN_BLOCKED' },
    { state: { status: 'awaiting_human', reason: 'sms' }, expectedCode: 'E_AUTH_HUMAN_REQUIRED' },
    { state: { status: 'available', reason: 'network_error', lastAttemptAt: '2026-12-08T10:00:00.000Z' }, expectedCode: 'E_AUTH_RELOGIN_FAILED' },
  ])('fails fast with zero browser launches when relogin policy denies ($expectedCode)', async ({ state, expectedCode }) => {
    const nowMs = Date.parse('2026-12-08T10:05:00.000Z');
    const clock = { now: () => nowMs, sleep: async () => {} };
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [VALID_COOKIE],
      origins: [],
      merchant_auth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
    }, account.id);
    savePasswordCredential(account.id, { loginName: 'synthetic-user', password: 'synthetic-password' });
    putReloginState(account.id, state);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser, clock });

    try {
      await assert.rejects(
        MerchantSession.open(runtime),
        (err) => err.code === expectedCode,
      );
      assert.equal(browser.openCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 0);
    } finally {
      await runtime.closeAll();
    }
  });

  it('launches browser once with device state for fast-path relogin on known_rejected and builds authoritative mallCtx', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    const deviceCookie = { name: 'device_id', value: 'trusted-dev', domain: '.pinduoduo.com', path: '/' };
    saveAuthStateSnapshot({
      cookies: [VALID_COOKIE, deviceCookie],
      origins: [],
      merchant_auth: {
        version: 1,
        mall_id: '900001',
        last_check: { verdict: 'rejected', reason: 'login_false', checked_at: '2026-12-08T00:00:00.000Z' },
      },
    }, account.id);
    savePasswordCredential(account.id, { loginName: 'synthetic-user', password: 'synthetic-password' });
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Fast Path Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const passwordLogin = vi.fn(async (page) => {
      await page.context().addCookies([{ name: 'PASS_ID', value: 'relogin-pass', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    const runtime = await createLiveSessionRuntime({ account, browser, passwordLogin });

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.closedSessions.length, 1);
      assert.equal(https.request.mock.calls.length, 3);
    } finally {
      await runtime.closeAll();
    }
  });
});

describe('MerchantSession parallel preflight and structured launch cleanup', () => {
  it('overlaps preflight shop_read with browser.openSession with zero pre-command snapshot contexts', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);

    let releaseBrowser;
    const browserGate = new Promise((resolve) => { releaseBrowser = resolve; });
    const events = [];
    const httpsSpy = mockMerchantProbeTransport(() => {
      events.push('https');
      return { mallId: 900001, mallName: 'Parallel Shop', login: true };
    });

    const browser = createTrackedLiveBrowser({
      onOpen: async () => {
        events.push('browser_start');
        await browserGate;
        events.push('browser_done');
      },
    });
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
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
    } finally {
      await runtime.closeAll();
    }
  });

  it('awaits and closes an in-flight browser launch when preflight fails, with zero unhandledRejection', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let releaseBrowser;
    const browserGate = new Promise((resolve) => { releaseBrowser = resolve; });
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: false });
    const browser = createTrackedLiveBrowser({
      onOpen: async () => { await browserGate; },
    });
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
      const opening = MerchantSession.open(runtime);
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(browser.openCalls.length, 1);
      assert.equal(browser.closedSessions.length, 0);
      releaseBrowser();

      await assert.rejects(opening, { code: 'E_AUTH_EXPIRED' });
      assert.equal(browser.closedSessions.length, 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await runtime.closeAll();
    }
  });

  it('absorbs a delayed browser launch rejection after preflight failure without unhandledRejection', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);

    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let rejectBrowser;
    const browserGate = new Promise((_resolve, reject) => { rejectBrowser = reject; });
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: false });
    const browser = createTrackedLiveBrowser({
      onOpen: async () => { await browserGate; },
    });
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
      const opening = MerchantSession.open(runtime);
      await new Promise((resolve) => setTimeout(resolve, 20));
      rejectBrowser(new Error('late chromium crash'));

      await assert.rejects(opening, { code: 'E_AUTH_EXPIRED' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await runtime.closeAll();
    }
  });

  it('aborts in-flight preflight signal and propagates browser launch error when openSession rejects first', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);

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
    const runtime = await createLiveSessionRuntime({ account, browser, auth });

    try {
      await assert.rejects(MerchantSession.open(runtime), { code: 'E_CHROMIUM_MISSING' });
      assert.ok(capturedSignal);
      assert.equal(capturedSignal.aborted, true);
      assert.equal(preflightAborted, true);
    } finally {
      await runtime.closeAll();
    }
  });

  it('reuses the already-launching browser session for relogin when preflight returns login_false and password exists', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    savePasswordCredential(account.id, { loginName: 'synthetic-user', password: 'synthetic-password' });

    let loggedIn = false;
    mockMerchantProbeTransport(() => ({ mallId: 900001, mallName: 'Reused Browser Shop', login: loggedIn }));
    const browser = createTrackedLiveBrowser();
    const passwordLogin = vi.fn(async (page) => {
      loggedIn = true;
      await page.context().addCookies([{ name: 'PASS_ID', value: 'reused-pass', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    const runtime = await createLiveSessionRuntime({ account, browser, passwordLogin });

    try {
      const session = await MerchantSession.open(runtime);
      try {
        assert.equal(browser.openCalls.length, 1);
        assert.equal(passwordLogin.mock.calls.length, 1);
        assert.equal(session.verifiedMallId, '900001');
        assert.equal(session.defaultMallCtx.activeName, 'Reused Browser Shop');
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.closedSessions.length, 1);
    } finally {
      await runtime.closeAll();
    }
  });
});

describe('MerchantSession authoritative mallCtx, lazy PDD_HOME, isolated tabs, and Fixture mode', () => {
  it('omits PDD_HOME navigation and detectCurrentMall for ordinary queries and short-circuits same-mall --mall', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Authoritative Shop', login: true });

    const browser = createTrackedLiveBrowser();
    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Authoritative Shop' },
      malls: [{ id: '900001', name: 'Authoritative Shop' }, { id: '900002', name: 'Second Shop' }],
    });
    const detectSpy = vi.fn(baseMall.detectCurrentMall);
    const switchSpy = vi.fn(baseMall.switchMall);
    const mall = { ...baseMall, detectCurrentMall: detectSpy, switchMall: switchSpy };
    const runtime = await createLiveSessionRuntime({ account, browser, mall });

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
    } finally {
      await runtime.closeAll();
    }
  });

  it('navigates PDD_HOME for shops.list and cross-shop --mall, restores verified mall, and blocks persist with warning', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const detectSpy = vi.fn(baseMall.detectCurrentMall);
    const switchSpy = vi.fn(baseMall.switchMall);
    const mall = { ...baseMall, detectCurrentMall: detectSpy, switchMall: switchSpy };
    const runtime = await createLiveSessionRuntime({ account, browser, mall });

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
      assert.ok(runtime.warnings.includes('auth_state_identity_mismatch'));
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('retains cross-shop activeMallId and writeback guard when detectCurrentMall returns null or activeId null after switchMall', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
    let detectCount = 0;
    const detectSpy = vi.fn(async () => {
      detectCount += 1;
      if (detectCount === 1) return null;
      return { activeId: null, activeName: '', malls: [], source: null };
    });
    const mall = { ...baseMall, switchMall: switchSpy, detectCurrentMall: detectSpy };
    const runtime = await createLiveSessionRuntime({ account, browser, mall });

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(runtime.warnings.includes('auth_state_identity_mismatch'), true);
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('preserves activeId and activeName across shops.list when detectCurrentMall misses so same-shop --mall still returns valid mallCtx', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop A' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop A', login: true });

    const browser = createTrackedLiveBrowser();
    const baseMall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Shop A' },
      malls: [{ id: '900001', name: 'Shop A' }, { id: '900002', name: 'Shop B' }],
    });
    const switchSpy = vi.fn((...args) => baseMall.switchMall(...args));
    const detectSpy = vi.fn(async () => ({
      activeId: null,
      activeName: '',
      malls: [
        { id: '900001', name: 'Shop A', is_current: false },
        { id: '900002', name: 'Shop B', is_current: false },
      ],
      source: null,
    }));
    const mall = { ...baseMall, switchMall: switchSpy, detectCurrentMall: detectSpy };
    const runtime = await createLiveSessionRuntime({ account, browser, mall });

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
    } finally {
      await runtime.closeAll();
    }
  });

  it('allocates and closes an isolated tab with per-query warnings and correlationId when isolatedPage is true', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });

    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser });

    try {
      const session = await MerchantSession.open(runtime);
      const queryWarnings = [];
      let primaryPage = null;
      let isolatedPage = null;
      try {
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
      } finally {
        await session.close({ persist: true });
      }
    } finally {
      await runtime.closeAll();
    }
  });

  it('supports Fixture mode without launching Chromium, including fixture mall switch and restore', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Fixture Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [], origins: [] }, account.id);

    const browser = createTrackedLiveBrowser();
    const mall = createInMemoryMallPort({
      currentMall: { id: '900001', name: 'Fixture Shop A' },
      malls: [{ id: '900001', name: 'Fixture Shop A' }, { id: '900002', name: 'Fixture Shop B' }],
    });
    const composed = await composeCommandRuntime({
      mode: 'fixture',
      runtimeConfigPolicy: 'maintenance',
      env: {},
      overrides: {
        browser,
        mall,
        runtimeConfig: { mallIdStrictParse: true },
      },
    });
    const runtime = {
      ...composed,
      accountCtx: { accountId: account.id, slug: account.slug, account, source: 'default' },
      opts: {},
      warnings: [],
      correlationId: 'fix-corr',
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      signal: new AbortController().signal,
      deadlineAt: null,
    };

    try {
      const session = await MerchantSession.open(runtime);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.openCalls.length, 0);
    } finally {
      await runtime.closeAll();
    }
  });
});

describe('MerchantSession dirty-check persistence and readonly lease timeout budget', () => {
  it('skips post-session snapshot, HTTPS verification, and DB writes when bound state has no auth-scoped cookie change', async () => {
    const nowMs = Date.now();
    const clock = { now: () => nowMs, sleep: async () => {} };
    const baseCookie = { ...VALID_COOKIE, expires: Math.floor(nowMs / 1000) + 86_400 };
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [baseCookie], origins: [], merchant_auth: BOUND_META }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser, clock });

    try {
      const session = await MerchantSession.open(runtime);
      try {
        await session.run(
          {
            name: 'orders.list',
            needsAuth: true,
            needsMall: 'switch',
            run: async (ctx) => {
              // Add unrelated analytics cookie (different host) — outside auth-scoped URLs.
              await ctx.context.addCookies([{ name: '_ga', value: 'analytics-1', domain: '.analytics.example', path: '/' }]);
              return { ok: true };
            },
          },
          {},
        );
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.snapshotCalls.length, 0);
      assert.equal(httpsSpy.mock.calls.length, 3);
      assert.equal(loadAuthState(account.id).revision, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('runs verifyAndSeal and CAS commit when an auth-scoped cookie changes during session', async () => {
    const nowMs = Date.now();
    const clock = { now: () => nowMs, sleep: async () => {} };
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const runtime = await createLiveSessionRuntime({ account, browser, clock });

    try {
      const session = await MerchantSession.open(runtime);
      try {
        await session.run(
          {
            name: 'orders.list',
            needsAuth: true,
            needsMall: 'switch',
            run: async (ctx) => {
              await ctx.context.addCookies([{ name: 'pdd_auth_extra', value: 'rotated', domain: '.pinduoduo.com', path: '/' }]);
              return { ok: true };
            },
          },
          {},
        );
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(browser.snapshotCalls.length, 1);
      assert.equal(httpsSpy.mock.calls.length, 6);
      assert.equal(loadAuthState(account.id).revision, 2);
    } finally {
      await runtime.closeAll();
    }
  });

  it('first-binds an unbound legacy state once and skips writeback on the next clean session', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [] }, account.id);
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Shop', login: true });

    const browser1 = createTrackedLiveBrowser();
    const runtime1 = await createLiveSessionRuntime({ account, browser: browser1 });
    try {
      const s1 = await MerchantSession.open(runtime1);
      await s1.run({ name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async () => ({}) }, {});
      await s1.close({ persist: true });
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
      const s2 = await MerchantSession.open(runtime2);
      await s2.run({ name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async () => ({}) }, {});
      await s2.close({ persist: true });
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
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({
      cookies: [{ name: 'device_id', value: 'trusted-dev', domain: '.pinduoduo.com', path: '/' }],
      origins: [],
    }, account.id);
    savePasswordCredential(account.id, { loginName: 'synthetic-user', password: 'synthetic-password' });
    const httpsSpy = mockMerchantProbeTransport({ mallId: 900001, mallName: 'Relogin Shop', login: true });
    const browser = createTrackedLiveBrowser();
    const passwordLogin = vi.fn(async (page) => {
      await page.context().addCookies([{ name: 'PASS_ID', value: 'relogin-pass-1', domain: '.pinduoduo.com', path: '/' }]);
      return { outcome: 'success' };
    });
    const runtime = await createLiveSessionRuntime({ account, browser, passwordLogin });

    try {
      const session = await MerchantSession.open(runtime);
      const revisionAfterRelogin = loadAuthState(account.id).revision;
      assert.equal(browser.openCalls.length, 1);
      assert.equal(httpsSpy.mock.calls.length, 3);
      try {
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
      } finally {
        await session.close({ persist: true });
      }
      assert.equal(loadAuthState(account.id).revision, revisionAfterRelogin + 1);
      assert.equal(httpsSpy.mock.calls.length, 6);
    } finally {
      await runtime.closeAll();
    }
  });

  it('awaits and closes an in-flight browser launch when preflight is aborted mid-flight', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [VALID_COOKIE], origins: [], merchant_auth: BOUND_META }, account.id);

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
    const runtime = await createLiveSessionRuntime({ account, browser, auth, signal: controller.signal });

    try {
      const opening = MerchantSession.open(runtime);
      await new Promise((resolve) => setTimeout(resolve, 15));
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 15));
      releaseBrowser();
      await assert.rejects(opening, (err) => ['E_AUTH_CANCELLED', 'E_AUTH_CHECK_INDETERMINATE', 'E_TIMEOUT'].includes(err.code));
      assert.equal(browser.closedSessions.length, 1);
    } finally {
      await runtime.closeAll();
    }
  });

  it('supports Fixture-mode auto-relogin when auth is invalid and password credential is stored', async () => {
    const account = insertAccount({ identity: '900001', displayName: 'Fixture Shop' }, { setDefault: true });
    saveAuthStateSnapshot({ cookies: [], origins: [] }, account.id);
    savePasswordCredential(account.id, { loginName: 'fixture-user', password: 'fixture-password' });

    const browser = createTrackedLiveBrowser();
    const mall = createInMemoryMallPort({ currentMall: { id: '900001', name: 'Fixture Shop' } });
    const composed = await composeCommandRuntime({
      mode: 'fixture',
      runtimeConfigPolicy: 'maintenance',
      env: { PDD_TEST_AUTH_INVALID: '1' },
      overrides: {
        browser,
        mall,
        runtimeConfig: { mallIdStrictParse: true, passwordReloginMinIntervalMs: 1_800_000 },
      },
    });
    const runtime = {
      ...composed,
      accountCtx: { accountId: account.id, slug: account.slug, account, source: 'default' },
      opts: {},
      warnings: [],
      correlationId: 'fix-relogin',
      log: { info: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
      signal: new AbortController().signal,
      deadlineAt: null,
    };

    try {
      const session = await MerchantSession.open(runtime);
      try {
        assert.equal(session.mode, 'fixture');
        assert.equal(loadAuthState(account.id).revision, 2);
        const output = await session.run(
          { name: 'orders.list', needsAuth: true, needsMall: 'switch', run: async (ctx) => ({ mallId: ctx.mallId }) },
          {},
        );
        assert.deepEqual(output, { mallId: '900001' });
      } finally {
        await session.close({ persist: true });
      }
    } finally {
      await runtime.closeAll();
    }
  });
});
