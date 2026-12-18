import { it } from 'vitest';
import assert from 'node:assert/strict';
import { run as goodsListRun } from '../../src/commands/goods/list.js';
import { runFixtureCommandInProcess } from '../helpers/common.js';
import { runCli } from '../helpers/isolated-cli.js';
import { createUpstreamGoods, createUpstreamSku } from '../fixtures/test-data.js';

function stockFixtures(goodsList) {
  return { 'endpoints/goods.list.json': { success: true, result: { total: goodsList.length, goods_list: goodsList } } };
}

async function runStock(goodsList, threshold) {
  const opts = { page: 1, status: 'onsale', lowStock: threshold === undefined ? true : threshold };
  const result = await runFixtureCommandInProcess(goodsListRun, opts, stockFixtures(goodsList));
  assert.equal(result.status, 0, JSON.stringify(result.envelope.error));
  return result.envelope.data;
}

it('lists every sku of an alerted goods with id, spec, stock, on-sale flag and low-stock flag', async () => {
  const data = await runStock([createUpstreamGoods()]);
  assert.equal(data.items.length, 1);
  assert.equal(data.items[0].out_goods_sn, 'SYN-OUT');
  assert.equal(data.items[0].origin_price_min_yuan, 14.9);
  assert.equal(data.items[0].origin_price_max_yuan, 18.9);
  assert.equal(data.items[0].sold_quantity, 3);
  assert.equal(data.items[0].sold_quantity_30d, 1);
  assert.equal(data.items[0].fav_count, 5);
  assert.equal(data.items[0].cost_template_id, '3001');
  assert.equal(data.items[0].created_at, '2023-11-15 06:13:20');
  assert.equal(data.items[0].updated_at, '2023-11-16 06:13:20');
  assert.equal(data.items[0].low_stock_sku_count, 1);
  assert.deepEqual(data.items[0].skus, [
    { sku_id: '1011', spec: '红色-M', out_sku_sn: 'SYN-SKU-OUT', quantity: 6, on_sale: true, low_stock: true },
    { sku_id: '1012', spec: '蓝色-L', out_sku_sn: 'SYN-SKU-OUT', quantity: 4, on_sale: false, low_stock: false },
  ]);
  assert.deepEqual(data.headline, [
    '本页扫描 1 件商品（在售共 1 件）',
    '库存不高于 10 的商品 1 件（其中缺货 0 件）',
    '库存不高于 10 的在售规格 1 个（其中缺货 0 个），总库存高于 10 或缺失、因规格库存进入告警的商品 0 件',
  ]);
});

it('judges goods without sku data by total stock only and reports null sku counts', async () => {
  const data = await runStock([
    createUpstreamGoods({ goods_id: 101, sku_list: undefined }),
    createUpstreamGoods({ goods_id: 102, quantity: 0, sku_list: 'unexpected' }),
    createUpstreamGoods({ goods_id: 103, sku_list: [] }),
    createUpstreamGoods({ goods_id: 104, quantity: 50, sku_list: undefined }),
  ]);
  assert.deepEqual(data.items.map((item) => [item.goods_id, item.skus, item.low_stock_sku_count]), [
    ['101', null, null], ['102', null, null], ['103', [], 0],
  ]);
  assert.deepEqual(data.headline, [
    '本页扫描 4 件商品（在售共 4 件）',
    '库存不高于 10 的商品 3 件（其中缺货 1 件）',
    '库存不高于 10 的在售规格 0 个（其中缺货 0 个），总库存高于 10 或缺失、因规格库存进入告警的商品 0 件',
    '规格数据缺失的告警商品 2 件',
  ]);
});

it('reports a sku stock that is not a finite non-negative number as null and an unknown on-sale flag as null', async () => {
  const { skuQuantity: _omitted, ...noQuantity } = createUpstreamSku({ skuId: 1013 });
  const { isOnsale: _unknown, ...noOnSale } = createUpstreamSku({ skuId: 1016, skuQuantity: '0' });
  const goods = createUpstreamGoods({ sku_list: [
    createUpstreamSku({ skuId: 1011, skuQuantity: -1 }),
    createUpstreamSku({ skuId: 1012, skuQuantity: 'abc' }),
    noQuantity,
    createUpstreamSku({ skuId: 1014, skuQuantity: { value: 3 } }),
    createUpstreamSku({ skuId: 1015, skuQuantity: '' }),
    noOnSale,
  ] });
  const [item] = (await runStock([goods])).items;
  assert.deepEqual(item.skus.map((sku) => [sku.sku_id, sku.quantity, sku.on_sale]), [
    ['1011', null, true], ['1012', null, true], ['1013', null, true], ['1014', null, true], ['1015', null, true],
    ['1016', 0, null],
  ]);
});

it('ignores extra upstream sku fields', async () => {
  const plain = { skuId: 1011, spec: '红色-M', skuQuantity: 6, isOnsale: 1 };
  const noisy = { ...plain, skuPrice: 1590, extra: { nested: true }, receiver_mobile: 'SYN-MOBILE' };
  const data = await runStock([createUpstreamGoods({ sku_list: [noisy] })]);
  assert.deepEqual(data, await runStock([createUpstreamGoods({ sku_list: [plain] })]));
  assert.equal(JSON.stringify(data).includes('SYN-MOBILE'), false);
});

