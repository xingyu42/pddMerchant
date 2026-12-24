import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'vitest';
import { GOODS_UPDATE_HANDLERS } from '../../src/commands/goods/update/handlers.js';
import { run as updateBatch } from '../../src/commands/goods/update/batch.js';

const {
  status: updateStatus,
  price: updatePrice,
  stock: updateStock,
  title: updateTitle,
} = GOODS_UPDATE_HANDLERS;
import { saveAuthStateSnapshot } from '../../src/adapter/auth-state.js';
import { insertAccount } from '../../src/infra/account-store.js';
import { PddCliError } from '../../src/infra/errors.js';
import { composeCommandRuntime } from '../../src/runtime/command-runtime.js';
import { invokeJsonCommand, makeMemoryStreams } from '../helpers/common.js';
import { runtimeConfig } from '../helpers/isolated-cli.js';
import {
  createInMemoryAuthPort,
  createInMemoryBrowserRuntime,
  createInMemoryMallPort,
} from '../helpers/in-memory-ports.js';
import { createMemoryEndpointTransport } from '../helpers/test-ctx.js';

let transport;
beforeEach(() => {
  const account = insertAccount({ identity: '900001', displayName: 'Synthetic Shop' }, { setDefault: true });
  saveAuthStateSnapshot({ cookies: [{ name: 'PASS_ID', value: 'synthetic' }], origins: [] }, account.id);
  transport = createMemoryEndpointTransport(async () => ({ success: true, success_goods_num: 1, fail_goods_num: 0 }));
});

async function createRuntime(streams) {
  return composeCommandRuntime({
    mode: 'live',
    runtimeConfigPolicy: 'maintenance',
    env: {},
    streams,
    overrides: {
      browser: createInMemoryBrowserRuntime(),
      mall: createInMemoryMallPort({ currentMall: { id: '900001', name: 'Synthetic Shop' } }),
      auth: createInMemoryAuthPort({ merchantIdentity: { mallId: '900001', displayName: 'Synthetic Shop' } }),
      endpointTransport: transport,
      runtimeConfig,
    },
  });
}

const invoke = (run, opts) => invokeJsonCommand(run, opts, {
  createRuntime,
  defaultOpts: { timeoutMs: 2000 },
  assertEnvelope: true,
});

const PRICE_AUDIT_HINT = '提交已受理，价格变更可能需要平台审核后生效；审核期间同一商品暂不能重复改价';

const singleWrites = [
  { field: 'status', echoField: 'status', run: updateStatus, opts: { status: 'offline' }, value: '下架',
    payload: { goods_id: 101, status: 'offline' }, invalid: { status: 'unknown' },
    dryHeadline: '预演：商品 101 将下架，未提交', doneHeadlines: ['已提交：商品 101 下架'] },
  { field: 'price', echoField: 'price_yuan', run: updatePrice,
    opts: { priceYuan: '29.9', singlePriceYuan: '39.9', skuId: '10001' }, value: 29.9,
    extraEcho: { price_yuan: 29.9, single_price_yuan: 39.9 },
    payload: { goods_id: 101, sku_info_list: [{ sku_id: '10001', price: 3990, multi_price: 2990 }] },
    invalid: { priceYuan: '0' },
    dryHeadline: '预演：商品 101（SKU 10001） 价格将改为拼单 29.90 元 / 单买 39.90 元，未提交',
    doneHeadlines: ['已提交：商品 101（SKU 10001） 价格改为拼单 29.90 元 / 单买 39.90 元', PRICE_AUDIT_HINT] },
  { field: 'stock', echoField: 'stock', run: updateStock, opts: { quantity: '0', skuId: 'sku-101' }, value: 0,
    payload: { goods_id: 101, quantity: 0, sku_id: 'sku-101' }, invalid: { quantity: -1 },
    dryHeadline: '预演：商品 101（SKU sku-101） 库存将改为 0，未提交',
    doneHeadlines: ['已提交：商品 101（SKU sku-101） 库存改为 0'] },
  { field: 'title', echoField: 'title', run: updateTitle, opts: { title: '  Synthetic Tea  ' }, value: 'Synthetic Tea',
    payload: { goods_id: 101, title: 'Synthetic Tea' }, invalid: { title: '   ' },
    dryHeadline: '预演：商品 101 标题将改为「Synthetic Tea」，未提交',
    doneHeadlines: ['已提交：商品 101 标题改为「Synthetic Tea」'] },
];

