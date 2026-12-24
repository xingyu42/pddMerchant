import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, it } from 'vitest';
import { DATA_DIR, SCRAPE_COOLDOWN_PATH } from '../../src/infra/paths.js';
import { COST_TEMPLATE_VIEW_FIELDS } from '../../src/services/views/goods.js';
import { PUBLISH_VIEW_FIELDS } from '../../src/services/views/goods-publish.js';
import { createTempDirRegistry, snapshotDir, snapshotFile } from '../helpers/common.js';
import { assertDataContractV2 } from '../helpers/data-contract.js';
import {
  createFactFixtures,
  createPublishFixtures,
  createPublishReadbackFixtures,
  createSyntheticPublishProperty,
  createSyntheticPublishSource,
} from '../fixtures/test-data.js';
import { createCliSandbox, runCli, runCliAsync } from '../helpers/isolated-cli.js';
import { DEFAULT_ACCOUNT, seedDb } from '../helpers/seed-db.js';

const projectRoot = fileURLToPath(new URL('../../', import.meta.url));
const cliPath = join(projectRoot, 'bin', 'pdd.js');
const preloadUrl = new URL('../helpers/offline-preload.js', import.meta.url).href;
const tempDirs = createTempDirRegistry('pdd-publish-e2e-cwd-');

