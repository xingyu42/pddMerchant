import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, vi } from 'vitest';
import { loadAuthState, saveAuthStateSnapshot } from '../../src/adapter/auth-state.js';
import { insertAccount } from '../../src/infra/account-store.js';
import { get } from '../../src/infra/db.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { createLogger } from '../../src/infra/logger.js';
import { createScrapeCooldown } from '../../src/infra/scrape-cooldown.js';
import { createSourceGoodsCache } from '../../src/services/goods-publish-source-cache.js';
import { serializeSourceCachePayload } from '../../src/services/goods-publish/source-normalizer.js';
import { createSourceProductFetcher } from '../../src/services/goods-publish/source-product-fetcher.js';
import { createInMemoryBrowserRuntime } from '../helpers/in-memory-ports.js';

const tempDirs = [];

function makeTempDir(prefix = 'pdd-source-file-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
  vi.useRealTimers();
  createLogger({ level: 'silent' });
});

function seedConsumerAccount({
  identity = 'consumer-2001',
  displayName = 'Fetcher Consumer',
  cookies = [{ name: 'PDDAccessToken', value: 'token-123', domain: '.yangkeduo.com', path: '/' }],
} = {}) {
  const account = insertAccount({ kind: 'consumer', identity, displayName }, { setDefault: true });
  saveAuthStateSnapshot({ cookies, origins: [] }, account.id);
  return account;
}

function makeMemoryCache(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [String(k), structuredClone(v)]));
  const calls = { read: [], write: [], remove: [] };
  const faults = { read: null, write: null, remove: null };
  return {
    calls,
    faults,
    async read(goodsId) {
      calls.read.push(String(goodsId));
      if (faults.read) throw faults.read;
      const entry = store.get(String(goodsId));
      return entry ? structuredClone(entry) : null;
    },
    async write(goodsId, source) {
      calls.write.push(String(goodsId));
      if (faults.write) throw faults.write;
      store.set(String(goodsId), structuredClone(source));
      return true;
    },
    async remove(goodsId) {
      calls.remove.push(String(goodsId));
      if (faults.remove) throw faults.remove;
      return store.delete(String(goodsId));
    },
    peek(goodsId) {
      const entry = store.get(String(goodsId));
      return entry ? structuredClone(entry) : null;
    },
  };
}

function makeValidObservation(overrides = {}) {
  return {
    goodsID: '123456',
    goodsName: 'Fetcher Cotton Tee',
    catID: 1003,
    catID1: 1001,
    catID2: 1002,
    catID3: 1003,
    price: '14.70',
    carousel: ['https://img.pddpic.com/carousel-1.jpg'],
    skuText: '颜色\n白色',
    properties: '',
    detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
    _fiberFound: true,
    _maskHint: false,
    _url: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET_UIN',
    _title: 'Fetcher Cotton Tee',
    _bodyLen: 800,
    _roots: 'app',
    _appWall: false,
    _decodedSkuSource: {
      goodsID: '123456',
      linePrice: '59',
      skuDimensions: [{ name: '颜色', values: [{ id: '1', text: '白色' }] }],
      skus: [
        {
          skuID: 'sku-w',
          groupPrice: '14.70',
          normalPrice: '25.80',
          quantity: 10,
          thumbUrl: 'https://img.pddpic.com/white.jpg',
          specValues: { 颜色: '白色' },
        },
      ],
      goodsProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' }],
      visitedObjects: 8,
    },
    ...overrides,
  };
}

function makeCachedSource() {
  return {
    goodsID: '123456',
    goodsName: 'Cached Cotton Tee',
    catID: 1003,
    catID1: 1001,
    catID2: 1002,
    catID3: 1003,
    price: '14.70',
    sourceReferencePriceCents: 5900,
    carousel: ['https://img.pddpic.com/carousel-1.jpg'],
    skuText: '颜色\n白色',
    skuDimensions: [{ name: '颜色', values: [{ id: '1', text: '白色' }] }],
    skus: [
      {
        sourceSkuId: 'sku-w',
        specValues: { 颜色: '白色' },
        sourcePriceCents: 1470,
        sourceNormalPriceCents: 2580,
        stock: 10,
        thumbUrl: 'https://img.pddpic.com/white.jpg',
      },
    ],
    goodsProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' }],
    properties: '',
    detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
  };
}

