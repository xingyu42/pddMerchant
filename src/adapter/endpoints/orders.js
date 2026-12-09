import { readBusinessError } from '../response-interpreter.js';
import { ExitCodes, PddCliError, responseShapeError } from '../../infra/errors.js';
import { PDD_HOME } from '../auth-state.js';
import { assertNoPua, isCalendarDate, pickFields, requireFields, resultObject } from './_shared.js';

function readListResult(raw) {
  const result = raw?.result;
  if (!Number.isFinite(result?.totalItemNum) || !Array.isArray(result?.pageItems)) {
    throw responseShapeError('orders.list', 'result.totalItemNum/result.pageItems');
  }
  return result;
}

function readDetailResult(raw) {
  const result = raw?.result;
  const hasOrderSn = result?.orderSn != null || result?.order_sn != null;
  if (!result || typeof result !== 'object' || Array.isArray(result) || !hasOrderSn) {
    throw responseShapeError('orders.detail', 'result order object with orderSn/order_sn');
  }
  return result;
}

const ORDER_STAT_FIELDS = ['unship', 'unship12h', 'delay', 'unreceive'];

function readStatsResult(raw) {
  const result = raw?.result;
  if (!result || ORDER_STAT_FIELDS.some((field) => !Number.isFinite(result[field]))) {
    throw responseShapeError('orders.stats', `numeric result.${ORDER_STAT_FIELDS.join('/result.')}`);
  }
  return result;
}

// 订单列表默认时间窗（天）：未指定 since 时的查询起点
export const ORDER_LIST_DEFAULT_DAYS = 7;

// 订单范围 → recentOrderList 过滤参数（orderType / afterSaleType 的唯一来源）。
// 只收录已采样验证的组合：order-list-filters-2026-10-08.md 与 after-sales-refund-reason-recon-2026-11-22.md §1.1
// orderType：0 全部 / 1 待发货 / 2 已发货待收货 / 3 已收货；afterSaleType：0 不过滤 / 1 仅无售后 / 2 售后处理中 / 4 退款成功
export const ORDER_LIST_SCOPES = Object.freeze({
  all: Object.freeze({ orderType: 0, afterSaleType: 0 }), // 全部（含售后/退款/取消）
  valid: Object.freeze({ orderType: 0, afterSaleType: 1 }), // 全部发货状态，仅无售后（销量口径，内部用）
  pending_ship: Object.freeze({ orderType: 1, afterSaleType: 1 }), // 待发货（= statisticWithType.unship）
  shipped: Object.freeze({ orderType: 2, afterSaleType: 1 }), // 已发货待收货（= unreceive）
  received: Object.freeze({ orderType: 3, afterSaleType: 1 }), // 已收货
  after_sales: Object.freeze({ orderType: 0, afterSaleType: 2 }), // 售后处理中
  refunded: Object.freeze({ orderType: 0, afterSaleType: 4 }), // 退款成功（after_sales_status = 5）
});
export const ORDER_LIST_DEFAULT_SCOPE = 'all';
// CLI `orders list --status` 可选值（不含内部销量口径 valid）
export const ORDER_LIST_CLI_SCOPES = Object.freeze(['all', 'pending_ship', 'shipped', 'received', 'after_sales', 'refunded']);

function normalizeOrderGoodsId(goodsId) {
  if (goodsId == null || goodsId === '') return null;
  const text = String(goodsId).trim();
  if (!/^[1-9]\d*$/.test(text)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `商品 ID 需为正整数字符串：${goodsId}`,
      hint: '请通过 --goods-id 传入有效的正整数商品 ID',
      exitCode: ExitCodes.USAGE,
    });
  }
  return text;
}

function resolveScope(scope = ORDER_LIST_DEFAULT_SCOPE) {
  if (!Object.hasOwn(ORDER_LIST_SCOPES, scope)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `未知订单范围：${scope}`,
      hint: `可选：${ORDER_LIST_CLI_SCOPES.join('|')}`,
      exitCode: ExitCodes.USAGE,
    });
  }
  return ORDER_LIST_SCOPES[scope];
}

export const ORDER_LIST = {
  name: 'orders.list',
  readOnly: true,
  fixtureListKey: 'result.pageItems',
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/mangkhut/mms/recentOrderList',
  buildPayload: (params = {}) => {
    const goodsId = normalizeOrderGoodsId(params.goodsId);
    return {
      ...resolveScope(params.scope ?? ORDER_LIST_DEFAULT_SCOPE),
      remarkStatus: -1,
      urgeShippingStatus: -1,
      groupStartTime: params.since ?? Math.floor((Date.now() - ORDER_LIST_DEFAULT_DAYS * 86400000) / 1000),
      groupEndTime: params.until ?? Math.floor(Date.now() / 1000),
      pageNumber: params.page ?? 1,
      pageSize: params.size ?? 20,
      sortType: 11,
      hideRegionBlackDelayShipping: false,
      mobile: '',
      ...(goodsId !== null ? { goodsId } : {}),
    };
  },
  normalize: (raw) => {
    const result = readListResult(raw);
    return { total: result.totalItemNum, orders: result.pageItems, raw };
  },
  successRule: { mode: 'flag' },
};

