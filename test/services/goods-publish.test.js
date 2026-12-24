import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, it, vi } from 'vitest';
import {
  GOODS_PUBLISH_COST_TEMPLATE_LIST,
  GOODS_PUBLISH_EDIT_DRAFT,
  GOODS_PUBLISH_SUBMIT,
  GOODS_PUBLISH_TEMPLATE,
} from '../../src/adapter/endpoints/goods-publish.js';
import { createFixtureMerchantDraftEditor } from '../../src/adapter/fixtures/goods-publish.js';
import { abortableSleep } from '../../src/infra/abort.js';
import { ExitCodes, PddCliError } from '../../src/infra/errors.js';
import { DATA_DIR, SCRAPE_COOLDOWN_PATH } from '../../src/infra/paths.js';
import { createScrapeCooldown } from '../../src/infra/scrape-cooldown.js';
import { parseRuntimeEnv } from '../../src/runtime/env.js';
import { publishGoods, publishGoodsFromLink } from '../../src/services/goods-publish.js';
import { prepareEditPayload, verifyDraftDetail } from '../../src/services/goods-publish/draft-guard.js';
import { convergeDynamicProperties } from '../../src/services/goods-publish/draft-planner.js';
import { createSourceProductFetcher } from '../../src/services/goods-publish/source-product-fetcher.js';
import { PUBLISH_VIEW_FIELDS } from '../../src/services/views/goods-publish.js';
import { createTempDirRegistry, snapshotDir, snapshotFile } from '../helpers/common.js';
import {
  createMemorySourceCache,
  makeNormalizedCachedSource,
  makeRawPublishProperty as makeRawProperty,
  makeRawPublishSource,
  makeSourceObservation as makeExtractedSource,
} from '../helpers/goods-publish.js';
import { createInMemoryBrowserRuntime } from '../helpers/in-memory-ports.js';
import { seedConsumerAccount } from '../helpers/seed-db.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';

const activeSessions = [];
const tempSourceDirs = createTempDirRegistry('pdd-publish-source-file-');
const makeTempSourceDir = () => tempSourceDirs.makeTempDir();

afterEach(async () => {
  while (activeSessions.length > 0) {
    const session = activeSessions.pop();
    await session.close().catch(() => {});
  }
  tempSourceDirs.cleanup();
});

function createMemoryScrapeCooldown({ threshold = 2, cooldownMs = 60_000, now = Date.now } = {}) {
  const inner = createScrapeCooldown({ threshold, cooldownMs, now, statePath: null });
  const calls = { check: 0, recordSoftBlock: 0, recordSuccess: 0 };

  return {
    calls,
    check() { calls.check += 1; return inner.check(); },
    recordSoftBlock(signal) { calls.recordSoftBlock += 1; return inner.recordSoftBlock(signal); },
    recordSuccess() { calls.recordSuccess += 1; return inner.recordSuccess(); },
    status() { return inner.status(); },
  };
}

function makeRawTemplate(properties = [makeRawProperty(1001, 2001, '101', '面料俗称', ['棉'])]) {
  return { id: 9001, modules: [{ id: 8001, propertys: properties }] };
}

function createMemoryFixtureStore(overrides = {}) {
  return {
    load(relPath) {
      if (Object.hasOwn(overrides, relPath)) return structuredClone(overrides[relPath]);
      const err = new Error(`Fixture missing: ${relPath}`);
      err.code = 'E_FIXTURE_MISSING';
      throw err;
    },
  };
}

function captureRepoIsolationState() {
  return {
    dataDir: snapshotDir(DATA_DIR),
    cooldownFile: snapshotFile(SCRAPE_COOLDOWN_PATH),
  };
}

function assertRepoIsolationUnchanged(before) {
  assert.deepEqual(snapshotDir(DATA_DIR), before.dataDir);
  assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), before.cooldownFile);
}

