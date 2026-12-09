import { responseShapeError } from '../infra/errors.js';
import { toFiniteNumber } from '../infra/units.js';
import { settleAll, throwIfAborted } from '../infra/abort.js';
import { collectOrdersWindow, listOrders } from './orders.js';
import { listGoodsCosts } from '../infra/goods-cost-store.js';
import { computeGoodsProfit, isUnpaidCancelled } from './goods-profit-calculation.js';
import { collectProfitPromo } from './goods-profit-promo.js';
import { collectProfitInsurance } from './goods-profit-insurance.js';
import { costScope, validateCostGoodsId } from './goods-cost-input.js';
import { toGoodsProfitView, GOODS_PROFIT_REPORT } from './views/goods-profit.js';
import { runReport, createReport, validateReportDays } from './operating-report.js';
import { completeShanghaiWindow } from './report-windows.js';

export { GOODS_PROFIT_REPORT };

const ORDER_FACT_FIELDS = ['goods_id', 'spec', 'goods_number', 'order_amount', 'platform_discount',
  'after_sales_status', 'shipping_time', 'pay_status', 'confirm_time'];

export function resolveProfitWindow(days = GOODS_PROFIT_REPORT.days.default, now = Math.floor(Date.now() / 1000)) {
  validateReportDays(GOODS_PROFIT_REPORT, days);
  return completeShanghaiWindow(days, now);
}

function orderFactsKey(order) {
  return JSON.stringify(ORDER_FACT_FIELDS.map((field) => order[field]));
}

// 统计窗口按成交时间 confirm_time（秒，等于支付时间）：订单列表不带成团时间 group_time。
// 未付款取消的订单没有成交时间（0），不属于任何窗口；其余缺失或非法时间标记采集不完整。
function filterOrders(orders, window) {
  const seen = new Map();
  const filtered = [];
  let invalid = false;
  for (const order of orders) {
    const confirmedAt = toFiniteNumber(order?.confirm_time);
    if (confirmedAt === 0 && isUnpaidCancelled(order)) continue;
    if (!Number.isInteger(confirmedAt) || confirmedAt <= 0) { invalid = true; continue; }
    if (confirmedAt < window.start || confirmedAt >= window.end) continue;
    const identity = order.order_sn ?? order.orderSn;
    if (identity != null) {
      const key = String(identity);
      const existing = seen.get(key);
      if (existing) {
        existing.facts ??= orderFactsKey(existing.order);
        invalid ||= existing.facts !== orderFactsKey(order);
        continue;
      }
      seen.set(key, { order, facts: null });
    }
    filtered.push(order);
  }
  return { orders: filtered, invalid };
}

async function readProfitOrders(page, params, ctx) {
  throwIfAborted(ctx.signal);
  const result = await listOrders(page, params, ctx);
  if (!Array.isArray(result?.orders)) throw responseShapeError('orders.list', 'orders');
  return result;
}

export async function collectProfitOrders(page, ctx, { window, goodsId = null, maxPages, delayMs } = {}) {
  throwIfAborted(ctx.signal);
  let requestCount = 0;
  const read = async (currentPage, params, currentCtx) => {
    requestCount += 1;
    return readProfitOrders(currentPage, params, currentCtx);
  };
  const scan = await collectOrdersWindow(page, ctx, {
    scope: 'all', since: window.start, now: window.end - 1, scanDays: window.days,
    ...(goodsId === null ? {} : { goodsId }),
    pageSize: 50, maxPages: maxPages ?? Math.max(10, Math.ceil(window.days / 7) * 3),
    ...(delayMs === undefined ? {} : { delayMs }), listOrders: read,
  });
  throwIfAborted(ctx.signal);
  const scopedOrders = goodsId === null
    ? scan.orders
    : scan.orders.filter((order) => String(order?.goods_id ?? order?.goodsId ?? '') === goodsId);
  const filtered = filterOrders(scopedOrders, window);
  const hints = [];
  const report = createReport(ctx, GOODS_PROFIT_REPORT, { window, hints });
  if (scan.truncated) report.hint('orders_truncated');
  if (scan.ratelimited) report.hint('orders_ratelimited');
  if (filtered.invalid) report.hint('invalid_order_window');
  return { ...scan, orders: filtered.orders, complete: !scan.truncated && !scan.ratelimited && !filtered.invalid,
    request_count: requestCount, hints };
}

async function collectScopedOrdersAndInsurance(page, ctx, { window, goodsId }) {
  const orders = await collectProfitOrders(page, ctx, { window, goodsId });
  const orderSns = orders.orders.map((order) => order.order_sn ?? order.orderSn);
  const hasAllSns = orderSns.every((sn) => sn != null && String(sn).trim() !== '');
  const insurance = await collectProfitInsurance(page, ctx, {
    window,
    ...(hasAllSns ? { orderSns: orderSns.map((sn) => String(sn).trim()) } : {}),
  });
  return { orders, insurance };
}

export async function getGoodsProfitView(ctx, { days = GOODS_PROFIT_REPORT.days.default, goodsId: filter } = {}) {
  return runReport(ctx, GOODS_PROFIT_REPORT, { days, window: completeShanghaiWindow }, async (report) => {
    const { window } = report;
    const goodsId = filter == null ? null : validateCostGoodsId(filter);
    const scope = costScope({ ...ctx, config: { mall: ctx.mallId } });
    const entries = listGoodsCosts(scope);
    let orders;
    let insurance;
    let promo;
    if (goodsId === null) {
      [orders, insurance, promo] = await settleAll([
        collectProfitOrders(ctx.page, ctx, { window, goodsId: null }),
        collectProfitInsurance(ctx.page, ctx, { window }),
        collectProfitPromo(ctx.page, ctx, { window, goodsId: null }),
      ]);
    } else {
      const [scoped, scopedPromo] = await settleAll([
        collectScopedOrdersAndInsurance(ctx.page, ctx, { window, goodsId }),
        collectProfitPromo(ctx.page, ctx, { window, goodsId }),
      ]);
      ({ orders, insurance } = scoped);
      promo = scopedPromo;
    }
    const quality = { orders_complete: orders.complete, orders_truncated: orders.truncated, orders_ratelimited: orders.ratelimited,
      promo_complete: promo.complete, promo_truncated: promo.truncated, promo_ratelimited: promo.ratelimited,
      insurance_complete: insurance.complete, insurance_truncated: insurance.truncated };
    const input = { orders: orders.orders, entries, promo, insurance, quality, goodsId };
    const analysis = computeGoodsProfit(input);
    return { data: toGoodsProfitView(analysis, { window, quality, mallId: scope.mallId, goodsId,
      reasons: [...orders.hints, ...promo.hints, ...insurance.hints] }), warnings: [...promo.warnings, ...insurance.warnings],
    meta: { xhr_count: orders.request_count + promo.request_count + insurance.request_count } };
  });
}
