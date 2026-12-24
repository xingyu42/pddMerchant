import { PDD_HOME } from '../auth-state.js';
import { ExitCodes, PddCliError, responseShapeError } from '../../infra/errors.js';
import { redactValue } from '../../infra/logger.js';
import { isRecord } from '../../infra/units.js';
import { isSuccessfulResponse, mapWriteBusinessError, normalizeWriteResult, WRITE_SUCCESS_RULE } from '../response-interpreter.js';

function isCount(value) {
  return (typeof value === 'number' || (typeof value === 'string' && value.trim() !== ''))
    && Number.isFinite(Number(value)) && Number(value) >= 0;
}

function normalizeSkuList(list) {
  if (!Array.isArray(list)) return null;
  return list.map((sku) => ({
    skuId: sku?.skuId ?? null,
    spec: sku?.spec ?? null,
    outSkuSn: sku?.outSkuSn ?? null,
    skuQuantity: isCount(sku?.skuQuantity) ? Number(sku.skuQuantity) : null,
    isOnsale: sku?.isOnsale ?? null,
  }));
}

export const GOODS_LIST = {
  name: 'goods.list',
  readOnly: true,
  fixtureListKey: 'result.goods_list',
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/vodka/v2/mms/query/display/mall/goodsList',
  buildPayload: (params = {}) => ({
    pre_sale_type: 4,
    page: params.page ?? 1,
    out_goods_sn_gray_flag: true,
    shipment_time_type: 3,
    is_onsale: params.status === 'offline' ? 0 : 1,
    sold_out: 0,
    size: params.size ?? 10,
    ...(Array.isArray(params.goodsIds) && params.goodsIds.length > 0
      ? { goods_id_list: params.goodsIds.map((id) => String(id).trim()) }
      : {}),
    ...(typeof params.keyword === 'string' && params.keyword.trim() !== ''
      ? { goods_name: params.keyword.trim() }
      : {}),
  }),
  normalize: (raw) => {
    const result = raw?.result;
    if (!isCount(result?.total) || !Array.isArray(result?.goods_list)) {
      throw responseShapeError('goods.list', 'result.total/result.goods_list');
    }
    if (result.goods_list.some((goods) => !goods || !isCount(goods.quantity))) {
      throw responseShapeError('goods.list', 'goods_list[].quantity');
    }
    return {
      total: Number(result.total),
      goods: result.goods_list.map((g) => ({
        goods_id: g.goods_id ?? g.goodsId ?? g.id ?? null,
        goods_name: g.goods_name,
        quantity: Number(g.quantity),
        sku_price: g.sku_price,
        sku_group_price: g.sku_group_price,
        origin_sku_group_price: g.origin_sku_group_price,
        promotion: g.promotion_goods,
        out_goods_sn: g.out_goods_sn ?? null,
        sold_quantity: isCount(g.sold_quantity) ? Number(g.sold_quantity) : null,
        sold_quantity_for_thirty_days: isCount(g.sold_quantity_for_thirty_days) ? Number(g.sold_quantity_for_thirty_days) : null,
        fav_cnt: isCount(g.fav_cnt) ? Number(g.fav_cnt) : null,
        costTemplateId: g.costTemplateId ?? null,
        created_at: g.created_at ?? null,
        updated_at: g.updated_at ?? null,
        mall_id: g.mall_id,
        sku_list: normalizeSkuList(g.sku_list),
      })),
      sessionId: result.sessionId,
      raw,
    };
  },
  successRule: { mode: 'flag' },
};

const PAGE_API_WRITE_ENDPOINT = {
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  successRule: WRITE_SUCCESS_RULE,
  errorMapper: mapWriteBusinessError,
};

const GOODS_STATUS_API_URLS = Object.freeze({
  onsale: '/vodka/v2/mms/pc/onSale',
  offline: '/vodka/v2/mms/pc/offSale',
});

function resolveGoodsStatusApiUrl(params = {}) {
  const status = params?.status;
  if (!Object.hasOwn(GOODS_STATUS_API_URLS, status)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `goods.update.status: status 必须为 onsale 或 offline，收到: ${status}`,
      hint: '请传入 onsale 或 offline',
      exitCode: ExitCodes.USAGE,
    });
  }
  return GOODS_STATUS_API_URLS[status];
}