const NOT_FOUND_HINTS = ['订单不存在', '未找到', '无此订单', 'not found', 'not_found'];

function matchesNotFound(message) {
  if (typeof message !== 'string' || message.length === 0) return false;
  const lowered = message.toLowerCase();
  return NOT_FOUND_HINTS.some((hint) => lowered.includes(hint));
}

export const ORDER_DETAIL = {
  name: 'orders.detail',
  readOnly: true,
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/mangkhut/mms/orderDetail',
  buildPayload: (params = {}) => ({
    orderSn: params.order_sn,
    source: params.source || 'MMS',
  }),
  errorMapper: (raw) => {
    const biz = readBusinessError(raw);
    if (!biz) return null;
    if (biz.code === '1000') {
      return { code: 'E_USAGE', message: biz.message || '订单号不能为空', exitCode: ExitCodes.USAGE };
    }
    if (biz.code === '54001') {
      return { code: 'E_RATE_LIMIT', message: biz.message || '操作太过频繁', exitCode: ExitCodes.RATE_LIMIT };
    }
    if (matchesNotFound(biz.message)) {
      return { code: 'E_NOT_FOUND', message: biz.message, exitCode: ExitCodes.BUSINESS };
    }
    return null;
  },
  normalize: (raw) => ({ order: readDetailResult(raw), raw }),
  successRule: { mode: 'flag-or-code' },
};

export const ORDER_STATS = {
  name: 'orders.stats',
  readOnly: true,
  strategy: 'page-api',
  // diagnose 在新开的空白页上并发采集统计，必须先初始化商家运行时，否则 page API client 不可用
  nav: { url: PDD_HOME },
  apiUrl: '/mars/app/order/statisticWithType',
  buildPayload: () => ({ subType: 5, additionalTypeSet: [] }),
  normalize: (raw) => {
    const result = readStatsResult(raw);
    return {
      unship: result.unship,
      unship12h: result.unship12h,
      delay: result.delay,
      unreceive: result.unreceive,
      raw,
    };
  },
  successRule: { mode: 'flag' },
};

const REGION_NUMERIC_FIELDS = ['cfmOrdrAmt', 'cfmOrdrCnt', 'cfmOrdrUsrCnt', 'cfmOrdrAup', 'cfmOrdrAop'];
const REGION_FIELDS = ['provinceName', 'statDate', ...REGION_NUMERIC_FIELDS];

export const ORDER_REGION_DISTRIBUTION = {
  name: 'orders.regionDistribution',
  readOnly: true,
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/sydney/api/mallCoreData/queryMallGeographyDistributionList',
  errorMap: 'upstream',
  buildPayload: () => ({ queryType: 1 }),
  normalize(raw) {
    const result = resultObject(raw, 'orders.regionDistribution');
    requireFields(result, ['geographyDistributionVOList'], 'orders.regionDistribution');
    const rows = result.geographyDistributionVOList ?? [];
    if (!Array.isArray(rows)) {
      throw responseShapeError('orders.regionDistribution', 'result.geographyDistributionVOList array');
    }
    const seenProvinces = new Set();
    let expectedStatDate = null;
    const items = rows.map((row) => {
      requireFields(row, REGION_FIELDS, 'orders.regionDistribution', 'row object');
      const province = typeof row.provinceName === 'string' ? row.provinceName.trim() : '';
      if (!province) {
        throw responseShapeError('orders.regionDistribution', 'provinceName');
      }
      if (seenProvinces.has(province)) {
        throw responseShapeError('orders.regionDistribution', 'duplicate provinceName');
      }
      seenProvinces.add(province);
      if (!isCalendarDate(row.statDate)) {
        throw responseShapeError('orders.regionDistribution', 'statDate YYYY-MM-DD');
      }
      if (expectedStatDate === null) {
        expectedStatDate = row.statDate;
      } else if (row.statDate !== expectedStatDate) {
        throw responseShapeError('orders.regionDistribution', 'consistent statDate across rows');
      }
      assertNoPua(row, REGION_NUMERIC_FIELDS, '明文地域分布接口已变化，请核验平台接口');
      return pickFields(row, REGION_FIELDS);
    });
    return { items, delayData: result.delayData ?? null };
  },
};