afterEach(() => {
  tempDirs.cleanup();
});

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

  it('runs deep fixture publish in draft-only mode without touching real disk data or cooldown files', () => {
    const beforeData = snapshotDir(DATA_DIR);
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

    assert.deepEqual(snapshotDir(DATA_DIR), beforeData);
    assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
  });

  it.concurrent.each(['intact', 'spec_properties_mismatch', 'detail_gallery_dropped', 'carousel_gallery_dropped'])(
    'checks independent platform readbacks before submit: %s', async (issue) => {
      const fixtures = { ...createFactFixtures(), ...createPublishReadbackFixtures() };
      const saved = fixtures['endpoints/goods.publish.template.json'].__sequence[1].result;
      const detail = fixtures['endpoints/goods.publish.commit_detail.json'].result;
      if (issue === 'spec_properties_mismatch') saved.spec_module.properties[0].goods_properties.pop();
      if (issue === 'detail_gallery_dropped') detail.galleries.pop();
      if (issue === 'carousel_gallery_dropped') detail.galleries.shift();
      const result = await runCliAsync(['goods', 'publish', '--url', '123456', '--cost-template', '3002', '--confirm'], { fixtures });
      if (issue === 'intact') {
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.envelope.data.status, '已提交');
        assert.deepEqual(result.envelope.meta.warnings, []);
      } else {
        assert.equal(result.status, 6, result.stderr);
        assert.equal(result.envelope.error.detail.stage, 'populate_and_save_draft');
        assert.deepEqual(result.envelope.error.detail.issues, [issue]);
        assert.ok(!result.stdout.includes('pddpic'));
      }
    },
  );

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

  it('truncates carousel to 10 and detail to 100 in fixture mode with parity warnings', () => {
    const result = runCli(['goods', 'publish', '--url', '123456'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': createSyntheticPublishSource({
            carousel: Array.from({ length: 12 }, (_, idx) => `https://img.pddpic.com/c-${idx}.jpg`),
            detailImgs: Array.from({ length: 102 }, (_, idx) => `https://img.pddpic.com/d-${idx}.jpg`),
          }),
        }),
      },
    });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.envelope.meta.warnings, [
      'carousel_image_truncated',
      'detail_image_truncated',
    ]);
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

    const reversedSource = runCli(['goods', 'publish', '--url', '123456', '--confirm'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': createSyntheticPublishSource({
            carousel: [
              'https://img.pddpic.com/e2e-rev-1.jpeg.a.jpeg?tok=SECRET_E2E_1',
              'https://img.pddpic.com/e2e-rev-2.jpeg.a.jpeg?tok=SECRET_E2E_2',
            ],
            detailImgs: [
              'https://img.pddpic.com/e2e-rev-2.jpeg.a.jpeg?imageView2/2/w/750',
              'https://img.pddpic.com/e2e-rev-1.jpeg.a.jpeg?imageView2/2/w/750',
            ],
          }),
        }),
      },
    });
    assert.equal(reversedSource.status, 6);
    assert.equal(reversedSource.envelope.ok, false);
    assert.equal(reversedSource.envelope.error.code, 'E_BUSINESS');
    assert.equal(reversedSource.envelope.error.detail.stage, 'plan_pre_draft');
    assert.equal(reversedSource.envelope.error.detail.issue, 'source_media_lists_reversed');
    assert.equal(reversedSource.envelope.error.detail.carousel_count, 2);
    assert.equal(reversedSource.envelope.error.detail.detail_count, 2);
    assert.equal(JSON.stringify(reversedSource.envelope).includes('SECRET_E2E_1'), false);
    assert.equal(JSON.stringify(reversedSource.envelope).includes('e2e-rev-1'), false);

    const overlapSource = runCli(['goods', 'publish', '--url', '123456'], {
      fixtures: {
        ...createFactFixtures(),
        ...createPublishFixtures({
          'goods-publish/source.json': createSyntheticPublishSource({
            carousel: ['https://img.pddpic.com/e2e-same-1.jpeg', 'https://img.pddpic.com/e2e-same-2.jpeg'],
            detailImgs: ['https://img.pddpic.com/e2e-same-1.jpeg', 'https://img.pddpic.com/e2e-same-2.jpeg'],
          }),
        }),
      },
    });
    assert.equal(overlapSource.status, 0, overlapSource.stderr);
    assert.ok(overlapSource.envelope.meta.warnings.includes('source_media_lists_overlapping'));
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
  });

  it('publishes from CWD-relative --source-file (flat structured source object) without touching source file, disk data, or cooldown', () => {
    const workDir = tempDirs.makeTempDir();
    const beforeData = snapshotDir(DATA_DIR);
    const beforeCooldown = snapshotFile(SCRAPE_COOLDOWN_PATH);

    const directPath = join(workDir, 'direct-source.json');
    const directContent = `\uFEFF${JSON.stringify(createSyntheticPublishSource())}`;
    writeFileSync(directPath, directContent, 'utf8');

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
      ['goods', 'publish', '--source-file', 'direct-source.json', '--confirm'],
      { cwd: workDir, fixtures },
    );
    assert.equal(submitRun.status, 0, submitRun.stderr);
    assertDataContractV2(submitRun.envelope.data, { entityFields: { '': PUBLISH_VIEW_FIELDS } });
    assert.equal(submitRun.envelope.data.status, '已提交');
    assert.equal(submitRun.envelope.data.source_goods_id, '123456');
    assert.equal(readFileSync(directPath, 'utf8'), directContent);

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

    assert.deepEqual(snapshotDir(DATA_DIR), beforeData);
    assert.deepEqual(snapshotFile(SCRAPE_COOLDOWN_PATH), beforeCooldown);
  });

  it('publishes from piped stdin via --source-file - and rejects invalid stdin before cost_template', () => {
    const fixtures = {
      ...createFactFixtures(),
      ...createPublishFixtures({
        'goods-publish/source.json': { __throws: true, __error: { code: 'E_BUSINESS', message: 'must not scrape source' } },
      }),
    };
    const payload = `\uFEFF${JSON.stringify(createSyntheticPublishSource())}`;

    const draftRun = runCli(
      ['goods', 'publish', '--source-file', '-', '--cost-template', '3002'],
      { fixtures, input: payload },
    );
    assert.equal(draftRun.status, 0, draftRun.stderr);
    assert.equal(draftRun.envelope.command, 'goods.publish');
    assertDataContractV2(draftRun.envelope.data, { entityFields: { '': PUBLISH_VIEW_FIELDS } });
    assert.equal(draftRun.envelope.data.status, '草稿');
    assert.equal(draftRun.envelope.data.source_goods_id, '123456');
    assert.equal(draftRun.envelope.data.cost_template_id, '3002');

    const submitRun = runCli(
      ['goods', 'publish', '--source-file', '-', '--confirm'],
      { fixtures, input: payload },
    );
    assert.equal(submitRun.status, 0, submitRun.stderr);
    assert.equal(submitRun.envelope.data.status, '已提交');
    assert.equal(submitRun.envelope.data.source_goods_id, '123456');

    const badJson = runCli(
      ['goods', 'publish', '--source-file', '-'],
      { fixtures: createFactFixtures(), input: '{broken-json' },
    );
    assert.equal(badJson.status, 2);
    assert.equal(badJson.envelope.error.code, 'E_SOURCE_FILE_INVALID');
    assert.equal(badJson.envelope.error.detail?.stage, 'prepare_source');
    assert.equal(badJson.envelope.error.detail?.reason, 'invalid_json');
    assert.equal(badJson.envelope.meta.xhr_count, 0);

    const invalidSource = runCli(
      ['goods', 'publish', '--source-file', '-'],
      {
        fixtures: createFactFixtures(),
        input: JSON.stringify(createSyntheticPublishSource({ goodsProperties: [] })),
      },
    );
    assert.equal(invalidSource.status, 2);
    assert.equal(invalidSource.envelope.error.code, 'E_SOURCE_FILE_INVALID');
    assert.equal(invalidSource.envelope.error.detail?.stage, 'prepare_source');
    assert.equal(invalidSource.envelope.meta.xhr_count, 0);
  });

  it('aborts stalled --source-file - stdin cleanly on --timeout with E_TIMEOUT and exits promptly', async () => {
    const sandbox = createCliSandbox(createFactFixtures());
    seedDb(sandbox.env.PDD_DB_PATH, {
      accounts: [DEFAULT_ACCOUNT],
      authStates: [{ slug: DEFAULT_ACCOUNT.slug, state: { cookies: [], origins: [] } }],
    });
    try {
      const result = await new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', preloadUrl, cliPath, '--timeout', '400', 'goods', 'publish', '--source-file', '-', '--json'],
          { cwd: projectRoot, env: sandbox.env, windowsHide: true },
        );
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk) => { stdout += chunk; });
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        const guard = setTimeout(() => {
          child.kill();
          reject(new Error(`stalled stdin did not abort in time; stdout=${stdout} stderr=${stderr}`));
        }, 4000);
        child.once('error', (err) => { clearTimeout(guard); reject(err); });
        child.once('close', (status, signal) => {
          clearTimeout(guard);
          resolve({ status, signal, stdout, stderr });
        });
      });

      assert.equal(result.signal, null);
      assert.equal(result.status, 5, result.stderr);
      const lines = result.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, `expected single JSON line; stdout=${result.stdout}`);
      const envelope = JSON.parse(lines[0]);
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error.code, 'E_TIMEOUT');
      assert.equal(envelope.error.detail?.stage, 'prepare_source');
    } finally {
      sandbox.dispose();
    }
  });
});
