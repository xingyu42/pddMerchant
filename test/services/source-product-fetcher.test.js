import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, it, vi } from 'vitest';
import { loadAuthState } from '../../src/adapter/auth-state.js';
import { get } from '../../src/infra/db.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { createLogger } from '../../src/infra/logger.js';
import { createScrapeCooldown } from '../../src/infra/scrape-cooldown.js';
import { createSourceGoodsCache } from '../../src/services/goods-publish-source-cache.js';
import { createSourceProductFetcher } from '../../src/services/goods-publish/source-product-fetcher.js';
import { createTempDirRegistry } from '../helpers/common.js';
import {
  createMemorySourceCache as makeMemoryCache,
  makeNormalizedCachedSource,
  makeRawPublishSource,
  makeSourceObservation,
} from '../helpers/goods-publish.js';
import { createInMemoryBrowserRuntime } from '../helpers/in-memory-ports.js';
import { seedConsumerAccount } from '../helpers/seed-db.js';

const tempDirs = createTempDirRegistry('pdd-source-file-');
const makeTempDir = (prefix) => tempDirs.makeTempDir(prefix);

afterEach(() => {
  tempDirs.cleanup();
  vi.useRealTimers();
  createLogger({ level: 'silent' });
});

const makeValidObservation = (overrides = {}) => makeSourceObservation({
  singleSku: true,
  goodsName: 'Fetcher Cotton Tee',
  url: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET_UIN',
  visitedObjects: 8,
  ...overrides,
});

const makeCachedSource = () => makeNormalizedCachedSource({ singleSku: true, goodsName: 'Cached Cotton Tee' });

