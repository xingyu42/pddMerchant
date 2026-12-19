import { round, toFiniteNumber, toPct } from '../../infra/units.js';
import { ratioPct } from '../../infra/metrics.js';
import { summarizeInventory } from './inventory-health.js';

// 退款率为 null 的原因：无订单样本 → no_orders；有样本但缺售后字段 → field_missing
function refundReasonOf(listStats, refundRatePct) {
  if (refundRatePct != null) return null;
  return listStats.total > 0 ? 'field_missing' : 'no_orders';
}

export function summarizeOrders({ stats, listStats } = {}) {
  const issues = [];
  const hints = [];

  if (!stats && !listStats) {
    return {
      status: 'partial',
      issues: ['orders 数据缺失'],
      hints: ['执行 pdd orders stats 采集数据'],
      detail: {},
    };
  }

  const detail = {};
  if (!stats) hints.push('订单计数数据缺失');
  if (!listStats) hints.push('订单列表统计缺失');

  const p95Seconds = listStats?.shipping_seconds?.p95;
  if (typeof p95Seconds === 'number') {
    detail.shipping_p95_hours = round(p95Seconds / 3600, 1);
  } else {
    detail.shipping_p95_hours = null;
    hints.push('已发货样本不足，无法计算 P95');
  }

  // 无订单样本（无分母）或售后字段缺失时退款率 → null，不按 0 计
  let refundUnknownReason = null;
  if (listStats) {
    const refundRate = listStats.refund_rate;
    detail.refund_rate_pct = typeof refundRate === 'number' && listStats.total > 0 ? toPct(refundRate) : null;
    refundUnknownReason = refundReasonOf(listStats, detail.refund_rate_pct);
    if (refundUnknownReason === 'field_missing') hints.push('订单样本缺少售后状态字段，退款数据不可用');
  }

  if (stats) {
    detail.pending_ship_count = Number(stats.unship ?? 0);
    detail.delayed_ship_count = Number(stats.delay ?? 0);
  }

  return {
    status: stats && listStats ? 'full' : 'partial',
    issues,
    hints,
    detail,
    // 内部原因码（不进入输出 data），仅供视图选择 headline 措辞
    refund_unknown_reason: refundUnknownReason,
  };
}

function resolveSpend(totals) {
  if (totals == null) return null;
  if (totals.spend !== undefined) return toFiniteNumber(totals.spend);
  if (totals.cost !== undefined) return toFiniteNumber(totals.cost);
  const favSum = (totals.goodsFavSpend ?? 0) + (totals.mallFavSpend ?? 0) + (totals.inquirySpend ?? 0);
  if (favSum > 0) return favSum;
  return null;
}

export function summarizePromo({ totals } = {}) {
  if (!totals) {
    return {
      status: 'partial',
      issues: ['推广数据缺失'],
      hints: ['执行 pdd promo roi 查询推广数据'],
      detail: {},
    };
  }

  const impression = toFiniteNumber(totals.impression);
  const click = toFiniteNumber(totals.click);
  // 成交金额缺失（含 MoneyVO 单位未知）→ null，不补 0
  const gmv = toFiniteNumber(totals.gmv);
  const spend = resolveSpend(totals);

  const issues = [];
  const hints = [];

  const roi = spend != null && spend > 0 && gmv !== null ? gmv / spend : null;

  if (spend == null) {
    hints.push('无花费数据，ROI 不可评估');
  }
  return {
    status: spend == null ? 'partial' : 'full',
    issues,
    hints,
    detail: {
      impression,
      click,
      gmv_yuan: round(gmv, 2),
      spend_yuan: spend == null ? null : round(spend, 2),
      // 曝光为 0 时点击率无分母 → null
      ctr_pct: ratioPct(click, impression),
      roi: roi == null ? null : round(roi, 2),
    },
  };
}

export function summarizeAfterSales({ orderStats, windowDays } = {}) {
  if (!orderStats || !Number.isFinite(orderStats.total)) {
    return {
      status: 'partial',
      issues: [],
      hints: ['需要订单售后状态数据才能统计售后情况'],
      detail: {},
    };
  }

  const total = orderStats.total;
  // 售后字段缺失时保留未知计数；空样本的占比没有分母。
  const refundCount = orderStats.refund_count == null ? null : Number(orderStats.refund_count);
  const afterSalesCount = orderStats.after_sales_count == null ? null : Number(orderStats.after_sales_count);
  const statusDist = orderStats.status_distribution ?? {};

  const issues = [];
  const hints = [];
  if (total > 0 && (refundCount == null || afterSalesCount == null)) {
    hints.push('订单样本售后统计字段缺失，部分售后数据不可用');
  }

  return {
    status: 'full',
    issues,
    hints,
    detail: {
      total_orders: total,
      refund_count: refundCount,
      refund_rate_pct: total > 0 && refundCount != null ? toPct(refundCount / total) : null,
      after_sales_count: afterSalesCount,
      after_sales_rate_pct: total > 0 && afterSalesCount != null ? toPct(afterSalesCount / total) : null,
      status_distribution: statusDist,
      window_days: windowDays ?? null,
    },
  };
}

export function diagnoseShop({ orders, goods, promo, after_sales: afterSales } = {}) {
  const dimensions = {
    orders: summarizeOrders(orders ?? {}),
    inventory: summarizeInventory(goods ?? {}),
    promo: summarizePromo(promo ?? {}),
    after_sales: summarizeAfterSales(afterSales ?? {}),
  };

  const issues = [];
  const hints = [];
  for (const [name, dim] of Object.entries(dimensions)) {
    for (const issue of dim.issues ?? []) issues.push({ dimension: name, message: issue });
    for (const hint of dim.hints ?? []) hints.push({ dimension: name, message: hint });
  }

  return {
    status: Object.values(dimensions).every((dim) => dim.status === 'full') ? 'full' : 'partial',
    dimensions,
    issues,
    hints,
  };
}

export { summarizeInventory };
