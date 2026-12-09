import { PDD_HOME } from '../auth-state.js';
import { responseShapeError } from '../../infra/errors.js';
import { pickFields, resultObject } from './_shared.js';

// 消费者体验提升计划（退货包运费）收费记录，供 goods profit 计算运费险；同模块的开通 / 暂停 / 关闭 / 刷新状态写接口一律不接入。
const LIST_ITEM_FIELDS = ['orderSn', 'serviceAmountVO', 'feeStatusDesc'];

function orderInsuranceList(raw) {
  const name = 'experiencePlan.orderInsuranceList';
  const result = resultObject(raw, name);
  const total = result.total;
  if (!Number.isSafeInteger(total) || total < 0) throw responseShapeError(name, 'result.total');
  const rows = result.orderInsurances ?? (total === 0 ? [] : null);
  if (!Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object')) {
    throw responseShapeError(name, 'result.orderInsurances array');
  }
  return { total, items: rows.map((row) => pickFields(row, LIST_ITEM_FIELDS)) };
}

function endpoint(name, path, normalize, buildPayload = () => ({})) {
  return {
    name: `experiencePlan.${name}`, readOnly: true, strategy: 'page-api',
    nav: { url: PDD_HOME },
    apiUrl: `/mms-gateway/rfreight/${path}`,
    buildPayload, normalize,
    // 该模块成功码：浏览器抓包为 1000，经 page-api 实测为 0（报表类接口是 1000000）。
    successRule: { mode: 'flag-and-code', codeField: 'errorCode', codes: [0, 1000] },
    errorMap: 'upstream',
  };
}

export const PLAN_ORDER_INSURANCE_LIST = {
  ...endpoint('orderInsuranceList', 'postpaid/order_insurance_list', orderInsuranceList,
    // 收费状态 1 待收费 + 2 收费成功（3 收费取消不查），按创建时间（毫秒）筛选，与页面默认一致；
    // pageSize 100 与 orderSnList（附带 ≤30 天创建时间跨度，单批 100 单）均经真实账号只读实测可用，供 goods profit 运费险采集。
    ({ page, createBeginTime, createEndTime, orderSnList }) => ({
      pageSize: 100,
      pageNumber: page - 1,
      queryFeeStatusList: [1, 2],
      clientType: 1,
      createBeginTime,
      createEndTime,
      ...(Array.isArray(orderSnList) && orderSnList.length > 0 ? { orderSnList } : {}),
    })),
  fixtureListKey: 'result.orderInsurances',
};