function makeFakeLogger() {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

const proxyEnv = { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: 'secret-key' };

const makeProxyLease = (index = 1, server = `http://198.51.100.${index}:42001`) => ({
  provider: 'qingguo',
  server,
  expiresAt: Date.now() + 120_000,
  area: '330100',
  isp: '电信',
  requestIdHash: `fp:req${index}`,
});

// Opens an in-memory browser session, builds a reusable createFetcher helper, and always closes the session.
async function withFetcherHarness({
  seedConsumer = false,
  threshold = 2,
  cooldownMs = 60_000,
  now,
  sourceCache = makeMemoryCache(),
  sourceProxyEnv,
  acquireProxyLease = vi.fn(async () => makeProxyLease()),
  observePage,
  log = makeFakeLogger(),
  sessionOptions,
} = {}, fn) {
  const consumer = seedConsumer ? seedConsumerAccount(seedConsumer === true ? undefined : seedConsumer) : null;
  const cooldown = createScrapeCooldown({ threshold, cooldownMs, statePath: null, ...(now ? { now } : {}) });
  const browser = createInMemoryBrowserRuntime();
  const session = await browser.openSession(sessionOptions);
  const createFetcher = (overrides = {}) => createSourceProductFetcher({
    sourceCache,
    scrapeCooldown: cooldown,
    ...(sourceProxyEnv !== undefined ? { sourceProxyEnv } : {}),
    browserPort: browser,
    browserSession: session,
    ...(acquireProxyLease !== undefined ? { acquireProxyLease } : {}),
    ...(observePage !== undefined ? { observePage } : {}),
    ...(log ? { log } : {}),
    ...overrides,
  });
  try {
    return await fn({ consumer, cooldown, cache: sourceCache, browser, session, acquireProxyLease, observePage, createFetcher, fetcher: createFetcher() });
  } finally {
    await session.close();
  }
}

describe('SourceProductFetcher', () => {
  it('checks v4 cache first on prepare(), skips cooldown/proxy config on hit, and emits source_cache_cleanup_failed when clearCache fails', async () => {
    await withFetcherHarness({
      threshold: 1,
      sourceCache: makeMemoryCache({ 123456: makeCachedSource() }),
      sourceProxyEnv: { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: '' },
      acquireProxyLease: vi.fn(),
    }, async ({ cooldown, cache, browser, acquireProxyLease, fetcher }) => {
      cooldown.recordSoftBlock({ reason: 'empty_shell' });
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
    });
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
    const attemptTimes = [];
    const acquireProxyLease = vi.fn(async () => {
      attemptTimes.push(Date.now());
      const index = attemptTimes.length;
      if (index === 1) {
        throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'busy', exitCode: ExitCodes.NETWORK });
      }
      return makeProxyLease(index);
    });
    let observeCalls = 0;
    const observePage = vi.fn(async (page) => {
      observeCalls += 1;
      if (observeCalls === 1) throw new Error('page.goto: net::ERR_PROXY_CONNECTION_FAILED');
      return { earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() };
    });

    await withFetcherHarness({ seedConsumer: true, sourceProxyEnv: proxyEnv, acquireProxyLease, observePage }, async ({ cooldown, cache, browser, fetcher }) => {
      cooldown.recordSoftBlock({ reason: 'empty_shell' });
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
    });
  });

  it.each([
    ['ERR_TUNNEL_CONNECTION_FAILED', 'page.goto: net::ERR_TUNNEL_CONNECTION_FAILED', 'E_PROXY_AUTH', ExitCodes.AUTH],
    ['unclassified browser error', 'unexpected browser boom', 'E_GENERAL', ExitCodes.GENERAL],
  ])('fails once on %s (%s) without rotating proxies', async (_label, message, code, exitCode) => {
    await withFetcherHarness({
      seedConsumer: true,
      sourceProxyEnv: proxyEnv,
      observePage: vi.fn(async () => { throw new Error(message); }),
    }, async ({ browser, acquireProxyLease, fetcher }) => {
      const acquisition = await fetcher.prepare('123456');
      await assert.rejects(
        acquisition.fetch(),
        (err) => err instanceof PddCliError && err.code === code && err.exitCode === exitCode,
      );
      assert.equal(acquireProxyLease.mock.calls.length, 1);
      assert.equal(browser.derivedContexts.length, 1);
    });
  });

  it('classifies empty shell before masking, records cooldown, preserves consumer auth, and stops proxy rotation', async () => {
    await withFetcherHarness({
      seedConsumer: true,
      sourceProxyEnv: proxyEnv,
      observePage: vi.fn(async () => ({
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
      })),
    }, async ({ consumer, cooldown, cache, acquireProxyLease, fetcher }) => {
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
    });
  });

  it('deletes consumer auth state via SQLite storage and skips cooldown write on Consumer Account Degradation', async () => {
    await withFetcherHarness({
      seedConsumer: true,
      sourceProxyEnv: proxyEnv,
      observePage: vi.fn(async () => ({
        earlyObservation: null,
        observation: makeValidObservation({
          price: '0',
          _fiberFound: true,
          _maskHint: false,
          _appWall: false,
          _decodedSkuSource: null,
        }),
        pageUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET_UIN',
      })),
    }, async ({ consumer, cooldown, cache, acquireProxyLease, fetcher }) => {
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
    });
  });

  it('aborts proxy retry backoff immediately on signal abort and fails closed after 3 exhausted attempts', async () => {
    vi.useFakeTimers();
    await withFetcherHarness({ seedConsumer: true, sourceProxyEnv: proxyEnv }, async ({ browser, createFetcher }) => {
      const abortLease = vi.fn(async () => {
        throw new PddCliError({ code: 'E_PROXY_UNAVAILABLE', message: 'unavailable', exitCode: ExitCodes.NETWORK });
      });
      const controller = new AbortController();
      const acq1 = await createFetcher({ acquireProxyLease: abortLease }).prepare('123456');
      const pendingAbort = acq1.fetch({ signal: controller.signal }).catch((err) => err);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      const abortErr = await pendingAbort;
      assert.equal(abortErr.code, 'E_TIMEOUT');
      assert.equal(abortLease.mock.calls.length, 1);

      const exhaustLease = vi.fn(async () => makeProxyLease(9));
      const exhaustObserve = vi.fn(async () => { throw new Error('TimeoutError: page.goto timed out'); });
      const acq2 = await createFetcher({ acquireProxyLease: exhaustLease, observePage: exhaustObserve }).prepare('123456');
      const pendingExhaust = acq2.fetch().catch((err) => err);
      await vi.advanceTimersByTimeAsync(500);
      await vi.advanceTimersByTimeAsync(1000);
      const exhaustErr = await pendingExhaust;
      assert.equal(exhaustErr.code, 'E_PROXY_NETWORK');
      assert.equal(exhaustLease.mock.calls.length, 3);
      assert.equal(browser.derivedContexts.length, 3);
      assert.ok(browser.derivedContexts.every((ctx) => ctx.proxy?.server === 'http://198.51.100.9:42001'));
    });
  });

  it('keeps saved consumer auth snapshot read-only across proxy fetch and stops immediately on quota/rate-limit/hard-challenge errors', async () => {
    await withFetcherHarness({
      seedConsumer: {
        cookies: [{ name: 'PDDAccessToken', value: 'original-immutable-token', domain: '.yangkeduo.com', path: '/' }],
      },
      sourceProxyEnv: proxyEnv,
      acquireProxyLease: vi.fn(async () => makeProxyLease(10)),
    }, async ({ consumer, createFetcher }) => {
      const okFetcher = createFetcher({
        observePage: async (page) => {
          const cookies = await page.context().cookies();
          cookies[0].value = 'mutated-in-memory';
          return { earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() };
        },
      });
      const acq = await okFetcher.prepare('123456');
      await acq.fetch();
      assert.equal(loadAuthState(consumer.id).state.cookies[0].value, 'original-immutable-token');

      const quotaFetcher = createFetcher({
        sourceCache: makeMemoryCache(),
        acquireProxyLease: vi.fn(async () => {
          throw new PddCliError({ code: 'E_PROXY_QUOTA', message: 'quota', exitCode: ExitCodes.BUSINESS });
        }),
      });
      const acqQuota = await quotaFetcher.prepare('123456');
      await assert.rejects(acqQuota.fetch(), { code: 'E_PROXY_QUOTA' });
    });
  });

  it('routes diagnostic logs to the logger created via createLogger() after fetcher construction', async () => {
    createLogger({ level: 'silent' });
    await withFetcherHarness({
      seedConsumer: true,
      log: null,
      observePage: async (page) => ({ earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() }),
    }, async ({ fetcher }) => {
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
    });
  });

  it('re-checks scrapeCooldown inside fetch() on cache miss and aborts before observePage or recordSuccess when cooldown activates after prepare()', async () => {
    await withFetcherHarness({ seedConsumer: true, threshold: 1, observePage: vi.fn() }, async ({ cooldown, browser, observePage, fetcher }) => {
      const recordSuccessSpy = vi.spyOn(cooldown, 'recordSuccess');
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
    });
  });

  it('tracks acquisition.cached accurately across cache hit, live cache write success, and cache write failure', async () => {
    const observePage = async (page) => ({ earlyObservation: null, observation: makeValidObservation(), pageUrl: page.url() });
    await withFetcherHarness({ seedConsumer: true, sessionOptions: { headed: false, ownerTag: 'merchant-cmd' } }, async ({ createFetcher }) => {
      const hitAcq = await createFetcher({ sourceCache: makeMemoryCache({ 123456: makeCachedSource() }) }).prepare('123456');
      assert.equal(hitAcq.cacheHit, true);
      assert.equal(hitAcq.cached, true);
      await hitAcq.fetch();
      assert.equal(hitAcq.cached, true);

      const okAcq = await createFetcher({ sourceCache: makeMemoryCache(), observePage }).prepare('123456');
      assert.equal(okAcq.cacheHit, false);
      assert.equal(okAcq.cached, false);
      await okAcq.fetch();
      assert.equal(okAcq.cached, true);

      const failingCache = makeMemoryCache();
      failingCache.faults.write = new Error('ENOSPC');
      const failAcq = await createFetcher({ sourceCache: failingCache, observePage }).prepare('123456');
      assert.equal(failAcq.cacheHit, false);
      assert.equal(failAcq.cached, false);
      const fetched = await failAcq.fetch();
      assert.equal(fetched.goodsID, '123456');
      assert.equal(failAcq.cached, false);
    });
  });
});

