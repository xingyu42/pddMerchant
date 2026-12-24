import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { createAccounts, createDraftFixtures, createSevenSpecDraftFixtures } from '../fixtures/test-data.js';
import { runCli, runCliAsync } from '../helpers/isolated-cli.js';

describe('pdd goods draft fixture E2E', () => {
  it('supports list and get with --all-accounts and strips raw media URLs', () => {
    const accounts = createAccounts(['shop-a', 'shop-b']);
    const fixtures = createDraftFixtures();
    const listAll = runCli(['--all-accounts', 'goods', 'draft', 'list'], { accounts, fixtures });
    assert.equal(listAll.status, 0, listAll.stderr);
    assert.equal(listAll.envelope.data.summary.succeeded, 2);
    assert.equal(JSON.stringify(listAll.envelope).includes('pddpic.com'), false);

    const getOne = runCli(['goods', 'draft', 'get', '--goods-id', '5001'], { fixtures });
    assert.equal(getOne.status, 0, getOne.stderr);
    assert.equal(getOne.envelope.command, 'goods.draft.get');
    assert.equal(getOne.envelope.data.goods_commit_id, '7001');
    assert.equal(getOne.envelope.data.decoration_floor_count, 1);
    assert.equal(getOne.envelope.data.skus[0].group_price_yuan, 44.4);
    assert.equal(getOne.envelope.data.skus[0].single_price_yuan, 48.8);
    assert.equal(JSON.stringify(getOne.envelope).includes('pddpic.com'), false);

    const getAll = runCli(['--all-accounts', 'goods', 'draft', 'get', '--goods-id', '5001'], { accounts, fixtures });
    assert.equal(getAll.status, 0, getAll.stderr);
    assert.equal(getAll.envelope.data.summary.succeeded, 2);
  });

  it('rejects --all-accounts on draft write commands and validates required flags before browser startup', () => {
    const accounts = createAccounts(['shop-a', 'shop-b']);
    const fixtures = createDraftFixtures();
    for (const args of [
      ['--all-accounts', 'goods', 'draft', 'submit', '--goods-id', '5001'],
      ['--all-accounts', 'goods', 'draft', 'delete', '--goods-id', '5001'],
      ['--all-accounts', 'goods', 'draft', 'update', '--goods-id', '5001', '--title', '短标题'],
      ['goods', 'draft', 'update', '--goods-id', '5001'],
      ['goods', 'draft', 'get', '--goods-id', 'abc'],
      ['goods', 'draft', 'delete', '--goods-id', '5001', '--commit-id', '0'],
    ]) {
      const result = runCli(args, { accounts, fixtures });
      assert.equal(result.status, 2, `${args.join(' ')} -> ${result.stdout}`);
      assert.equal(result.envelope.error.code, 'E_USAGE');
    }
  });

  it('supports dry-run and --confirm on submit and delete, plus pre-flight title block', () => {
    const fixtures = createDraftFixtures();
    const drySubmit = runCli(['goods', 'draft', 'submit', '--goods-id', '5001'], { fixtures });
    assert.equal(drySubmit.status, 0, drySubmit.stderr);
    assert.equal(drySubmit.envelope.data.dry_run, true);

    const realSubmit = runCli(['goods', 'draft', 'submit', '--goods-id', '5001', '--confirm'], { fixtures });
    assert.equal(realSubmit.status, 0, realSubmit.stderr);
    assert.equal(realSubmit.envelope.data.dry_run, false);
    assert.equal(realSubmit.envelope.data.result.success, true);

    const baseDetail = fixtures['endpoints/goods.publish.commit_detail.json'];
    const overlong = runCli(['goods', 'draft', 'submit', '--goods-id', '5001'], {
      fixtures: createDraftFixtures({
        'endpoints/goods.publish.commit_detail.json': {
          ...baseDetail,
          result: {
            ...baseDetail.result,
            goods_name: '【1963人收藏】女童睡衣套装2026新款保暖法兰绒休闲空调服家居服儿童珊瑚绒两件',
          },
        },
      }),
    });
    assert.equal(overlong.status, 6);
    assert.equal(overlong.envelope.error.code, 'E_BUSINESS');
    assert.equal(overlong.envelope.error.detail.issue, 'title_too_long');
    assert.equal(overlong.envelope.meta.xhr_count, 2);

    const realDelete = runCli(['goods', 'draft', 'delete', '--goods-id', '5001', '--commit-id', '7001', '--confirm'], { fixtures });
    assert.equal(realDelete.status, 0, realDelete.stderr);
    assert.equal(realDelete.envelope.data.dry_run, false);
    assert.equal(realDelete.envelope.data.result.commit_deleted, 1);
  });

  it.concurrent.each([
    ['saved', 0, 5], ['rejected', 6, 3], ['lost detail', 6, 5], ['lost spec', 6, 5],
  ])('executes draft update --confirm with independent readbacks: %s', async (scenario, status, count) => {
    const fixtures = createSevenSpecDraftFixtures();
    const after = createSevenSpecDraftFixtures();
    const detail = 'endpoints/goods.publish.commit_detail.json';
    const template = 'endpoints/goods.publish.template.json';
    after[detail].result.goods_name = '更新标题';
    if (scenario === 'lost detail') after[detail].result.galleries.pop();
    if (scenario === 'lost spec') after[template].result.spec_module.properties[1].goods_properties.pop();
    for (const key of [detail, template]) fixtures[key] = { __sequence: [fixtures[key], after[key]] };
    if (scenario === 'rejected') {
      fixtures['endpoints/goods.publish.edit_draft.json'] = { success: false, error_code: 600123 };
    }
    const result = await runCliAsync(['goods', 'draft', 'update', '--goods-id', '5001', '--commit-id', '7001',
      '--title', '更新标题', '--confirm'], { fixtures });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.envelope.meta.xhr_count, count);
    assert.ok(!result.stdout.includes('pddpic'));
    if (!status) {
      assert.equal(result.envelope.data.dry_run, false);
      assert.equal(result.envelope.data.result.verified, true);
      assert.equal(result.envelope.data.result.sku_count, 6);
    } else {
      assert.equal(result.envelope.error.code, 'E_BUSINESS');
      if (scenario === 'rejected') assert.equal(result.envelope.error.detail.errorCode, 600123);
      else assert.deepEqual(result.envelope.error.detail.issues,
        [scenario === 'lost detail' ? 'detail_gallery_dropped' : 'spec_properties_dropped']);
    }
  });

  it.concurrent.each([[[], 3], [['--commit-id', '7001'], 2]])('counts submit rejected with 100143, flags %j', async (args, count) => {
    const fixtures = createDraftFixtures({
      'endpoints/goods.publish.submit.json': { success: false, errorCode: 100143 },
    });
    const result = await runCliAsync(['goods', 'draft', 'submit', '--goods-id', '5001', ...args, '--confirm'], { fixtures });
    assert.equal(result.status, 6);
    assert.equal(result.envelope.error.detail.errorCode, 100143);
    assert.equal(result.envelope.meta.xhr_count, count);
  });

  it('runs draft update dry-run with > MAX_SAFE_INTEGER string commit ID and rejects overlong --title', () => {
    const fixtures = createDraftFixtures();
    fixtures['endpoints/goods.publish.commit_detail.json'].result.id = '1042058493807123456';
    const dryUpdate = runCli(
      ['goods', 'draft', 'update', '--goods-id', '5001', '--commit-id', '1042058493807123456', '--title', '新款儿童家居服'],
      { fixtures },
    );
    assert.equal(dryUpdate.status, 0, dryUpdate.stderr);
    assert.equal(dryUpdate.envelope.data.dry_run, true);
    assert.equal(dryUpdate.envelope.data.goods_commit_id, '1042058493807123456');

    const tooLong = runCli(
      ['goods', 'draft', 'update', '--goods-id', '5001', '--title', '【1963人收藏】女童睡衣套装2026新款保暖法兰绒休闲空调服家居服儿童珊瑚绒两件'],
      { fixtures },
    );
    assert.equal(tooLong.status, 6);
    assert.equal(tooLong.envelope.error.code, 'E_BUSINESS');
    assert.equal(tooLong.envelope.error.detail.issue, 'title_too_long');
  });
});
