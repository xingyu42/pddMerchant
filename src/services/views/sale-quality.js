import { round, toNonNegativeNumber, toPct } from '../../infra/units.js';
import { sumKnown } from '../../infra/metrics.js';
import { defineReport, reportHints } from '../operating-report.js';
import { DATA_STATUS_LABEL } from './labels.js';
import { valueWithUnit } from './_shared.js';

export const AFTER_SALES_QUALITY_REPORT = defineReport({
  days: {
    min: 1,
    max: 30,
    default: 7,
    separator: '–',
    message: '--days 需为 {range} 的整数',
    description: '趋势窗口天数（{range}，截至平台就绪日期）',
  },
  hints: {
    trend_unavailable: '逐日售后趋势拉取失败，trend 为 null',
    top_goods_unavailable: '高退款商品排行拉取失败，top_goods 为 null',
    missing_days: '返回的统计日少于窗口天数，趋势汇总仅计入已返回日期',
  },
});

export const SALE_QUALITY_SNAPSHOT_FIELDS = Object.freeze([
  'stat_date',
  'refund_order_count_1d',
  'refund_amount_1d_yuan',
  'refund_rate_30d_pct',
  'quality_refund_count_30d',
  'quality_refund_rate_30d_pct',
  'dispute_refund_count_30d',
  'dispute_refund_rate_30d_pct',
  'platform_intervention_count_30d',
  'platform_intervention_rate_30d_pct',
  'avg_refund_duration_30d_days',
  'return_refund_self_duration_30d_days',
  'refund_only_self_duration_30d_days',
  'peer_excellent_refund_duration_30d_days',
  'peer_pass_refund_duration_30d_days',
  'peer_refund_duration_rank_30d_pct',
]);

export const SALE_QUALITY_TREND_SUMMARY_FIELDS = Object.freeze([
  'refund_order_count',
  'refund_amount_yuan',
]);

export const SALE_QUALITY_TREND_ITEM_FIELDS = Object.freeze([
  'date',
  'refund_order_count_1d',
  'refund_amount_1d_yuan',
  'refund_rate_30d_pct',
  'quality_refund_count_30d',
  'quality_refund_rate_30d_pct',
  'dispute_refund_count_30d',
  'dispute_refund_rate_30d_pct',
  'platform_intervention_count_30d',
  'platform_intervention_rate_30d_pct',
  'avg_refund_duration_30d_days',
  'return_refund_self_duration_30d_days',
  'refund_only_self_duration_30d_days',
]);

export const SALE_QUALITY_TOP_GOODS_FIELDS = Object.freeze([
  'goods_id',
  'goods_name',
  'refund_order_count_30d',
  'refund_amount_30d_yuan',
  'quality_refund_rate_30d_pct',
  'dispute_refund_count_30d',
  'dispute_refund_rate_30d_pct',
  'platform_intervention_count_30d',
  'platform_intervention_rate_30d_pct',
]);

function sharedMetrics(row) {
  return {
    refund_order_count_1d: toNonNegativeNumber(row?.sucRfOrdrCnt1d),
    refund_amount_1d_yuan: round(row?.sucRfOrdrAmt1d),
    refund_rate_30d_pct: toPct(row?.rfSucRto1m),
    quality_refund_count_30d: toNonNegativeNumber(row?.qurfOrdCnt1m),
    quality_refund_rate_30d_pct: toPct(row?.qurfOrdRto1m),
    dispute_refund_count_30d: toNonNegativeNumber(row?.dsptRfSucOrdrCnt1m),
    dispute_refund_rate_30d_pct: toPct(row?.dsptRfSucRto1m),
    platform_intervention_count_30d: toNonNegativeNumber(row?.pltInvlOrdrCnt1m),
    platform_intervention_rate_30d_pct: toPct(row?.pltInvlOrdrRto1m),
    avg_refund_duration_30d_days: round(row?.avgSucRfProcTime1m),
    return_refund_self_duration_30d_days: round(row?.avgSlfSucRfProcTime1mMgr),
    refund_only_self_duration_30d_days: round(row?.avgSlfSucRfProcTime1mMr),
  };
}

function toSnapshotView(detail, readyDate) {
  return {
    stat_date: detail?.statDate ?? readyDate ?? null,
    ...sharedMetrics(detail),
    peer_excellent_refund_duration_30d_days: round(detail?.bestSsslAvgSucRfProcTime1m),
    peer_pass_refund_duration_30d_days: round(detail?.passSsslAvgSucRfProcTime1m),
    peer_refund_duration_rank_30d_pct: toPct(detail?.ssslAvgSucRfProcTime1mPct),
  };
}

