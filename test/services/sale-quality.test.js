import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { getShopAfterSalesQualityView } from '../../src/services/sale-quality.js';
import { createTestCtx } from '../helpers/test-ctx.js';
import { createSaleQualityFixtures, createUpstreamSaleQuality } from '../fixtures/test-data.js';

function memoryResponses(overrides = {}) {
  const base = createSaleQualityFixtures();
  const mapped = Object.fromEntries(
    Object.entries(base).map(([key, value]) => [key.replace(/^endpoints\/|\.json$/g, ''), value]),
  );
  return { ...mapped, ...overrides };
}

describe('sale-quality service', () => {
  it('filters upstream 30-day list to the requested --days window and converts ratios/durations/amounts accurately', async () => {
    const ctx = createTestCtx({ mallId: '900001', responses: memoryResponses() });
    const data = await getShopAfterSalesQualityView(ctx, { days: 7 });

    assert.equal(data.status, '数据完整');
    assert.equal(data.ready_date, '2026-10-30');
    assert.equal(data.mall_id, '900001');
    assert.equal(data.snapshot.refund_rate_30d_pct, 18.5);
    assert.equal(data.snapshot.quality_refund_rate_30d_pct, 0.5);
    assert.equal(data.snapshot.platform_intervention_rate_30d_pct, 0.75);
    assert.equal(data.snapshot.avg_refund_duration_30d_days, 1.25);
    assert.equal(data.snapshot.return_refund_self_duration_30d_days, 1.8);
    assert.equal(data.snapshot.refund_only_self_duration_30d_days, 0.04);
    assert.equal(data.snapshot.peer_refund_duration_rank_30d_pct, 82);

    // 2026-10-20 落在 7 天窗口（2026-10-24..2026-10-30）之外，应被过滤，仅保留 2 天并升序排列
    assert.equal(data.trend.start_date, '2026-10-24');
    assert.equal(data.trend.end_date, '2026-10-30');
    assert.deepEqual(data.trend.items.map((item) => item.date), ['2026-10-29', '2026-10-30']);
    assert.deepEqual(data.trend.summary, { refund_order_count: 11, refund_amount_yuan: 231 });
    assert.ok(data.hints.some((hint) => hint.includes('少于窗口天数')));

    assert.equal(data.top_goods.length, 1);
    assert.equal(data.top_goods[0].goods_id, '101');
    assert.equal(data.top_goods[0].refund_amount_30d_yuan, 480.25);
    assert.equal(data.top_goods[0].quality_refund_rate_30d_pct, 0.42);
  });

  it('degrades gracefully to partial status when optional trend or topGoods endpoints fail', async () => {
    const ctx = createTestCtx({
      mallId: '900001',
      responses: memoryResponses({
        'saleQuality.list': { success: false, errorCode: 40001, errorMsg: 'trend err' },
        'saleQuality.topGoods': { success: false, errorCode: 40001, errorMsg: 'top err' },
      }),
    });
    const data = await getShopAfterSalesQualityView(ctx, { days: 7 });

    assert.equal(data.status, '数据不完整');
    assert.equal(data.trend, null);
    assert.equal(data.top_goods, null);
    assert.equal(data.snapshot.stat_date, '2026-10-30');
    assert.ok(data.hints.some((hint) => hint.includes('trend 为 null')));
    assert.ok(data.hints.some((hint) => hint.includes('top_goods 为 null')));
  });

  it('returns null trend summary when no trend rows match the window', async () => {
    const ctx = createTestCtx({
      mallId: '900001',
      responses: memoryResponses({
        'saleQuality.list': {
          success: true,
          errorCode: 1000000,
          result: [createUpstreamSaleQuality({ statDate: '2026-10-01' })],
        },
      }),
    });
    const data = await getShopAfterSalesQualityView(ctx, { days: 7 });

    assert.deepEqual(data.trend.items, []);
    assert.deepEqual(data.trend.summary, { refund_order_count: null, refund_amount_yuan: null });
  });
});