describe('single goods write commands', () => {
  it.each(singleWrites)('$field plans a normalized change without dispatch when unconfirmed', async ({ field, echoField, run, opts, value, extraEcho, dryHeadline }) => {
    const envelope = await invoke(run, { goodsId: '101', ...opts });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.command, `goods.update.${field}`);
    assert.deepEqual(envelope.data, {
      headline: [dryHeadline], goods_id: '101', field: echoField, value,
      ...(extraEcho ?? {}),
      ...('skuId' in opts ? { sku_id: opts.skuId } : {}),
      dry_run: true, mall_id: '900001',
    });
    assert.equal(envelope.meta.xhr_count, 0);
    assert.equal(envelope.meta.exit_code, 0);
    assert.equal(transport.calls.length, 0);
  });

  it.each(singleWrites)('$field dispatches once only after confirmation', async ({ field, run, opts, value, extraEcho, payload, doneHeadlines }) => {
    const envelope = await invoke(run, { goodsId: '101', ...opts, confirm: true });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.data.value, value);
    if (extraEcho) {
      assert.equal(envelope.data.price_yuan, extraEcho.price_yuan);
      assert.equal(envelope.data.single_price_yuan, extraEcho.single_price_yuan);
      assert.equal('market_price_yuan' in envelope.data, false);
    }
    assert.equal(envelope.data.dry_run, false);
    assert.deepEqual(envelope.data.headline, doneHeadlines);
    assert.deepEqual(envelope.data.result, { success: true, failed_count: ['price', 'stock'].includes(field) ? 0 : null });
    if ('skuId' in opts) assert.equal(envelope.data.sku_id, opts.skuId);
    assert.equal(envelope.meta.xhr_count, 1);
    assert.equal(envelope.meta.exit_code, 0);
    assert.equal(transport.calls.length, 1);
    assert.equal(transport.calls[0].name, `goods.update.${field}`);
    assert.deepEqual(transport.calls[0].params, payload);
  });

  it('echoes and submits optional market_price_yuan when strictly above single_price_yuan', async () => {
    const dry = await invoke(updatePrice, {
      goodsId: '101', skuId: '90071992547409999', priceYuan: '29.9', singlePriceYuan: '39.9', marketPriceYuan: '49.9',
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.data.market_price_yuan, 49.9);
    assert.equal(dry.data.sku_id, '90071992547409999');
    assert.deepEqual(dry.data.headline, [
      '预演：商品 101（SKU 90071992547409999） 价格将改为拼单 29.90 元 / 单买 39.90 元（参考价 49.90 元），未提交',
    ]);
    assert.equal(dry.meta.xhr_count, 0);

    const live = await invoke(updatePrice, {
      goodsId: '101', skuId: '90071992547409999', priceYuan: '29.9', singlePriceYuan: '39.9', marketPriceYuan: '49.9', confirm: true,
    });
    assert.equal(live.ok, true);
    assert.equal(live.data.market_price_yuan, 49.9);
    assert.equal(live.meta.xhr_count, 1);
    assert.deepEqual(transport.calls[0].payload, {
      goods_list: [{
        goods_id: 101,
        market_price: 4990,
        sku_info_list: [{ sku_id: '90071992547409999', price: 3990, multi_price: 2990 }],
      }],
    });
  });

  it('throws E_BUSINESS (exit 6, ok:false, xhr_count:1) with sanitized message on single price failure', async () => {
    transport.setHandler(async () => ({
      success: true,
      errorCode: 0,
      result: {
        success_goods_num: 0,
        fail_goods_num: 1,
        fail_goods_list: [{
          goods_id: 101,
          fail_comment: '商品正在编辑或正在审核 auth_token=secretVal 13800138000',
          price: 3990,
          multi_price: 2990,
        }],
      },
    }));
    const envelope = await invoke(updatePrice, {
      goodsId: '101', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '39.9', confirm: true,
    });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.data, null);
    assert.equal(envelope.error.code, 'E_BUSINESS');
    assert.equal(envelope.meta.exit_code, 6);
    assert.equal(envelope.meta.xhr_count, 1);
    assert.match(envelope.error.message, /商品正在编辑或正在审核/);
    for (const leaked of ['secretVal', '13800138000', '3990', '2990']) {
      assert.equal(envelope.error.message.includes(leaked), false, `must not leak ${leaked}`);
    }

    transport.setHandler(async () => ({
      success: true,
      result: { success_goods_num: 0, fail_goods_num: 1, fail_goods_list: [] },
    }));
    const fallback = await invoke(updatePrice, {
      goodsId: '101', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '39.9', confirm: true,
    });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.error.code, 'E_BUSINESS');
    assert.equal(fallback.error.message, '平台返回 1 个商品修改失败');
    assert.equal(fallback.meta.exit_code, 6);
    assert.equal(fallback.meta.xhr_count, 1);
  });

  it('reports the platform failure count in the stock receipt and headline', async () => {
    transport.setHandler(async () => ({ success: true, result: { fail_goods_num: 1 } }));
    const envelope = await invoke(updateStock, { goodsId: '101', quantity: 17, confirm: true });
    assert.equal(envelope.data.result.failed_count, 1);
    assert.equal(envelope.data.headline[1], '平台返回 1 个商品修改失败');
  });

  it('sends the requested SKU and positive stock quantity in the final payload', async () => {
    const envelope = await invoke(updateStock, { goodsId: '101', skuId: 'sku-2', quantity: '17', confirm: true });
    assert.equal(envelope.ok, true);
    assert.deepEqual(transport.calls[0].payload, {
      goods_list: [{ goods_id: 101, sku_info_list: [{ sku_id: 'sku-2', quantity: 17 }] }],
    });
  });

  it.each(singleWrites)('$field returns a usage envelope without dispatch for invalid input', async ({ run, opts, invalid }) => {
    const envelope = await invoke(run, { goodsId: '101', ...opts, ...invalid, confirm: true });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.meta.exit_code, 2);
    assert.equal(transport.calls.length, 0);
  });

  it.each([...singleWrites, { field: 'batch', run: updateBatch }])('$field rejects all-account writes before dispatch', async ({ run }) => {
    const { streams, readStdout } = makeMemoryStreams();
    const runtime = await createRuntime(streams);
    try {
      const envelope = await run({ allAccounts: true, confirm: true, json: true }, { runtime });
      assert.equal(envelope.ok, false);
      assert.equal(envelope.error.code, 'E_USAGE');
      assert.equal(envelope.meta.exit_code, 2);
      assert.equal(transport.calls.length, 0);
      assert.equal(runtime.outputSink.hasEmitted(), true);
      assert.deepEqual(JSON.parse(readStdout().trim()), envelope);
    } finally {
      await runtime.closeAll();
    }
  });
});