function toTrendView(trend) {
  if (trend === null) return null;
  const items = trend.items
    .map((row) => ({ date: row.statDate ?? null, ...sharedMetrics(row) }))
    .sort((left, right) => String(left.date).localeCompare(String(right.date)));
  const summary = {
    refund_order_count: items.length > 0 ? sumKnown(items.map((item) => item.refund_order_count_1d)) : null,
    refund_amount_yuan: items.length > 0 ? round(sumKnown(items.map((item) => item.refund_amount_1d_yuan))) : null,
  };
  return {
    start_date: trend.start_date,
    end_date: trend.end_date,
    days: trend.days,
    summary,
    items,
  };
}

function toTopGoodsView(rows) {
  if (rows === null) return null;
  return rows.map((row) => ({
    goods_id: String(row.goodsId),
    goods_name: row.goodsName ?? null,
    refund_order_count_30d: toNonNegativeNumber(row.rfSucOrdrCnt1m),
    refund_amount_30d_yuan: round(row.rfSucOrdrAmt1m),
    quality_refund_rate_30d_pct: toPct(row.qltySucRfRto1m),
    dispute_refund_count_30d: toNonNegativeNumber(row.dsptRfSucOrdrCnt1m),
    dispute_refund_rate_30d_pct: toPct(row.dsptRfSucOrdrRto1m),
    platform_intervention_count_30d: toNonNegativeNumber(row.pltInvlOrdrCnt1m),
    platform_intervention_rate_30d_pct: toPct(row.pltInvlOrdrRto1m),
  }));
}

function buildHeadline(snapshot, trend, topGoods) {
  const lines = [
    `售后质量快照（${snapshot.stat_date ?? '--'}）：近30天退款率 ${valueWithUnit(snapshot.refund_rate_30d_pct, '%')}，`
      + `品质退款率 ${valueWithUnit(snapshot.quality_refund_rate_30d_pct, '%')}（${valueWithUnit(snapshot.quality_refund_count_30d, '单')}），`
      + `平台介入率 ${valueWithUnit(snapshot.platform_intervention_rate_30d_pct, '%')}（${valueWithUnit(snapshot.platform_intervention_count_30d, '单')}），`
      + `纠纷退款率 ${valueWithUnit(snapshot.dispute_refund_rate_30d_pct, '%')}（${valueWithUnit(snapshot.dispute_refund_count_30d, '单')}）`,
    `当日成功退款 ${valueWithUnit(snapshot.refund_order_count_1d, '单')} / ${valueWithUnit(snapshot.refund_amount_1d_yuan, '元')}，`
      + `近30天平均退款时长 ${valueWithUnit(snapshot.avg_refund_duration_30d_days, '天')}`,
  ];
  const parts = [];
  if (trend !== null) {
    parts.push(`近 ${trend.days} 天趋势返回 ${trend.items.length} 天（累计成功退款 ${valueWithUnit(trend.summary.refund_order_count, '单')} / ${valueWithUnit(trend.summary.refund_amount_yuan, '元')}）`);
  }
  if (topGoods !== null) {
    parts.push(`近30日高退款商品 ${topGoods.length} 件`);
  }
  if (parts.length > 0) lines.push(parts.join('；'));
  return lines;
}

export function toAfterSalesQualityView(detail, { readyDate = null, trend = null, topGoods = null, hints = [], mallId = null } = {}) {
  const snapshot = toSnapshotView(detail, readyDate);
  const trendView = toTrendView(trend);
  const topGoodsView = toTopGoodsView(topGoods);
  const hintKeys = [...hints];
  if (trendView !== null && trendView.items.length < trendView.days) {
    hintKeys.push('missing_days');
  }
  const status = trendView === null || topGoodsView === null ? 'partial' : 'full';
  return {
    headline: buildHeadline(snapshot, trendView, topGoodsView),
    status: DATA_STATUS_LABEL[status],
    ready_date: readyDate,
    snapshot,
    trend: trendView,
    top_goods: topGoodsView,
    hints: reportHints(AFTER_SALES_QUALITY_REPORT, [...new Set(hintKeys)]),
    mall_id: mallId,
  };
}
