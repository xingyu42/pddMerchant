import { getLogger } from '../../infra/logger.js';
import { listOrders, getOrderStats, computeOrderStats } from '../orders.js';
import { getPromoReport } from '../promo.js';
import { mallIdOf } from '../views/_shared.js';
import { toShopView } from '../views/diagnose.js';
import { collectAllGoods } from './goods-collector.js';
import { diagnoseShop } from './index.js';

const DAY_SECONDS = 86400;
// 订单计数接口只提供当前快照，无历史值
const SNAPSHOT_ORDER_KEYS = ['pending_ship_count', 'delayed_ship_count'];

export function resolveCompareWindows(options = {}) {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const days = options.days ?? 7;
  return {
    current: { since: nowSec - days * DAY_SECONDS, until: nowSec, days },
    previous: { since: nowSec - 2 * days * DAY_SECONDS, until: nowSec - days * DAY_SECONDS, days },
  };
}

function deltaPct(current, previous) {
  if (previous === 0 || previous == null) return null;
  return Number(((current - previous) / previous * 100).toFixed(2));
}

export function compareShopDiagnosis(input = {}) {
  const { current, previous } = input;
  if (!current) return null;

  const dimNames = ['orders', 'inventory', 'promo', 'after_sales'];
  const dimensions = {};

  for (const name of dimNames) {
    const curDim = current.dimensions?.[name];
    const prevDim = previous?.dimensions?.[name];
    const metrics = {};
    const keys = new Set([...Object.keys(curDim?.detail ?? {}), ...Object.keys(prevDim?.detail ?? {})]);
    for (const key of keys) {
      if (key === 'window_days' || key === 'low_stock_threshold') continue;
      const curValue = curDim?.detail?.[key];
      const prevValue = prevDim?.detail?.[key];
      if (!Number.isFinite(curValue) && !Number.isFinite(prevValue)) continue;
      // These endpoints expose current snapshots, not historical values.
      const snapshot = name === 'inventory' || (name === 'orders' && SNAPSHOT_ORDER_KEYS.includes(key));
      const currentValue = Number.isFinite(curValue) ? curValue : null;
      const previousValue = !snapshot && Number.isFinite(prevValue) ? prevValue : null;
      const comparable = currentValue != null && previousValue != null;
      metrics[key] = {
        current: currentValue,
        previous: previousValue,
        delta: comparable ? Number((currentValue - previousValue).toFixed(4)) : null,
        delta_pct: comparable ? deltaPct(currentValue, previousValue) : null,
        ...(snapshot ? { note: 'current_snapshot_only' } : {}),
      };
    }
    dimensions[name] = { metrics };
  }
  return { dimensions };
}

export async function collectOrdersInput(page, ctx, { since, until, windowDays = 7 } = {}) {
  const nowSec = until ?? Math.floor(Date.now() / 1000);
  const sinceSec = since ?? (nowSec - windowDays * DAY_SECONDS);
  const log = ctx?.log ?? getLogger();
  const [statsResult, listResult] = await Promise.allSettled([
    getOrderStats(page, ctx),
    listOrders(page, { page: 1, size: 50, since: sinceSec, until: nowSec, scope: 'all' }, ctx),
  ]);
  if (statsResult.status === 'rejected') {
    log.debug({ err: statsResult.reason?.message }, 'diagnose: order stats collection failed');
  }
  if (listResult.status === 'rejected') {
    log.debug({ err: listResult.reason?.message }, 'diagnose: order list collection failed');
  }
  const stats = statsResult.status === 'fulfilled' ? statsResult.value : null;
  const listStats = listResult.status === 'fulfilled'
    ? computeOrderStats(listResult.value?.orders ?? [])
    : null;
  if (stats == null && listStats == null) {
    const firstErr = statsResult.reason ?? listResult.reason;
    if (firstErr) throw firstErr;
    return undefined;
  }
  return { stats, listStats, windowDays };
}

export async function collectGoodsInput(page, ctx) {
  const collected = await collectAllGoods(page, ctx);
  const goods = collected.goods ?? [];
  const goodsScanTruncated = collected.truncated;
  const goodsScanRateLimited = collected.ratelimited;
  const reported = Number(collected.total);
  const goodsTotal = Number.isFinite(reported) && reported > 0 ? reported : goods.length;
  if (goods.length === 0 && !goodsScanRateLimited) return undefined;
  return { goods, goodsTotal, goodsScanTruncated, goodsScanRateLimited };
}

async function collectPromoInput(page, ctx, { since, until } = {}) {
  const params = {};
  if (since) params.since = since instanceof Date ? since : new Date(since * 1000);
  if (until) params.until = until instanceof Date ? until : new Date(until * 1000);
  const report = await getPromoReport(page, params, ctx);
  return { totals: report?.totals ?? null, warnings: report?.unitWarnings ?? [] };
}

async function settleDimension(label, promise, log) {
  try {
    return await promise;
  } catch (err) {
    log.debug({ err: err?.message, dimension: label }, 'diagnose.shop: dimension collection failed');
    return undefined;
  }
}

const COMPARABLE_DIMENSIONS = Object.freeze(['orders', 'promo', 'after_sales']);

async function collectDiagnosis(ctx, { since, until, windowDays, includeInventory = true } = {}) {
  const page = ctx.page;
  const log = ctx.log ?? getLogger();
  const [orders, goods, promo] = await Promise.all([
    settleDimension('orders', collectOrdersInput(page, ctx, { since, until, windowDays }), log),
    includeInventory
      ? settleDimension('goods', collectGoodsInput(page, ctx), log)
      : Promise.resolve(undefined),
    settleDimension('promo', collectPromoInput(page, ctx, { since, until }), log),
  ]);
  const result = diagnoseShop({
    orders,
    goods,
    promo,
    after_sales: orders?.listStats ? { orderStats: orders.listStats, windowDays: orders.windowDays ?? windowDays ?? 7 } : undefined,
  });
  return { result, warnings: promo?.warnings ?? [] };
}

async function collectComparison(ctx, days) {
  const windows = resolveCompareWindows({ nowSec: Math.floor(Date.now() / 1000), days });
  const [currentResult, previousResult] = await Promise.allSettled([
    collectDiagnosis(ctx, { since: windows.current.since, until: windows.current.until, windowDays: days }),
    // inventory 维度仅有当前快照（无历史对比值），上期跳过全店商品分页扫描
    collectDiagnosis(ctx, {
      since: windows.previous.since,
      until: windows.previous.until,
      windowDays: days,
      includeInventory: false,
    }),
  ]);
  const current = currentResult.status === 'fulfilled' ? currentResult.value : null;
  const previous = previousResult.status === 'fulfilled' ? previousResult.value : null;
  if (!current) return { result: diagnoseShop(), warnings: [] };
  const comparison = compareShopDiagnosis({ current: current.result, previous: previous?.result });
  const previousComplete = previous != null
    && COMPARABLE_DIMENSIONS.every((dim) => previous.result.dimensions?.[dim]?.status === 'full');
  const compare = {
    current_window: windows.current,
    previous_window: windows.previous,
    status: current.result.status === 'full' && previousComplete ? 'full' : 'partial',
    ...comparison,
  };
  return { result: { ...current.result, compare }, warnings: [...current.warnings, ...(previous?.warnings ?? [])] };
}

export async function getShopDiagnosis(ctx, { compare = false, days = 7 } = {}) {
  const { result, warnings } = compare
    ? await collectComparison(ctx, days)
    : await collectDiagnosis(ctx, { windowDays: days });
  return { data: toShopView(result, { mallId: mallIdOf(ctx) }), warnings: [...new Set(warnings)] };
}