describe('price input in yuan', () => {
  it.each([
    ['zero', '0'], ['negative', '-1'], ['three decimals', '29.999'], ['non-numeric', 'abc'], ['missing', undefined],
  ])('rejects %s price_yuan before dispatch', async (_label, priceYuan) => {
    const envelope = await invoke(updatePrice, {
      goodsId: '101', skuId: '10001', priceYuan, singlePriceYuan: '40', confirm: true,
    });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.error.hint, '单位为元，例如 29.9');
    assert.equal(envelope.meta.exit_code, 2);
    assert.equal(transport.calls.length, 0);
  });

  it.each([
    ['missing sku_id', { goodsId: '101', priceYuan: '29.9', singlePriceYuan: '39.9' }],
    ['missing single_price_yuan', { goodsId: '101', skuId: '10001', priceYuan: '29.9' }],
    ['single < group + 1.00', { goodsId: '101', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '30.89' }],
    ['market == single', { goodsId: '101', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '39.9', marketPriceYuan: '39.9' }],
    ['market < single', { goodsId: '101', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '39.9', marketPriceYuan: '39.89' }],
    ['unsafe goods_id', { goodsId: '9007199254740992', skuId: '10001', priceYuan: '29.9', singlePriceYuan: '39.9' }],
  ])('rejects %s before dispatch', async (_label, opts) => {
    const envelope = await invoke(updatePrice, { ...opts, confirm: true });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.meta.exit_code, 2);
    assert.equal(transport.calls.length, 0);
  });

  it('never treats the removed cents option as a price', async () => {
    const envelope = await invoke(updatePrice, {
      goodsId: '101', skuId: '10001', price: '2999', singlePriceYuan: '39.9', confirm: true,
    });
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(transport.calls.length, 0);
  });

  it.each([
    ['0.01', '1.01', 1, 101, 0.01, 1.01],
    ['19.99', '29.99', 1999, 2999, 19.99, 29.99],
    ['100', '101', 10000, 10100, 100, 101],
  ])('submits %s / %s yuan as %i / %i fen', async (priceYuan, singlePriceYuan, groupFen, singleFen, groupEcho, singleEcho) => {
    const envelope = await invoke(updatePrice, {
      goodsId: '101', skuId: '10001', priceYuan, singlePriceYuan, confirm: true,
    });
    assert.equal(envelope.data.value, groupEcho);
    assert.equal(envelope.data.price_yuan, groupEcho);
    assert.equal(envelope.data.single_price_yuan, singleEcho);
    assert.deepEqual(transport.calls[0].params.sku_info_list, [
      { sku_id: '10001', price: singleFen, multi_price: groupFen },
    ]);
  });
});

