import { PDD_HOME } from '../auth-state.js';
import { ExitCodes, PddCliError, responseShapeError } from '../../infra/errors.js';
import { isSuccessfulResponse, mapWriteBusinessError, WRITE_SUCCESS_RULE } from '../response-interpreter.js';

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
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
};

function normalizeBatchWriteResult(raw) {
  return {
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    fail_goods_num: raw?.fail_goods_num ?? raw?.result?.fail_goods_num ?? 0,
    raw,
  };
}

export const GOODS_UPDATE_PRICE = {
  ...PAGE_API_WRITE_ENDPOINT,
  name: 'goods.update.price',
  apiUrl: '/guide-api/mms/sync/edit/price',
  buildPayload: (params) => ({
    goods_list: [{
      goods_id: params.goods_id,
      sku_info_list: [{ sku_id: params.sku_id ?? null, price: params.price, multi_price: params.price }],
    }],
  }),
  normalize: normalizeBatchWriteResult,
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
  normalize: (raw) => ({
    success: isSuccessfulResponse(raw, WRITE_SUCCESS_RULE),
    raw,
  }),
};

export const GOODS_AD_STRATEGY = {
  name: 'goods.adStrategy',
  readOnly: true,
  strategy: 'page-api',
  nav: { url: PDD_HOME },
  apiUrl: '/mms-gateway/mms/home/goods/queryMmsGoodsListAdStrategy',
  buildPayload: (params = {}) => ({
    clientType: 1,
    goodsIds: params.goodsIds ?? [],
  }),
  normalize: (raw) => ({
    strategies: raw?.result ?? raw?.data ?? [],
    raw,
  }),
  successRule: { mode: 'flag' },
};