export const GOODS_UPDATE_STATUS = {
  ...PAGE_API_WRITE_ENDPOINT,
  name: 'goods.update.status',
  apiUrl: resolveGoodsStatusApiUrl,
  buildPayload: (params = {}) => ({ goodsId: params.goods_id }),
  normalize: normalizeWriteResult,
};

function normalizeBatchWriteResult(raw) {
  return {
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    fail_goods_num: raw?.fail_goods_num ?? raw?.result?.fail_goods_num ?? 0,
    raw,
  };
}

const MAX_FAIL_COMMENT_LENGTH = 200;
const WHITESPACE_AND_CONTROL_RE = /[\u0000-\u001f\u007f\s]+/g;
const ALREADY_FINGERPRINTED_COOKIE_RE = /^fp:[0-9a-f]{8}(?:$|[\s;])/;
const ALREADY_FINGERPRINTED_VALUE_RE = /^(?:(?:Bearer|Basic)\s+)?fp:[0-9a-f]{8}$/;
const COOKIE_ASSIGN_RE = /\b(set-cookie|cookie)(["']?)\s*([:=])\s*(?:"([^"]*)"|'([^']*)'|([^\s;,]+(?:\s*;\s*[^\s;,=]+(?:=[^\s;,]*)?)*))/gi;
const SENSITIVE_ASSIGN_RE = /\b(authorization|anti[-_]?content|login[-_]?token|auth[-_]?token|access[-_]?token|session[-_]?id|token|pass[-_]?id|password|crawler[-_]?info|phone|mobile|receiver(?:[-_]?(?:name|phone|address))?|address|addr)(["']?)\s*([:=])\s*(?:"([^"]*)"|'([^']*)'|((?:(?:Bearer|Basic)\s+)?[^\s;,]+))/gi;
const AUTH_SCHEME_RE = /\b(Bearer|Basic)\s+(?!fp:[0-9a-f]{8}\b)([^\s;,]+)/gi;
const URL_RE = /https?:\/\/\S+/gi;
const CN_MOBILE_RE = /(?<!\d)(?:(?:\+|00)86[-\s]?|86[-\s])?1[3-9]\d{9}(?!\d)/g;

function isStrictNonNegativeInt(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function projectFailGoodsId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) return trimmed;
  }
  return null;
}

function redactAssignedMatch(isCookie) {
  return (match, key, keyQuote, sep, doubleQuoted, singleQuoted, unquoted) => {
    const rawValue = doubleQuoted ?? singleQuoted ?? unquoted;
    const isAlreadyRedacted = isCookie
      ? ALREADY_FINGERPRINTED_COOKIE_RE.test(rawValue) && !rawValue.includes('=')
      : ALREADY_FINGERPRINTED_VALUE_RE.test(rawValue);
    if (isAlreadyRedacted) return match;
    const valueQuote = doubleQuoted !== undefined ? '"' : (singleQuoted !== undefined ? "'" : '');
    return `${key}${keyQuote}${sep}${valueQuote}${redactValue(rawValue)}${valueQuote}`;
  };
}

export function sanitizeFailComment(value) {
  if (typeof value !== 'string') return '';
  const cleaned = value
    .replace(WHITESPACE_AND_CONTROL_RE, ' ')
    .trim()
    .replace(COOKIE_ASSIGN_RE, redactAssignedMatch(true))
    .replace(SENSITIVE_ASSIGN_RE, redactAssignedMatch(false))
    .replace(AUTH_SCHEME_RE, (_match, scheme, secret) => `${scheme} ${redactValue(secret)}`)
    .replace(URL_RE, (match) => redactValue(match))
    .replace(CN_MOBILE_RE, (match) => redactValue(match));
  return cleaned.length > MAX_FAIL_COMMENT_LENGTH
    ? `${cleaned.slice(0, MAX_FAIL_COMMENT_LENGTH - 1)}…`
    : cleaned;
}

function assertPriceSkuItem(sku, index) {
  if (!isRecord(sku)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `goods.update.price: sku_info_list[${index}] 必须为对象`,
      exitCode: ExitCodes.USAGE,
    });
  }
  const skuId = typeof sku.sku_id === 'number' && Number.isSafeInteger(sku.sku_id)
    ? String(sku.sku_id)
    : sku.sku_id;
  if (typeof skuId !== 'string' || !/^[1-9]\d*$/.test(skuId)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `goods.update.price: sku_info_list[${index}].sku_id 必须为正整数字符串`,
      exitCode: ExitCodes.USAGE,
    });
  }
  if (!Number.isSafeInteger(sku.price) || sku.price <= 0
    || !Number.isSafeInteger(sku.multi_price) || sku.multi_price <= 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: `goods.update.price: sku_info_list[${index}] 金额必须为正整数分`,
      exitCode: ExitCodes.USAGE,
    });
  }
  return { sku_id: skuId, price: sku.price, multi_price: sku.multi_price };
}

