import { responseShapeError, PddCliError, ExitCodes } from '../../infra/errors.js';
import { isCalendarDate, toLocalDate } from '../../infra/units.js';
import { PDD_HOME } from '../auth-state.js';

const PROMO_EXTERNAL_FIELDS = [
  'planId', 'adId', 'adName', 'thumbUrl',
  'goodsName', 'goodsId', 'minOnSaleGroupPrice',
  'isDeleted', 'planDeleted', 'adDeleted',
  'bid', 'targetRoi', 'planStrategy',
  'scenesType', 'scenesMode',
  'mallFavBid', 'goodsFavBid', 'inquiryBid',
  'enableExcludeRefund', 'groupName',
];

function reportDate(explicit, fallback) {
  if (explicit === undefined) return toLocalDate(fallback.getTime());
  if (!isCalendarDate(explicit)) throw new PddCliError({ code: 'E_USAGE', message: '推广报表日期需要有效 YYYY-MM-DD', exitCode: ExitCodes.USAGE });
  return explicit;
}

function hourlyDate(value, fallback) {
  return reportDate(value instanceof Date ? toLocalDate(value.getTime()) : value, fallback);
}

function resolveHourlyDates(params, now) {
  const date = params.date !== undefined ? hourlyDate(params.date, now) : undefined;
  const start = params.startDate !== undefined
    ? hourlyDate(params.startDate, now)
    : params.since !== undefined ? hourlyDate(params.since, now) : undefined;
  const end = params.endDate !== undefined
    ? hourlyDate(params.endDate, now)
    : params.until !== undefined ? hourlyDate(params.until, now) : undefined;
  const startDate = start ?? date ?? end ?? hourlyDate(undefined, now);
  const endDate = end ?? date ?? startDate;
  if (startDate > endDate) {
    throw new PddCliError({ code: 'E_USAGE', message: '推广报表开始日期不能晚于结束日期', exitCode: ExitCodes.USAGE });
  }
  return { startDate, endDate };
}

const MONEY_UNIT_DIVISOR = { YUAN: 1, FEN: 100 };

