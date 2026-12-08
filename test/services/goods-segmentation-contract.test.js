import assert from 'node:assert/strict';
import { describe, it } from 'vitest';
import { segmentGoods } from '../../src/services/goods-segmentation.js';
import { SAMPLE_SEGMENTATION_INPUT } from '../fixtures/test-data.js';

describe('goods sales and inventory facts', () => {
  it('reads 30-day sales directly from goods records and calculates stock days', () => {
    const result = segmentGoods(structuredClone(SAMPLE_SEGMENTATION_INPUT));
    const tea = result.items.find((item) => item.goods_id === '101');
    const cup = result.items.find((item) => item.goods_id === '202');
    assert.equal(result.window_days, 30);
    assert.equal(tea.units_sold, 6);
    assert.equal(tea.stock_days, 60);
    assert.equal(cup.units_sold, 3);
    assert.equal(cup.quantity, 0);
    assert.equal(cup.stock_days, 0);
    assert.equal(result.total, 2);
    assert.equal(result.summary.out_of_stock_count, 1);
    assert.equal(result.summary.low_stock_count, 0);
    assert.equal(result.summary.low_stock_threshold, 10);
    assert.equal(result.summary.zero_sales_count, 0);
  });

  it('also reads raw upstream sold_quantity_for_thirty_days alias', () => {
    const result = segmentGoods({
      goods: [{ goods_id: '101', goods_name: 'Tea', quantity: 10, sold_quantity_for_thirty_days: 5 }],
    });
    assert.equal(result.items[0].units_sold, 5);
    assert.equal(result.items[0].stock_days, 60);
    assert.equal(result.summary.data_quality.sales_complete, true);
  });

  it.each([null, undefined, '', 'invalid'])('keeps unknown stock and stock days null (%s)', (quantity) => {
    const result = segmentGoods({
      goods: [{ goods_id: '101', goods_name: 'Tea', quantity, sold_quantity_30d: 2 }],
    });
    assert.equal(result.items[0].quantity, null);
    assert.equal(result.items[0].stock_days, null);
    assert.equal(result.items[0].units_sold, 2);
    assert.equal(result.summary.out_of_stock_count, null);
    assert.equal(result.summary.low_stock_count, null);
    assert.equal(result.summary.low_stock_threshold, 10);
  });

  it('counts quantity <= 10 and numeric string stock consistently in items and summary', () => {
    const result = segmentGoods({
      goods: [
        { goods_id: '101', goods_name: 'Tea', quantity: 0, sold_quantity_30d: 0 },
        { goods_id: '102', goods_name: 'Cup', quantity: '5', sold_quantity_30d: 0 },
        { goods_id: '103', goods_name: 'Plate', quantity: 10, sold_quantity_30d: 0 },
        { goods_id: '104', goods_name: 'Bag', quantity: 11, sold_quantity_30d: 2 },
      ],
    });
    assert.deepEqual(result.items.map((item) => [item.goods_id, item.quantity]), [
      ['101', 0], ['102', 5], ['103', 10], ['104', 11],
    ]);
    assert.equal(result.summary.out_of_stock_count, 1);
    assert.equal(result.summary.low_stock_count, 2);
    assert.equal(result.summary.low_stock_threshold, 10);
    assert.equal(result.summary.zero_sales_count, 2);
  });

  it('keeps summary stock counts null when any item has missing stock', () => {
    const result = segmentGoods({
      goods: [
        { goods_id: '101', goods_name: 'Tea', quantity: 5, sold_quantity_30d: 0 },
        { goods_id: '102', goods_name: 'Cup', quantity: null, sold_quantity_30d: 0 },
      ],
    });
    assert.equal(result.summary.out_of_stock_count, null);
    assert.equal(result.summary.low_stock_count, null);
    assert.equal(result.summary.low_stock_threshold, 10);
    assert.equal(result.summary.zero_sales_count, 1);
  });

  it('distinguishes explicit zero sales from missing sold_quantity_30d', () => {
    const zero = segmentGoods({
      goods: [
        { goods_id: '101', goods_name: 'Tea', quantity: 12, sold_quantity_30d: 0 },
        { goods_id: '202', goods_name: 'Cup', quantity: 0, sold_quantity_30d: 0 },
      ],
    });
    assert.equal(zero.items[0].units_sold, 0);
    assert.equal(zero.items[0].stock_days, null);
    assert.equal(zero.items[1].stock_days, 0);
    assert.equal(zero.summary.zero_sales_count, 1);
    assert.equal(zero.summary.data_quality.sales_complete, true);
    assert.equal(zero.summary.data_completeness, 'no_promo');

    const missing = segmentGoods({
      goods: [
        { goods_id: '101', goods_name: 'Tea', quantity: 12, sold_quantity_30d: 3 },
        { goods_id: '202', goods_name: 'Cup', quantity: 8, sold_quantity_30d: null },
      ],
    });
    assert.equal(missing.items[0].units_sold, 3);
    assert.equal(missing.items[1].units_sold, null);
    assert.equal(missing.items[1].stock_days, null);
    assert.equal(missing.summary.zero_sales_count, null);
    assert.equal(missing.summary.data_quality.sales_complete, false);
    assert.equal(missing.summary.data_completeness, 'partial_sales');
    assert.ok(missing.warnings.length > 0);
  });

  it.each([
    ['truncation', { goodsScanTruncated: true }],
    ['rate limit', { goodsScanRateLimited: true }],
    ['reported total', { goodsTotal: 3 }],
  ])('marks goods %s independently from complete 30-day sales', (_label, flags) => {
    const result = segmentGoods({ ...structuredClone(SAMPLE_SEGMENTATION_INPUT), ...flags });
    assert.equal(result.summary.data_completeness, 'partial_goods');
    assert.equal(result.summary.data_quality.goods_complete, false);
    assert.equal(result.summary.data_quality.sales_complete, true);
    assert.equal(result.items[0].units_sold, 6);
    assert.equal(result.items[0].stock_days, 60);
  });

  it('retains both incomplete goods and missing sales states together', () => {
    const result = segmentGoods({
      goods: [{ goods_id: '101', goods_name: 'Tea', quantity: 12, sold_quantity_30d: null }],
      goodsScanTruncated: true,
    });
    assert.equal(result.summary.data_completeness, 'partial_goods_sales');
    assert.equal(result.summary.data_quality.goods_complete, false);
    assert.equal(result.summary.data_quality.sales_complete, false);
    assert.equal(result.summary.data_quality.goods_truncated, true);
  });

  it('reports an empty catalog without treating a truncated empty sample as complete', () => {
    const empty = segmentGoods({ goods: [] });
    assert.deepEqual(empty.items, []);
    assert.equal(empty.total, 0);
    assert.equal(empty.summary.data_completeness, 'empty');
    const partial = segmentGoods({ goods: [], goodsTotal: 10 });
    assert.equal(partial.summary.data_completeness, 'partial');
    assert.equal(partial.summary.data_quality.goods_complete, false);
  });

  it('associates numerical promo ROI by id or by normalized name', () => {
    const result = segmentGoods({ ...structuredClone(SAMPLE_SEGMENTATION_INPUT), promoRoi: { rows: [
      { goods_id: 101, roi: 1.25 }, { goods_name: ' Cup ', roi: 0 },
    ] } });
    assert.equal(result.items[0].promo_roi, 1.25);
    assert.equal(result.items[1].promo_roi, 0);
    assert.equal(result.summary.data_completeness, 'full');
  });

  it('states counts and data completeness in the headline without judgement', () => {
    const complete = segmentGoods(structuredClone(SAMPLE_SEGMENTATION_INPUT));
    assert.deepEqual(complete.headline, ['近 30 天统计商品 2 件', '有销量 2 件，零销量 0 件']);
    const partial = segmentGoods({
      goods: [{ goods_id: '101', goods_name: 'Tea', quantity: 12, sold_quantity_30d: null }],
      goodsScanTruncated: true,
    });
    assert.deepEqual(partial.headline, [
      '近 30 天统计商品 1 件',
      '部分商品近 30 天销量字段缺失，对应销量与可售天数未计算',
      '商品采集不完整，仅统计已采集商品',
    ]);
    assert.deepEqual(segmentGoods({ goods: [] }).headline, ['近 30 天无可统计商品']);
  });
});
