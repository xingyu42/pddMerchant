import { PDD_HOME } from '../auth-state.js';
import { responseShapeError } from '../../infra/errors.js';
import { pickFields, requireFields, resultObject } from './_shared.js';

const FIELDS = ['consultUserCnt', 'needManuReplyConsultUserCnt', 'receiveUserCnt',
  'manuReplyRate3Min', 'manuReplyRate30s', 'artificialResponseTime', 'unsatisfiedServeScoreCnt',
  'serveRefundCnt', 'complainCsUserCnt'];
const TREND_FIELDS = ['statDate', ...FIELDS, 'avgReplyTimeTop10', 'avgReplyTimeTotal'];
const SALES_FIELDS = ['inquiryOrderUserCnt', 'groupUserCnt', 'inquiryOrderTransformRate', 'csSalesAmount'];
const SALES_TREND_FIELDS = ['statDate', ...SALES_FIELDS, 'inquiryConfirmRateTop10Avg', 'inquiryConfirmRateTotalAvg'];
const TODAY_REALTIME_FIELDS = ['consultUserCnt', 'needReplyUserCnt', 'manuReceiveUserCnt',
  'replyRate3Min', 'replyRate3MinThreshold'];
const HOUR_CONSULT_FIELDS = ['replyUser3Min', 'unReplyUser3Min'];

const csEndpoint = (spec) => ({
  readOnly: true, strategy: 'page-api', nav: { url: PDD_HOME },
  errorMap: 'upstream', buildPayload: () => ({}), ...spec,
});
const dateRangePayload = ({ startDate, endDate }) => ({ startDate, endDate });
function project(result, fields, endpoint, required = []) {
  requireFields(result, required, endpoint);
  return pickFields(result, fields);
}

export const CS_OVERVIEW = csEndpoint({
  name: 'cs.overview', apiUrl: '/desert/stat/mallServiceOverviewData',
  buildPayload: dateRangePayload,
  normalize: (raw) => project(raw?.result, FIELDS, 'cs.overview'),
});

export const CS_MONTH_TREND = csEndpoint({
  name: 'cs.monthTrend', method: 'GET', apiUrl: '/desert/stat/mallMonthServiceData',
  normalize(raw) {
    if (!Array.isArray(raw?.result)) throw responseShapeError('cs.monthTrend', 'result array');
    return raw.result.map((item) => project(item, TREND_FIELDS, 'cs.monthTrend'));
  },
});

export const CS_SALES_OVERVIEW = csEndpoint({
  name: 'cs.salesOverview', apiUrl: '/desert/stat/mallSalesOverviewData',
  buildPayload: dateRangePayload,
  normalize: (raw) => project(raw?.result, SALES_FIELDS, 'cs.salesOverview', SALES_FIELDS),
});

export const CS_MONTH_SALES_TREND = csEndpoint({
  name: 'cs.monthSalesTrend', method: 'GET', apiUrl: '/desert/stat/mallMonthSalesData',
  normalize(raw) {
    if (!Array.isArray(raw?.result)) throw responseShapeError('cs.monthSalesTrend', 'result array');
    return raw.result.map((item) => {
      if (typeof item?.statDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(item.statDate)) {
        throw responseShapeError('cs.monthSalesTrend', 'statDate YYYY-MM-DD');
      }
      return project(item, SALES_TREND_FIELDS, 'cs.monthSalesTrend', SALES_FIELDS);
    });
  },
});

export const CS_TODAY_REALTIME = csEndpoint({
  name: 'cs.todayRealtime', method: 'GET', apiUrl: '/desert/stat/mallServiceRealTimeData',
  normalize: (raw) => project(raw?.result, TODAY_REALTIME_FIELDS, 'cs.todayRealtime', TODAY_REALTIME_FIELDS),
});

export const CS_TODAY_UNREPLY = csEndpoint({
  name: 'cs.todayUnreply', method: 'GET', apiUrl: '/chats/cs/unreplyUser/count',
  normalize: (raw) => project(raw?.result, ['unreply_num'], 'cs.todayUnreply', ['unreply_num']),
});

export const CS_TODAY_HOUR_CONSULT = csEndpoint({
  name: 'cs.todayHourConsult', apiUrl: '/desert/stat/getMallHourConsultData',
  buildPayload: dateRangePayload,
  normalize(raw) {
    const result = resultObject(raw, 'cs.todayHourConsult');
    if (!Array.isArray(result.list)) throw responseShapeError('cs.todayHourConsult', 'result.list array');
    return result.list.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)
        || !Number.isInteger(item.hour) || item.hour < 0 || item.hour > 23) {
        throw responseShapeError('cs.todayHourConsult', 'hour 0..23');
      }
      return project(item, ['hour', ...HOUR_CONSULT_FIELDS], 'cs.todayHourConsult', HOUR_CONSULT_FIELDS);
    });
  },
});