function finiteOrNull(value) {
  if (value == null || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function parseMoney(v) {
  if (v == null || typeof v !== 'object') return { value: finiteOrNull(v), unknownUnit: null };
  if (!('value' in v)) return { value: null, unknownUnit: null };
  const amount = finiteOrNull(v.value);
  const unit = typeof v.unit === 'string' ? v.unit.trim().toUpperCase() : '';
  if (unit === '') return { value: amount, unknownUnit: null };
  if (!Object.hasOwn(MONEY_UNIT_DIVISOR, unit)) return { value: null, unknownUnit: v.unit };
  return { value: amount === null ? null : amount / MONEY_UNIT_DIVISOR[unit], unknownUnit: null };
}

export function moneyToNumber(v) {
  return parseMoney(v).value;
}

function createMoneyReader() {
  const unknownUnits = new Set();
  const read = (v) => {
    const { value, unknownUnit } = parseMoney(v);
    if (unknownUnit != null) unknownUnits.add(String(unknownUnit));
    return value;
  };
  const warnings = () => [...unknownUnits].map((unit) => `推广金额单位未知（${unit}），相关金额输出为 null`);
  return { read, warnings };
}

function pickSpendField(row, nested = row?.reportInfo) {
  return row?.spend ?? nested?.spend ?? row?.cost ?? nested?.cost;
}

// entityReportList 元素的金额/计数字段可能直接挂在元素上，也可能嵌套在 reportInfo 里
// （OQ1：当前店铺无投放数据无法实测，两种结构都兼容）。?? 链优先取顶层，回退到 reportInfo；spend 优先于 cost。
function flattenEntity(e, money = moneyToNumber) {
  if (e == null) return null;
  const r = e.reportInfo ?? {};
  return {
    planId: e.planId ?? r.planId,
    adId: e.adId ?? r.adId,
    adName: e.adName ?? r.adName ?? e.goodsName ?? r.goodsName,
    goodsId: e.goodsId ?? r.goodsId,
    goodsName: e.goodsName ?? r.goodsName,
    scenesType: e.scenesType ?? r.scenesType,
    scenesMode: e.scenesMode ?? r.scenesMode,
    promotionType: e.promotionType ?? r.promotionType,
    isDeleted: e.isDeleted ?? r.isDeleted,
    planDeleted: e.planDeleted ?? r.planDeleted,
    adDeleted: e.adDeleted ?? r.adDeleted,
    thumbUrl: e.thumbUrl ?? r.thumbUrl,
    groupName: e.groupName ?? r.groupName,
    impression: metricToNumber(e.impression ?? r.impression),
    click: metricToNumber(e.click ?? r.click),
    gmv: money(e.gmv ?? r.gmv),
    spend: money(pickSpendField(e, r)),
    netGmv: money(e.netGmv ?? r.netGmv),
  };
}

function flattenTotals(totals, money = moneyToNumber) {
  if (totals == null) return {};
  const nested = totals.reportInfo ?? {};
  return {
    impression: metricToNumber(totals.impression ?? nested.impression),
    click: metricToNumber(totals.click ?? nested.click),
    gmv: money(totals.gmv ?? nested.gmv),
    spend: money(pickSpendField(totals, nested)),
    netGmv: money(totals.netGmv ?? nested.netGmv),
    costPerOrder: money(totals.costPerOrder ?? nested.costPerOrder),
    goodsFavSpend: money(totals.goodsFavSpend ?? nested.goodsFavSpend),
    mallFavSpend: money(totals.mallFavSpend ?? nested.mallFavSpend),
    inquirySpend: money(totals.inquirySpend ?? nested.inquirySpend),
  };
}

function metricToNumber(value) {
  const candidate = value && typeof value === 'object' && !Array.isArray(value) ? value.value : value;
  if (typeof candidate === 'number') return Number.isFinite(candidate) ? candidate : null;
  if (typeof candidate === 'string' && candidate.trim() !== '') {
    const n = Number(candidate);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function isMetric(value) {
  return metricToNumber(value) !== null;
}

function requireMetrics(row, endpoint, field) {
  const nested = row?.reportInfo;
  const values = [row?.impression ?? nested?.impression, row?.click ?? nested?.click,
    row?.gmv ?? nested?.gmv, pickSpendField(row, nested)];
  if (!row || typeof row !== 'object' || Array.isArray(row) || !values.every(isMetric)) {
    throw responseShapeError(endpoint, `${field}.impression/click/gmv/spend`);
  }
}

function readReport(raw, endpoint, totalsField, listField) {
  const result = raw?.result;
  if (!result || typeof result !== 'object' || Array.isArray(result) || !Array.isArray(result[listField])) {
    throw responseShapeError(endpoint, `result.${listField}`);
  }
  requireMetrics(result[totalsField], endpoint, `result.${totalsField}`);
  return result;
}

export const PROMO_ENTITY_REPORT = {
  name: 'promo.entityReport',
  readOnly: true,
  strategy: 'yingxiao-api',
  fixtureListKey: 'result.entityReportList',
  apiUrl: '/mms-gateway/poseidon/api/report/queryEntityReport',
  nav: { url: PDD_HOME },
  buildPayload: (params = {}, ctx = {}) => {
    const now = new Date();
    const since = params.since ?? new Date(now.getTime() - 7 * 86400000);
    const until = params.until ?? now;
    return {
      clientType: 1,
      entityId: ctx.mallId,
      entityDimensionType: 0,
      queryDimensionType: 2,
      reportPromotionType: params.promotionType ?? 9,
      blockTypes: [6],
      startDate: reportDate(params.startDate, since),
      endDate: reportDate(params.endDate, until),
      externalFields: PROMO_EXTERNAL_FIELDS,
      queryRange: { pageNumber: params.page ?? 1, pageSize: params.size ?? 10 },
      orderBy: 9999,
      orderType: 9999,
      queryHasStableCostSmartAd: true,
      returnTotalSumReport: true,
    };
  },
  normalize: (raw) => {
    const result = readReport(raw, 'promo.entityReport', 'totalSumReport', 'entityReportList');
    for (const entity of result.entityReportList) requireMetrics(entity, 'promo.entityReport', 'entityReportList[]');
    const money = createMoneyReader();
    const totals = flattenTotals(result.totalSumReport, money.read);
    const entities = result.entityReportList
      .map((entity) => flattenEntity(entity, money.read))
      .filter(Boolean);
    return { entities, totals, unitWarnings: money.warnings(), raw };
  },
  successRule: { mode: 'result', allowNull: true },
};

export const PROMO_HOURLY_REPORT = {
  name: 'promo.hourlyReport',
  readOnly: true,
  strategy: 'yingxiao-api',
  apiUrl: '/mms-gateway/poseidon/api/report/queryRangeReport',
  nav: { url: PDD_HOME },
  buildPayload: (params = {}, ctx = {}) => {
    const { startDate, endDate } = resolveHourlyDates(params, new Date());
    return {
      clientType: 1,
      entityId: ctx.mallId,
      queryDimensionType: 0,
      endDayHour: 23,
      startDate,
      endDate,
      reportPromotionType: params.promotionType ?? 9,
      blockTypes: [5],
      returnAnchorPoints: true,
    };
  },
  normalize: (raw) => {
    const result = readReport(raw, 'promo.hourlyReport', 'sumReport', 'hourlyReportList');
    for (const point of result.hourlyReportList) requireMetrics(point, 'promo.hourlyReport', 'hourlyReportList[]');
    const money = createMoneyReader();
    return {
      totals: flattenTotals(result.sumReport, money.read),
      hourlyPoints: result.hourlyReportList,
      anchorPoints: result.anchorPoints ?? {},
      unitWarnings: money.warnings(),
      raw,
    };
  },
  successRule: { mode: 'result', allowNull: true },
};