function makeFakeLogger() {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const proxyEnv = { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: 'secret-key' };

describe('SourceProductFetcher', () => {
  it('checks v4 cache first on prepare(), skips cooldown/proxy config on hit, and emits source_cache_cleanup_failed when clearCache fails', async () => {
    const cooldown = createScrapeCooldown({ threshold: 1, cooldownMs: 60_000, statePath: null });
    cooldown.recordSoftBlock({ reason: 'empty_shell' });
    const cache = makeMemoryCache({ 123456: makeCachedSource() });
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const acquireProxyLease = vi.fn();

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: '' },
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        log: makeFakeLogger(),
      });
      assert.deepEqual(Object.keys(fetcher), ['prepare', 'prepareFromFile']);

      const acquisition = await fetcher.prepare('https://mobile.yangkeduo.com/goods.html?goods_id=123456');
      assert.equal(acquisition.goodsId, '123456');
      assert.equal(acquisition.cacheHit, true);

      const source = await acquisition.fetch();
      assert.equal(source.goodsID, '123456');
      assert.equal(acquireProxyLease.mock.calls.length, 0);
      assert.equal(browser.derivedContexts.length, 0);

      cache.faults.remove = new Error('EACCES');
      const warnings = [];
      await acquisition.clearCache(warnings);
      assert.deepEqual(warnings, ['source_cache_cleanup_failed']);
    } finally {
      await session.close();
    }
  });

  it('validates cooldown and Proxy-Required Fetch config in prepare() before fetch or lease acquisition', async () => {
    const cooldown = createScrapeCooldown({ threshold: 1, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const acquireProxyLease = vi.fn();

    const badProxyFetcher = createSourceProductFetcher({
      sourceCache: cache,
      scrapeCooldown: cooldown,
      sourceProxyEnv: { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: '' },
      acquireProxyLease,
      log: makeFakeLogger(),
    });
    await assert.rejects(
      badProxyFetcher.prepare('123456'),
      (err) => err instanceof PddCliError && err.code === 'E_USAGE',
    );
    assert.equal(acquireProxyLease.mock.calls.length, 0);

    cooldown.recordSoftBlock({ reason: 'empty_shell' });
    const cooledFetcher = createSourceProductFetcher({
      sourceCache: cache,
      scrapeCooldown: cooldown,
      sourceProxyEnv: proxyEnv,
      acquireProxyLease,
      log: makeFakeLogger(),
    });
    await assert.rejects(
      cooledFetcher.prepare('123456'),
      (err) => err instanceof PddCliError && err.code === 'E_RATE_LIMIT' && err.detail?.reason === 'ip_soft_block',
    );
    assert.equal(acquireProxyLease.mock.calls.length, 0);
  });

  it('derives read-only Proxy Attempt Contexts via BrowserRuntimePort and retries only E_PROXY_UNAVAILABLE/E_PROXY_NETWORK with [500, 1000]ms backoff', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-25T00:00:00Z'));
    seedConsumerAccount();

    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    cooldown.recordSoftBlock({ reason: 'empty_shell' });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const attemptTimes = [];

    const acquireProxyLease = vi.fn(async () => {
      attemptTimes.push(Date.now());
      const index = attemptTimes.length;
      if (index === 1) {
        throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'busy', exitCode: ExitCodes.NETWORK });
      }
      return {
        provider: 'qingguo',
        server: `http://198.51.100.${index}:42001`,
        expiresAt: Date.now() + 120_000,
        area: '330100',
        isp: '电信',
        requestIdHash: `fp:req00${index}`,
      };
    });

    let observeCalls = 0;
    const observePage = vi.fn(async (page) => {
      observeCalls += 1;
      if (observeCalls === 1) throw new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED');
      return {
        earlyObservation: null,
        observation: makeValidObservation(),
        pageUrl: page.url(),
      };
    });

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        observePage,
        log: makeFakeLogger(),
      });

      const acquisition = await fetcher.prepare('123456');
      assert.equal(acquisition.cacheHit, false);

      const warnings = [];
      const pending = acquisition.fetch({ warnings });
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(1000);
      const source = await pending;

      assert.equal(source.goodsID, '123456');
      assert.equal(source.sourceReferencePriceCents, 5900);
      assert.deepEqual(warnings, ['source_proxy_retry_recovered']);
      assert.deepEqual(acquisition.warnings, ['source_proxy_retry_recovered']);
      assert.deepEqual(attemptTimes.map((t) => t - attemptTimes[0]), [0, 500, 1500]);
      assert.equal(browser.derivedContexts.length, 2);
      assert.equal(browser.derivedContexts[0].proxy.server, 'http://198.51.100.2:42001');
      assert.equal(browser.derivedContexts[1].proxy.server, 'http://198.51.100.3:42001');
      assert.equal(cooldown.status().consecutiveSoftBlock, 0);
      assert.deepEqual(cache.calls.write, ['123456']);
    } finally {
      await session.close();
    }
  });

  it('fails once on ERR_TUNNEL_CONNECTION_FAILED (E_PROXY_AUTH) without rotating proxies', async () => {
    seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const acquireProxyLease = vi.fn(async () => ({
      provider: 'qingguo',
      server: 'http://198.51.100.1:42001',
      expiresAt: Date.now() + 120_000,
      area: '330100',
      isp: '电信',
      requestIdHash: 'fp:req1',
    }));
    const observePage = vi.fn(async () => {
      throw new Error('page.goto: net::ERR_TUNNEL_CONNECTION_FAILED');
    });

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        observePage,
        log: makeFakeLogger(),
      });
      const acquisition = await fetcher.prepare('123456');
      await assert.rejects(
        acquisition.fetch(),
        (err) => err instanceof PddCliError && err.code === 'E_PROXY_AUTH' && err.exitCode === ExitCodes.AUTH,
      );
      assert.equal(acquireProxyLease.mock.calls.length, 1);
      assert.equal(browser.derivedContexts.length, 1);
    } finally {
      await session.close();
    }
  });

  it('classifies empty shell before masking, records cooldown, preserves consumer auth, and stops proxy rotation', async () => {
    const consumer = seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const acquireProxyLease = vi.fn(async () => ({
      provider: 'qingguo',
      server: 'http://198.51.100.1:42001',
      expiresAt: Date.now() + 120_000,
      area: '330100',
      isp: '电信',
      requestIdHash: 'fp:req1',
    }));
    const observePage = vi.fn(async () => ({
      earlyObservation: null,
      observation: makeValidObservation({
        goodsName: '拼多多',
        catID: null,
        catID3: null,
        price: null,
        carousel: [],
        skuText: '',
        _fiberFound: false,
        _maskHint: true,
        _appWall: true,
        _decodedSkuSource: null,
      }),
      pageUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET',
    }));

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        observePage,
        log: makeFakeLogger(),
      });
      const acquisition = await fetcher.prepare('123456');
      await assert.rejects(
        acquisition.fetch(),
        (err) => err instanceof PddCliError
          && err.code === 'E_RATE_LIMIT'
          && err.detail?.reason === 'empty_shell'
          && err.detail?.cooldown_triggered === false,
      );
      assert.equal(acquireProxyLease.mock.calls.length, 1);
      assert.equal(cooldown.status().consecutiveSoftBlock, 1);
      assert.equal(loadAuthState(consumer.id).exists, true);
      assert.equal(cache.peek('123456'), null);
    } finally {
      await session.close();
    }
  });

  it('deletes consumer auth state via SQLite storage and skips cooldown write on Consumer Account Degradation', async () => {
    const consumer = seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const acquireProxyLease = vi.fn(async () => ({
      provider: 'qingguo',
      server: 'http://198.51.100.1:42001',
      expiresAt: Date.now() + 120_000,
      area: '330100',
      isp: '电信',
      requestIdHash: 'fp:req1',
    }));
    const observePage = vi.fn(async () => ({
      earlyObservation: null,
      observation: makeValidObservation({
        price: '0',
        _fiberFound: true,
        _maskHint: false,
        _appWall: false,
        _decodedSkuSource: null,
      }),
      pageUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET_UIN',
    }));

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        observePage,
        log: makeFakeLogger(),
      });
      const acquisition = await fetcher.prepare('123456');
      let caught;
      try {
        await acquisition.fetch();
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof PddCliError);
      assert.equal(caught.code, 'E_RISK_CONTROL_SOFT');
      assert.equal(caught.detail.reason, 'price_masked');
      assert.equal(caught.detail.path, '/goods.html');
      assert.equal(caught.detail.consumer_account_degraded, true);
      assert.equal(caught.detail.consumer_auth_removed, true);
      assert.equal(JSON.stringify(caught.detail).includes('SECRET_UIN'), false);
      assert.equal(loadAuthState(consumer.id).exists, false);
      assert.equal(cooldown.status().consecutiveSoftBlock, 0);
      assert.equal(acquireProxyLease.mock.calls.length, 1);
      assert.equal(cache.peek('123456'), null);
    } finally {
      await session.close();
    }
  });

  it('aborts proxy retry backoff immediately on signal abort and fails closed after 3 exhausted attempts', async () => {
    vi.useFakeTimers();
    seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();

    const abortLease = vi.fn(async () => {
      throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'unavailable', exitCode: ExitCodes.NETWORK });
    });

    try {
      const controller = new AbortController();
      const abortFetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease: abortLease,
        log: makeFakeLogger(),
      });
      const acq1 = await abortFetcher.prepare('123456');
      const pendingAbort = acq1.fetch({ signal: controller.signal }).catch((err) => err);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      const abortErr = await pendingAbort;
      assert.equal(abortErr.code, 'E_TIMEOUT');
      assert.equal(abortLease.mock.calls.length, 1);

      const exhaustLease = vi.fn(async () => ({
        provider: 'qingguo',
        server: 'http://198.51.100.9:42001',
        expiresAt: Date.now() + 120_000,
        area: '330100',
        isp: '电信',
        requestIdHash: 'fp:req9',
      }));
      const exhaustObserve = vi.fn(async () => {
        throw new Error('TimeoutError: page.goto timed out');
      });
      const exhaustFetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease: exhaustLease,
        observePage: exhaustObserve,
        log: makeFakeLogger(),
      });
      const acq2 = await exhaustFetcher.prepare('123456');
      const pendingExhaust = acq2.fetch().catch((err) => err);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(1000);
      const exhaustErr = await pendingExhaust;
      assert.equal(exhaustErr.code, 'E_PROXY_NETWORK');
      assert.equal(exhaustLease.mock.calls.length, 3);
      assert.equal(browser.derivedContexts.length, 3);
      assert.ok(browser.derivedContexts.every((ctx) => ctx.proxy?.server === 'http://198.51.100.9:42001'));
    } finally {
      await session.close();
    }
  });

  it('keeps saved consumer auth snapshot read-only across proxy fetch and stops immediately on quota/rate-limit/hard-challenge errors', async () => {
    const consumer = seedConsumerAccount({
      cookies: [{ name: 'PDDAccessToken', value: 'original-immutable-token', domain: '.yangkeduo.com', path: '/' }],
    });
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();

    const acquireProxyLease = vi.fn(async () => ({
      provider: 'qingguo',
      server: 'http://198.51.100.10:42001',
      expiresAt: Date.now() + 120_000,
      area: '330100',
      isp: '电信',
      requestIdHash: 'fp:req10',
    }));

    try {
      const okFetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease,
        observePage: async (page) => {
          const ctx = page.context();
          const cookies = await ctx.cookies();
          cookies[0].value = 'mutated-in-memory';
          return { earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() };
        },
        log: makeFakeLogger(),
      });
      const acq = await okFetcher.prepare('123456');
      await acq.fetch();
      assert.equal(loadAuthState(consumer.id).state.cookies[0].value, 'original-immutable-token');

      const quotaFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: session,
        acquireProxyLease: vi.fn(async () => {
          throw new PddCliError({ code: 'E_PROXY_QUOTA', message: 'quota', exitCode: ExitCodes.BUSINESS });
        }),
        log: makeFakeLogger(),
      });
      const acqQuota = await quotaFetcher.prepare('123456');
      await assert.rejects(acqQuota.fetch(), { code: 'E_PROXY_QUOTA' });
    } finally {
      await session.close();
    }
  });

  it('routes diagnostic logs to the logger created via createLogger() after fetcher construction', async () => {
    seedConsumerAccount();
    createLogger({ level: 'silent' });
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        browserPort: browser,
        browserSession: session,
        observePage: async (page) => ({
          earlyObservation: null,
          observation: makeValidObservation(),
          pageUrl: page.url(),
        }),
      });

      const chunks = [];
      createLogger({
        level: 'debug',
        destination: { write(chunk) { chunks.push(String(chunk)); } },
      });

      const acq = await fetcher.prepare('123456');
      await acq.fetch();
      const output = chunks.join('');
      assert.match(output, /goods-publish: Phase A — scraping source/);
      assert.match(output, /source-scrape extracted fields/);
      assert.match(output, /goods-publish: source cache written/);
    } finally {
      await session.close();
    }
  });

  it('re-checks scrapeCooldown inside fetch() on cache miss and aborts before observePage or recordSuccess when cooldown activates after prepare()', async () => {
    seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 1, cooldownMs: 60_000, statePath: null });
    const recordSuccessSpy = vi.spyOn(cooldown, 'recordSuccess');
    const cache = makeMemoryCache();
    const browser = createInMemoryBrowserRuntime();
    const session = await browser.openSession();
    const observePage = vi.fn();

    try {
      const fetcher = createSourceProductFetcher({
        sourceCache: cache,
        scrapeCooldown: cooldown,
        browserPort: browser,
        browserSession: session,
        observePage,
        log: makeFakeLogger(),
      });
      const acquisition = await fetcher.prepare('123456');
      assert.equal(acquisition.cacheHit, false);

      cooldown.recordSoftBlock({ reason: 'empty_shell' });

      await assert.rejects(
        acquisition.fetch(),
        (err) => err instanceof PddCliError
          && err.code === 'E_RATE_LIMIT'
          && err.detail?.reason === 'ip_soft_block',
      );
      assert.equal(observePage.mock.calls.length, 0);
      assert.equal(browser.derivedContexts.length, 0);
      assert.equal(recordSuccessSpy.mock.calls.length, 0);
    } finally {
      await session.close();
    }
  });

  it('supports inherit, isolated-headed, and isolated-headless session strategies while leaving merchant browserSession open', async () => {
    seedConsumerAccount();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const browser = createInMemoryBrowserRuntime();
    const merchantSession = await browser.openSession({ headed: false, ownerTag: 'merchant-cmd' });
    const observePage = vi.fn(async (page) => ({
      earlyObservation: null,
      observation: makeValidObservation(),
      pageUrl: page.url(),
    }));

    try {
      const headedByDefaultFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceBrowserMode: 'headed',
        browserPort: browser,
        browserSession: merchantSession,
        observePage,
        log: makeFakeLogger(),
      });

      const acqHeaded = await headedByDefaultFetcher.prepare('123456');
      const sourceHeaded = await acqHeaded.fetch();
      assert.equal(sourceHeaded.goodsID, '123456');
      assert.equal(browser.launches.length, 2);
      assert.equal(browser.launches[1].headed, true);
      assert.equal(browser.launches[1].ownerTag, 'source-fetch');
      assert.equal(browser.launches[1].closed, true);
      assert.equal(browser.launches[0].closed, false);
      assert.equal(browser.derivedContexts.length, 1);
      assert.equal(browser.derivedContexts[0].profile, browser.launches[1].profile);
      assert.equal(browser.derivedContexts[0].profile.mode, 'headed');
      assert.equal(browser.derivedContexts[0].closed, true);

      const acqInheritOverride = await (createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceBrowserMode: 'headed',
        browserPort: browser,
        browserSession: merchantSession,
        observePage,
        log: makeFakeLogger(),
      })).prepare('123456');
      await acqInheritOverride.fetch({ sourceSessionMode: 'inherit' });
      assert.equal(browser.launches.length, 2);
      assert.equal(browser.derivedContexts.length, 2);
      assert.equal(browser.derivedContexts[1].profile, browser.launches[0].profile);
      assert.equal(browser.derivedContexts[1].profile.mode, 'headless');
      assert.equal(browser.derivedContexts[1].closed, true);

      const acqIsolatedHeadless = await (createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceBrowserMode: 'inherit',
        browserPort: browser,
        browserSession: merchantSession,
        observePage,
        log: makeFakeLogger(),
      })).prepare('123456');
      await acqIsolatedHeadless.fetch({ sourceSessionMode: 'isolated-headless' });
      assert.equal(browser.launches.length, 3);
      assert.equal(browser.launches[2].headed, false);
      assert.equal(browser.launches[2].ownerTag, 'source-fetch');
      assert.equal(browser.launches[2].closed, true);
      assert.equal(browser.derivedContexts.length, 3);
      assert.equal(browser.derivedContexts[2].profile, browser.launches[2].profile);
      assert.notEqual(browser.launches[2].profile, browser.launches[0].profile);
      assert.equal(browser.derivedContexts[2].closed, true);

      const stillOpen = await browser.deriveConsumerContext(merchantSession);
      await stillOpen.close();
      assert.equal(browser.launches[0].closed, false);
    } finally {
      await merchantSession.close();
    }
  });

  it('reuses one isolated-headed session across 3 proxy retry attempts and closes it on success, degradation, empty-shell, and abort', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T00:00:00Z'));
    seedConsumerAccount();

    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
    const browser = createInMemoryBrowserRuntime();
    const merchantSession = await browser.openSession({ headed: false, ownerTag: 'merchant-cmd' });

    const acquireRetryLease = vi.fn()
      .mockImplementationOnce(async () => {
        throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'busy', exitCode: ExitCodes.NETWORK });
      })
      .mockImplementationOnce(async () => ({
        provider: 'qingguo',
        server: 'http://198.51.100.2:42001',
        expiresAt: Date.now() + 120_000,
        area: '330100',
        isp: '电信',
        requestIdHash: 'fp:req2',
      }))
      .mockImplementationOnce(async () => ({
        provider: 'qingguo',
        server: 'http://198.51.100.3:42001',
        expiresAt: Date.now() + 120_000,
        area: '330100',
        isp: '移动',
        requestIdHash: 'fp:req3',
      }));
    let attempt = 0;
    const observeRetry = vi.fn(async (page) => {
      attempt += 1;
      if (attempt === 1) throw new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED');
      return { earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() };
    });

    try {
      const retryFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: merchantSession,
        acquireProxyLease: acquireRetryLease,
        observePage: observeRetry,
        log: makeFakeLogger(),
      });
      const retryAcq = await retryFetcher.prepare('123456');
      const retryPending = retryAcq.fetch({ sourceSessionMode: 'isolated-headed' });
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(1000);
      const source = await retryPending;

      assert.equal(source.goodsID, '123456');
      assert.equal(browser.launches.length, 2);
      assert.equal(browser.launches[1].headed, true);
      assert.equal(browser.launches[1].ownerTag, 'source-fetch');
      assert.equal(browser.launches[1].closed, true);
      assert.equal(browser.derivedContexts.length, 2);
      assert.ok(browser.derivedContexts.every((ctx) => ctx.profile === browser.launches[1].profile && ctx.closed));
      assert.equal(browser.launches[0].closed, false);

      const leaseOne = vi.fn(async () => ({
        provider: 'qingguo',
        server: 'http://198.51.100.4:42001',
        expiresAt: Date.now() + 120_000,
        area: '330100',
        isp: '电信',
        requestIdHash: 'fp:req4',
      }));
      const emptyShellFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldown,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: merchantSession,
        acquireProxyLease: leaseOne,
        observePage: async () => ({
          earlyObservation: null,
          observation: makeValidObservation({
            goodsName: '拼多多',
            catID: null,
            catID3: null,
            price: null,
            carousel: [],
            skuText: '',
            _fiberFound: false,
            _maskHint: true,
            _appWall: true,
            _decodedSkuSource: null,
          }),
          pageUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456',
        }),
        log: makeFakeLogger(),
      });
      await assert.rejects(
        (await emptyShellFetcher.prepare('123456')).fetch({ sourceSessionMode: 'isolated-headed' }),
        { code: 'E_RATE_LIMIT' },
      );
      assert.equal(browser.launches.length, 3);
      assert.equal(browser.launches[2].closed, true);
      assert.equal(browser.derivedContexts[2].profile, browser.launches[2].profile);
      assert.equal(browser.derivedContexts[2].closed, true);

      const cooldownClean = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });
      const degradedFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldownClean,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: merchantSession,
        acquireProxyLease: leaseOne,
        observePage: async () => ({
          earlyObservation: null,
          observation: makeValidObservation({ price: '0', _decodedSkuSource: null }),
          pageUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456',
        }),
        log: makeFakeLogger(),
      });
      await assert.rejects(
        (await degradedFetcher.prepare('123456')).fetch({ sourceSessionMode: 'isolated-headed' }),
        { code: 'E_RISK_CONTROL_SOFT' },
      );
      assert.equal(browser.launches.length, 4);
      assert.equal(browser.launches[3].closed, true);
      assert.equal(browser.derivedContexts[3].closed, true);

      seedConsumerAccount({ identity: 'consumer-2002', displayName: 'Second Consumer' });
      const controller = new AbortController();
      const abortFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldownClean,
        sourceProxyEnv: proxyEnv,
        browserPort: browser,
        browserSession: merchantSession,
        acquireProxyLease: vi.fn(async () => {
          throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'busy', exitCode: ExitCodes.NETWORK });
        }),
        log: makeFakeLogger(),
      });
      const abortAcq = await abortFetcher.prepare('123456');
      const abortPending = abortAcq.fetch({ signal: controller.signal, sourceSessionMode: 'isolated-headed' }).catch((err) => err);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      const abortErr = await abortPending;
      assert.equal(abortErr.code, 'E_TIMEOUT');
      assert.equal(browser.launches.length, 5);
      assert.equal(browser.launches[4].closed, true);

      const preAborted = new AbortController();
      preAborted.abort();
      await assert.rejects(
        (await abortFetcher.prepare('123456')).fetch({ signal: preAborted.signal, sourceSessionMode: 'isolated-headed' }),
        { code: 'E_TIMEOUT' },
      );
      assert.equal(browser.launches.length, 5);

      const cacheHitFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache({ 123456: makeCachedSource() }),
        scrapeCooldown: cooldownClean,
        browserPort: browser,
        log: makeFakeLogger(),
      });
      const hitAcq = await cacheHitFetcher.prepare('123456');
      assert.equal((await hitAcq.fetch({ sourceSessionMode: 'isolated-headed' })).goodsID, '123456');
      assert.equal(browser.launches.length, 5);

      const noBrowserFetcher = createSourceProductFetcher({
        sourceCache: makeMemoryCache(),
        scrapeCooldown: cooldownClean,
        log: makeFakeLogger(),
      });
      await assert.rejects(
        (await noBrowserFetcher.prepare('123456')).fetch({ sourceSessionMode: 'isolated-headed' }),
        (err) => err.code === 'E_BROWSER_RUNTIME' && err.detail?.reason === 'browser_profile_missing',
      );
      await assert.rejects(
        (await abortFetcher.prepare('123456')).fetch({ sourceSessionMode: 'bad-mode' }),
        { code: 'E_CONFIG_INVALID' },
      );
      assert.throws(
        () => createSourceProductFetcher({ scrapeCooldown: cooldownClean, sourceBrowserMode: 'bad-mode' }),
        { code: 'E_CONFIG_INVALID' },
      );
      assert.equal(browser.launches.length, 5);

      const merchantStillUsable = await browser.deriveConsumerContext(merchantSession);
      await merchantStillUsable.close();
      assert.equal(browser.launches[0].closed, false);
    } finally {
      await merchantSession.close();
    }
  });

  it('tracks acquisition.cached accurately across cache hit, live cache write success, and cache write failure', async () => {
    seedConsumerAccount();
    const browser = createInMemoryBrowserRuntime();
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null });

    const hitFetcher = createSourceProductFetcher({
      sourceCache: makeMemoryCache({ 123456: makeCachedSource() }),
      scrapeCooldown: cooldown,
      browserPort: browser,
      log: makeFakeLogger(),
    });
    const hitAcq = await hitFetcher.prepare('123456');
    assert.equal(hitAcq.cacheHit, true);
    assert.equal(hitAcq.cached, true);
    await hitAcq.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(hitAcq.cached, true);

    const okCache = makeMemoryCache();
    const okFetcher = createSourceProductFetcher({
      sourceCache: okCache,
      scrapeCooldown: cooldown,
      browserPort: browser,
      observePage: async (page) => ({ earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() }),
      log: makeFakeLogger(),
    });
    const okAcq = await okFetcher.prepare('123456');
    assert.equal(okAcq.cacheHit, false);
    assert.equal(okAcq.cached, false);
    await okAcq.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(okAcq.cached, true);

    const failingCache = makeMemoryCache();
    failingCache.faults.write = new Error('ENOSPC');
    const failWriteFetcher = createSourceProductFetcher({
      sourceCache: failingCache,
      scrapeCooldown: cooldown,
      browserPort: browser,
      observePage: async (page) => ({ earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() }),
      log: makeFakeLogger(),
    });
    const failAcq = await failWriteFetcher.prepare('123456');
    assert.equal(failAcq.cacheHit, false);
    assert.equal(failAcq.cached, false);
    const fetched = await failAcq.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(fetched.goodsID, '123456');
    assert.equal(failAcq.cached, false);
  });
});

