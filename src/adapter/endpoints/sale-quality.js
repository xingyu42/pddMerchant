import { PDD_HOME } from '../auth-state.js';
import { ExitCodes, PddCliError, responseShapeError } from '../../infra/errors.js';
import { resultObject } from './_shared.js';

const PUA_RE = /[\uE000-\uF8FF]/;

const DETAIL_NUMERIC_FIELDS = Object.freeze([
  'sucRfOrdrCnt1d', 'sucRfOrdrAmt1d', 'rfSucRto1m',
  'qurfOrdCnt1m', 'qurfOrdRto1m',
  'dsptRfSucOrdrCnt1m', 'dsptRfSucRto1m',
  'pltInvlOrdrCnt1m', 'pltInvlOrdrRto1m',
  'avgSucRfProcTime1m', 'avgSlfSucRfProcTime1mMgr', 'avgSlfSucRfProcTime1mMr',
  'bestSsslAvgSucRfProcTime1m', 'passSsslAvgSucRfProcTime1m', 'ssslAvgSucRfProcTime1mPct',
]);

const TOP_GOODS_NUMERIC_FIELDS = Object.freeze([
  'rfSucOrdrCnt1m', 'rfSucOrdrAmt1m', 'qltySucRfRto1m',
  'dsptRfSucOrdrCnt1m', 'dsptRfSucOrdrRto1m',
  'pltInvlOrdrCnt1m', 'pltInvlOrdrRto1m',
]);

function requireDate(value, endpoint) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)
    || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
    throw responseShapeError(endpoint, 'YYYY-MM-DD date');
  }
  return value;
}

// 仅对数值字段及商品 ID 检查字体混淆（PUA）；商品标题等自由文本允许合法字符。
function project(row, fields, numericFields, endpoint) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw responseShapeError(endpoint, 'row object');
  }
  for (const field of numericFields) {
    if (typeof row[field] === 'string' && PUA_RE.test(row[field])) {
      throw new PddCliError({
        code: 'E_BUSINESS',
        message: '平台返回字体混淆数据',
        hint: '明文售后质量接口已变化，请核验平台接口',
        exitCode: ExitCodes.BUSINESS,
      });
    }
  }
  return Object.fromEntries(fields.filter((key) => Object.hasOwn(row, key)).map((key) => [key, row[key]]));
}

function endpoint(name, apiUrl, normalize, buildPayload = () => ({})) {
  return {
    name: `saleQuality.${name}`,
    readOnly: true,
    strategy: 'page-api',
    nav: { url: PDD_HOME },
    apiUrl: `/sydney/api/saleQuality/${apiUrl}`,
    buildPayload,
    normalize,
    errorMap: 'upstream',
  };
}

export const SALE_QUALITY_READY_DATE = endpoint(
  'readyDate',
  'getReadyDate',
  (raw) => requireDate(raw?.result, 'saleQuality.readyDate'),
);

export const SALE_QUALITY_DETAIL = endpoint(
  'detail',
  'querySaleQualityDetailInfo',
  (raw) => {
    const result = resultObject(raw, 'saleQuality.detail');
    if (result.statDate != null) requireDate(result.statDate, 'saleQuality.detail');
    return project(result, ['statDate', ...DETAIL_NUMERIC_FIELDS], DETAIL_NUMERIC_FIELDS, 'saleQuality.detail');
  },
  ({ queryDate }) => ({ queryDate }),
);

export const SALE_QUALITY_LIST = endpoint(
  'list',
  'querySaleQualityList',
  (raw) => {
    if (!Array.isArray(raw?.result)) throw responseShapeError('saleQuality.list', 'result array');
    return raw.result.map((row) => {
      requireDate(row?.statDate, 'saleQuality.list');
      return project(row, ['statDate', ...DETAIL_NUMERIC_FIELDS], DETAIL_NUMERIC_FIELDS, 'saleQuality.list');
    });
  },
  ({ startDate, endDate }) => ({ startDate, endDate }),
);

export const SALE_QUALITY_TOP_GOODS = {
  ...endpoint(
    'topGoods',
    'querySaleQualityTopGoodsDetailList',
    (raw) => {
      const rows = raw?.result === null ? [] : raw?.result;
      if (!Array.isArray(rows)) throw responseShapeError('saleQuality.topGoods', 'result array');
      return rows.map((row) => {
        if (!row || typeof row !== 'object' || Array.isArray(row)
          || row.goodsId == null || String(row.goodsId).trim() === '') {
          throw responseShapeError('saleQuality.topGoods', 'result[].goodsId');
        }
        // 显式白名单投影，排除 hdThumbUrl 等图片 URL 字段
        return project(
          row,
          ['goodsId', 'goodsName', ...TOP_GOODS_NUMERIC_FIELDS],
          ['goodsId', ...TOP_GOODS_NUMERIC_FIELDS],
          'saleQuality.topGoods',
        );
      });
    },
    ({ queryDate }) => ({ queryDate }),
  ),
  fixtureListKey: 'result',
};
