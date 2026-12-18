import { PDD_HOME } from '../auth-state.js';
import { responseShapeError } from '../../infra/errors.js';
import { projectCheckedRow, requireCalendarDate, resultObject } from './_shared.js';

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

const PUA_HINT = '明文售后质量接口已变化，请核验平台接口';
const project = (row, fields, numericFields, endpoint) => projectCheckedRow(row, fields, numericFields, endpoint, PUA_HINT);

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
  (raw) => requireCalendarDate(raw?.result, 'saleQuality.readyDate'),
);

export const SALE_QUALITY_DETAIL = endpoint(
  'detail',
  'querySaleQualityDetailInfo',
  (raw) => {
    const result = resultObject(raw, 'saleQuality.detail');
    if (result.statDate != null) requireCalendarDate(result.statDate, 'saleQuality.detail');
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
      requireCalendarDate(row?.statDate, 'saleQuality.list');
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
