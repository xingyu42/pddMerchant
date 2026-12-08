// 预估实收服务贯通到请求 payload：口径场景值与商品 ID 筛选由 service 参数经 endpoint buildPayload 发出。
import assert from 'node:assert/strict';
import { beforeEach, it } from 'vitest';
import { getGoodsReceiptView } from '../../src/services/goods-receipt.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';

let transport;
let ctx;

beforeEach(() => {
  transport = createMemoryEndpointTransport({
    responses: {
      'goodsPrice.list': {
        success: true,
        error_code: 1000000,
        result: { total: 0, goods_price_info_list: [] },
      },
    },
  });
  ctx = createTestCtx({ transport });
});

it('requests the all-discounts scenes 10 and 11 under the all caliber', async () => {
  await getGoodsReceiptView(ctx, { caliber: 'all' });
  await getGoodsReceiptView(ctx, {});
  assert.deepEqual(transport.calls.map((call) => [call.name, call.payload.consult_price_scene_list]),
    [['goodsPrice.list', [10, 11]], ['goodsPrice.list', [7, 8]]]);
});

it('sends the parsed goods ids as goods_id_list', async () => {
  await getGoodsReceiptView(ctx, { goodsIds: ['101', '102', '103'] });
  assert.deepEqual(transport.calls[0].payload.goods_search_condition, { goods_id_list: [101, 102, 103] });
});

it('expands multi-SKU goods concurrently up to bounded concurrency while preserving output and warning order', async () => {
  const makeSku = (skuId) => ({
    sku_id: String(skuId),
    sku_spec: `Spec-${skuId}`,
    group_price: 2000,
    activity_price_info: null,
    calculate_price_detail_list: [
      { consult_price_scene: 7, avg_discount_amount: 0, promo_price_list: [2000], merge_promo_detail_list: [] },
    ],
  });
  const listItems = Array.from({ length: 5 }, (_unused, index) => ({
    goods_id: String(101 + index),
    goods_name: `Goods-${index}`,
    remain_sku_num: 1,
    sku_promo_list: [makeSku((101 + index) * 10 + 1)],
  }));
  let inFlight = 0;
  let peakInFlight = 0;
  const delays = new Map([['101', 40], ['102', 10], ['103', 30], ['104', 5], ['105', 15]]);
  const concurrentTransport = createMemoryEndpointTransport(async (spec, params) => {
    if (spec.name === 'goodsPrice.list') {
      return { success: true, error_code: 1000000, result: { total: 5, goods_price_info_list: listItems } };
    }
    inFlight += 1;
    peakInFlight = Math.max(peakInFlight, inFlight);
    try {
      await new Promise((resolve) => setTimeout(resolve, delays.get(String(params.goods_id)) ?? 5));
      // 101 故意返回空补全，触发 deterministic warning 排序校验
      const extra = String(params.goods_id) === '101' ? [] : [makeSku(Number(params.goods_id) * 10 + 2)];
      return { success: true, error_code: 1000000, result: { sku_promo_list: extra } };
    } finally {
      inFlight -= 1;
    }
  });
  const concurrentCtx = createTestCtx({ transport: concurrentTransport });
  const outcome = await getGoodsReceiptView(concurrentCtx, {});

  assert.equal(peakInFlight, 3);
  assert.equal(outcome.meta.xhr_count, 6);
  assert.deepEqual(outcome.data.items.map((item) => item.goods_id), ['101', '102', '103', '104', '105']);
  assert.equal(outcome.data.items[0].skus.length, 1);
  assert.equal(outcome.data.items[1].skus.length, 2);
  assert.equal(outcome.warnings.length, 1);
  assert.equal(outcome.warnings[0].goods_id, '101');
  assert.equal(outcome.warnings[0].code, 'receipt_sku_incomplete');
});