it('keeps goods list output unchanged when upstream goods carry sku data', async () => {
  const list = async (goods) => {
    const result = await runFixtureCommandInProcess(goodsListRun, { page: 1, size: 10, status: 'onsale' }, stockFixtures([goods]));
    assert.equal(result.status, 0, JSON.stringify(result.envelope.error));
    return result.envelope.data;
  };
  const data = await list(createUpstreamGoods());
  assert.deepEqual(data, await list(createUpstreamGoods({ sku_list: undefined })));
  assert.equal('skus' in data.items[0], false);
});

it('alerts goods whose total stock is above threshold when an on-sale sku is at or below it', async () => {
  const data = await runStock([
    createUpstreamGoods({ goods_id: 101, quantity: 50, sku_list: [
      createUpstreamSku({ skuId: 1011, skuQuantity: 3 }),
      createUpstreamSku({ skuId: 1012, skuQuantity: 30 }),
      createUpstreamSku({ skuId: 1013, skuQuantity: 10 }),
    ] }),
    createUpstreamGoods({ goods_id: 102, quantity: 50, sku_list: [createUpstreamSku({ skuQuantity: 11 })] }),
  ]);
  assert.deepEqual(data.items.map((item) => [item.goods_id, item.low_stock_sku_count]), [['101', 2]]);
  assert.deepEqual(data.items[0].skus.map((sku) => [sku.sku_id, sku.low_stock]), [['1011', true], ['1012', false], ['1013', true]]);
  assert.deepEqual(data.headline, [
    '本页扫描 2 件商品（在售共 2 件）',
    '库存不高于 10 的商品 0 件（其中缺货 0 件）',
    '库存不高于 10 的在售规格 2 个（其中缺货 0 个），总库存高于 10 或缺失、因规格库存进入告警的商品 1 件',
  ]);
});

it('does not alert on low skus that are off sale, have unknown on-sale flag, or miss stock', async () => {
  const { isOnsale: _unknown, ...unknownOnSale } = createUpstreamSku({ skuId: 1012, skuQuantity: 1 });
  const { skuQuantity: _missing, ...missingStock } = createUpstreamSku({ skuId: 1013 });
  const data = await runStock([
    createUpstreamGoods({ goods_id: 101, quantity: 50, sku_list: [createUpstreamSku({ skuId: 1011, skuQuantity: 2, isOnsale: 0 })] }),
    createUpstreamGoods({ goods_id: 102, quantity: 50, sku_list: [unknownOnSale] }),
    createUpstreamGoods({ goods_id: 103, quantity: 50, sku_list: [missingStock] }),
    createUpstreamGoods({ goods_id: 104, quantity: 5, sku_list: [missingStock] }),
  ]);
  assert.deepEqual(data.items.map((item) => [item.goods_id, item.low_stock_sku_count]), [['104', 0]]);
  assert.deepEqual(data.items[0].skus.map((sku) => [sku.sku_id, sku.quantity, sku.low_stock]), [['1013', null, false]]);
  assert.equal(data.headline[2], '库存不高于 10 的在售规格 0 个（其中缺货 0 个），总库存高于 10 或缺失、因规格库存进入告警的商品 0 件');
});

it('alerts on an on-sale sku with zero stock as sold out and applies --low-stock threshold to skus', async () => {
  const data = await runStock([
    createUpstreamGoods({ goods_id: 101, quantity: 40, sku_list: [
      createUpstreamSku({ skuId: 1011, skuQuantity: 0 }),
      createUpstreamSku({ skuId: 1012, skuQuantity: 3 }),
      createUpstreamSku({ skuId: 1013, skuQuantity: 37 }),
    ] }),
    createUpstreamGoods({ goods_id: 102, quantity: 2, sku_list: [createUpstreamSku({ skuId: 1021, skuQuantity: 2 })] }),
  ], 3);
  assert.deepEqual(data.items.map((item) => [item.goods_id, item.low_stock_sku_count]), [['101', 2], ['102', 1]]);
  assert.deepEqual(data.items[0].skus.map((sku) => sku.low_stock), [true, true, false]);
  assert.deepEqual(data.headline.slice(1), [
    '库存不高于 3 的商品 1 件（其中缺货 0 件）',
    '库存不高于 3 的在售规格 3 个（其中缺货 1 个），总库存高于 3 或缺失、因规格库存进入告警的商品 1 件',
  ]);
});

it('uses offline scope in headline and supports --low-stock 0 via CLI', () => {
  const goods = [
    createUpstreamGoods({ goods_id: 101, quantity: 0, sku_list: [createUpstreamSku({ skuId: 1011, skuQuantity: 0 })] }),
    createUpstreamGoods({ goods_id: 102, quantity: 5, sku_list: [createUpstreamSku({ skuId: 1021, skuQuantity: 5 })] }),
  ];
  const result = runCli(['goods', 'list', '--low-stock', '0', '--status', 'offline'], {
    fixtures: stockFixtures(goods),
  });
  assert.equal(result.status, 0, result.stderr);
  const { data } = result.envelope;
  assert.equal(data.threshold, 0);
  assert.equal(data.low_stock_count, 1);
  assert.deepEqual(data.items.map((item) => item.goods_id), ['101']);
  assert.equal(data.headline[0], '本页扫描 2 件商品（已下架共 2 件）');
});
