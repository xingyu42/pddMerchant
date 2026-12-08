import { getLogger } from '../../infra/logger.js';
import { mallIdOf } from '../views/_shared.js';
import { toShopView } from '../views/diagnose.js';
import { collectGoodsInput, collectOrdersInput, collectPromoInput } from './collectors.js';
import { diagnoseShop } from './index.js';
import { compareShopDiagnosis, resolveCompareWindows } from './trend-compare.js';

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
