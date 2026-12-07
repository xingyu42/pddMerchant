import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'vitest';
import { GOODS_PUBLISH_SOURCE_CACHE_DIR, SCRAPE_COOLDOWN_PATH } from '../../src/infra/paths.js';
import { serializeSourceCachePayload } from '../../src/services/goods-publish/source-normalizer.js';
import { COST_TEMPLATE_VIEW_FIELDS } from '../../src/services/views/goods.js';
import { PUBLISH_VIEW_FIELDS, SOURCE_FETCH_VIEW_FIELDS } from '../../src/services/views/goods-publish.js';
import { assertDataContractV2 } from '../helpers/data-contract.js';
import {
  createFactFixtures,
  createPublishFixtures,
  createSyntheticPublishProperty,
  createSyntheticPublishSource,
} from '../fixtures/test-data.js';
import { createCliSandbox, runCli, spawnNode } from '../helpers/isolated-cli.js';
import { DEFAULT_ACCOUNT, seedDb } from '../helpers/seed-db.js';

const cliPath = fileURLToPath(new URL('../../bin/pdd.js', import.meta.url));
const preloadUrl = new URL('../helpers/offline-preload.js', import.meta.url).href;

function snapshotDir(dirPath) {
  if (!existsSync(dirPath)) return null;
  return readdirSync(dirPath).sort().map((name) => {
    const stat = lstatSync(join(dirPath, name));
    return { name, mtimeMs: stat.mtimeMs, size: stat.size };
  });
}

function snapshotFile(filePath) {
  if (!existsSync(filePath)) return null;
  const stat = lstatSync(filePath);
  return { mtimeMs: stat.mtimeMs, size: stat.size };
}

