import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { runCli, runCliAsync } from '../helpers/isolated-cli.js';
import { assertRedacted } from '../helpers/envelope-assertions.js';
import { RUN_RESULT_ITEM_FIELDS, RUN_SUMMARY_FIELDS, RUN_VIEW_FIELDS } from '../../src/services/views/run.js';
import {
  createAccounts,
  createFactFixtures,
  createUpstreamGoods,
  createUpstreamOrder,
  createUpstreamOrderDetail,
  SYNTHETIC_PII_VALUES,
} from '../fixtures/test-data.js';

const tempDirs = [];

function writePlanFile(payload, filename = 'plan.json') {
  const dir = mkdtempSync(join(tmpdir(), 'pdd-e2e-run-'));
  tempDirs.push(dir);
  const path = join(dir, filename);
  writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
  return { dir, path };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('pdd run subprocess Fixture E2E', () => {
  it('executes shorthand dotted commands and aggregates v2 results and xhr_count on one JSON line', () => {
    const { status, envelope } = runCli(['run', 'orders.list', 'goods.list', '--concurrency', '2'], {
      fixtures: createFactFixtures(),
    });
    assert.equal(status, 0);
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, 'run');
    assert.equal(envelope.error, null);
    assert.equal(envelope.meta.v, 2);
    assert.equal(envelope.meta.xhr_count, 2);
    assert.deepEqual(Object.keys(envelope.data).sort(), [...RUN_VIEW_FIELDS].sort());
    assert.deepEqual(Object.keys(envelope.data.summary).sort(), [...RUN_SUMMARY_FIELDS].sort());
    assert.deepEqual(envelope.data.summary, { total: 2, attempted: 2, succeeded: 2, failed: 0 });
    assert.equal(envelope.data.mall_id, '900001');
    assert.deepEqual(envelope.data.results.map((item) => item.id), ['orders.list', 'goods.list']);
    for (const item of envelope.data.results) {
      assert.deepEqual(Object.keys(item).sort(), [...RUN_RESULT_ITEM_FIELDS].sort());
      assert.equal(item.ok, true);
      assert.equal(item.exit_code, 0);
      assert.equal(item.error, null);
      assert.equal(item.xhr_count, 1);
    }
  });

  it('executes structured --plan <file> and --plan - (stdin) with custom ids, duplicate commands, and args', () => {
    const { dir, path } = writePlanFile({
      concurrency: 3,
      queries: [
        { id: 'pending', command: 'orders.list', args: ['--status', 'pending_ship', '--size', '10'] },
        { id: 'all_orders', command: 'orders.list', args: ['--size', '5'] },
        { argv: ['orders', 'detail', '--sn', 'SYN-DETAIL'] },
      ],
    });
    const fileRes = runCli(['run', '--plan', path], { cwd: dir, fixtures: createFactFixtures() });
    assert.equal(fileRes.status, 0);
    assert.deepEqual(fileRes.envelope.data.results.map((item) => item.id), ['pending', 'all_orders', 'orders.detail']);
    assert.equal(fileRes.envelope.data.results[2].data.order.order_sn, 'SYN-DETAIL');
    assert.equal(fileRes.envelope.meta.xhr_count, 3);

    const stdinPlan = JSON.stringify([
      { command: 'orders.list' },
      { command: 'orders.list', args: ['--status', 'shipped'] },
      { command: 'goods.list', args: ['--size', '5'] },
    ]);
    const stdinRes = runCli(['run', '--plan', '-'], {
      fixtures: createFactFixtures(),
      input: stdinPlan,
    });
    assert.equal(stdinRes.status, 0);
    assert.deepEqual(stdinRes.envelope.data.results.map((item) => item.id), [
      'orders.list#1', 'orders.list#2', 'goods.list',
    ]);
    assert.equal(stdinRes.envelope.data.summary.succeeded, 3);
  });

  it('rejects invalid plans, bad subcommand args, excluded commands, --headed, and write plans with --all-accounts before auth (exit 2, xhr_count 0)', () => {
    const cases = [
      { label: 'empty args', args: ['run'] },
      { label: 'headed flag', args: ['--headed', 'run', 'orders.list'] },
      { label: 'concurrency out of range', args: ['run', 'orders.list', '--concurrency', '9'] },
      { label: 'nested run', args: ['run', 'run'] },
      { label: 'goods.publish', args: ['run', 'goods.publish'] },
      { label: 'doctor', args: ['run', 'doctor'] },
      { label: 'config.show', args: ['run', 'config.show'] },
      { label: 'goods.cost.list', args: ['run', 'goods.cost.list'] },
      { label: 'account.list', args: ['run', 'account.list'] },
      { label: 'daemon.status', args: ['run', 'daemon.status'] },
      { label: 'missing required --sn', args: ['run', '--plan', '-'], input: JSON.stringify([{ command: 'orders.detail' }]) },
      { label: 'malformed json', args: ['run', '--plan', '-'], input: '{broken' },
      {
        label: '--all-accounts with write plan',
        args: ['run', '--all-accounts', '--plan', '-'],
        input: JSON.stringify([
          { command: 'orders.list' },
          { command: 'goods.update.price', args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '19.9', '--single-price-yuan', '29.9'] },
        ]),
      },
    ];

    for (const entry of cases) {
      const { status, envelope } = runCli(entry.args, {
        authInvalid: true,
        input: entry.input,
      });
      assert.equal(status, 2, `${entry.label}: expected exit 2, got ${status} (${JSON.stringify(envelope)})`);
      assert.equal(envelope.ok, false, entry.label);
      assert.equal(envelope.command, 'run', entry.label);
      assert.equal(envelope.error.code, 'E_USAGE', entry.label);
      assert.equal(envelope.data, null, entry.label);
      assert.equal(envelope.meta.xhr_count, 0, entry.label);
    }
  });

  it('returns exit 7 (E_PARTIAL) preserving succeeded data on mixed failure and handles non-throwing goods.update.batch exit 7/6', () => {
    const partialMixed = runCli(['run', 'orders.list', 'goods.list'], {
      fixtures: {
        ...createFactFixtures(),
        'endpoints/goods.list.json': {
          __throws: true,
          __error: { code: 'E_NETWORK', exitCode: 5, message: 'Synthetic goods timeout' },
        },
      },
    });
    assert.equal(partialMixed.status, 7);
    assert.equal(partialMixed.envelope.ok, false);
    assert.equal(partialMixed.envelope.error.code, 'E_PARTIAL');
    assert.deepEqual(partialMixed.envelope.data.summary, { total: 2, attempted: 2, succeeded: 1, failed: 1 });
    assert.equal(partialMixed.envelope.data.results[0].ok, true);
    assert.equal(partialMixed.envelope.data.results[0].data.total, 1);
    assert.equal(partialMixed.envelope.data.results[1].ok, false);
    assert.equal(partialMixed.envelope.data.results[1].exit_code, 5);
    assert.equal(partialMixed.envelope.data.results[1].error.code, 'E_NETWORK');

    const batchChanges = JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
      { goods_id: 102, field: 'stock', value: 0 },
    ]);
    const batchPartial = runCli(['run', '--plan', '-'], {
      input: JSON.stringify([
        { command: 'goods.update.batch', args: ['--changes', batchChanges, '--confirm'] },
      ]),
      fixtures: {
        'endpoints/goods.update.price.json': { success: true, success_goods_num: 1, fail_goods_num: 0 },
        'endpoints/goods.update.stock.json': {
          __throws: true,
          __error: { code: 'E_BUSINESS', exitCode: 6, message: 'Stock rejected' },
        },
      },
    });
    assert.equal(batchPartial.status, 7);
    assert.equal(batchPartial.envelope.ok, false);
    assert.equal(batchPartial.envelope.error.code, 'E_PARTIAL');
    assert.equal(batchPartial.envelope.data.results[0].ok, false);
    assert.equal(batchPartial.envelope.data.results[0].exit_code, 7);
    assert.equal(batchPartial.envelope.data.results[0].error.code, 'E_PARTIAL');
    assert.equal(batchPartial.envelope.data.results[0].data.succeeded, 1);
    assert.equal(batchPartial.envelope.data.results[0].data.failed, 1);
    assert.equal(batchPartial.envelope.meta.xhr_count, 2);

    const batchAllFail = runCli(['run', '--plan', '-'], {
      input: JSON.stringify([
        { command: 'goods.update.batch', args: ['--changes', JSON.stringify([{ goods_id: 102, field: 'stock', value: 0 }]), '--confirm'] },
      ]),
      fixtures: {
        'endpoints/goods.update.stock.json': {
          __throws: true,
          __error: { code: 'E_BUSINESS', exitCode: 6, message: 'Stock rejected' },
        },
      },
    });
    assert.equal(batchAllFail.status, 6);
    assert.equal(batchAllFail.envelope.ok, false);
    assert.equal(batchAllFail.envelope.error.code, 'E_RUN_ALL_FAILED');
    assert.equal(batchAllFail.envelope.data.results[0].exit_code, 6);
    assert.equal(batchAllFail.envelope.data.results[0].data.failed, 1);
  });

  it.each([
    { includeSuccess: true, exit: 7, code: 'E_PARTIAL' },
    { includeSuccess: false, exit: 6, code: 'E_RUN_ALL_FAILED' },
  ])('propagates a nonzero price failure receipt through run with exit $exit', ({ includeSuccess, exit, code }) => {
    const changes = [
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
      { goods_id: 101, field: 'price_yuan', value: 21.99, sku_id: '10002', single_price_yuan: 31.99 },
    ];
    if (includeSuccess) changes.push({ goods_id: 102, field: 'stock', value: 17 });
    const { status, envelope } = runCli(['run', '--plan', '-'], {
      input: JSON.stringify([
        { command: 'goods.update.batch', args: ['--changes', JSON.stringify(changes), '--confirm'] },
      ]),
      fixtures: {
        'endpoints/goods.update.price.json': {
          success: true,
          errorCode: 0,
          result: {
            success_goods_num: 0,
            fail_goods_num: 1,
            fail_goods_list: [{ goods_id: 101, fail_comment: '审核中' }],
          },
        },
        'endpoints/goods.update.stock.json': { success: true, fail_goods_num: 0 },
      },
    });
    assert.equal(status, exit);
    assert.equal(envelope.error.code, code);
    const [batch] = envelope.data.results;
    assert.equal(batch.ok, false);
    assert.equal(batch.exit_code, exit);
    assert.equal(batch.xhr_count, includeSuccess ? 2 : 1);
    assert.equal(envelope.meta.xhr_count, includeSuccess ? 2 : 1);
    assert.equal(batch.data.failed, 2);
    assert.equal(batch.data.succeeded, includeSuccess ? 1 : 0);
    assert.equal(batch.data.results[0].error_code, 'E_BUSINESS');
    assert.equal(batch.data.results[1].error_code, 'E_BUSINESS');
    assert.equal(batch.data.results[0].message, '审核中');
  });

  it('propagates a single goods.update.price business failure through run with exit 6 and xhr_count 1', () => {
    const { status, envelope } = runCli(['run', '--plan', '-'], {
      input: JSON.stringify([
        {
          command: 'goods.update.price',
          args: ['--goods-id', '101', '--sku-id', '10001', '--price-yuan', '19.99', '--single-price-yuan', '29.99', '--confirm'],
        },
      ]),
      fixtures: {
        'endpoints/goods.update.price.json': {
          success: true,
          result: {
            success_goods_num: 0,
            fail_goods_num: 1,
            fail_goods_list: [{ goods_id: 101, fail_comment: '审核中', price: 2999 }],
          },
        },
      },
    });
    assert.equal(status, 6);
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_RUN_ALL_FAILED');
    assert.equal(envelope.meta.xhr_count, 1);
    const [child] = envelope.data.results;
    assert.equal(child.ok, false);
    assert.equal(child.exit_code, 6);
    assert.equal(child.error.code, 'E_BUSINESS');
    assert.equal(child.error.message, '审核中');
    assert.equal(child.xhr_count, 1);
  });

  it('returns the highest-severity exit code (E_RUN_ALL_FAILED) when every query in the plan fails', () => {
    const res = runCli(['run', 'orders.list', 'goods.list'], {
      fixtures: {
        'endpoints/orders.list.json': {
          __throws: true,
          __error: { code: 'E_BUSINESS', exitCode: 6, message: 'Biz fail' },
        },
        'endpoints/goods.list.json': {
          __throws: true,
          __error: { code: 'E_RATE_LIMIT', exitCode: 4, message: 'Rate limited' },
        },
      },
    });
    assert.equal(res.status, 4);
    assert.equal(res.envelope.ok, false);
    assert.equal(res.envelope.error.code, 'E_RUN_ALL_FAILED');
    assert.deepEqual(res.envelope.data.summary, { total: 2, attempted: 2, succeeded: 0, failed: 2 });
  });

  it('switches cross-shop --mall inside a plan and restores the default verified mall for subsequent queries', () => {
    const plan = JSON.stringify([
      { id: 'shop_b_orders', command: 'orders.list', mall: '900002' },
      { id: 'shop_a_goods', command: 'goods.list' },
    ]);
    const res = runCli(['run', '--plan', '-'], {
      input: plan,
      fixtures: {
        ...createFactFixtures(),
        'shops.current.json': { id: '900001', name: 'Shop A' },
        'shops.list.json': [
          { id: '900001', name: 'Shop A' },
          { id: '900002', name: 'Shop B' },
        ],
      },
    });
    assert.equal(res.status, 0);
    assert.equal(res.envelope.data.mall_id, '900001');
    assert.equal(res.envelope.data.results[0].data.mall_id, '900002');
    assert.equal(res.envelope.data.results[1].data.mall_id, '900001');
  });

  it('emits unused_flag_mall warning when top-level --mall is passed to pdd run', () => {
    const res = runCli(['--mall', '900002', 'run', 'orders.list'], {
      fixtures: createFactFixtures(),
    });
    assert.equal(res.status, 0);
    assert.equal(res.envelope.ok, true);
    assert.equal(res.envelope.meta.warnings.includes('unused_flag_mall'), true);
    assert.equal(res.envelope.data.mall_id, '900001');
  });

  it('supports --all-accounts with stdin plan read once and propagates exit 7 preserving partial sub-query data', async () => {
    const plan = JSON.stringify([
      { command: 'orders.list' },
      { command: 'goods.list' },
    ]);
    const partialBatch = await runCliAsync(['run', '--all-accounts', '--plan', '-'], {
      accounts: createAccounts(),
      input: plan,
      fixtures: {
        ...createFactFixtures(),
        'endpoints/goods.list.json': {
          __throws: true,
          __error: { code: 'E_NETWORK', exitCode: 5, message: 'Goods failed' },
        },
      },
    });

    assert.equal(partialBatch.status, 7);
    assert.equal(partialBatch.envelope.ok, false);
    assert.equal(partialBatch.envelope.command, 'run');
    assert.equal(partialBatch.envelope.meta.batch, true);
    assert.equal(partialBatch.envelope.error.code, 'E_PARTIAL');
    for (const slug of ['shop-a', 'shop-b']) {
      const accountEntry = partialBatch.envelope.data.accounts[slug];
      assert.equal(accountEntry.ok, false);
      assert.equal(accountEntry.error.code, 'E_PARTIAL');
      assert.equal(accountEntry.data.results[0].ok, true);
      assert.equal(accountEntry.data.results[0].data.total, 1);
      assert.equal(accountEntry.data.results[1].ok, false);
      assert.equal(accountEntry.data.results[1].error.code, 'E_NETWORK');
    }
  });

  it('redacts PII/secrets, strips raw from stdout, and isolates PDD_DEBUG_RAW=1 output to stderr only', () => {
    const plan = JSON.stringify([
      { command: 'orders.detail', args: ['--sn', 'SYN-DETAIL'] },
      { command: 'goods.list' },
    ]);
    const res = runCli(['run', '--plan', '-'], {
      input: plan,
      env: { PDD_DEBUG_RAW: '1' },
      fixtures: {
        'endpoints/orders.detail.json': {
          success: true,
          result: {
            ...createUpstreamOrderDetail(),
            receiver_phone: 'SYNTHETIC-RUN-PHONE',
            authorization: 'SYNTHETIC-RUN-AUTH',
            raw: { secret: 'SYNTHETIC-RUN-RAW-OK' },
          },
        },
        'endpoints/goods.list.json': {
          __throws: true,
          __error: {
            code: 'E_BUSINESS',
            exitCode: 6,
            message: 'Synthetic rejection',
            detail: {
              authorization: 'SYNTHETIC-ERR-AUTH',
              raw: { hidden: 'SYNTHETIC-RUN-RAW-ERR' },
            },
          },
        },
        'endpoints/orders.list.json': {
          success: true,
          result: { totalItemNum: 1, pageItems: [createUpstreamOrder()] },
        },
        'endpoints/goods.list.backup.json': {
          success: true,
          result: { total: 1, goods_list: [createUpstreamGoods()] },
        },
      },
    });

    assert.equal(res.status, 7);
    assertRedacted(res.stdout, [
      ...SYNTHETIC_PII_VALUES,
      'SYNTHETIC-RUN-PHONE',
      'SYNTHETIC-RUN-AUTH',
      'SYNTHETIC-ERR-AUTH',
      'SYNTHETIC-RUN-RAW-OK',
      'SYNTHETIC-RUN-RAW-ERR',
    ]);
    assert.match(res.envelope.data.results[1].error.detail.authorization, /^fp:[a-f0-9]{8}$/);
    assert.equal(Object.hasOwn(res.envelope.data.results[1].error.detail, 'raw'), false);

    const debugLines = res.stderr
      .trim()
      .split(/\r?\n/)
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.type === 'raw_debug');
    assert.ok(debugLines.length >= 1, `expected raw_debug in stderr, got: ${res.stderr}`);
    const debugPaths = debugLines.flatMap((entry) => entry.raw.map((item) => item.path));
    assert.equal(debugPaths.some((p) => p.includes('results[1].error.detail.raw')), true);
    assertRedacted(res.stderr, ['SYNTHETIC-RUN-AUTH', 'SYNTHETIC-ERR-AUTH']);
  });

  it('deduplicates overlapping readOnly requests across goods.list, goods.segment, and diagnose.shop in one session', () => {
    const plan = JSON.stringify([
      { id: 'g_list', command: 'goods.list', args: ['--size', '50'] },
      { id: 'g_seg', command: 'goods.segment' },
      { id: 'd_shop', command: 'diagnose.shop' },
    ]);
    const res = runCli(['run', '--plan', '-', '--concurrency', '3'], {
      input: plan,
      fixtures: createFactFixtures(),
    });
    assert.equal(res.status, 0);
    assert.equal(res.envelope.ok, true);
    assert.deepEqual(res.envelope.data.summary, { total: 3, attempted: 3, succeeded: 3, failed: 0 });
    assert.equal(res.envelope.meta.xhr_count, 4);
    assert.deepEqual(
      res.envelope.data.results.map((item) => item.id),
      ['g_list', 'g_seg', 'd_shop'],
    );
  });
});
