import { collectAllGoods } from './diagnose/goods-collector.js';
import {
  goodsScanQuality,
  normalizeGoodsName,
  readGoodsId,
  readSoldQuantity30d,
  summarizeStockCounts,
} from './goods.js';
import { analyzePromoRoi, getPromoReport } from './promo.js';
import { getLogger } from '../infra/logger.js';
import { settleAll } from '../infra/abort.js';
import { labelOf, toFiniteNumber } from '../infra/units.js';
import { mallIdOf } from './views/_shared.js';
import { DATA_COMPLETENESS_LABEL } from './views/labels.js';

const EPSILON = 0.001;
const SEGMENT_WINDOW_DAYS = 30;

export const GOODS_SEGMENT_ITEM_FIELDS = Object.freeze([
  'goods_id', 'goods_name', 'units_sold', 'quantity', 'stock_days', 'promo_roi',
]);

export function toGoodsSegmentView(data, ctx) {
  return {
    ...data,
    summary: {
      ...data.summary,
      data_completeness: labelOf(DATA_COMPLETENESS_LABEL, data.summary.data_completeness),
    },
    mall_id: mallIdOf(ctx),
  };
}

function segmentHeadline(items, summary) {
  const { data_quality: quality } = summary;
  if (items.length === 0) return [`近 ${SEGMENT_WINDOW_DAYS} 天无可统计商品`];
  const headline = [`近 ${SEGMENT_WINDOW_DAYS} 天统计商品 ${items.length} 件`];
  if (quality.sales_complete) {
    const zero = items.filter((item) => item.units_sold === 0).length;
    headline.push(`有销量 ${items.length - zero} 件，零销量 ${zero} 件`);
  } else {
    headline.push('部分商品近 30 天销量字段缺失，对应销量与可售天数未计算');
  }
  if (!quality.goods_complete) headline.push('商品采集不完整，仅统计已采集商品');
  return headline;
}

function promoRoiByGoods(promoRoi) {
  const promoRoiMap = new Map();
  if (promoRoi && Array.isArray(promoRoi.rows)) {
    for (const row of promoRoi.rows) {
      const gid = readGoodsId(row);
      const gname = normalizeGoodsName(row.goods_name);
      if (gid) promoRoiMap.set(`id:${gid}`, row.roi);
      if (gname) promoRoiMap.set(`name:${gname}`, row.roi);
    }
  }
  return promoRoiMap;
}

function segmentItem(raw, promoMap) {
  const goodsId = readGoodsId(raw);
  const rawName = String(raw?.goods_name ?? raw?.goodsName ?? '');
  const normalizedName = normalizeGoodsName(rawName);
  const quantity = toFiniteNumber(raw?.quantity);
  const unitsSold = readSoldQuantity30d(raw);
  let stockDays = null;
  if (quantity !== null && unitsSold !== null) {
    const dailyAvg = unitsSold / SEGMENT_WINDOW_DAYS;
    stockDays = dailyAvg > EPSILON ? Math.round(quantity / dailyAvg) : (quantity > 0 ? null : 0);
  }
  const promoRoi = (goodsId ? promoMap.get(`id:${goodsId}`) : undefined)
    ?? (normalizedName ? promoMap.get(`name:${normalizedName}`) : undefined)
    ?? null;
  return {
    goods_id: goodsId,
    goods_name: rawName || normalizedName,
    units_sold: unitsSold,
    quantity,
    stock_days: stockDays,
    promo_roi: promoRoi,
  };
}

function segmentCompleteness(quality, goods, promoRoi) {
  if (goods.length === 0) return quality.goods_complete ? 'empty' : 'partial';
  if (!quality.goods_complete && !quality.sales_complete) return 'partial_goods_sales';
  if (!quality.goods_complete) return 'partial_goods';
  if (!quality.sales_complete) return 'partial_sales';
  return promoRoi ? 'full' : 'no_promo';
}

function segmentStockSummary(goods, items, salesComplete) {
  const zeroSalesCount = salesComplete
    ? items.filter((item) => item.units_sold === 0 && typeof item.quantity === 'number' && item.quantity > 0).length
    : null;
  return {
    ...summarizeStockCounts(goods),
    zero_sales_count: zeroSalesCount,
  };
}

export function segmentGoods(input = {}) {
  const { goods = [], promoRoi = null } = input;
  const dataQuality = goodsScanQuality({ ...input, goods });
  const warnings = [];
  if (!dataQuality.goods_complete || !dataQuality.sales_complete) {
    warnings.push('采集不完整，统计仅反映已采集数据');
  }
  const promoMap = promoRoiByGoods(promoRoi);
  const items = goods.map((item) => segmentItem(item, promoMap));
  const summary = {
    data_completeness: segmentCompleteness(dataQuality, goods, promoRoi),
    data_quality: dataQuality,
    ...segmentStockSummary(goods, items, dataQuality.sales_complete),
  };
  return {
    headline: segmentHeadline(items, summary),
    window_days: SEGMENT_WINDOW_DAYS,
    items,
    total: items.length,
    summary,
    warnings,
  };
}

async function collectPromoRoi(page, ctx) {
  try {
    const report = await getPromoReport(page, {}, ctx);
    const warnings = report?.unitWarnings ?? [];
    if (!(report?.entities?.length > 0)) return { promoRoi: null, warnings };
    const promoRoi = analyzePromoRoi({ entities: report.entities, totals: report.totals ?? {} }, { by: 'sku' });
    return { promoRoi, warnings };
  } catch (err) {
    (ctx.log ?? getLogger()).debug({ err: err?.message }, 'goods.segment: promo enrichment failed');
    return { promoRoi: null, warnings: [] };
  }
}

export async function getGoodsSegmentView(ctx, { size = 50, maxPages = 10, usePromo = true } = {}) {
  const page = ctx.page;
  const [goodsResult, promo] = await settleAll([
    collectAllGoods(page, ctx, { pageSize: size, maxPages }),
    usePromo ? collectPromoRoi(page, ctx) : Promise.resolve({ promoRoi: null, warnings: [] }),
  ]);
  const { promoRoi } = promo;
  const { warnings, ...data } = segmentGoods({
    goods: goodsResult.goods,
    goodsTotal: goodsResult.total,
    goodsScanTruncated: goodsResult.truncated,
    goodsScanRateLimited: goodsResult.ratelimited,
    promoRoi,
  });
  return {
    data: toGoodsSegmentView(data, ctx),
    warnings: [...warnings, ...promo.warnings],
  };
}
