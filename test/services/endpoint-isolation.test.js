import assert from 'node:assert/strict';
import { beforeEach, it, vi } from 'vitest';
import { collectOrdersInput } from '../../src/services/diagnose/collectors.js';
import { getShopDiagnosis } from '../../src/services/diagnose/reports.js';
import { getGoodsSegmentView } from '../../src/services/goods-segmentation.js';
import { getGoodsProfitView } from '../../src/services/goods-profit.js';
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
      'promo.entityReport': {
        success: true,
        result: { entityReportList: [], totalSumReport: { impression: 0, click: 0, gmv: 0, spend: 0 } },
      },
    },
  });
});

it.each([
  ['diagnose.shop', getShopDiagnosis, 1, { 'promo.entityReport': 0 }, ['orders.stats', 'orders.list', 'goods.list']],
  ['goods.segment', getGoodsSegmentView, 1, { 'promo.entityReport': 0 }, ['goods.list', 'orders.list']],
  ['goods.profit', getGoodsProfitView, 1, { 'promo.entityReport': 0 }, ['orders.list', 'experiencePlan.orderInsuranceList']],
  ['diagnose.shop.orders', (ctx) => collectOrdersInput(ctx.page, ctx), 0, {}, ['orders.stats', 'orders.list']],
])('%s isolates cross-origin promo fetches while sharing the primary page for mms page-api calls', async (_name, collect, count, leasedRoutes, sharedEndpoints) => {
  const account = _name === 'goods.profit'
    ? insertAccount({ kind: 'merchant', identity: '900001', displayName: 'Iso Shop' }, { setDefault: true })
    : null;
  const pages = Array.from({ length: count }, () => ({ close: async () => {} }));
  const context = { newPage: vi.fn() };
  for (const leasedPage of pages) context.newPage.mockResolvedValueOnce(leasedPage);
  const page = { context: () => context };

  await collect(createTestCtx({
    transport,
    page,
    ...(account ? { accountId: account.id, account, mallId: '900001' } : {}),
  }));
  assert.equal(context.newPage.mock.calls.length, count);
  for (const [name, index] of Object.entries(leasedRoutes)) {
    const calls = transport.calls.filter((call) => call.name === name);
    assert.ok(calls.length > 0, name);
    assert.ok(calls.every((call) => call.page === pages[index]), name);
  }
  for (const name of sharedEndpoints) {
    const calls = transport.calls.filter((call) => call.name === name);
    assert.ok(calls.length > 0, name);
    assert.ok(calls.every((call) => call.page === page), name);
  }
});