function buildPriceUpdatePayload(params = {}) {
  const list = params.sku_info_list;
  if (!Array.isArray(list) || list.length === 0) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: 'goods.update.price: sku_info_list 必须为非空数组',
      exitCode: ExitCodes.USAGE,
    });
  }
  if (params.market_price != null && (!Number.isSafeInteger(params.market_price) || params.market_price <= 0)) {
    throw new PddCliError({
      code: 'E_USAGE',
      message: 'goods.update.price: market_price 必须为正整数分',
      exitCode: ExitCodes.USAGE,
    });
  }
  const goods = {
    goods_id: params.goods_id,
    ...(params.market_price != null ? { market_price: params.market_price } : {}),
    sku_info_list: list.map(assertPriceSkuItem),
  };
  return { goods_list: [goods] };
}

function pickPriceResultContainer(raw) {
  const result = raw?.result;
  if (isRecord(result) && (
    Object.hasOwn(result, 'success_goods_num')
    || Object.hasOwn(result, 'fail_goods_num')
    || Object.hasOwn(result, 'fail_goods_list')
  )) {
    return result;
  }
  return raw;
}

function normalizePriceWriteResult(raw) {
  if (!isRecord(raw)) {
    throw responseShapeError('goods.update.price', 'response object');
  }
  const container = pickPriceResultContainer(raw);
  const successGoodsNum = container.success_goods_num;
  const failGoodsNum = container.fail_goods_num;
  if (!isStrictNonNegativeInt(successGoodsNum) || !isStrictNonNegativeInt(failGoodsNum)) {
    throw responseShapeError('goods.update.price', 'success_goods_num/fail_goods_num');
  }
  if (successGoodsNum + failGoodsNum !== 1) {
    throw responseShapeError('goods.update.price', 'success_goods_num + fail_goods_num === 1');
  }
  const rawFailList = container.fail_goods_list;
  if (rawFailList !== undefined && !Array.isArray(rawFailList)) {
    throw responseShapeError('goods.update.price', 'fail_goods_list');
  }
  if (Array.isArray(rawFailList) && rawFailList.length > failGoodsNum) {
    throw responseShapeError('goods.update.price', 'fail_goods_num/fail_goods_list');
  }
  const failGoodsList = Array.isArray(rawFailList)
    ? rawFailList.map((entry) => {
      if (!isRecord(entry)) {
        throw responseShapeError('goods.update.price', 'fail_goods_list[] object');
      }
      return {
        goods_id: projectFailGoodsId(entry.goods_id),
        fail_comment: sanitizeFailComment(entry.fail_comment),
      };
    })
    : [];
  return {
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE) && failGoodsNum === 0,
    success_goods_num: successGoodsNum,
    fail_goods_num: failGoodsNum,
    fail_goods_list: failGoodsList,
    raw,
  };
}

export const GOODS_UPDATE_PRICE = {
  ...PAGE_API_WRITE_ENDPOINT,
  name: 'goods.update.price',
  apiUrl: '/guide-api/mms/sync/edit/price',
  buildPayload: buildPriceUpdatePayload,
  normalize: normalizePriceWriteResult,
};

export const GOODS_UPDATE_STOCK = {
  ...PAGE_API_WRITE_ENDPOINT,
  name: 'goods.update.stock',
  apiUrl: '/guide-api/mms/sync/edit/quantity',
  buildPayload: (params) => ({
    goods_list: [{
      goods_id: params.goods_id,
      sku_info_list: [{ sku_id: params.sku_id ?? null, quantity: params.quantity }],
    }],
  }),
  normalize: normalizeBatchWriteResult,
};

export const GOODS_UPDATE_TITLE = {
  ...PAGE_API_WRITE_ENDPOINT,
  name: 'goods.update.title',
  apiUrl: '/guide-api/mms/goodsName/batch_edit',
  buildPayload: (params) => ({
    goods_id2_name: { [String(params.goods_id)]: params.title },
  }),
  normalize: normalizeWriteResult,
};