describe('SourceProductFetcher.prepareFromFile', () => {
  const makeRawDirectSource = (overrides = {}) => makeRawPublishSource({
    singleSku: true,
    goodsName: 'File Cotton Tee',
    ...overrides,
  });

  it('loads BOM-prefixed direct source objects relative to cwd, returning a frozen SourceAcquisition clone with abort and no-op clearCache', async () => {
    const dir = makeTempDir();
    const directFile = join(dir, 'direct-source.json');
    const directText = `\uFEFF${JSON.stringify({ ...makeRawDirectSource(), _fiberFound: true, cookies: [{ name: 'c', value: 'v' }] })}`;
    writeFileSync(directFile, directText, 'utf8');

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

  it('rejects wrapped envelopes, missing/bad IDs, and incomplete source fields with E_SOURCE_FILE_INVALID and zero image URL leaks', async () => {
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
      ['v4-envelope.json', { version: 4, goods_id: '123456', source: makeSecretSource() }],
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

  it('supports piped stdin when prepareFromFile receives "-" without touching consumer auth or cache', async () => {
    const cache = makeMemoryCache();
    const fetcher = createSourceProductFetcher({
      sourceCache: cache,
      log: makeFakeLogger(),
    });
    const rawJson = `\uFEFF${JSON.stringify(makeRawDirectSource())}`;
    const acquisition = await fetcher.prepareFromFile(' - ', {
      stdin: Readable.from([rawJson.slice(0, 40), rawJson.slice(40)]),
    });
    assert.equal(acquisition.goodsId, '123456');
    assert.equal(acquisition.cacheHit, false);
    assert.equal(acquisition.cached, false);
    const source = await acquisition.fetch();
    assert.equal(source.goodsID, '123456');
    assert.deepEqual(cache.calls, { read: [], write: [], remove: [] });

    await assert.rejects(
      fetcher.prepareFromFile('-', { stdin: Readable.from(['{not-json']) }),
      (err) => err instanceof PddCliError
        && err.code === 'E_SOURCE_FILE_INVALID'
        && err.exitCode === ExitCodes.USAGE
        && err.detail?.stage === 'prepare_source'
        && err.detail?.reason === 'invalid_json',
    );
  });

  it('expires SQLite source cache entries after ttlMs and refreshes on next fetch', async () => {
    let nowMs = Date.parse('2026-12-07T00:00:00.000Z');
    let scrapeCount = 0;
    await withFetcherHarness({
      seedConsumer: true,
      sourceCache: createSourceGoodsCache({ ttlMs: 60_000, now: () => nowMs }),
      now: () => nowMs,
      sessionOptions: { headed: false, ownerTag: 'merchant-cmd' },
      observePage: async (page) => {
        scrapeCount += 1;
        return {
          earlyObservation: null,
          observation: makeValidObservation({ goodsName: `Scraped Tee v${scrapeCount}` }),
          pageUrl: page.url(),
        };
      },
    }, async ({ browser, fetcher }) => {
      const acq1 = await fetcher.prepare('123456');
      assert.equal(acq1.cacheHit, false);
      const src1 = await acq1.fetch();
      assert.equal(src1.goodsName, 'Scraped Tee v1');
      assert.equal(acq1.cached, true);
      assert.equal(scrapeCount, 1);
      const row1 = get('SELECT version, payload_json, expires_at FROM goods_publish_source_cache WHERE goods_id = ?', '123456');
      assert.equal(row1?.version, 4);
      assert.equal(row1?.expires_at, new Date(nowMs + 60_000).toISOString());
      const stored1 = JSON.parse(row1.payload_json);
      assert.equal(Object.hasOwn(stored1, 'version'), false);
      assert.equal(stored1.goodsID, '123456');

      nowMs += 59_999;
      const acq2 = await fetcher.prepare('123456');
      assert.equal(acq2.cacheHit, true);
      const src2 = await acq2.fetch();
      assert.equal(src2.goodsName, 'Scraped Tee v1');
      assert.equal(scrapeCount, 1);
      assert.equal(browser.derivedContexts.length, 1);

      nowMs += 1;
      const acq3 = await fetcher.prepare('123456');
      assert.equal(acq3.cacheHit, false);
      const src3 = await acq3.fetch();
      assert.equal(src3.goodsName, 'Scraped Tee v2');
      assert.equal(scrapeCount, 2);
      assert.equal(browser.derivedContexts.length, 2);
      assert.equal(
        get('SELECT expires_at FROM goods_publish_source_cache WHERE goods_id = ?', '123456')?.expires_at,
        new Date(nowMs + 60_000).toISOString(),
      );
    });
  });
});
