import assert from 'node:assert/strict';
import { beforeEach, it, vi } from 'vitest';
import { collectOrdersInput } from '../../src/services/diagnose/collectors.js';
import { getShopDiagnosis } from '../../src/services/diagnose/reports.js';
import { getGoodsSegmentView } from '../../src/services/goods-segmentation.js';
import { getGoodsProfitView } from '../../src/services/goods-profit.js';
import { getGoodsTrafficView } from '../../src/services/goods-traffic.js';
import { insertAccount } from '../../src/infra/account-store.js';
import { createMemoryEndpointTransport, createTestCtx } from '../helpers/test-ctx.js';

let transport;
beforeEach(() => {
  transport = createMemoryEndpointTransport({
    responses: {
      'orders.stats': { success: true, result: { unship: 0, unship12h: 0, delay: 0, unreceive: 0 } },
      'orders.list': { success: true, result: { totalItemNum: 0, pageItems: [] } },
      'goods.list': { success: true, result: { total: 1, goods_list: [{ goods_id: '101', quantity: 1 }] } },
      'experiencePlan.orderInsuranceList': { success: true, errorCode: 0, result: { total: 0, orderInsurances: [] } },
      'traffic.readyTime': { success: true, errorCode: 0, result: '2026-10-30' },
      'traffic.goodsDetailList': {
        success: true,
        errorCode: 0,
        result: { totalNum: 1, goodsDetailList: [{ goodsId: '101', goodsName: 'Tea', goodsUv: 10, payOrdrCnt: 1, payOrdrAmt: 20 }] },
      },
      'traffic.goodsTodayOverview': {
        success: true,
        errorCode: 0,
        result: { guvRt: '0', gpvRt: '0', vstGoodsCntRt: '0', payOrdrCntRt: '0', payOrdrAmtRt: '0', payUvRtoRt: null },
      },
      'promo.goodsPromotionList': {
        success: true,
        errorCode: 1000,
        result: { adInfos: [], totalAdNum: 0 },
      },
      'promo.entityReport': {
        success: true,
        result: { entityReportList: [], totalSumReport: { impression: 0, click: 0, gmv: 0, spend: 0 } },
      },
    },
  });
});

it.each([
  ['diagnose.shop', getShopDiagnosis, ['orders.stats', 'orders.list', 'goods.list', 'promo.entityReport']],
  ['goods.segment', getGoodsSegmentView, ['goods.list', 'promo.entityReport']],
  ['goods.profit', getGoodsProfitView, ['orders.list', 'experiencePlan.orderInsuranceList', 'promo.entityReport']],
  ['goods.traffic', getGoodsTrafficView, ['traffic.readyTime', 'traffic.goodsDetailList', 'traffic.goodsTodayOverview', 'promo.goodsPromotionList']],
  ['diagnose.shop.orders', (ctx) => collectOrdersInput(ctx.page, ctx), ['orders.stats', 'orders.list']],
])('%s shares the primary mms page without spawning sibling tabs for yingxiao-api promo calls', async (_name, collect, sharedEndpoints) => {
  const account = _name === 'goods.profit'
    ? insertAccount({ kind: 'merchant', identity: '900001', displayName: 'Iso Shop' }, { setDefault: true })
    : null;
  const context = { newPage: vi.fn() };
  const page = { context: () => context };

  await collect(createTestCtx({
    transport,
    page,
    ...(account ? { accountId: account.id, account, mallId: '900001' } : {}),
  }));
  assert.equal(context.newPage.mock.calls.length, 0);
  for (const name of sharedEndpoints) {
    const calls = transport.calls.filter((call) => call.name === name);
    assert.ok(calls.length > 0, name);
    assert.ok(calls.every((call) => call.page === page), name);
  }
});