function makeFakeLogger() {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

async function makePublishCtx({
  costTemplates = [{ id: 3001, name: 'Synthetic 包邮', free_province_need: null }],
  initialTemplate = makeRawTemplate(),
  submitResponse = { success: true, error_code: 1000000 },
  scrapeCooldown = createMemoryScrapeCooldown(),
  sourceGoodsCache = createMemorySourceCache(),
  signal,
  fullCountDiscountRate = 0.95,
  onEndpoint,
  env = {},
  observePage,
  acquireProxyLease,
  openBrowserSession = true,
  fixtureOverrides = {},
  wrapDraftEditor,
} = {}) {
  const parsedEnv = parseRuntimeEnv({ PDD_SCRAPE_SIMULATE: '0', ...env }, { mode: 'live' });
  const browserPort = createInMemoryBrowserRuntime({
    createPage: () => ({
      __memory: true,
      url: () => 'https://mobile.yangkeduo.com/goods.html?goods_id=123456',
      close: async () => {},
    }),
  });
  const browserSession = openBrowserSession
    ? await browserPort.openSession({ ownerTag: 'test-goods-publish' })
    : null;
  if (browserSession) activeSessions.push(browserSession);

  const defaultAcquireLease = vi.fn(async () => {
    const attempt = defaultAcquireLease.mock.calls.length;
    return {
      provider: 'qingguo',
      server: `http://198.51.100.${attempt}:42001`,
      expiresAt: Date.now() + 120_000,
      area: '330100',
      isp: '电信',
      requestIdHash: `fp:req0000${attempt}`,
    };
  });
  const effectiveAcquireLease = acquireProxyLease ?? defaultAcquireLease;

  const defaultObserve = vi.fn(async (page) => ({
    earlyObservation: null,
    observation: makeExtractedSource(),
    pageUrl: page.url(),
  }));
  const effectiveObserve = observePage ?? defaultObserve;

  const transport = createMemoryEndpointTransport({
    onEndpoint: async (spec, params, ctx) => {
      if (onEndpoint) {
        const override = await onEndpoint(spec, params, ctx);
        if (override !== undefined) return override;
      }
      if (spec === GOODS_PUBLISH_COST_TEMPLATE_LIST) return { cost_template_list: costTemplates };
      if (spec === GOODS_PUBLISH_SUBMIT) return submitResponse;
      if (spec === GOODS_PUBLISH_TEMPLATE) return initialTemplate;
      throw new Error(`Unexpected endpoint spec: ${spec?.name}`);
    },
  });

  const opaquePage = Object.freeze({ opaqueToken: 'merchant-page-token' });
  const log = makeFakeLogger();
  const baseCtx = createTestCtx({
    transport,
    page: opaquePage,
    mallId: '900001',
    log,
    signal,
    browserSession,
    scrapeCooldown,
    sourceGoodsCache,
    runtimeConfig: {
      fullCountDiscountRate,
      writeRateTokensPerMinute: 12,
      scrapeSoftBlockThreshold: 2,
      scrapeSoftBlockCooldownMs: 60_000,
    },
  });

  const sourceFetcher = createSourceProductFetcher({
    sourceCache: sourceGoodsCache,
    scrapeCooldown,
    sourceProxyEnv: parsedEnv.sourceProxyEnv,
    scrapeSimulate: parsedEnv.scrapeSimulate,
    browserPort,
    browserSession,
    observePage: effectiveObserve,
    acquireProxyLease: effectiveAcquireLease,
    sleep: (ms, abortSignal) => abortableSleep(ms, abortSignal),
    now: Date.now,
    log,
  });

  const baseEditor = createFixtureMerchantDraftEditor({
    fixtureStore: createMemoryFixtureStore(fixtureOverrides),
    endpoint: baseCtx.client,
    clock: baseCtx.clock,
    convergeDynamic: convergeDynamicProperties,
    preparePayload: prepareEditPayload,
    verifyDetail: verifyDraftDetail,
  });
  const draftEditor = wrapDraftEditor ? wrapDraftEditor(baseEditor) : baseEditor;

  const port = Object.freeze({ sourceFetcher, draftEditor });
  baseCtx.runtime = {
    mode: 'live',
    env: parsedEnv,
    ports: { goodsPublish: port, browser: browserPort },
  };

  return {
    ctx: baseCtx,
    transport,
    browserPort,
    port,
    spies: {
      acquireProxyLease: effectiveAcquireLease,
      observePage: effectiveObserve,
    },
  };
}

const qingguoProxyEnv = {
  PDD_SOURCE_PROXY_PROVIDER: 'qingguo',
  PDD_QINGGUO_AUTH_KEY: 'secret-qingguo-key',
};

describe('publishGoodsFromLink via in-memory GoodsPublishPort + raw EndpointPort', () => {
  it('completes a direct draft publish in isolation without touching repo data or tmp dirs', async () => {
    seedConsumerAccount();
    const { ctx } = await makePublishCtx();
    const beforeRepoState = captureRepoIsolationState();

    const result = await publishGoodsFromLink(ctx, 'https://mobile.yangkeduo.com/goods.html?goods_id=123456');

    assert.deepEqual(Object.keys(result.data).sort(), [...PUBLISH_VIEW_FIELDS].sort());
    assert.equal(result.data.goods_id, '5001');
    assert.equal(result.data.goods_commit_id, '7001');
    assert.equal(result.data.source_goods_id, '123456');
    assert.equal(result.data.status, '草稿');
    assert.equal(result.data.cost_template_id, '3001');
    assert.equal(result.data.category_path, '服饰 > 女装 > T恤');
    assert.deepEqual(result.data.property_mapping, { mapped_count: 1, skipped_count: 0 });
    assert.equal(result.data.sku_preview_count, 2);
    assert.deepEqual(result.warnings, []);
    assert.equal(ctx.scrapeCooldown.calls.recordSuccess, 1);
    assert.deepEqual(ctx.sourceGoodsCache.calls.write, ['123456']);
    assert.deepEqual(ctx.sourceGoodsCache.calls.remove, []);
    assert.notEqual(ctx.sourceGoodsCache.peek('123456'), null);
    assertRepoIsolationUnchanged(beforeRepoState);
  });

  it('rejects calls missing GoodsPublishPort with E_CONFIG_INVALID', async () => {
    const bareCtx = createTestCtx({ mallId: '900001' });
    await assert.rejects(
      publishGoodsFromLink(bareCtx, '123456'),
      (err) => err instanceof PddCliError
        && err.code === 'E_CONFIG_INVALID'
        && err.detail?.reason === 'goods_publish_port_missing',
    );
  });

  describe('Source Fetch orchestration guards', () => {
    it('rejects invalid proxy config before cost template call on cache miss', async () => {
      const invalidProxyEnv = { PDD_SOURCE_PROXY_PROVIDER: 'qingguo', PDD_QINGGUO_AUTH_KEY: '' };
      const miss = await makePublishCtx({ env: invalidProxyEnv });
      await assert.rejects(
        publishGoodsFromLink(miss.ctx, '123456'),
        (err) => err instanceof PddCliError && err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
      );
      assert.equal(miss.transport.calls.length, 0);
      assert.equal(miss.spies.acquireProxyLease.mock.calls.length, 0);
    });

    it('forwards normalized PDD_QINGGUO_AREA to proxy lease acquisition and rejects malformed area before cost templates', async () => {
      seedConsumerAccount();

      const ok = await makePublishCtx({ env: { ...qingguoProxyEnv, PDD_QINGGUO_AREA: '330100, 440300' } });
      await publishGoodsFromLink(ok.ctx, '123456');
      assert.equal(ok.spies.acquireProxyLease.mock.calls[0][0].area, '330100,440300');

      const invalid = await makePublishCtx({ env: { ...qingguoProxyEnv, PDD_QINGGUO_AREA: 'bad-area' } });
      await assert.rejects(
        publishGoodsFromLink(invalid.ctx, '123456'),
        (err) => err instanceof PddCliError && err.code === 'E_USAGE',
      );
      assert.equal(invalid.transport.calls.length, 0);
    });
  });

  describe('draft verification and deferred v4 cache cleanup', () => {
    it('reports the price spread warning once in the publish result', async () => {
      const source = makeNormalizedCachedSource();
      source.skus[0].sourcePriceCents = 100;
      const { ctx } = await makePublishCtx({ sourceGoodsCache: createMemorySourceCache({ 123456: source }) });
      const result = await publishGoodsFromLink(ctx, '123456');
      assert.deepEqual(result.warnings, ['SKU price ratio 16.0 exceeds limit 5']);
    });

    it('retains v4 cache when strict save payload fails, reuses cache on retry without scraping, and retains cache after draft success', async () => {
      seedConsumerAccount();
      const sourceCache = createMemorySourceCache();
      const beforeRepoState = captureRepoIsolationState();

      const fail = await makePublishCtx({
        sourceGoodsCache: sourceCache,
        fixtureOverrides: { 'goods-publish/edit-payload.json': { goods_properties: [] } },
      });
      await assert.rejects(
        publishGoodsFromLink(fail.ctx, '123456', { draftOnly: false }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.issues?.includes('goods_properties_missing'),
      );

      assert.equal(fail.transport.calls.some((call) => call.spec === GOODS_PUBLISH_SUBMIT), false);
      assert.notEqual(sourceCache.peek('123456'), null);
      assert.deepEqual(sourceCache.calls.remove, []);

      const retry = await makePublishCtx({ sourceGoodsCache: sourceCache });
      const retryResult = await publishGoodsFromLink(retry.ctx, '123456', { draftOnly: true });

      assert.equal(retryResult.data.status, '草稿');
      assert.equal(retry.browserPort.derivedContexts.length, 0);
      assert.equal(retry.spies.observePage.mock.calls.length, 0);
      assert.deepEqual(sourceCache.calls.remove, []);
      assert.notEqual(sourceCache.peek('123456'), null);
      assertRepoIsolationUnchanged(beforeRepoState);
    });

    it('retains v4 cache across --confirm submit rejection and after submit succeeds', async () => {
      const sourceCache = createMemorySourceCache({ 123456: makeNormalizedCachedSource() });

      const rejected = await makePublishCtx({
        sourceGoodsCache: sourceCache,
        submitResponse: { success: false, error_code: 9876 },
      });

      await assert.rejects(
        publishGoodsFromLink(rejected.ctx, '123456', { draftOnly: false }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.hint === '保存草稿已完成，但提交发布被平台拒绝'
          && err.detail?.errorCode === 9876
          && err.detail?.stage === 'submit_draft'
          && err.detail?.source_cached === true,
      );
      assert.notEqual(sourceCache.peek('123456'), null);
      assert.deepEqual(sourceCache.calls.remove, []);

      const success = await makePublishCtx({ sourceGoodsCache: sourceCache });
      const submitted = await publishGoodsFromLink(success.ctx, '123456', { draftOnly: false });

      assert.equal(submitted.data.status, '已提交');
      assert.equal(
        success.transport.calls.filter((call) => call.spec === GOODS_PUBLISH_SUBMIT).length,
        1,
      );
      assert.deepEqual(sourceCache.calls.remove, []);
      assert.notEqual(sourceCache.peek('123456'), null);
    });

    it('rejects unconfirmed submitDraft ({ success: false } without raw) at submit_draft and retains source cache', async () => {
      const sourceCache = createMemorySourceCache({ 123456: makeNormalizedCachedSource() });
      const { ctx, port } = await makePublishCtx({ sourceGoodsCache: sourceCache });
      const submitDraft = vi.fn(async () => ({ success: false }));
      const ctxWithUnconfirmedSubmit = {
        ...ctx,
        goodsPublish: {
          ...port,
          draftEditor: {
            ...port.draftEditor,
            submitDraft,
          },
        },
      };

      await assert.rejects(
        publishGoodsFromLink(ctxWithUnconfirmedSubmit, '123456', { draftOnly: false }),
        (err) => err instanceof PddCliError
          && err.code === 'E_GENERAL'
          && err.detail?.stage === 'submit_draft'
          && err.detail?.source_cached === true
          && err.detail?.submit?.success === false,
      );
      assert.equal(submitDraft.mock.calls.length, 1);
      assert.notEqual(sourceCache.peek('123456'), null);
      assert.deepEqual(sourceCache.calls.remove, []);
    });

    it('tolerates source cache read/write errors and skips automatic cache removal after publish success', async () => {
      seedConsumerAccount();
      const sourceCache = createMemorySourceCache();
      sourceCache.faults.read = new Error('ENOENT-or-read-error');
      sourceCache.faults.write = new Error('ENOSPC');
      sourceCache.faults.remove = new Error('EACCES');

      const { ctx } = await makePublishCtx({ sourceGoodsCache: sourceCache });
      const result = await publishGoodsFromLink(ctx, '123456');

      assert.equal(result.data.status, '草稿');
      assert.deepEqual(result.warnings, []);
      assert.deepEqual(sourceCache.calls.read, ['123456']);
      assert.deepEqual(sourceCache.calls.write, ['123456']);
      assert.deepEqual(sourceCache.calls.remove, []);
    });

    it('stops when shop has no cost templates before category resolution and draft creation', async () => {
      const noTemplate = await makePublishCtx({ costTemplates: [] });
      await assert.rejects(
        publishGoodsFromLink(noTemplate.ctx, '123456'),
        (err) => err instanceof PddCliError && err.code === 'E_BUSINESS',
      );
      assert.equal(noTemplate.browserPort.derivedContexts.length, 0);
    });
  });

  describe('structured source file publish (publishGoods --source-file)', () => {
    it('rejects missing or conflicting source inputs with E_USAGE and marks downstream file publish failures source_cached=false', async () => {
      const dir = makeTempSourceDir();
      const validFile = join(dir, 'valid.json');
      const raw = JSON.stringify(makeRawPublishSource());
      writeFileSync(validFile, raw, 'utf8');

      const usageHarness = await makePublishCtx({ openBrowserSession: false });
      await assert.rejects(
        publishGoods(usageHarness.ctx, { url: '123456', sourceFile: validFile }),
        (err) => err instanceof PddCliError && err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
      );
      await assert.rejects(
        publishGoods(usageHarness.ctx, {}),
        (err) => err instanceof PddCliError && err.code === 'E_USAGE' && err.exitCode === ExitCodes.USAGE,
      );
      await assert.rejects(
        publishGoods(usageHarness.ctx, { url: null, sourceFile: null }),
        (err) => err instanceof PddCliError
          && err.code === 'E_USAGE'
          && err.exitCode === ExitCodes.USAGE
          && err.message.includes('必须提供 --url 或 --source-file'),
      );
      assert.equal(usageHarness.transport.calls.length, 0);

      seedConsumerAccount();
      const urlWithNullFileHarness = await makePublishCtx();
      const urlWithNullFileResult = await publishGoods(
        urlWithNullFileHarness.ctx,
        { url: '123456', sourceFile: null },
      );
      assert.equal(urlWithNullFileResult.data.status, '草稿');
      assert.equal(urlWithNullFileHarness.browserPort.launches.length, 1);
      assert.equal(urlWithNullFileHarness.browserPort.launches[0].closed, false);

      const failHarness = await makePublishCtx({
        openBrowserSession: false,
        submitResponse: { success: false, error_code: 9876 },
      });
      await assert.rejects(
        publishGoods(failHarness.ctx, { sourceFile: validFile }, { draftOnly: false }),
        (err) => err instanceof PddCliError
          && err.code === 'E_BUSINESS'
          && err.detail?.stage === 'submit_draft'
          && err.detail?.source_cached === false,
      );
      assert.equal(readFileSync(validFile, 'utf8'), raw);
    });

    it('propagates partial carousel warnings returned from draft editor into publish warnings', async () => {
      const dir = makeTempSourceDir();
      const validFile = join(dir, 'warn-source.json');
      writeFileSync(validFile, JSON.stringify(makeNormalizedCachedSource()), 'utf8');

      const harness = await makePublishCtx({
        openBrowserSession: false,
        wrapDraftEditor: (editor) => ({
          ...editor,
          async populateAndSaveDraft(args) {
            const res = await editor.populateAndSaveDraft(args);
            return {
              ...res,
              warnings: [...res.warnings, 'carousel_image_download_partial', 'carousel_image_upload_partial'],
            };
          },
        }),
      });
      const result = await publishGoods(harness.ctx, { sourceFile: validFile });
      assert.equal(result.data.status, '草稿');
      assert.ok(result.warnings.includes('carousel_image_download_partial'));
      assert.ok(result.warnings.includes('carousel_image_upload_partial'));
    });
  });
});