describe('batch goods write command', () => {
  const changes = [
    { goods_id: '101', field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
    { goods_id: 102, field: 'stock', value: 0 },
    { goods_id: 103, field: 'title', value: 'Synthetic Cup' },
  ];

  it('returns the whole plan without dispatch when confirmation is absent', async () => {
    const envelope = await invoke(updateBatch, { changes: JSON.stringify(changes) });
    assert.equal(envelope.ok, true);
    assert.deepEqual(envelope.data, {
      headline: ['预演：共 3 项商品修改，未提交'],
      planned: [
        { goods_id: '101', field: 'price_yuan', value: 19.99, price_yuan: 19.99, single_price_yuan: 29.99, sku_id: '10001' },
        { goods_id: '102', field: 'stock', value: 0, sku_id: null },
        { goods_id: '103', field: 'title', value: 'Synthetic Cup' },
      ],
      count: 3, dry_run: true, mall_id: '900001',
    });
    assert.equal(envelope.meta.xhr_count, 0);
    assert.equal(transport.calls.length, 0);
  });

  it('submits batch price_yuan as fen', async () => {
    const envelope = await invoke(updateBatch, {
      changes: JSON.stringify([
        { goods_id: 101, field: 'price_yuan', value: 29.9, sku_id: 10001, single_price_yuan: 39.9 },
        { goods_id: 102, field: 'price_yuan', value: '0.01', sku_id: '90071992547409999', single_price_yuan: '1.01' },
      ]),
      confirm: true,
    });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.meta.xhr_count, 2);
    assert.deepEqual(transport.calls.map(({ params }) => params.sku_info_list), [
      [{ sku_id: '10001', price: 3990, multi_price: 2990 }],
      [{ sku_id: '90071992547409999', price: 101, multi_price: 1 }],
    ]);
    assert.equal(envelope.data.headline[1], PRICE_AUDIT_HINT);
  });

  it('merges same-goods multi-SKU price_yuan items into one request preserving input-order results and accurate xhr_count', async () => {
    const mergedChanges = [
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99, market_price_yuan: 49.99 },
      { goods_id: 102, field: 'stock', value: 5 },
      { goods_id: '101', field: 'price_yuan', value: 21.99, sku_id: 10002, single_price_yuan: 35.99, market_price_yuan: '49.99' },
    ];
    const dry = await invoke(updateBatch, { changes: JSON.stringify(mergedChanges) });
    assert.equal(dry.ok, true);
    assert.equal(dry.meta.xhr_count, 0);
    assert.deepEqual(dry.data.headline, ['预演：共 3 项商品修改（将合并为 2 次请求），未提交']);
    assert.equal(dry.data.planned.length, 3);
    assert.equal(dry.data.planned[0].sku_id, '10001');
    assert.equal(dry.data.planned[2].sku_id, '10002');

    const live = await invoke(updateBatch, { changes: JSON.stringify(mergedChanges), confirm: true });
    assert.equal(live.ok, true);
    assert.equal(live.meta.exit_code, 0);
    assert.equal(live.meta.xhr_count, 2);
    assert.equal(transport.calls.length, 2);
    assert.deepEqual(transport.calls[0].params, {
      goods_id: 101,
      market_price: 4999,
      sku_info_list: [
        { sku_id: '10001', price: 2999, multi_price: 1999 },
        { sku_id: '10002', price: 3599, multi_price: 2199 },
      ],
    });
    assert.equal(transport.calls[1].name, 'goods.update.stock');
    assert.deepEqual(live.data.results, [
      { goods_id: '101', field: 'price_yuan', ok: true },
      { goods_id: '102', field: 'stock', ok: true },
      { goods_id: '101', field: 'price_yuan', ok: true },
    ]);
  });

  it('fans out sanitized goods-level failure message across merged price_yuan items without interrupting others', async () => {
    const mergedChanges = [
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
      { goods_id: 102, field: 'stock', value: 5 },
      { goods_id: 101, field: 'price_yuan', value: 21.99, sku_id: '10002', single_price_yuan: 31.99 },
    ];
    transport.setHandler(async (spec) => {
      if (spec.name === 'goods.update.price') {
        return {
          success: true,
          result: {
            success_goods_num: 0,
            fail_goods_num: 1,
            fail_goods_list: [{ goods_id: 101, fail_comment: '审核中 13800138000', price: 3199 }],
          },
        };
      }
      return { success: true, fail_goods_num: 0 };
    });
    const envelope = await invoke(updateBatch, { changes: JSON.stringify(mergedChanges), confirm: true });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.meta.exit_code, 7);
    assert.equal(envelope.meta.xhr_count, 2);
    assert.equal(envelope.data.succeeded, 1);
    assert.equal(envelope.data.failed, 2);
    assert.equal(envelope.data.results[0].ok, false);
    assert.equal(envelope.data.results[2].ok, false);
    assert.equal(envelope.data.results[0].message, envelope.data.results[2].message);
    assert.match(envelope.data.results[0].message, /审核中/);
    assert.equal(envelope.data.results[0].message.includes('13800138000'), false);
    assert.equal(envelope.data.results[0].message.includes('3199'), false);
    assert.equal(envelope.data.results[1].ok, true);
  });

  it.each([
    { label: 'malformed JSON', value: '[' },
    { label: 'non-array', value: '{}' },
    { label: 'empty array', value: '[]' },
    { label: 'non-object item', value: JSON.stringify([changes[0], null]) },
    { label: 'array item', value: JSON.stringify([[]]) },
    { label: 'unsupported field', value: JSON.stringify([changes[0], { goods_id: 102, field: 'unknown', value: 1 }]) },
    { label: 'late invalid ID', value: JSON.stringify([changes[0], { goods_id: 0, field: 'stock', value: 1 }]) },
    { label: 'late invalid value', value: JSON.stringify([changes[0], { goods_id: 102, field: 'price_yuan', value: 0, sku_id: '10001', single_price_yuan: 10 }]) },
    { label: 'removed cents field', value: JSON.stringify([{ goods_id: 101, field: 'price', value: 2999 }]) },
    { label: 'price with three decimals', value: JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.999, sku_id: '10001', single_price_yuan: 39.99 }]) },
    { label: 'missing sku_id', value: JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.9, single_price_yuan: 39.9 }]) },
    { label: 'missing single_price_yuan', value: JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.9, sku_id: '10001' }]) },
    { label: 'single < group + 1.00', value: JSON.stringify([{ goods_id: 101, field: 'price_yuan', value: 29.9, sku_id: '10001', single_price_yuan: 30.89 }]) },
    { label: 'duplicate (goods_id, sku_id)', value: JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: 10001, single_price_yuan: 29.99 },
      { goods_id: '101', field: 'price_yuan', value: 20.99, sku_id: '10001', single_price_yuan: 30.99 },
    ]) },
    { label: 'conflicting market_price_yuan values', value: JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99, market_price_yuan: 49.99 },
      { goods_id: 101, field: 'price_yuan', value: 20.99, sku_id: '10002', single_price_yuan: 30.99, market_price_yuan: 59.99 },
    ]) },
    { label: 'conflicting market_price_yuan present vs omitted', value: JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99, market_price_yuan: 49.99 },
      { goods_id: 101, field: 'price_yuan', value: 20.99, sku_id: '10002', single_price_yuan: 30.99 },
    ]) },
    { label: 'market_price_yuan <= max single across merged group', value: JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99, market_price_yuan: 40 },
      { goods_id: 101, field: 'price_yuan', value: 20.99, sku_id: '10002', single_price_yuan: 45, market_price_yuan: 40 },
    ]) },
    { label: 'interleaved same-goods write field', value: JSON.stringify([
      { goods_id: 101, field: 'price_yuan', value: 19.99, sku_id: '10001', single_price_yuan: 29.99 },
      { goods_id: 101, field: 'stock', value: 10 },
      { goods_id: 101, field: 'price_yuan', value: 20.99, sku_id: '10002', single_price_yuan: 30.99 },
    ]) },
    { label: 'unsafe bare integer goods_id', value: '[{"goods_id":9007199254740992,"field":"stock","value":1}]' },
    { label: 'unsafe bare integer sku_id', value: '[{"goods_id":101,"field":"price_yuan","value":19.99,"sku_id":90071992547409999,"single_price_yuan":29.99}]' },
  ])('rejects $label before making even the first write', async ({ value }) => {
    const envelope = await invoke(updateBatch, { changes: value, confirm: true });
    assert.equal(envelope.ok, false);
    assert.equal(envelope.error.code, 'E_USAGE');
    assert.equal(envelope.meta.exit_code, 2);
    assert.equal(transport.calls.length, 0);
  });

  it.each([
    { label: 'all success', failures: [], exit: 0 },
    { label: 'failure then continuation', failures: [102], exit: 7 },
    { label: 'all failure', failures: [101, 102, 103], exit: 6 },
  ])('preserves ordered results for $label', async ({ failures, exit }) => {
    let inFlight = 0;
    let peakInFlight = 0;
    transport.setHandler(async (_spec, params) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await Promise.resolve();
        if (failures.includes(params.goods_id)) {
          throw new PddCliError({ code: 'E_BUSINESS', message: 'Synthetic rejection', exitCode: 6 });
        }
        return { success: true, success_goods_num: 1, fail_goods_num: 0 };
      } finally {
        inFlight -= 1;
      }
    });
    const envelope = await invoke(updateBatch, { changes: JSON.stringify(changes), confirm: true });
    assert.equal(envelope.ok, true);
    assert.equal(envelope.error, null);
    assert.deepEqual(envelope.data, {
      headline: [
        `已提交 3 项商品修改：成功 ${3 - failures.length} 项，失败 ${failures.length} 项`,
        ...(failures.includes(101) ? [] : [PRICE_AUDIT_HINT]),
      ],
      succeeded: 3 - failures.length, failed: failures.length,
      results: changes.map((item) => ({
        goods_id: String(item.goods_id), field: item.field,
        ...(failures.includes(Number(item.goods_id))
          ? { ok: false, error_code: 'E_BUSINESS', message: 'Synthetic rejection' }
          : { ok: true }),
      })),
      dry_run: false, mall_id: '900001',
    });
    assert.equal(envelope.meta.exit_code, exit);
    assert.equal(envelope.meta.xhr_count, 3);
    assert.equal(peakInFlight, 1, 'Batch writes must complete one at a time');
    assert.deepEqual(transport.calls.map(({ name, params }) => [name, params.goods_id]), [
      ['goods.update.price', 101], ['goods.update.stock', 102], ['goods.update.title', 103],
    ]);
  });
});