describe('goods templates and goods publish fixture E2E', () => {
  it('lists cost templates in v2 shape and handles empty template lists', () => {
    const populated = runCli(['goods', 'templates'], { fixtures: createFactFixtures() });
    assert.equal(populated.status, 0, populated.stderr);
    assert.equal(populated.envelope.command, 'goods.templates');
    assert.equal(populated.envelope.data.total, 2);
    assert.equal(populated.envelope.data.mall_id, '900001');
    for (const item of populated.envelope.data.items) {
      assert.deepEqual(Object.keys(item).sort(), [...COST_TEMPLATE_VIEW_FIELDS].sort());
    }
    assert.deepEqual(populated.envelope.data.items.map((item) => item.template_id), ['3001', '3002']);

    const empty = runCli(['goods', 'templates'], {
      fixtures: { 'endpoints/goods.publish.cost_template_list.json': { cost_template_list: [] } },
    });
    assert.equal(empty.status, 0, empty.stderr);
    assert.equal(empty.envelope.data.total, 0);
    assert.deepEqual(empty.envelope.data.items, []);
    assert.deepEqual(empty.envelope.data.headline, ['当前店铺没有运费模板']);
  });

  it('runs deep fixture publish in draft-only mode without touching real disk cache or cooldown files', () => {
    const beforeCache = snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR);
    const beforeCooldown = snapshotFile(SCRAPE_COOLDOWN_PATH);

    const result = runCli(
      ['goods', 'publish', '--url', 'https://mobile.yangkeduo.com/goods.html?goods_id=123456', '--cost-template', '3002'],
      { fixtures: { ...createFactFixtures(), ...createPublishFixtures() } },
    );

    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.envelope.command, 'goods.publish');
    assert.deepEqual(Object.keys(result.envelope.data).sort(), [...PUBLISH_VIEW_FIELDS].sort());
    assert.equal(result.envelope.data.goods_id, '5001');
    assert.equal(result.envelope.data.goods_commit_id, '7001');
    assert.equal(result.envelope.data.source_goods_id, '123456');
    assert.equal(result.envelope.data.status, '草稿');
    assert.equal(result.envelope.data.cost_template_id, '3002');
    assert.equal(result.envelope.data.source_title, 'Synthetic Cotton Tee');
    assert.equal(result.envelope.data.category_path, '服饰 > 女装 > T恤');
    assert.deepEqual(result.envelope.data.property_mapping, { mapped_count: 2, skipped_count: 0 });
    assert.equal(result.envelope.data.sku_preview_count, 2);
    assert.equal(result.envelope.data.image_transform_enabled, false);
    assert.equal(result.envelope.data.mall_id, '900001');
    assert.deepEqual(result.envelope.meta.warnings, []);

    assert.deepEqual(snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR), beforeCache);
    assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
  });

  it('submits on --confirm and surfaces submit errorMapper hint on platform rejection', () => {
    const submitted = runCli(
      ['goods', 'publish', '--url', '123456', '--confirm'],
      { fixtures: { ...createFactFixtures(), ...createPublishFixtures() } },
    );
    assert.equal(submitted.status, 0, submitted.stderr);
    assert.equal(submitted.envelope.data.status, '已提交');
    assert.equal(submitted.envelope.data.category_path, '服饰 > 女装 > T恤');
    assert.deepEqual(submitted.envelope.data.property_mapping, { mapped_count: 2, skipped_count: 0 });

    const rejected = runCli(
      ['goods', 'publish', '--url', '123456', '--confirm'],
      {
        fixtures: {
          ...createFactFixtures(),
          ...createPublishFixtures({
            'endpoints/goods.publish.submit.json': { success: false, error_code: 9876 },
          }),
        },
      },
    );
    assert.equal(rejected.status, 6);
    assert.equal(rejected.envelope.ok, false);
    assert.equal(rejected.envelope.error.code, 'E_BUSINESS');
    assert.equal(rejected.envelope.error.hint, '保存草稿已完成，但提交发布被平台拒绝');
    assert.equal(rejected.envelope.error.detail.stage, 'submit_draft');
  });

  it('propagates property_mapping_partial and draft_verification_unavailable warnings into meta.warnings', () => {
    const result = runCli(['goods', 'publish', '--url', '123456'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': createSyntheticPublishSource({
            goodsProperties: [
              { name: '面料俗称', values: ['棉'], refPid: '101', referenceId: '1' },
              { name: '可选属性', values: ['不存在的值'], refPid: '999', referenceId: '9' },
            ],
          }),
          'goods-publish/dynamic-template.json': {
            steps: [[createSyntheticPublishProperty(1009, 2009, '999', '可选属性', ['棉'], { required: false })]],
          },
          'goods-publish/draft-detail.json': { success: false, error_code: 5000 },
        }),
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.envelope.data.property_mapping, { mapped_count: 1, skipped_count: 1 });
    assert.deepEqual(
      result.envelope.meta.warnings,
      ['property_mapping_partial', 'draft_verification_unavailable'],
    );
  });

  it('enforces pre-draft planning, outbound payload guard, and usage validation in fixture mode', () => {
    const badUrl = runCli(['goods', 'publish', '--url', 'not-a-valid-url']);
    assert.equal(badUrl.status, 2);
    assert.equal(badUrl.envelope.error.code, 'E_USAGE');

    const badCostTemplate = runCli(['goods', 'publish', '--url', '123456', '--cost-template', '9999'], {
      fixtures: { ...createFactFixtures(), ...createPublishFixtures() },
    });
    assert.equal(badCostTemplate.status, 2);
    assert.equal(badCostTemplate.envelope.error.code, 'E_USAGE');

    const missingProps = runCli(['goods', 'publish', '--url', '123456'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': createSyntheticPublishSource({ goodsProperties: [] }),
        }),
      },
    });
    assert.equal(missingProps.status, 6);
    assert.equal(missingProps.envelope.error.code, 'E_BUSINESS');
    assert.equal(missingProps.envelope.error.detail.stage, 'plan_pre_draft');

    const badPayload = runCli(['goods', 'publish', '--url', '123456'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/edit-payload.json': { goods_name: '' },
        }),
      },
    });
    assert.equal(badPayload.status, 6);
    assert.equal(badPayload.envelope.error.code, 'E_BUSINESS');
    assert.equal(badPayload.envelope.error.detail.stage, 'populate_and_save_draft');
  });

  it('rejects --url + --source-file conflict and missing source options at parse time with E_USAGE', () => {
    const conflict = runCli(['goods', 'publish', '--url', '123456', '--source-file', 'source.json'], {
      authInvalid: true,
    });
    assert.equal(conflict.status, 2);
    assert.equal(conflict.envelope.command, 'goods.publish');
    assert.equal(conflict.envelope.error.code, 'E_USAGE');
    assert.equal(conflict.envelope.meta.xhr_count ?? 0, 0);

    const missing = runCli(['goods', 'publish'], { authInvalid: true });
    assert.equal(missing.status, 2);
    assert.equal(missing.envelope.command, 'goods.publish');
    assert.equal(missing.envelope.error.code, 'E_USAGE');
    assert.equal(missing.envelope.meta.xhr_count ?? 0, 0);

    for (const args of [
      ['goods', 'publish', '--source-file', 'source.json', '--source-headed'],
      ['goods', 'publish', '--source-headed', '--source-file', 'source.json'],
      ['goods', 'publish', '--source-headed'],
    ]) {
      const rejected = runCli(args, { authInvalid: true });
      assert.equal(rejected.status, 2, args.join(' '));
      assert.equal(rejected.envelope.command, 'goods.publish', args.join(' '));
      assert.equal(rejected.envelope.error.code, 'E_USAGE', args.join(' '));
      assert.equal(rejected.envelope.meta.xhr_count ?? 0, 0, args.join(' '));
    }
  });

  it('supports --source-headed and PDD_SOURCE_BROWSER_MODE in fixture E2E without touching real disk cache or cooldown', async () => {
    const beforeCache = snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR);
    const beforeCooldown = snapshotFile(SCRAPE_COOLDOWN_PATH);

    const headedFlagRun = runCli(
      ['goods', 'publish', '--url', '123456', '--source-headed'],
      { fixtures: { ...createFactFixtures(), ...createPublishFixtures() } },
    );
    assert.equal(headedFlagRun.status, 0, headedFlagRun.stderr);
    assert.equal(headedFlagRun.envelope.data.status, '草稿');
    assert.equal(headedFlagRun.envelope.data.source_goods_id, '123456');

    const sandbox = createCliSandbox({
      ...createFactFixtures(),
      ...createPublishFixtures(),
    });
    const workDir = mkdtempSync(join(tmpdir(), 'pdd-publish-e2e-mode-'));
    try {
      seedDb(sandbox.env.PDD_DB_PATH, {
        accounts: [DEFAULT_ACCOUNT],
        authStates: [{ slug: DEFAULT_ACCOUNT.slug, state: { cookies: [], origins: [] } }],
      });
      writeFileSync(join(workDir, 'source.json'), JSON.stringify(createSyntheticPublishSource()), 'utf8');

      const envHeadedUrl = await spawnNode(
        ['--import', preloadUrl, cliPath, 'goods', 'publish', '--url', '123456', '--json'],
        { env: { ...sandbox.env, PDD_SOURCE_BROWSER_MODE: 'headed' } },
      );
      assert.equal(envHeadedUrl.status, 0, envHeadedUrl.stderr);
      assert.equal(JSON.parse(envHeadedUrl.stdout.trim()).data.status, '草稿');

      const envHeadedFile = await spawnNode(
        ['--import', preloadUrl, cliPath, 'goods', 'publish', '--source-file', 'source.json', '--json'],
        { cwd: workDir, env: { ...sandbox.env, PDD_SOURCE_BROWSER_MODE: 'headed' } },
      );
      assert.equal(envHeadedFile.status, 0, envHeadedFile.stderr);
      assert.equal(JSON.parse(envHeadedFile.stdout.trim()).data.status, '草稿');

      const envInvalid = await spawnNode(
        ['--import', preloadUrl, cliPath, 'goods', 'publish', '--url', '123456', '--json'],
        { env: { ...sandbox.env, PDD_SOURCE_BROWSER_MODE: 'headless' } },
      );
      assert.equal(envInvalid.status, 1, envInvalid.stderr);
      assert.equal(JSON.parse(envInvalid.stdout.trim()).error.code, 'E_CONFIG_INVALID');
    } finally {
      sandbox.dispose();
      rmSync(workDir, { recursive: true, force: true });
    }

    assert.deepEqual(snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR), beforeCache);
    assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
  });

  it('publishes from CWD-relative --source-file (direct object and v4 envelope) without touching source file, disk cache, or cooldown', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pdd-publish-e2e-cwd-'));
    const beforeCache = snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR);
    const beforeCooldown = snapshotFile(SCRAPE_COOLDOWN_PATH);

    try {
      const directPath = join(workDir, 'direct-source.json');
      const directContent = `\uFEFF${JSON.stringify(createSyntheticPublishSource())}`;
      writeFileSync(directPath, directContent, 'utf8');

      const envelopePath = join(workDir, 'v4-envelope.json');
      const envelopeContent = serializeSourceCachePayload('123456', createSyntheticPublishSource(), {
        cachedAt: '2026-12-07T00:00:00.000Z',
      });
      writeFileSync(envelopePath, envelopeContent, 'utf8');

      const fixtures = {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': { __throws: true, __error: { code: 'E_BUSINESS', message: 'must not scrape source' } },
        }),
      };

      const draftRun = runCli(
        ['goods', 'publish', '--source-file', 'direct-source.json', '--cost-template', '3002'],
        { cwd: workDir, fixtures },
      );
      assert.equal(draftRun.status, 0, draftRun.stderr);
      assert.equal(draftRun.envelope.command, 'goods.publish');
      assertDataContractV2(draftRun.envelope.data, { entityFields: { '': PUBLISH_VIEW_FIELDS } });
      assert.equal(draftRun.envelope.data.status, '草稿');
      assert.equal(draftRun.envelope.data.source_goods_id, '123456');
      assert.equal(draftRun.envelope.data.cost_template_id, '3002');
      assert.equal(readFileSync(directPath, 'utf8'), directContent);

      const submitRun = runCli(
        ['goods', 'publish', '--source-file', 'v4-envelope.json', '--confirm'],
        { cwd: workDir, fixtures },
      );
      assert.equal(submitRun.status, 0, submitRun.stderr);
      assertDataContractV2(submitRun.envelope.data, { entityFields: { '': PUBLISH_VIEW_FIELDS } });
      assert.equal(submitRun.envelope.data.status, '已提交');
      assert.equal(submitRun.envelope.data.source_goods_id, '123456');
      assert.equal(readFileSync(envelopePath, 'utf8'), envelopeContent);

      const missingFile = runCli(
        ['goods', 'publish', '--source-file', 'missing.json'],
        { cwd: workDir, fixtures: createFactFixtures() },
      );
      assert.equal(missingFile.status, 2);
      assert.equal(missingFile.envelope.error.code, 'E_SOURCE_FILE_IO');
      assert.equal(missingFile.envelope.error.detail?.stage, 'prepare_source');
      assert.equal(missingFile.envelope.error.detail?.source_cached, false);
      assert.equal(missingFile.envelope.meta.xhr_count, 0);

      const badSourcePath = join(workDir, 'bad-source.json');
      writeFileSync(badSourcePath, JSON.stringify(createSyntheticPublishSource({
        carousel: ['https://img.pddpic.com/secret-e2e-carousel.jpg'],
        goodsProperties: [],
      })), 'utf8');
      const invalidFile = runCli(
        ['goods', 'publish', '--source-file', 'bad-source.json'],
        { cwd: workDir, fixtures: createFactFixtures() },
      );
      assert.equal(invalidFile.status, 2);
      assert.equal(invalidFile.envelope.error.code, 'E_SOURCE_FILE_INVALID');
      assert.equal(invalidFile.envelope.error.detail?.stage, 'prepare_source');
      assert.equal(invalidFile.envelope.error.detail?.source_cached, false);
      assert.equal(invalidFile.envelope.meta.xhr_count, 0);
      assert.equal(JSON.stringify(invalidFile.envelope).includes('secret-e2e-carousel'), false);

      assert.deepEqual(snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR), beforeCache);
      assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('runs standalone goods source fetch without merchant accounts, exports v4 JSON for goods publish --source-file --confirm, and enforces local/export guards without touching real disk cache or cooldown', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'pdd-source-fetch-e2e-'));
    const exportDir = join(workDir, 'exports');
    const dirTarget = join(workDir, 'folder.json');
    mkdirSync(exportDir, { recursive: true });
    mkdirSync(dirTarget, { recursive: true });

    const beforeCache = snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR);
    const beforeCooldown = snapshotFile(SCRAPE_COOLDOWN_PATH);
    const unseededSandbox = createCliSandbox({
      ...createFactFixtures(),
      ...createPublishFixtures(),
    });

    try {
      // 1. Standalone unauthenticated fetch with --headed, --consumer-account, and CWD-relative --out
      const fetchRun = await spawnNode(
        [
          '--import', preloadUrl, cliPath,
          '--headed', '--consumer-account', 'demo-consumer',
          'goods', 'source', 'fetch',
          '--url', 'https://mobile.yangkeduo.com/goods.html?goods_id=123456&uin=SECRET_UIN',
          '--out', 'exports/roundtrip.json',
          '--json',
        ],
        { cwd: workDir, env: unseededSandbox.env },
      );
      assert.equal(fetchRun.status, 0, fetchRun.stderr);
      const fetchLines = fetchRun.stdout.trim().split(/\r?\n/);
      assert.equal(fetchLines.length, 1);
      const fetchEnvelope = JSON.parse(fetchLines[0]);
      assert.equal(fetchEnvelope.ok, true);
      assert.equal(fetchEnvelope.command, 'goods.source.fetch');
      assert.equal(fetchEnvelope.meta.exit_code, 0);
      assertDataContractV2(fetchEnvelope.data, { entityFields: { '': SOURCE_FETCH_VIEW_FIELDS } });
      assert.equal(fetchEnvelope.data.source_goods_id, '123456');
      assert.equal(fetchEnvelope.data.source_title, 'Synthetic Cotton Tee');
      assert.equal(fetchEnvelope.data.cache_hit, false);
      assert.equal(fetchEnvelope.data.cached, true);
      assert.equal(fetchEnvelope.data.sku_count, 2);
      assert.equal(fetchEnvelope.data.min_group_price_yuan, 14.7);
      assert.equal(fetchEnvelope.data.max_group_price_yuan, 16);
      assert.equal(fetchEnvelope.data.reference_price_yuan, 59);
      assert.equal(fetchEnvelope.data.exported_file, resolve(workDir, 'exports/roundtrip.json'));
      assert.equal(JSON.stringify(fetchEnvelope.data).includes('img.pddpic.com'), false);
      assert.equal(JSON.stringify(fetchEnvelope.data).includes('SECRET_UIN'), false);
      assert.equal(JSON.stringify(fetchEnvelope.data).includes('skus'), false);
      assert.equal(JSON.stringify(fetchEnvelope.data).includes('goodsProperties'), false);

      const exportedPayload = JSON.parse(readFileSync(join(exportDir, 'roundtrip.json'), 'utf8'));
      assert.equal(exportedPayload.version, 4);
      assert.equal(exportedPayload.goods_id, '123456');

      // 2. Round-trip exported file into merchant goods publish --source-file --confirm (with source scraper blocked)
      const publishRun = runCli(
        ['goods', 'publish', '--source-file', 'exports/roundtrip.json', '--confirm'],
        {
          cwd: workDir,
          fixtures: {
            ...createFactFixtures(),
            ...createPublishFixtures({
              'goods-publish/source.json': { __throws: true, __error: { code: 'E_BUSINESS', message: 'must not scrape source' } },
            }),
          },
        },
      );
      assert.equal(publishRun.status, 0, publishRun.stderr);
      assert.equal(publishRun.envelope.data.status, '已提交');
      assert.equal(publishRun.envelope.data.source_goods_id, '123456');

      // 3. Reject --all-accounts, missing --url, non-.json --out, directory target, and missing parent dir
      const allAccountsRun = await spawnNode(
        ['--import', preloadUrl, cliPath, '--all-accounts', 'goods', 'source', 'fetch', '--url', '123456', '--json'],
        { cwd: workDir, env: unseededSandbox.env },
      );
      assert.equal(allAccountsRun.status, 2, allAccountsRun.stderr);
      const allAccountsEnv = JSON.parse(allAccountsRun.stdout.trim());
      assert.equal(allAccountsEnv.command, 'goods.source.fetch');
      assert.equal(allAccountsEnv.error.code, 'E_USAGE');

      const missingUrlRun = await spawnNode(
        ['--import', preloadUrl, cliPath, 'goods', 'source', 'fetch', '--json'],
        { cwd: workDir, env: unseededSandbox.env },
      );
      assert.equal(missingUrlRun.status, 2, missingUrlRun.stderr);
      const missingUrlEnv = JSON.parse(missingUrlRun.stdout.trim());
      assert.equal(missingUrlEnv.command, 'goods.source.fetch');
      assert.equal(missingUrlEnv.error.code, 'E_USAGE');
      assert.equal(missingUrlEnv.error.detail?.commander_code, 'commander.missingMandatoryOptionValue');

      for (const badOut of ['bad.txt', '.json', '   ']) {
        const badExtRun = await spawnNode(
          ['--import', preloadUrl, cliPath, 'goods', 'source', 'fetch', '--url', '123456', '--out', badOut, '--json'],
          { cwd: workDir, env: { ...unseededSandbox.env, PDD_SOURCE_BROWSER_MODE: 'invalid' } },
        );
        assert.equal(badExtRun.status, 2, `${badOut}: ${badExtRun.stderr}`);
        const badExtEnv = JSON.parse(badExtRun.stdout.trim());
        assert.equal(badExtEnv.command, 'goods.source.fetch', badOut);
        assert.equal(badExtEnv.error.code, 'E_USAGE', badOut);
        assert.equal(badExtEnv.error.detail?.commander_code, 'commander.invalidArgument', badOut);
      }

      for (const badOut of ['folder.json', 'missing-parent/out.json']) {
        const ioFailRun = await spawnNode(
          ['--import', preloadUrl, cliPath, 'goods', 'source', 'fetch', '--url', '123456', '--out', badOut, '--json'],
          { cwd: workDir, env: unseededSandbox.env },
        );
        assert.equal(ioFailRun.status, 2, `${badOut}: ${ioFailRun.stderr}`);
        const ioFailEnv = JSON.parse(ioFailRun.stdout.trim());
        assert.equal(ioFailEnv.command, 'goods.source.fetch');
        assert.equal(ioFailEnv.error.code, 'E_SOURCE_FILE_IO');
        assert.equal(ioFailEnv.error.detail?.stage, 'export_source');
      }
      assert.equal(existsSync(join(workDir, 'missing-parent')), false);

      assert.deepEqual(snapshotDir(GOODS_PUBLISH_SOURCE_CACHE_DIR), beforeCache);
      assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
    } finally {
      unseededSandbox.dispose();
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