describe('SourceProductFetcher.prepareFromFile', () => {
  function makeRawDirectSource(overrides = {}) {
    return {
      goodsID: '123456',
      goodsName: 'File Cotton Tee',
      catID: 1003,
      catID1: 1001,
      catID2: 1002,
      catID3: 1003,
      price: '14.70',
      linePrice: '59',
      carousel: ['https://img.pddpic.com/carousel-1.jpg'],
      skuText: '颜色\n白色',
      properties: '',
      detailImgs: ['https://img.pddpic.com/detail-1.jpg'],
      skuDimensions: [{ name: '颜色', values: [{ id: '1', text: '白色' }] }],
      skus: [
        {
          skuID: 'sku-w',
          groupPrice: '14.70',
          normalPrice: '25.80',
          quantity: 10,
          thumbUrl: 'https://img.pddpic.com/white.jpg',
          specValues: { 颜色: '白色' },
        },
      ],
      goodsProperties: [{ name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' }],
      ...overrides,
    };
  }

  it('loads BOM-prefixed direct source objects and v4 envelopes relative to cwd, returning a frozen SourceAcquisition clone with abort and no-op clearCache', async () => {
    const dir = makeTempDir();
    const directFile = join(dir, 'direct-source.json');
    const directText = `\uFEFF${JSON.stringify({ ...makeRawDirectSource(), _fiberFound: true, cookies: [{ name: 'c', value: 'v' }] })}`;
    writeFileSync(directFile, directText, 'utf8');

    const envelopeFile = join(dir, 'v4-envelope.json');
    const envelopeText = serializeSourceCachePayload('123456', makeRawDirectSource(), {
      cachedAt: '2026-12-07T00:00:00.000Z',
    });
    writeFileSync(envelopeFile, envelopeText, 'utf8');

    const minimalEnvelopeFile = join(dir, 'v4-envelope-minimal.json');
    writeFileSync(
      minimalEnvelopeFile,
      JSON.stringify({ version: 4, goods_id: '123456', source: makeRawDirectSource() }),
      'utf8',
    );

    const fetcher = createSourceProductFetcher({ log: makeFakeLogger() });

    const directAcq = await fetcher.prepareFromFile('direct-source.json', { cwd: dir });
    assert.equal(Object.isFrozen(directAcq), true);
    assert.equal(directAcq.goodsId, '123456');
    assert.equal(directAcq.cacheHit, false);
    assert.deepEqual(directAcq.warnings, []);

    const firstRead = await directAcq.fetch();
    assert.equal(firstRead.goodsID, '123456');
    assert.equal(firstRead.sourceReferencePriceCents, 5900);
    assert.equal(firstRead.skus[0].sourcePriceCents, 1470);
    assert.equal(Object.hasOwn(firstRead, '_fiberFound'), false);
    assert.equal(Object.hasOwn(firstRead, 'cookies'), false);
    firstRead.goodsName = 'mutated';

    const secondRead = await directAcq.fetch();
    assert.equal(secondRead.goodsName, 'File Cotton Tee');

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(directAcq.fetch({ signal: controller.signal }), { code: 'E_TIMEOUT' });

    await directAcq.clearCache();
    assert.equal(readFileSync(directFile, 'utf8'), directText);

    const envAcq = await fetcher.prepareFromFile('v4-envelope.json', { cwd: dir });
    assert.equal(envAcq.goodsId, '123456');
    assert.equal(envAcq.cacheHit, false);
    const envSource = await envAcq.fetch();
    assert.equal(envSource.goodsID, '123456');

    const minAcq = await fetcher.prepareFromFile('v4-envelope-minimal.json', { cwd: dir });
    assert.equal((await minAcq.fetch()).goodsID, '123456');

    const exactLimitDir = makeTempDir();
    const baseBytes = Buffer.byteLength(JSON.stringify(makeRawDirectSource()), 'utf8');
    const padLen = (1024 * 1024) - baseBytes;
    const exactLimitFile = join(exactLimitDir, 'exact-1mib.json');
    writeFileSync(exactLimitFile, JSON.stringify(makeRawDirectSource()) + ' '.repeat(padLen), 'utf8');
    const exactAcq = await fetcher.prepareFromFile(exactLimitFile);
    assert.equal((await exactAcq.fetch()).goodsID, '123456');
  });

  it('maps missing files to E_SOURCE_FILE_IO and non-.json, directory, >1 MiB, invalid UTF-8, or malformed JSON to E_SOURCE_FILE_INVALID at prepare_source without leaking paths', async () => {
    const dir = makeTempDir();
    const fetcher = createSourceProductFetcher({ log: makeFakeLogger() });

    await assert.rejects(
      fetcher.prepareFromFile('missing-secret-source.json', { cwd: dir }),
      (err) => err instanceof PddCliError
        && err.code === 'E_SOURCE_FILE_IO'
        && err.exitCode === ExitCodes.USAGE
        && err.detail?.stage === 'prepare_source'
        && err.detail?.source_cached === false
        && !JSON.stringify(err).includes('missing-secret-source'),
    );

    const txtFile = join(dir, 'source.txt');
    writeFileSync(txtFile, JSON.stringify(makeRawDirectSource()), 'utf8');
    await assert.rejects(
      fetcher.prepareFromFile(txtFile),
      (err) => err instanceof PddCliError
        && err.code === 'E_SOURCE_FILE_INVALID'
        && err.exitCode === ExitCodes.USAGE
        && err.detail?.stage === 'prepare_source'
        && err.detail?.source_cached === false,
    );

    const dirAsJson = join(dir, 'folder.json');
    mkdirSync(dirAsJson);
    writeFileSync(join(dir, 'invalid-utf8.json'), Buffer.from([0xff, 0xfe, 0x7b]));
    writeFileSync(join(dir, 'bad-json.json'), '{bad-secret-content');
    writeFileSync(join(dir, 'array-root.json'), '[]');
    writeFileSync(join(dir, 'too-big.json'), ' '.repeat(1024 * 1024 + 1), 'utf8');

    for (const fileName of ['folder.json', 'invalid-utf8.json', 'bad-json.json', 'array-root.json', 'too-big.json']) {
      await assert.rejects(
        fetcher.prepareFromFile(fileName, { cwd: dir }),
        (err) => err instanceof PddCliError
          && err.code === 'E_SOURCE_FILE_INVALID'
          && err.exitCode === ExitCodes.USAGE
          && err.detail?.stage === 'prepare_source'
          && err.detail?.source_cached === false
          && !JSON.stringify(err).includes('bad-secret-content'),
      );
    }
  });

  it('rejects non-v4 envelopes, mismatched IDs, and incomplete v4 source fields with E_SOURCE_FILE_INVALID and zero image URL leaks', async () => {
    const dir = makeTempDir();
    const fetcher = createSourceProductFetcher({ log: makeFakeLogger() });
    const secretCarousel = 'https://img.pddpic.com/secret-carousel-do-not-leak.jpg';
    const secretDetail = 'https://img.pddpic.com/secret-detail-do-not-leak.jpg';
    const secretThumb = 'https://img.pddpic.com/secret-thumb-do-not-leak.jpg';

    const makeSecretSource = (overrides = {}) => makeRawDirectSource({
      carousel: [secretCarousel],
      detailImgs: [secretDetail],
      skus: [
        {
          skuID: 'sku-w',
          groupPrice: '14.70',
          normalPrice: '25.80',
          quantity: 10,
          thumbUrl: secretThumb,
          specValues: { 颜色: '白色' },
        },
      ],
      ...overrides,
    });

    const invalidCases = [
      ['v3-envelope.json', { version: 3, goods_id: '123456', source: makeSecretSource() }],
      ['v5-envelope.json', { version: 5, goods_id: '123456', source: makeSecretSource() }],
      ['string-v4.json', { version: '4', goods_id: '123456', source: makeSecretSource() }],
      ['null-version.json', { version: null, ...makeSecretSource() }],
      ['bad-envelope-id.json', { version: 4, goods_id: 'abc', source: makeSecretSource() }],
      ['missing-envelope-source.json', { version: 4, goods_id: '123456', source: 'invalid' }],
      ['id-mismatch-envelope.json', { version: 4, goods_id: '123456', source: makeSecretSource({ goodsID: '999999' }) }],
      ['missing-direct-id.json', makeSecretSource({ goodsID: undefined })],
      ['bad-direct-id.json', makeSecretSource({ goodsID: 'not-digits' })],
      ['missing-dimensions.json', makeSecretSource({ skuDimensions: [] })],
      ['bad-group-price.json', makeSecretSource({
        skus: [{ skuID: 'sku-w', groupPrice: '0', normalPrice: '25.80', quantity: 10, thumbUrl: secretThumb, specValues: { 颜色: '白色' } }],
      })],
      ['bad-normal-price.json', makeSecretSource({
        skus: [{ skuID: 'sku-w', groupPrice: '14.70', normalPrice: '12.345', quantity: 10, thumbUrl: secretThumb, specValues: { 颜色: '白色' } }],
      })],
      ['negative-stock.json', makeSecretSource({
        skus: [{ skuID: 'sku-w', groupPrice: '14.70', normalPrice: '25.80', quantity: -1, thumbUrl: secretThumb, specValues: { 颜色: '白色' } }],
      })],
      ['boolean-stock.json', makeSecretSource({
        skus: [{ skuID: 'sku-w', groupPrice: '14.70', normalPrice: '25.80', stock: false, thumbUrl: secretThumb, specValues: { 颜色: '白色' } }],
      })],
      ['duplicate-combo.json', makeSecretSource({
        skus: [
          { skuID: 'sku-1', groupPrice: '14.70', normalPrice: '25.80', quantity: 1, thumbUrl: secretThumb, specValues: { 颜色: '白色' } },
          { skuID: 'sku-2', groupPrice: '14.70', normalPrice: '25.80', quantity: 1, thumbUrl: secretThumb, specValues: { 颜色: '白色' } },
        ],
      })],
      ['non-strict-ref-price.json', makeSecretSource({ linePrice: '25.80' })],
      ['missing-preview-thumb.json', makeSecretSource({
        skus: [{ skuID: 'sku-w', groupPrice: '14.70', normalPrice: '25.80', quantity: 10, thumbUrl: '', specValues: { 颜色: '白色' } }],
      })],
      ['empty-properties.json', makeSecretSource({ goodsProperties: [] })],
      ['empty-carousel.json', makeSecretSource({ carousel: [] })],
    ];

    for (const [name, payload] of invalidCases) {
      writeFileSync(join(dir, name), JSON.stringify(payload), 'utf8');
      await assert.rejects(
        fetcher.prepareFromFile(name, { cwd: dir }),
        (err) => {
          assert.ok(err instanceof PddCliError, name);
          assert.equal(err.code, 'E_SOURCE_FILE_INVALID', name);
          assert.equal(err.exitCode, ExitCodes.USAGE, name);
          assert.equal(err.detail?.stage, 'prepare_source', name);
          assert.equal(err.detail?.source_cached, false, name);
          const serialized = JSON.stringify({ message: err.message, hint: err.hint, detail: err.detail });
          assert.equal(serialized.includes('secret-carousel-do-not-leak'), false, name);
          assert.equal(serialized.includes('secret-detail-do-not-leak'), false, name);
          assert.equal(serialized.includes('secret-thumb-do-not-leak'), false, name);
          return true;
        },
      );
    }
  });

  it('skips consumer account, cooldown, proxy config/lease, browser contexts, and temp source cache during prepareFromFile', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'clean-source.json');
    const rawContent = JSON.stringify(makeRawDirectSource());
    writeFileSync(filePath, rawContent, 'utf8');

    const cooldown = createScrapeCooldown({ threshold: 1, cooldownMs: 60_000, statePath: null });
    cooldown.recordSoftBlock({ reason: 'empty_shell' });
    const cache = makeMemoryCache({ 123456: makeCachedSource() });
    const browser = createInMemoryBrowserRuntime();
    const unexpected = (label) => () => {
      throw new Error(`${label} must not be called in prepareFromFile`);
    };

    const fetcher = createSourceProductFetcher({
      sourceCache: cache,
      scrapeCooldown: cooldown,
      sourceProxyEnv: { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: '' },
      browserPort: browser,
      observePage: unexpected('observePage'),
      acquireProxyLease: unexpected('acquireProxyLease'),
      resolveConsumerAccount: unexpected('resolveConsumerAccount'),
      loadConsumerAuthState: unexpected('loadConsumerAuthState'),
      deleteConsumerAuthState: unexpected('deleteConsumerAuthState'),
      log: makeFakeLogger(),
    });

    const acquisition = await fetcher.prepareFromFile(filePath);
    const source = await acquisition.fetch();
    await acquisition.clearCache();

    assert.equal(source.goodsID, '123456');
    assert.deepEqual(cache.calls, { read: [], write: [], remove: [] });
    assert.notEqual(cache.peek('123456'), null);
    assert.equal(browser.launches.length, 0);
    assert.equal(browser.derivedContexts.length, 0);
    assert.equal(cooldown.status().consecutiveSoftBlock, 1);
    assert.equal(readFileSync(filePath, 'utf8'), rawContent);
  });

  it('expires SQLite source cache entries after ttlMs and refreshes on next fetch', async () => {
    seedConsumerAccount();
    let nowMs = Date.parse('2026-12-07T00:00:00.000Z');
    const sourceCache = createSourceGoodsCache({ ttlMs: 60_000, now: () => nowMs });
    const cooldown = createScrapeCooldown({ threshold: 2, cooldownMs: 60_000, statePath: null, now: () => nowMs });
    const browser = createInMemoryBrowserRuntime();
    let scrapeCount = 0;

    const fetcher = createSourceProductFetcher({
      sourceCache,
      scrapeCooldown: cooldown,
      browserPort: browser,
      now: () => nowMs,
      observePage: async (page) => {
        scrapeCount += 1;
        return {
          earlyObservation: null,
          observation: makeValidObservation({ goodsName: `Scraped Tee v${scrapeCount}` }),
          pageUrl: page.url(),
        };
      },
      log: makeFakeLogger(),
    });

    const acq1 = await fetcher.prepare('123456');
    assert.equal(acq1.cacheHit, false);
    const src1 = await acq1.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(src1.goodsName, 'Scraped Tee v1');
    assert.equal(acq1.cached, true);
    assert.equal(scrapeCount, 1);
    assert.equal(
      get('SELECT expires_at FROM goods_publish_source_cache WHERE goods_id = ?', '123456')?.expires_at,
      new Date(nowMs + 60_000).toISOString(),
    );

    nowMs += 59_999;
    const acq2 = await fetcher.prepare('123456');
    assert.equal(acq2.cacheHit, true);
    const src2 = await acq2.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(src2.goodsName, 'Scraped Tee v1');
    assert.equal(scrapeCount, 1);
    assert.equal(browser.launches.length, 1);

    nowMs += 1;
    const acq3 = await fetcher.prepare('123456');
    assert.equal(acq3.cacheHit, false);
    const src3 = await acq3.fetch({ sourceSessionMode: 'isolated-headless' });
    assert.equal(src3.goodsName, 'Scraped Tee v2');
    assert.equal(scrapeCount, 2);
    assert.equal(browser.launches.length, 2);
    assert.equal(
      get('SELECT expires_at FROM goods_publish_source_cache WHERE goods_id = ?', '123456')?.expires_at,
      new Date(nowMs + 60_000).toISOString(),
    );
  });
});
